// src/api/emby/search.ts

import { httpClient, ProxyConfig } from '../http';
import { buildEmbyHeaders, normalizeServerUrl } from './headers';
import {
  getFavoriteVideoItems,
  getNextUpEpisodes,
  getRecentlyPlayedItems,
  getResumeItems,
  getUserViews,
} from './media';
import {
  compareFavoriteWatchlistItems,
  comparePlaybackActivity,
  mergeServerPlaybackHistory,
} from '../../utils/continueWatchingUtils';
import { registerPageCacheClearHook } from '../../services/pageCache';
import {
  type EmbyItem,
  type FederatedHistoryServerStat,
  type FederatedPlaybackHistoryResponse,
  type FederatedSearchResponse,
  type FederatedSearchStats,
  type FederatedServerTarget,
  type SearchFilterType,
  type SearchMediaParams,
  isMusicLibraryView,
  isVideoMedia,
  mergeMediaBySeries,
} from './types';

const USER_VIEWS_CACHE_TTL_MS = 5 * 60 * 1000;
const userViewsCache = new Map<string, { views: EmbyItem[]; fetchedAt: number }>();

registerPageCacheClearHook(() => {
  userViewsCache.clear();
});

const EXCLUDED_SEARCH_COLLECTION_TYPES = new Set([
  'music',
  'photos',
  'books',
  'audiobooks',
  'playlists',
]);

async function getCachedSearchViews(
  serverUrl: string,
  userId: string,
  accessToken: string
): Promise<EmbyItem[]> {
  const base = normalizeServerUrl(serverUrl);
  const cacheKey = `${base}::${userId}`;
  const cached = userViewsCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < USER_VIEWS_CACHE_TTL_MS) {
    return cached.views;
  }

  try {
    const viewsRes = await getUserViews(serverUrl, userId, accessToken);
    const valid = (viewsRes.Items || []).filter(
      (v) => !EXCLUDED_SEARCH_COLLECTION_TYPES.has((v.CollectionType || '').trim().toLowerCase())
    );
    userViewsCache.set(cacheKey, { views: valid, fetchedAt: Date.now() });
    return valid;
  } catch (e) {
    console.warn('[searchMediaItems getUserViews failed]', e);
    return [];
  }
}

/**
 * 跨媒体库聚合搜索
 * 彻底解决 Emby / Jellyfin 在未指定 ParentId 或多媒体库情况下仅检索首个库/漏检其他媒体库的底层问题：
 * 1. 自动获取（带 5 分钟 TTL 缓存）该用户可访问的全部媒体库分类（Views，排除音乐/相册/图书等非视频库）；
 * 2. 对每个具体媒体库并发（Promise.allSettled）发起独立带 ParentId 的深度检索（ParentId=${view.Id}&Recursive=true）；
 * 3. 并发发起全局 /emby/Users/{UserId}/Items 深度检索；
 * 4. 并发发起 /emby/Search/Hints 聚合搜索提示；
 * 5. 全量汇总并按字符串 Id 去重（补全剧集关联字段与所属媒体库名称 LibraryName）；
 * 6. 视听过滤 isVideoMedia 与优先保留剧集主体卡片的剧集折叠去重 mergeMediaBySeries(..., { preferSeries: true })。
 */
export async function searchMediaItems(
  serverUrl: string,
  userId: string,
  accessToken: string,
  params: SearchMediaParams
): Promise<EmbyItem[]> {
  const base = normalizeServerUrl(serverUrl);
  const cleanTerm = params.keyword.trim();
  if (!cleanTerm) return [];

  // 视听媒体类型白名单：包含 Movie, Series, Episode, Video, BoxSet
  let includeTypes = 'Movie,Series,Episode,Video,BoxSet';
  if (params.filterType === 'Movie') {
    includeTypes = 'Movie,Video';
  } else if (params.filterType === 'Series') {
    includeTypes = 'Series,Episode';
  }

  const limit = params.limit || 100;
  const perViewLimit = Math.min(limit, 30);
  const searchFields =
    'PrimaryImageAspectRatio,ProductionYear,PremiereDate,CommunityRating,UserData,ChildCount,RecursiveItemCount,Status';
  const encodedTerm = encodeURIComponent(cleanTerm);
  const headers = buildEmbyHeaders(userId, accessToken, { serverUrl: base });

  const signal = params.signal;
  if (signal?.aborted) return [];

  // 1. 如果显式指定了某一个具体的媒体库 (parentId)，直接精准深度查询该库
  if (params.parentId && params.parentId !== 'All') {
    const url = `${base}/emby/Users/${userId}/Items?ParentId=${params.parentId}&SearchTerm=${encodedTerm}&IncludeItemTypes=${includeTypes}&Recursive=true&Limit=${limit}&Fields=${searchFields}`;
    try {
      const res = await httpClient(url, { method: 'GET', headers, signal });
      if (res.ok) {
        const data = await res.json();
        const rawItems: EmbyItem[] = (data.Items || []).map((it: EmbyItem) => ({
          ...it,
          Id: it.Id !== undefined && it.Id !== null ? String(it.Id) : it.Id,
          SeriesId:
            it.SeriesId !== undefined && it.SeriesId !== null ? String(it.SeriesId) : undefined,
        }));
        const valid = rawItems.filter(isVideoMedia);
        return mergeMediaBySeries(valid, { preferSeries: true });
      }
    } catch (e) {
      if (signal?.aborted) return [];
      console.warn('[searchMediaItems single view failed]', e);
    }
    return [];
  }

  // 2. 跨媒体库全局聚合：获取用户的全部分类（若上层未传入则读取缓存/请求）
  let views = params.views;
  if (!views || views.length === 0) {
    views = await getCachedSearchViews(serverUrl, userId, accessToken);
  }
  if (signal?.aborted) return [];

  type TaggedEntry = { item: EmbyItem; viewName?: string; viewId?: string };

  // Task A: 全局用户目录深度递归查询
  const globalUrl = `${base}/emby/Users/${userId}/Items?SearchTerm=${encodedTerm}&IncludeItemTypes=${includeTypes}&Recursive=true&Limit=${limit}&Fields=${searchFields}`;
  const globalTask: Promise<TaggedEntry[]> = httpClient(globalUrl, {
    method: 'GET',
    headers,
    signal,
  })
    .then(async (res) => (res.ok ? (await res.json()).Items || [] : []))
    .then((items: EmbyItem[]) => items.map((it) => ({ item: it })))
    .catch(() => []);

  // Task B: 对每个具体媒体库按并发上限 4 分批穿透检索（穿透被排除出全局搜索的库，同时避免瞬时扇出风暴）
  const MAX_VIEW_CONCURRENCY = 4;
  const viewTask: Promise<TaggedEntry[]> = (async () => {
    if (views.length === 0 || signal?.aborted) return [];
    const collected: TaggedEntry[] = [];
    let cursor = 0;
    const workerCount = Math.min(MAX_VIEW_CONCURRENCY, views.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < views.length && !signal?.aborted) {
        const view = views[cursor++];
        if (!view) break;
        const viewUrl = `${base}/emby/Users/${userId}/Items?ParentId=${view.Id}&SearchTerm=${encodedTerm}&IncludeItemTypes=${includeTypes}&Recursive=true&Limit=${perViewLimit}&Fields=${searchFields}`;
        try {
          const res = await httpClient(viewUrl, { method: 'GET', headers, signal });
          if (!res.ok) continue;
          const items: EmbyItem[] = (await res.json()).Items || [];
          for (const it of items) {
            collected.push({ item: it, viewName: view.Name, viewId: view.Id });
          }
        } catch {
          // ignore individual view failure or abort
        }
      }
    });
    await Promise.allSettled(workers);
    return collected;
  })();

  // Task C: 查询 Emby 专门为快速模糊匹配设计的 /Search/Hints
  const hintsUrl = `${base}/emby/Search/Hints?SearchTerm=${encodedTerm}&UserId=${userId}&IncludeItemTypes=${includeTypes}&Limit=${limit}`;
  const hintsTask: Promise<TaggedEntry[]> = httpClient(hintsUrl, {
    method: 'GET',
    headers,
    signal,
  })
    .then(async (res) => {
      if (!res.ok) return [];
      const data = await res.json();
      const hints = data.SearchHints || [];
      return hints.map((h: any) => {
        const hintImageTags: EmbyItem['ImageTags'] | undefined =
          h.PrimaryImageTag || h.ThumbImageTag
            ? {
                ...(h.PrimaryImageTag ? { Primary: h.PrimaryImageTag } : {}),
                ...(h.ThumbImageTag ? { Thumb: h.ThumbImageTag } : {}),
              }
            : undefined;
        const rawHintId = h.Id ?? h.ItemId;
        return {
          item: {
            Id: rawHintId !== undefined && rawHintId !== null ? String(rawHintId) : '',
            Name: h.Name,
            Type: h.Type,
            MediaType: h.MediaType,
            ProductionYear: h.ProductionYear,
            RunTimeTicks: h.RunTimeTicks,
            PrimaryImageAspectRatio:
              h.PrimaryImageAspectRatio || (h.Type === 'Episode' ? 1.77 : 0.67),
            ImageTags: hintImageTags,
            BackdropImageTags: h.BackdropImageTag ? [h.BackdropImageTag] : undefined,
            SeriesId:
              h.SeriesId !== undefined && h.SeriesId !== null ? String(h.SeriesId) : undefined,
            SeriesName: h.Series,
            IndexNumber: h.IndexNumber,
            ParentIndexNumber: h.ParentIndexNumber,
          } as EmbyItem,
        };
      });
    })
    .catch(() => []);

  // 并发等待全部来源完成
  const settledResults = await Promise.allSettled([globalTask, viewTask, hintsTask]);
  if (signal?.aborted) return [];

  // 合并与按字符串 Id 去重
  const itemMap = new Map<string, EmbyItem>();

  for (const r of settledResults) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      for (const entry of r.value) {
        const it = entry.item;
        if (!it || it.Id === undefined || it.Id === null) continue;
        const normalizedId = String(it.Id);
        if (!normalizedId || !isVideoMedia(it)) continue;

        it.Id = normalizedId;
        if (it.SeriesId !== undefined && it.SeriesId !== null) {
          it.SeriesId = String(it.SeriesId);
        }

        const existing = itemMap.get(normalizedId);
        if (!existing) {
          if (entry.viewName) {
            it.LibraryName = entry.viewName;
            it.LibraryId = entry.viewId;
          }
          itemMap.set(normalizedId, it);
        } else {
          // 如果已有记录，但当前记录有更准确的媒体库归属名称，进行补全
          if (!existing.LibraryName && entry.viewName) {
            existing.LibraryName = entry.viewName;
            existing.LibraryId = entry.viewId;
          }
          // 补全剧集关联字段
          if (!existing.SeriesId && it.SeriesId) existing.SeriesId = it.SeriesId;
          if (!existing.SeriesName && it.SeriesName) existing.SeriesName = it.SeriesName;
          if (existing.IndexNumber === undefined && it.IndexNumber !== undefined) {
            existing.IndexNumber = it.IndexNumber;
          }
          if (existing.ParentIndexNumber === undefined && it.ParentIndexNumber !== undefined) {
            existing.ParentIndexNumber = it.ParentIndexNumber;
          }
          // 如果已有记录是简短的 SearchHint，用完整的 Items 属性补充
          if (!existing.Overview && it.Overview) existing.Overview = it.Overview;
          if ((!existing.ImageTags || Object.keys(existing.ImageTags).length === 0) && it.ImageTags) {
            existing.ImageTags = it.ImageTags;
          }
          if (
            (!existing.BackdropImageTags || existing.BackdropImageTags.length === 0) &&
            it.BackdropImageTags?.length
          ) {
            existing.BackdropImageTags = it.BackdropImageTags;
          }
          if (!existing.UserData && it.UserData) existing.UserData = it.UserData;
          if (!existing.PrimaryImageAspectRatio && it.PrimaryImageAspectRatio) {
            existing.PrimaryImageAspectRatio = it.PrimaryImageAspectRatio;
          }
          if (existing.RecursiveItemCount === undefined && it.RecursiveItemCount !== undefined) {
            existing.RecursiveItemCount = it.RecursiveItemCount;
          }
          if (existing.ChildCount === undefined && it.ChildCount !== undefined) {
            existing.ChildCount = it.ChildCount;
          }
          if (!existing.Status && it.Status) {
            existing.Status = it.Status;
          }
        }
      }
    }
  }

  const allItems = Array.from(itemMap.values());
  // 优先保留剧集主体卡片，按 SeriesId 与规范化剧名折叠去重
  return mergeMediaBySeries(allItems, { preferSeries: true });
}

export function sortFederatedSearchItems(items: EmbyItem[], keyword: string): EmbyItem[] {
  const lowerTerm = keyword.trim().toLowerCase();
  return [...items].sort((a, b) => {
    const aName = (a.Name || '').toLowerCase();
    const bName = (b.Name || '').toLowerCase();

    const aExact = aName === lowerTerm;
    const bExact = bName === lowerTerm;
    if (aExact && !bExact) return -1;
    if (!aExact && bExact) return 1;

    const aStart = aName.startsWith(lowerTerm);
    const bStart = bName.startsWith(lowerTerm);
    if (aStart && !bStart) return -1;
    if (!aStart && bStart) return 1;

    const aIsEpisode = a.Type === 'Episode';
    const bIsEpisode = b.Type === 'Episode';
    if (!aIsEpisode && bIsEpisode) return -1;
    if (aIsEpisode && !bIsEpisode) return 1;

    const aYear = a.ProductionYear || 0;
    const bYear = b.ProductionYear || 0;
    if (aYear !== bYear) return bYear - aYear;

    return 0;
  });
}

/**
 * 跨多个 Emby 服务器联合并发聚合检索
 * 1. 并行请求各台已配置 Emby 服务器（支持渐进式单服回调 onServerResult，快服率先返回展示）；
 * 2. 内置单服超时保护与 Promise.allSettled 容错捕获，单服超时/离线不阻塞其他健康服务器；
 * 3. 为所有返回影视条目自动注入来源 ServerId、ServerName、ServerUrl；
 * 4. 跨服务器智能合并与相关度排序（精准匹配优先、剧集/电影主体优先、年份最新优先）；
 * 5. 附带返回各服务器的响应状态与匹配条数统计。
 */
export async function searchFederatedMediaItems(
  targets: FederatedServerTarget[],
  params: {
    keyword: string;
    filterType?: SearchFilterType;
    limitPerServer?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onServerResult?: (payload: { stat: FederatedSearchStats; items: EmbyItem[] }) => void;
  }
): Promise<FederatedSearchResponse> {
  const cleanTerm = params.keyword.trim();
  if (!cleanTerm || targets.length === 0 || params.signal?.aborted) {
    return { items: [], stats: [] };
  }

  const timeoutMs = params.timeoutMs ?? 12000;
  const stats: FederatedSearchStats[] = [];
  const allResults: EmbyItem[] = [];

  const tasks = targets.map(async (target) => {
    const startTime = performance.now();
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    if (params.signal) {
      if (params.signal.aborted) {
        controller.abort();
      } else {
        params.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const items = await Promise.race([
        searchMediaItems(target.url, target.userId, target.accessToken, {
          keyword: cleanTerm,
          filterType: params.filterType,
          views: target.views,
          limit: params.limitPerServer || 60,
          signal: controller.signal,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error('请求超时'));
          }, timeoutMs);
        }),
      ]);
      if (params.signal?.aborted) {
        return null;
      }
      if (timedOut) {
        throw new Error('请求超时');
      }
      const durationMs = Math.round(performance.now() - startTime);

      const enriched = items.map((it) => ({
        ...it,
        ServerId: target.id,
        ServerName: target.name,
        ServerUrl: target.url,
      }));

      const stat: FederatedSearchStats = {
        serverId: target.id,
        serverName: target.name,
        ok: true,
        count: enriched.length,
        durationMs,
      };
      params.onServerResult?.({ stat, items: enriched });

      return { stat, items: enriched };
    } catch (err: any) {
      if (params.signal?.aborted) {
        return null;
      }
      const durationMs = Math.round(performance.now() - startTime);
      console.warn(`[searchFederatedMediaItems] Server ${target.name} (${target.id}) error:`, err);
      const stat: FederatedSearchStats = {
        serverId: target.id,
        serverName: target.name,
        ok: false,
        count: 0,
        durationMs,
        error: timedOut ? '请求超时' : err?.message || '连接失败或超时',
      };
      params.onServerResult?.({ stat, items: [] as EmbyItem[] });

      return { stat, items: [] as EmbyItem[] };
    } finally {
      clearTimeout(timer);
      if (params.signal) {
        params.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  });

  const settled = await Promise.allSettled(tasks);

  for (const s of settled) {
    if (s.status === 'fulfilled' && s.value) {
      stats.push(s.value.stat);
      allResults.push(...s.value.items);
    }
  }

  return {
    items: sortFederatedSearchItems(allResults, cleanTerm),
    stats,
  };
}

export function comparePlaybackRecency(a: EmbyItem, b: EmbyItem): number {
  return comparePlaybackActivity(a, b);
}

/**
 * 跨多个 Emby 服务器并发聚合「继续观看」、「待播下一集 (NextUp)」与「最近播放记录」
 * - 严格过滤非视频（排除音乐、音频、歌单）
 * - 单服内同剧集按 Resume > NextUp > RecentlyPlayed 优先级折叠
 * - 跨服按 Emby 播放时间（LastPlayedDate）由近到远混合排序，并注入 ServerId / ServerName / ServerUrl
 */
export async function getFederatedPlaybackHistory(
  targets: FederatedServerTarget[],
  limitPerServer = 30,
  options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    onServerResult?: (payload: { stat: FederatedHistoryServerStat; items: EmbyItem[] }) => void;
  }
): Promise<FederatedPlaybackHistoryResponse> {
  if (targets.length === 0 || options?.signal?.aborted) {
    return { items: [], stats: [] };
  }

  const timeoutMs = options?.timeoutMs ?? 10000;
  const nextUpLimit = Math.min(30, Math.max(24, limitPerServer));
  // 适度拉深最近播放分集数，避免连续刷完某部多集剧时导致其他追更剧的 NextUp 丢失同剧上次播放时间
  const recentFetchLimit = Math.max(limitPerServer, 64);

  const tasks = targets.map(async (target) => {
    const startTime = performance.now();
    if (!target.url || !target.userId || !target.accessToken) {
      const stat: FederatedHistoryServerStat = {
        serverId: target.id,
        serverName: target.name,
        ok: false,
        count: 0,
        durationMs: 0,
        error: '未完成登录认证',
      };
      options?.onServerResult?.({ stat, items: [] });
      return {
        ...stat,
        items: [] as EmbyItem[],
      };
    }

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const [resumeRes, nextUpItems, recentItems] = await Promise.race([
        Promise.all([
          getResumeItems(target.url, target.userId, target.accessToken, limitPerServer, {
            throwOnError: true,
            signal: controller.signal,
          }),
          getNextUpEpisodes(target.url, target.userId, target.accessToken, nextUpLimit, {
            signal: controller.signal,
          }).catch(() => [] as EmbyItem[]),
          getRecentlyPlayedItems(target.url, target.userId, target.accessToken, recentFetchLimit, {
            throwOnError: true,
            signal: controller.signal,
          }),
        ]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error('请求超时'));
          }, timeoutMs);
        }),
      ]);

      if (options?.signal?.aborted) {
        return null;
      }
      if (timedOut) {
        throw new Error('请求超时');
      }

      const mergedBySeries = mergeServerPlaybackHistory({
        resumeItems: resumeRes.Items || [],
        nextUpItems: nextUpItems || [],
        recentlyPlayedItems: recentItems || [],
        filterFn: isVideoMedia,
        maxRecentItems: limitPerServer,
      }).map((it) => ({
        ...it,
        ServerId: target.id,
        ServerName: target.name,
        ServerUrl: target.url,
      }));

      const durationMs = Math.round(performance.now() - startTime);
      const stat: FederatedHistoryServerStat = {
        serverId: target.id,
        serverName: target.name,
        ok: true,
        count: mergedBySeries.length,
        durationMs,
      };
      options?.onServerResult?.({ stat, items: mergedBySeries });
      return {
        ...stat,
        items: mergedBySeries,
      };
    } catch (err: any) {
      if (options?.signal?.aborted) {
        return null;
      }
      const durationMs = Math.round(performance.now() - startTime);
      console.warn(`[getFederatedPlaybackHistory] Server ${target.name} (${target.id}) error:`, err);
      const stat: FederatedHistoryServerStat = {
        serverId: target.id,
        serverName: target.name,
        ok: false,
        count: 0,
        durationMs,
        error: timedOut ? '请求超时' : err?.message || '连接失败或超时',
      };
      options?.onServerResult?.({ stat, items: [] });
      return {
        ...stat,
        items: [] as EmbyItem[],
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  });

  const settled = await Promise.allSettled(tasks);
  const stats: FederatedHistoryServerStat[] = [];
  const allItems: EmbyItem[] = [];

  for (const s of settled) {
    if (s.status === 'fulfilled' && s.value) {
      const { items, ...stat } = s.value;
      stats.push(stat);
      allItems.push(...items);
    }
  }

  allItems.sort(comparePlaybackRecency);

  return {
    items: allItems,
    stats,
  };
}

/**
 * 跨多个 Emby 服务器并发聚合「追剧与收藏」影视列表
 * - 仅包含 Series / Movie，严格过滤音频/音乐
 * - 有未看集数的追剧排在最前，同级按最近活跃/入库时间降序
 */
export async function getFederatedFavoriteVideoItems(
  targets: FederatedServerTarget[],
  limitPerServer = 60,
  options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    onServerResult?: (payload: { stat: FederatedHistoryServerStat; items: EmbyItem[] }) => void;
  }
): Promise<FederatedPlaybackHistoryResponse> {
  if (targets.length === 0 || options?.signal?.aborted) {
    return { items: [], stats: [] };
  }

  const timeoutMs = options?.timeoutMs ?? 10000;

  const tasks = targets.map(async (target) => {
    const startTime = performance.now();
    if (!target.url || !target.userId || !target.accessToken) {
      const stat: FederatedHistoryServerStat = {
        serverId: target.id,
        serverName: target.name,
        ok: false,
        count: 0,
        durationMs: 0,
        error: '未完成登录认证',
      };
      options?.onServerResult?.({ stat, items: [] });
      return { ...stat, items: [] as EmbyItem[] };
    }

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const rawItems = await Promise.race([
        getFavoriteVideoItems(target.url, target.userId, target.accessToken, limitPerServer, {
          throwOnError: true,
          signal: controller.signal,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error('请求超时'));
          }, timeoutMs);
        }),
      ]);

      if (options?.signal?.aborted) {
        return null;
      }
      if (timedOut) {
        throw new Error('请求超时');
      }

      const scopedItems = rawItems
        .map((it) => ({
          ...it,
          ServerId: target.id,
          ServerName: target.name,
          ServerUrl: target.url,
        }))
        .sort(compareFavoriteWatchlistItems);

      const durationMs = Math.round(performance.now() - startTime);
      const stat: FederatedHistoryServerStat = {
        serverId: target.id,
        serverName: target.name,
        ok: true,
        count: scopedItems.length,
        durationMs,
      };
      options?.onServerResult?.({ stat, items: scopedItems });
      return { ...stat, items: scopedItems };
    } catch (err: any) {
      if (options?.signal?.aborted) {
        return null;
      }
      const durationMs = Math.round(performance.now() - startTime);
      console.warn(
        `[getFederatedFavoriteVideoItems] Server ${target.name} (${target.id}) error:`,
        err
      );
      const stat: FederatedHistoryServerStat = {
        serverId: target.id,
        serverName: target.name,
        ok: false,
        count: 0,
        durationMs,
        error: timedOut ? '请求超时' : err?.message || '连接失败或超时',
      };
      options?.onServerResult?.({ stat, items: [] });
      return { ...stat, items: [] as EmbyItem[] };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  });

  const settled = await Promise.allSettled(tasks);
  const stats: FederatedHistoryServerStat[] = [];
  const allItems: EmbyItem[] = [];

  for (const s of settled) {
    if (s.status === 'fulfilled' && s.value) {
      const { items, ...stat } = s.value;
      stats.push(stat);
      allItems.push(...items);
    }
  }

  allItems.sort(compareFavoriteWatchlistItems);

  return {
    items: allItems,
    stats,
  };
}
