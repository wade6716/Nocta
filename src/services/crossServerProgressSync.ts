// src/services/crossServerProgressSync.ts
// 跨 Emby 服务器播放进度同步编排器：管理三级匹配、整季缓存预热、低频防抖推送队列、离线补传与双向拉取检查

import {
  EmbyItem,
  findItemsByProviderIds,
  getItemDetail,
  getItemUserDataLite,
  getSeriesEpisodesForSync,
  isVideoMedia,
  markItemPlayed,
  reportPlaybackStopped,
  searchSyncCandidatesByTitle,
  ticksToSeconds,
  updateItemUserData,
} from '../api/embyClient';
import { SavedServer, useAuthStore } from '../stores/useAuthStore';
import {
  CrossServerMatchMethod,
  PendingCrossServerSyncTask,
  usePlaybackSyncStore,
} from '../stores/usePlaybackSyncStore';
import { getEmbyServerSemanticKey } from './configMerge';
import { isOsdOverlayWindow } from './configSyncMeta';
import {
  CrossServerSyncMode,
  PlaybackProgressSnapshot,
  PlaybackSyncSettings,
  PullResolutionResult,
  SourceMediaIdentity,
  buildAnyProviderIdQuery,
  buildSourceMediaIdentity,
  computeTargetWritePayload,
  hasAnyProviderId,
  isPlaybackCompleted,
  matchEpisodeInList,
  parseEmbyDateMs,
  rankSeriesOrMovieCandidates,
  resolveLatestPlaybackState,
} from './crossServerProgressMatcher';

export type CrossServerPushReason =
  | 'stop'
  | 'completed'
  | 'pause'
  | 'seek'
  | 'heartbeat'
  | 'manual';

export interface CrossServerPushInput {
  sourceServer: SavedServer;
  item: EmbyItem;
  parentSeries?: EmbyItem | null;
  positionSeconds: number;
  durationSeconds?: number;
  completed?: boolean;
  reason: CrossServerPushReason;
  forceOverwritePlayed?: boolean;
}

export interface CrossServerPullCheckResult {
  resolution: PullResolutionResult;
  checkedServerCount: number;
  matchedServerCount: number;
}

interface InternalPushJob {
  sourceServer: SavedServer;
  sourceServerKey: string;
  targetServer: SavedServer;
  targetServerKey: string;
  sourceIdentity: SourceMediaIdentity;
  positionSeconds: number;
  durationSeconds?: number;
  completed: boolean;
  timestampMs: number;
  forceOverwritePlayed?: boolean;
  pendingTaskId?: string;
}

const SERIES_CACHE_TTL_MS = 30 * 60 * 1000;
const DEBOUNCE_MS = 4000;
const PUSH_TIMEOUT_MS = 8000;
const PULL_TIMEOUT_MS = 2200;

const sourceSeriesCache = new Map<string, { item: EmbyItem; fetchedAt: number }>();
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const targetSerialChains = new Map<string, Promise<void>>();
const coalescedJobs = new Map<string, InternalPushJob>();

export function getServerSyncKey(server: Pick<SavedServer, 'url' | 'primaryUrl' | 'username'>): string {
  return getEmbyServerSemanticKey(server);
}

export function getEffectiveServerSyncMode(
  server: Pick<SavedServer, 'url' | 'primaryUrl' | 'username'>,
  settings: PlaybackSyncSettings
): CrossServerSyncMode {
  const key = getServerSyncKey(server);
  return settings.serverModes[key] ?? 'both';
}

function formatEpisodeTag(identity: SourceMediaIdentity): string | undefined {
  if (identity.mediaKind !== 'Episode') return undefined;
  const s = identity.seasonNumber ?? 1;
  const e = identity.episodeNumber;
  if (e === undefined) return undefined;
  return `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`;
}

function getDisplayMediaTitle(identity: SourceMediaIdentity): string {
  if (identity.mediaKind === 'Episode') {
    return identity.seriesName || identity.name || '未命名剧集';
  }
  return identity.name || '未命名影片';
}

function buildItemCacheKey(
  sourceServerKey: string,
  sourceItemId: string,
  targetServerKey: string
): string {
  return `item::${sourceServerKey}::${sourceItemId}::${targetServerKey}`;
}

function buildSeriesCacheKey(
  sourceServerKey: string,
  sourceSeriesId: string,
  targetServerKey: string
): string {
  return `series::${sourceServerKey}::${sourceSeriesId}::${targetServerKey}`;
}

function buildSeasonEpCacheKey(
  sourceServerKey: string,
  sourceSeriesId: string,
  seasonNumber: number,
  episodeNumber: number,
  targetServerKey: string
): string {
  return `ep::${sourceServerKey}::${sourceSeriesId}::S${seasonNumber}E${episodeNumber}::${targetServerKey}`;
}

function isServerReady(server: SavedServer): boolean {
  return Boolean(server.url?.trim() && server.userId?.trim() && server.accessToken?.trim());
}

function isSameServer(a: SavedServer, b: SavedServer): boolean {
  if (a.id === b.id) return true;
  return getServerSyncKey(a) === getServerSyncKey(b);
}

async function resolveParentSeriesForSource(
  sourceServer: SavedServer,
  item: EmbyItem,
  providedSeries?: EmbyItem | null
): Promise<EmbyItem | null> {
  if (item.Type !== 'Episode') return null;
  const seriesId = item.SeriesId ? String(item.SeriesId) : providedSeries?.Id ? String(providedSeries.Id) : '';
  if (!seriesId) return providedSeries || null;

  const sourceKey = getServerSyncKey(sourceServer);
  const cacheKey = `${sourceKey}::${seriesId}`;

  if (providedSeries && (providedSeries.ProviderIds || providedSeries.OriginalTitle)) {
    sourceSeriesCache.set(cacheKey, { item: providedSeries, fetchedAt: Date.now() });
    return providedSeries;
  }

  const cached = sourceSeriesCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < SERIES_CACHE_TTL_MS) {
    return cached.item;
  }

  try {
    const detail = await getItemDetail(
      sourceServer.url,
      sourceServer.userId,
      seriesId,
      sourceServer.accessToken,
      { timeoutMs: PUSH_TIMEOUT_MS }
    );
    if (sourceSeriesCache.size > 200) {
      const oldestKey = sourceSeriesCache.keys().next().value;
      if (oldestKey) sourceSeriesCache.delete(oldestKey);
    }
    sourceSeriesCache.set(cacheKey, { item: detail, fetchedAt: Date.now() });
    return detail;
  } catch {
    return providedSeries || null;
  }
}

export async function resolveSourceMediaIdentity(
  sourceServer: SavedServer,
  item: EmbyItem,
  parentSeries?: EmbyItem | null
): Promise<SourceMediaIdentity | null> {
  if (!isVideoMedia(item)) return null;
  if (item.Type !== 'Episode' && item.Type !== 'Movie') return null;

  const resolvedSeries =
    item.Type === 'Episode'
      ? await resolveParentSeriesForSource(sourceServer, item, parentSeries)
      : null;

  return buildSourceMediaIdentity(item, resolvedSeries);
}

interface TargetMatchOutcome {
  items: EmbyItem[];
  matchedBy: CrossServerMatchMethod;
  fromCache: boolean;
}

/**
 * 三级渐进匹配引擎：
 * 0. 本地映射缓存（item 映射或整季预热的 SxxExx 映射）
 * 1. ProviderIds 精确查询（单集 ProviderId -> 父剧集 ProviderId + SxxExx）
 * 2. 跨库穿透标题 + 年份 + SxxExx 兜底
 */
async function findMatchingItemsOnTargetServer(
  sourceServerKey: string,
  sourceIdentity: SourceMediaIdentity,
  targetServer: SavedServer,
  options?: { timeoutMs?: number; skipCache?: boolean; penetrateViews?: boolean }
): Promise<TargetMatchOutcome | null> {
  const store = usePlaybackSyncStore.getState();
  const targetServerKey = getServerSyncKey(targetServer);
  const timeoutMs = options?.timeoutMs ?? PUSH_TIMEOUT_MS;
  const penetrateViews = options?.penetrateViews ?? true;

  const itemCacheKey = buildItemCacheKey(sourceServerKey, sourceIdentity.itemId, targetServerKey);
  const seasonEpCacheKey =
    sourceIdentity.mediaKind === 'Episode' &&
    sourceIdentity.seriesId &&
    sourceIdentity.episodeNumber !== undefined
      ? buildSeasonEpCacheKey(
          sourceServerKey,
          sourceIdentity.seriesId,
          sourceIdentity.seasonNumber ?? 1,
          sourceIdentity.episodeNumber,
          targetServerKey
        )
      : null;

  // Step 0: 本地映射缓存命中校验
  if (!options?.skipCache) {
    const cached =
      store.getMapping(itemCacheKey) || (seasonEpCacheKey ? store.getMapping(seasonEpCacheKey) : null);
    if (cached && cached.targetItemIds.length > 0) {
      const checks = await Promise.all(
        cached.targetItemIds.map((id) =>
          getItemUserDataLite(targetServer.url, targetServer.userId, id, targetServer.accessToken, {
            timeoutMs,
          })
        )
      );
      const validItems = checks
        .map((c) => c.item)
        .filter((it): it is EmbyItem => Boolean(it));

      if (validItems.length > 0) {
        if (!store.getMapping(itemCacheKey)) {
          store.setMapping(itemCacheKey, {
            targetItemIds: validItems.map((it) => it.Id),
            matchedBy: cached.matchedBy,
          });
        }
        return { items: validItems, matchedBy: 'cache', fromCache: true };
      }

      const authFailed = checks.find((c) => c.status === 401 || c.status === 403);
      if (authFailed) {
        throw new Error(`目标服务器鉴权失败 (HTTP ${authFailed.status})`);
      }
      const transientFailed = checks.find((c) => c.status === 429 || c.status >= 500 || c.status === 0);
      if (transientFailed) {
        throw new Error(`目标服务器暂时不可用 (HTTP ${transientFailed.status})`);
      }
      // 仅当确认条目 404 不存在时才清理缓存并重走三级匹配自愈
      if (checks.every((c) => c.status === 404)) {
        store.deleteMapping(itemCacheKey);
        if (seasonEpCacheKey) store.deleteMapping(seasonEpCacheKey);
      }
    }
  }

  // Movie 匹配路径
  if (sourceIdentity.mediaKind === 'Movie') {
    if (hasAnyProviderId(sourceIdentity.itemProviderIds)) {
      const query = buildAnyProviderIdQuery(sourceIdentity.itemProviderIds);
      const candidates = await findItemsByProviderIds(
        targetServer.url,
        targetServer.userId,
        targetServer.accessToken,
        {
          anyProviderIdEquals: query,
          includeItemTypes: 'Movie',
          limit: 10,
          penetrateViews,
          timeoutMs,
        }
      );
      const ranked = rankSeriesOrMovieCandidates(
        {
          name: sourceIdentity.name,
          originalTitle: sourceIdentity.originalTitle,
          productionYear: sourceIdentity.productionYear,
          providerIds: sourceIdentity.itemProviderIds,
        },
        candidates,
        3
      );
      if (ranked.length > 0) {
        const items = ranked.map((r) => r.item);
        store.setMapping(itemCacheKey, {
          targetItemIds: items.map((i) => i.Id),
          matchedBy: 'provider_id',
        });
        return { items, matchedBy: 'provider_id', fromCache: false };
      }
    }

    // Tier 2: 电影标题 + 年份兜底
    const keywords = Array.from(
      new Set([sourceIdentity.name, sourceIdentity.originalTitle].filter((v): v is string => Boolean(v?.trim())))
    );
    for (const kw of keywords) {
      const candidates = await searchSyncCandidatesByTitle(
        targetServer.url,
        targetServer.userId,
        targetServer.accessToken,
        { keyword: kw, includeItemTypes: 'Movie', limit: 15, timeoutMs }
      );
      const ranked = rankSeriesOrMovieCandidates(
        {
          name: sourceIdentity.name,
          originalTitle: sourceIdentity.originalTitle,
          productionYear: sourceIdentity.productionYear,
          providerIds: sourceIdentity.itemProviderIds,
        },
        candidates,
        3
      );
      if (ranked.length > 0) {
        const items = ranked.map((r) => r.item);
        store.setMapping(itemCacheKey, {
          targetItemIds: items.map((i) => i.Id),
          matchedBy: 'title_year',
        });
        return { items, matchedBy: 'title_year', fromCache: false };
      }
    }

    return null;
  }

  // Episode 匹配路径
  // Tier 1a: 直接按单集 ProviderId 查目标 Episode
  if (hasAnyProviderId(sourceIdentity.itemProviderIds)) {
    const epQuery = buildAnyProviderIdQuery(sourceIdentity.itemProviderIds);
    const directCandidates = await findItemsByProviderIds(
      targetServer.url,
      targetServer.userId,
      targetServer.accessToken,
      {
        anyProviderIdEquals: epQuery,
        includeItemTypes: 'Episode',
        limit: 10,
        penetrateViews,
        timeoutMs,
      }
    );
    const directMatched = matchEpisodeInList(sourceIdentity, directCandidates, 3);
    if (directMatched.length > 0) {
      const items = directMatched.map((m) => m.item);
      store.setMapping(itemCacheKey, {
        targetItemIds: items.map((i) => i.Id),
        matchedBy: 'provider_id',
      });
      if (seasonEpCacheKey) {
        store.setMapping(seasonEpCacheKey, {
          targetItemIds: items.map((i) => i.Id),
          matchedBy: 'provider_id',
        });
      }
      return { items, matchedBy: 'provider_id', fromCache: false };
    }
  }

  // Tier 1b / Tier 2: 先定位目标服的父级 Series（缓存 -> ProviderIds -> 标题+年份），再按季拉分集对齐并整季预热
  let targetSeriesIds: string[] = [];
  let seriesMatchedBy: CrossServerMatchMethod = 'series_provider_id';

  const seriesCacheKey = sourceIdentity.seriesId
    ? buildSeriesCacheKey(sourceServerKey, sourceIdentity.seriesId, targetServerKey)
    : null;

  if (!options?.skipCache && seriesCacheKey) {
    const cachedSeries = store.getMapping(seriesCacheKey);
    if (cachedSeries && cachedSeries.targetItemIds.length > 0) {
      targetSeriesIds = cachedSeries.targetItemIds;
      seriesMatchedBy = cachedSeries.matchedBy;
    }
  }

  if (targetSeriesIds.length === 0 && hasAnyProviderId(sourceIdentity.seriesProviderIds)) {
    const seriesQuery = buildAnyProviderIdQuery(sourceIdentity.seriesProviderIds);
    const seriesCandidates = await findItemsByProviderIds(
      targetServer.url,
      targetServer.userId,
      targetServer.accessToken,
      {
        anyProviderIdEquals: seriesQuery,
        includeItemTypes: 'Series',
        limit: 10,
        penetrateViews,
        timeoutMs,
      }
    );
    const rankedSeries = rankSeriesOrMovieCandidates(
      {
        name: sourceIdentity.seriesName,
        originalTitle: sourceIdentity.seriesOriginalTitle,
        productionYear: sourceIdentity.seriesProductionYear,
        providerIds: sourceIdentity.seriesProviderIds,
      },
      seriesCandidates,
      3
    );
    if (rankedSeries.length > 0) {
      targetSeriesIds = rankedSeries.map((r) => r.item.Id);
      seriesMatchedBy = 'series_provider_id';
      if (seriesCacheKey) {
        store.setMapping(seriesCacheKey, {
          targetItemIds: targetSeriesIds,
          matchedBy: seriesMatchedBy,
        });
      }
    }
  }

  if (targetSeriesIds.length === 0) {
    const seriesKeywords = Array.from(
      new Set(
        [sourceIdentity.seriesName, sourceIdentity.seriesOriginalTitle].filter((v): v is string =>
          Boolean(v?.trim())
        )
      )
    );
    for (const kw of seriesKeywords) {
      const seriesCandidates = await searchSyncCandidatesByTitle(
        targetServer.url,
        targetServer.userId,
        targetServer.accessToken,
        { keyword: kw, includeItemTypes: 'Series', limit: 15, timeoutMs }
      );
      const rankedSeries = rankSeriesOrMovieCandidates(
        {
          name: sourceIdentity.seriesName,
          originalTitle: sourceIdentity.seriesOriginalTitle,
          productionYear: sourceIdentity.seriesProductionYear,
          providerIds: sourceIdentity.seriesProviderIds,
        },
        seriesCandidates,
        3
      );
      if (rankedSeries.length > 0) {
        targetSeriesIds = rankedSeries.map((r) => r.item.Id);
        seriesMatchedBy = rankedSeries[0].matchedBy === 'provider_id' ? 'series_provider_id' : 'title_year';
        if (seriesCacheKey) {
          store.setMapping(seriesCacheKey, {
            targetItemIds: targetSeriesIds,
            matchedBy: seriesMatchedBy,
          });
        }
        break;
      }
    }
  }

  if (targetSeriesIds.length === 0) {
    return null;
  }

  // 拉取目标服同季分集并批量预热整季映射缓存
  const episodeBatches = await Promise.allSettled(
    targetSeriesIds.map((sid) =>
      getSeriesEpisodesForSync(targetServer.url, targetServer.userId, sid, targetServer.accessToken, {
        seasonNumber: sourceIdentity.seasonNumber,
        timeoutMs,
      })
    )
  );

  const allTargetEpisodes: EmbyItem[] = [];
  const seenEpId = new Set<string>();
  let anyBatchRejected = false;
  let firstBatchError: unknown = null;
  for (const batch of episodeBatches) {
    if (batch.status === 'fulfilled') {
      for (const ep of batch.value) {
        if (!seenEpId.has(ep.Id)) {
          seenEpId.add(ep.Id);
          allTargetEpisodes.push(ep);
        }
      }
    } else {
      anyBatchRejected = true;
      if (!firstBatchError) firstBatchError = batch.reason;
    }
  }

  if (allTargetEpisodes.length === 0 && anyBatchRejected && firstBatchError) {
    throw firstBatchError;
  }

  // 仅当全部请求均正常返回空列表（说明缓存的 SeriesId 可能已失效）时，才清缓存重试一次
  if (
    allTargetEpisodes.length === 0 &&
    !anyBatchRejected &&
    !options?.skipCache &&
    seriesCacheKey &&
    store.getMapping(seriesCacheKey)
  ) {
    store.deleteMapping(seriesCacheKey);
    return findMatchingItemsOnTargetServer(sourceServerKey, sourceIdentity, targetServer, {
      ...options,
      skipCache: true,
    });
  }

  // 整季预热映射缓存：同一部剧切下一集时零搜索开销直接命中
  if (sourceIdentity.seriesId && allTargetEpisodes.length > 0) {
    const groupedBySeasonEp = new Map<string, string[]>();
    for (const ep of allTargetEpisodes) {
      if (typeof ep.IndexNumber !== 'number' || !Number.isFinite(ep.IndexNumber)) continue;
      const sNum =
        typeof ep.ParentIndexNumber === 'number' && Number.isFinite(ep.ParentIndexNumber)
          ? ep.ParentIndexNumber
          : 1;
      const key = buildSeasonEpCacheKey(
        sourceServerKey,
        sourceIdentity.seriesId,
        sNum,
        ep.IndexNumber,
        targetServerKey
      );
      const list = groupedBySeasonEp.get(key) || [];
      if (list.length < 3 && !list.includes(ep.Id)) {
        list.push(ep.Id);
        groupedBySeasonEp.set(key, list);
      }
    }
    const batchEntries: Array<{
      key: string;
      targetItemIds: string[];
      matchedBy: CrossServerMatchMethod;
    }> = [];
    for (const [key, ids] of groupedBySeasonEp.entries()) {
      batchEntries.push({ key, targetItemIds: ids, matchedBy: seriesMatchedBy });
    }
    store.setMappingsBatch(batchEntries);
  }

  const matched = matchEpisodeInList(sourceIdentity, allTargetEpisodes, 3);
  if (matched.length === 0) return null;

  const matchedItems = matched.map((m) => m.item);
  store.setMapping(itemCacheKey, {
    targetItemIds: matchedItems.map((i) => i.Id),
    matchedBy: seriesMatchedBy,
  });

  return { items: matchedItems, matchedBy: seriesMatchedBy, fromCache: false };
}

async function writeProgressToSingleTargetItem(
  targetServer: SavedServer,
  targetServerKey: string,
  targetItem: EmbyItem,
  job: InternalPushJob,
  allowLegacyStoppedFallback: boolean
): Promise<{ status: 'success' | 'skipped' | 'failed'; detail?: string; retryable?: boolean }> {
  const store = usePlaybackSyncStore.getState();

  const decision = computeTargetWritePayload({
    sourcePositionSeconds: job.positionSeconds,
    sourceDurationSeconds: job.durationSeconds,
    sourceCompleted: job.completed,
    sourceTimestampMs: job.timestampMs,
    targetRuntimeTicks: targetItem.RunTimeTicks,
    targetExistingUserData: targetItem.UserData,
    forceOverwritePlayed: job.forceOverwritePlayed,
  });

  if (!decision.shouldWrite || !decision.payload) {
    const reasonTextMap: Record<NonNullable<typeof decision.skipReason>, string> = {
      position_too_small: '源进度不足 5 秒，已保护目标服进度',
      duration_mismatch: '源与目标片长差异过大，已安全跳过',
      already_played: '目标服已标记完播，无需重复写入',
      delta_too_small: '目标服进度已基本一致（差值 < 10 秒）',
      target_recently_played: '目标服近期刚完播，拒绝回退未看状态',
      target_newer: '目标服存在更新时间戳的进度，已跳过旧任务',
    };
    return {
      status: 'skipped',
      detail: decision.skipReason ? reasonTextMap[decision.skipReason] : '无需更新',
    };
  }

  const capability = store.serverCapabilities[targetServerKey];
  const canTryUserDataApi = capability ? capability.userDataApiSupported : true;

  if (canTryUserDataApi) {
    const res = await updateItemUserData(
      targetServer.url,
      targetServer.userId,
      targetItem.Id,
      targetServer.accessToken,
      decision.payload,
      { timeoutMs: PUSH_TIMEOUT_MS }
    );

    if (res.ok) {
      if (!capability || !capability.userDataApiSupported) {
        store.setServerCapability(targetServerKey, true);
      }
      return { status: 'success' };
    }

    if (res.status === 401 || res.status === 403) {
      return { status: 'failed', detail: `目标服令牌失效 (${res.error})`, retryable: false };
    }

    // 405/501 直接确认不支持；404 时二次确认条目是否存在，避免把「条目已删」误判为「服务器不支持接口」
    let markUnsupported = Boolean(res.unsupported);
    if (!markUnsupported && res.status === 404) {
      const check = await getItemUserDataLite(
        targetServer.url,
        targetServer.userId,
        targetItem.Id,
        targetServer.accessToken,
        { timeoutMs: PUSH_TIMEOUT_MS }
      );
      if (check.item) {
        markUnsupported = true;
      } else {
        return { status: 'failed', detail: '目标条目已不存在 (HTTP 404)', retryable: false };
      }
    }

    if (!markUnsupported) {
      return { status: 'failed', detail: `写入失败 (${res.error || '网络异常'})`, retryable: true };
    }

    store.setServerCapability(targetServerKey, false);
  }

  // 降级路径：目标服不支持 POST .../UserData
  if (decision.completed) {
    const playedRes = await markItemPlayed(
      targetServer.url,
      targetServer.userId,
      targetItem.Id,
      targetServer.accessToken,
      { timeoutMs: PUSH_TIMEOUT_MS }
    );
    if (playedRes.ok) {
      return { status: 'success', detail: '已通过 PlayedItems 兼容接口标记完播' };
    }
    return {
      status: 'failed',
      detail: `完播兼容写入失败 (${playedRes.error || '未知错误'})`,
      retryable: playedRes.status >= 500 || playedRes.status === 0,
    };
  }

  if (allowLegacyStoppedFallback) {
    try {
      const fullDetail = await getItemDetail(
        targetServer.url,
        targetServer.userId,
        targetItem.Id,
        targetServer.accessToken,
        { timeoutMs: PUSH_TIMEOUT_MS }
      );
      const msId = fullDetail.MediaSources?.[0]?.Id;
      if (msId) {
        const stopRes = await reportPlaybackStopped(
          targetServer.url,
          {
            itemId: targetItem.Id,
            mediaSourceId: msId,
            playSessionId: `nocta-sync-${Date.now()}`,
            seconds: decision.effectiveSeconds ?? job.positionSeconds,
          },
          targetServer.accessToken
        );
        if (stopRes.ok) {
          return { status: 'success', detail: '已通过旧版 Stopped 兼容接口写入进度' };
        }
      }
    } catch (err) {
      return {
        status: 'failed',
        detail: `旧版兼容写入失败: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      };
    }
  }

  return {
    status: 'skipped',
    detail: '目标服不支持 UserData 写入（可在设置中开启旧版兼容降级）',
  };
}

async function executePushJob(job: InternalPushJob): Promise<void> {
  const store = usePlaybackSyncStore.getState();
  const settings = store.settings;
  const mediaTitle = getDisplayMediaTitle(job.sourceIdentity);
  const episodeTag = formatEpisodeTag(job.sourceIdentity);

  try {
    const matchOutcome = await findMatchingItemsOnTargetServer(
      job.sourceServerKey,
      job.sourceIdentity,
      job.targetServer,
      { timeoutMs: PUSH_TIMEOUT_MS }
    );

    if (!matchOutcome || matchOutcome.items.length === 0) {
      if (job.pendingTaskId) {
        store.removePendingTask(job.pendingTaskId);
      }
      store.appendLog({
        direction: 'push',
        mediaTitle,
        episodeTag,
        sourceServerName: job.sourceServer.name,
        targetServerName: job.targetServer.name,
        positionSeconds: job.positionSeconds,
        completed: job.completed,
        status: 'skipped',
        detail: '目标服务器未找到匹配同集',
      });
      return;
    }

    let successCount = 0;
    let skippedCount = 0;
    let lastDetail: string | undefined;
    let shouldRetry = false;

    for (const targetItem of matchOutcome.items) {
      const outcome = await writeProgressToSingleTargetItem(
        job.targetServer,
        job.targetServerKey,
        targetItem,
        job,
        settings.allowLegacyStoppedFallback
      );
      if (outcome.status === 'success') {
        successCount += 1;
        if (outcome.detail) lastDetail = outcome.detail;
      } else if (outcome.status === 'skipped') {
        skippedCount += 1;
        if (!lastDetail && outcome.detail) lastDetail = outcome.detail;
      } else {
        lastDetail = outcome.detail;
        if (outcome.retryable) shouldRetry = true;
      }
    }

    if (successCount > 0) {
      if (job.pendingTaskId) {
        store.removePendingTask(job.pendingTaskId);
      }
      store.removePendingTasksForPair(
        job.sourceServerKey,
        job.targetServerKey,
        job.sourceIdentity.itemId,
        job.timestampMs
      );
      store.appendLog({
        direction: 'push',
        mediaTitle,
        episodeTag,
        sourceServerName: job.sourceServer.name,
        targetServerName: job.targetServer.name,
        positionSeconds: job.positionSeconds,
        completed: job.completed,
        matchedBy: matchOutcome.matchedBy,
        status: 'success',
        detail:
          matchOutcome.items.length > 1
            ? `已同步 ${successCount}/${matchOutcome.items.length} 个同库副本${lastDetail ? ` · ${lastDetail}` : ''}`
            : lastDetail,
      });
    } else if (skippedCount === matchOutcome.items.length) {
      if (job.pendingTaskId) {
        store.removePendingTask(job.pendingTaskId);
      }
      store.removePendingTasksForPair(
        job.sourceServerKey,
        job.targetServerKey,
        job.sourceIdentity.itemId,
        job.timestampMs
      );
      store.appendLog({
        direction: 'push',
        mediaTitle,
        episodeTag,
        sourceServerName: job.sourceServer.name,
        targetServerName: job.targetServer.name,
        positionSeconds: job.positionSeconds,
        completed: job.completed,
        matchedBy: matchOutcome.matchedBy,
        status: 'skipped',
        detail: lastDetail,
      });
    } else if (shouldRetry) {
      enqueuePendingRetryTask(job, lastDetail || '网络错误');
      store.appendLog({
        direction: 'push',
        mediaTitle,
        episodeTag,
        sourceServerName: job.sourceServer.name,
        targetServerName: job.targetServer.name,
        positionSeconds: job.positionSeconds,
        completed: job.completed,
        matchedBy: matchOutcome.matchedBy,
        status: 'queued',
        detail: `已加入待补传队列（${lastDetail || '目标服暂不可达'}）`,
      });
    } else {
      if (job.pendingTaskId) {
        store.removePendingTask(job.pendingTaskId);
      }
      store.appendLog({
        direction: 'push',
        mediaTitle,
        episodeTag,
        sourceServerName: job.sourceServer.name,
        targetServerName: job.targetServer.name,
        positionSeconds: job.positionSeconds,
        completed: job.completed,
        matchedBy: matchOutcome.matchedBy,
        status: 'failed',
        detail: lastDetail || '同步写入失败',
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isAuthError = /HTTP 401|HTTP 403|鉴权失败/i.test(msg);
    if (!isAuthError) {
      enqueuePendingRetryTask(job, msg);
    } else if (job.pendingTaskId) {
      store.removePendingTask(job.pendingTaskId);
    }
    store.appendLog({
      direction: 'push',
      mediaTitle,
      episodeTag,
      sourceServerName: job.sourceServer.name,
      targetServerName: job.targetServer.name,
      positionSeconds: job.positionSeconds,
      completed: job.completed,
      status: isAuthError ? 'failed' : 'queued',
      detail: isAuthError ? msg : `目标服暂不可达，已加入待补传队列（${msg}）`,
    });
  }
}

function enqueuePendingRetryTask(job: InternalPushJob, errorMsg: string): void {
  const store = usePlaybackSyncStore.getState();
  const prev = job.pendingTaskId
    ? store.pendingTasks.find((t) => t.id === job.pendingTaskId)
    : undefined;
  const task: PendingCrossServerSyncTask = {
    id: job.pendingTaskId || `pending_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    sourceServerKey: job.sourceServerKey,
    sourceServerName: job.sourceServer.name,
    targetServerKey: job.targetServerKey,
    targetServerName: job.targetServer.name,
    sourceIdentity: job.sourceIdentity,
    positionSeconds: job.positionSeconds,
    durationSeconds: job.durationSeconds,
    completed: job.completed,
    timestampMs: job.timestampMs,
    attempts: (prev?.attempts || 0) + 1,
    lastError: errorMsg,
  };
  store.upsertPendingTask(task);
}

function enqueueTargetSerialJob(job: InternalPushJob): Promise<void> {
  const pairKey = `${job.targetServerKey}::${job.sourceServerKey}::${job.sourceIdentity.itemId}`;
  const existing = coalescedJobs.get(pairKey);
  if (existing) {
    // 防止乱序到达的较旧快照或旧未完播快照覆盖队列中已有的较新/完播快照
    const isOlder = job.timestampMs < existing.timestampMs;
    const wouldDowngradeCompleted =
      existing.completed && !job.completed && job.timestampMs <= existing.timestampMs + 5_000;
    if (!isOlder && !wouldDowngradeCompleted) {
      coalescedJobs.set(pairKey, job);
    }
    return targetSerialChains.get(job.targetServerKey) || Promise.resolve();
  }

  coalescedJobs.set(pairKey, job);

  const prevChain = targetSerialChains.get(job.targetServerKey) || Promise.resolve();
  const nextChain = prevChain
    .catch(() => {})
    .then(async () => {
      const latest = coalescedJobs.get(pairKey);
      coalescedJobs.delete(pairKey);
      if (!latest) return;
      await executePushJob(latest);
    });

  targetSerialChains.set(job.targetServerKey, nextChain);
  return nextChain;
}

/**
 * 调度跨服进度推送（全异步、零阻塞、自动防抖与目标服限流队列）
 */
export function scheduleCrossServerProgressPush(input: CrossServerPushInput): void {
  if (isOsdOverlayWindow()) return;

  const syncStore = usePlaybackSyncStore.getState();
  const settings = syncStore.settings;
  if (!settings.enabled && input.reason !== 'manual') return;

  if (!isVideoMedia(input.item)) return;
  if (input.item.Type === 'Episode' && !settings.syncEpisodes && input.reason !== 'manual') return;
  if (input.item.Type === 'Movie' && !settings.syncMovies && input.reason !== 'manual') return;
  if (input.item.Type !== 'Episode' && input.item.Type !== 'Movie') return;

  if (input.reason === 'stop' && !settings.syncOnStop) return;
  if (input.reason === 'pause' && !settings.syncOnPause) return;
  if (input.reason === 'seek' && !settings.syncOnSeek) return;
  if (input.reason === 'heartbeat' && settings.heartbeatIntervalSec <= 0) return;

  if (!isServerReady(input.sourceServer)) return;
  if (
    input.reason !== 'manual' &&
    getEffectiveServerSyncMode(input.sourceServer, settings) === 'off'
  ) {
    return;
  }

  const allServers = useAuthStore.getState().servers;
  const targetServers = allServers.filter(
    (s) =>
      isServerReady(s) &&
      !isSameServer(s, input.sourceServer) &&
      getEffectiveServerSyncMode(s, settings) === 'both'
  );
  if (targetServers.length === 0) return;

  const sourceServerKey = getServerSyncKey(input.sourceServer);
  const debounceKey = `${sourceServerKey}::${input.item.Id}`;

  const dispatchNow = () => {
    debounceTimers.delete(debounceKey);
    const durationSec =
      input.durationSeconds && input.durationSeconds > 0
        ? input.durationSeconds
        : input.item.RunTimeTicks
        ? ticksToSeconds(input.item.RunTimeTicks)
        : undefined;
    const completed = isPlaybackCompleted(input.positionSeconds, durationSec, input.completed);
    const timestampMs = Date.now();

    void resolveSourceMediaIdentity(input.sourceServer, input.item, input.parentSeries)
      .then((identity) => {
        if (!identity) return;
        for (const targetServer of targetServers) {
          enqueueTargetSerialJob({
            sourceServer: input.sourceServer,
            sourceServerKey,
            targetServer,
            targetServerKey: getServerSyncKey(targetServer),
            sourceIdentity: identity,
            positionSeconds: input.positionSeconds,
            durationSeconds: durationSec,
            completed,
            timestampMs,
            forceOverwritePlayed: input.forceOverwritePlayed,
          });
        }
      })
      .catch((err) => {
        console.warn('[crossServerProgressSync] 解析源条目身份失败:', err);
      });
  };

  if (input.reason === 'pause' || input.reason === 'seek') {
    const existingTimer = debounceTimers.get(debounceKey);
    if (existingTimer) clearTimeout(existingTimer);
    debounceTimers.set(debounceKey, setTimeout(dispatchNow, DEBOUNCE_MS));
    return;
  }

  // stop / completed / heartbeat / manual 立即取消未执行的防抖任务并直接派发
  const existingTimer = debounceTimers.get(debounceKey);
  if (existingTimer) {
    clearTimeout(existingTimer);
    debounceTimers.delete(debounceKey);
  }
  dispatchNow();
}

/**
 * 双向 Pull：检查其他已启用服务器是否存在更新的同集播放进度（受快速超时保护，绝不阻塞主流程）
 */
export async function pullLatestProgressFromOtherServers(
  currentServer: SavedServer,
  item: EmbyItem,
  options?: {
    parentSeries?: EmbyItem | null;
    timeoutMs?: number;
    ignoreSettingOff?: boolean;
  }
): Promise<CrossServerPullCheckResult | null> {
  if (isOsdOverlayWindow()) return null;

  const settings = usePlaybackSyncStore.getState().settings;
  if (!options?.ignoreSettingOff) {
    if (!settings.enabled || settings.pullMode === 'off') return null;
  }

  if (!isVideoMedia(item)) return null;
  if (item.Type === 'Episode' && !settings.syncEpisodes) return null;
  if (item.Type === 'Movie' && !settings.syncMovies) return null;
  if (item.Type !== 'Episode' && item.Type !== 'Movie') return null;
  if (!isServerReady(currentServer)) return null;
  if (getEffectiveServerSyncMode(currentServer, settings) === 'off') return null;

  const allServers = useAuthStore.getState().servers;
  const remoteServers = allServers.filter((s) => {
    if (!isServerReady(s) || isSameServer(s, currentServer)) return false;
    const mode = getEffectiveServerSyncMode(s, settings);
    return mode === 'both' || mode === 'source_only';
  });
  if (remoteServers.length === 0) return null;

  const sourceServerKey = getServerSyncKey(currentServer);
  const sourceIdentity = await resolveSourceMediaIdentity(currentServer, item, options?.parentSeries);
  if (!sourceIdentity) return null;

  const localState: PlaybackProgressSnapshot = {
    serverKey: sourceServerKey,
    serverId: currentServer.id,
    serverName: currentServer.name,
    itemId: String(item.Id),
    positionSeconds: ticksToSeconds(item.UserData?.PlaybackPositionTicks || 0),
    played: Boolean(item.UserData?.Played),
    durationSeconds: item.RunTimeTicks ? ticksToSeconds(item.RunTimeTicks) : undefined,
    lastPlayedAtMs: parseEmbyDateMs(item.UserData?.LastPlayedDate),
  };

  const timeoutMs = options?.timeoutMs ?? PULL_TIMEOUT_MS;
  const queryTasks = remoteServers.map(async (remoteServer) => {
    try {
      const outcome = await findMatchingItemsOnTargetServer(
        sourceServerKey,
        sourceIdentity,
        remoteServer,
        { timeoutMs, penetrateViews: true }
      );
      if (!outcome || outcome.items.length === 0) return [];
      const remoteKey = getServerSyncKey(remoteServer);
      return outcome.items.map<PlaybackProgressSnapshot>((matchedItem) => ({
        serverKey: remoteKey,
        serverId: remoteServer.id,
        serverName: remoteServer.name,
        itemId: matchedItem.Id,
        positionSeconds: ticksToSeconds(matchedItem.UserData?.PlaybackPositionTicks || 0),
        played: Boolean(matchedItem.UserData?.Played),
        durationSeconds: matchedItem.RunTimeTicks
          ? ticksToSeconds(matchedItem.RunTimeTicks)
          : undefined,
        lastPlayedAtMs: parseEmbyDateMs(matchedItem.UserData?.LastPlayedDate),
      }));
    } catch {
      return [];
    }
  });

  const settled = await Promise.all(queryTasks);
  const remoteSnapshots: PlaybackProgressSnapshot[] = [];
  let matchedServerCount = 0;
  for (const list of settled) {
    if (list.length > 0) {
      matchedServerCount += 1;
      remoteSnapshots.push(...list);
    }
  }

  const resolution = resolveLatestPlaybackState(localState, remoteSnapshots);
  return {
    resolution,
    checkedServerCount: remoteServers.length,
    matchedServerCount,
  };
}

/**
 * 将跨服拉取到的更新进度回写到当前服务器（用于「同步并续播」或「自动续播」时保持当前服一致）
 * 严格遵循单服写权限：当当前服务器为 source_only 或 off 时绝不写入该服务器
 */
export async function applyPulledProgressToCurrentServer(
  currentServer: SavedServer,
  currentItem: EmbyItem,
  winner: PlaybackProgressSnapshot
): Promise<{
  ok: boolean;
  writeSkippedByMode?: boolean;
  effectiveSeconds: number;
  completed: boolean;
}> {
  const targetDurationSec = currentItem.RunTimeTicks
    ? ticksToSeconds(currentItem.RunTimeTicks)
    : undefined;
  const completed = winner.played;
  const effectiveSeconds = completed
    ? 0
    : targetDurationSec && targetDurationSec > 30
    ? Math.min(winner.positionSeconds, Math.max(5, targetDurationSec - 15))
    : winner.positionSeconds;

  const store = usePlaybackSyncStore.getState();
  const currentKey = getServerSyncKey(currentServer);
  const mediaTitle = currentItem.SeriesName || currentItem.Name || '未命名';
  const episodeTag =
    currentItem.Type === 'Episode' && typeof currentItem.IndexNumber === 'number'
      ? `S${String(currentItem.ParentIndexNumber ?? 1).padStart(2, '0')}E${String(
          currentItem.IndexNumber
        ).padStart(2, '0')}`
      : undefined;

  if (isOsdOverlayWindow()) {
    return { ok: false, effectiveSeconds, completed };
  }

  // 严格遵守单服权限：仅「双向（both）」服务器允许被回写
  if (getEffectiveServerSyncMode(currentServer, store.settings) !== 'both') {
    return { ok: false, writeSkippedByMode: true, effectiveSeconds, completed };
  }

  const capability = store.serverCapabilities[currentKey];
  const canTryUserDataApi = capability ? capability.userDataApiSupported : true;

  try {
    if (canTryUserDataApi) {
      const res = await updateItemUserData(
        currentServer.url,
        currentServer.userId,
        currentItem.Id,
        currentServer.accessToken,
        {
          playbackPositionTicks: Math.round(effectiveSeconds * 10_000_000),
          played: completed,
          lastPlayedDate: new Date(winner.lastPlayedAtMs || Date.now()).toISOString(),
        },
        { timeoutMs: PUSH_TIMEOUT_MS }
      );
      if (res.ok) {
        if (!capability || !capability.userDataApiSupported) {
          store.setServerCapability(currentKey, true);
        }
        store.appendLog({
          direction: 'pull',
          mediaTitle,
          episodeTag,
          sourceServerName: winner.serverName,
          targetServerName: currentServer.name,
          positionSeconds: effectiveSeconds,
          completed,
          status: 'success',
          detail: '已从其他服同步最新进度至当前服务器',
        });
        return { ok: true, effectiveSeconds, completed };
      }

      if (res.unsupported) {
        store.setServerCapability(currentKey, false);
      } else if (res.status === 404) {
        const check = await getItemUserDataLite(
          currentServer.url,
          currentServer.userId,
          currentItem.Id,
          currentServer.accessToken,
          { timeoutMs: PUSH_TIMEOUT_MS }
        );
        if (check.item) {
          store.setServerCapability(currentKey, false);
        }
      }
    }

    if (completed) {
      const playedRes = await markItemPlayed(
        currentServer.url,
        currentServer.userId,
        currentItem.Id,
        currentServer.accessToken,
        { timeoutMs: PUSH_TIMEOUT_MS }
      );
      if (playedRes.ok) {
        store.appendLog({
          direction: 'pull',
          mediaTitle,
          episodeTag,
          sourceServerName: winner.serverName,
          targetServerName: currentServer.name,
          positionSeconds: 0,
          completed: true,
          status: 'success',
          detail: '已通过兼容接口同步完播状态',
        });
        return { ok: true, effectiveSeconds: 0, completed: true };
      }
    }
    return { ok: false, effectiveSeconds, completed };
  } catch {
    return { ok: false, effectiveSeconds, completed };
  }
}

/**
 * 补传离线待重试队列中的同步任务（应用启动或用户手动点击重试时调用）
 */
export async function flushPendingCrossServerQueue(): Promise<{
  processed: number;
  remaining: number;
}> {
  if (isOsdOverlayWindow()) return { processed: 0, remaining: 0 };

  const store = usePlaybackSyncStore.getState();
  if (store.isFlushingQueue) {
    return { processed: 0, remaining: store.pendingTasks.length };
  }

  const tasks = [...store.pendingTasks];
  if (tasks.length === 0) {
    return { processed: 0, remaining: 0 };
  }

  const allServers = useAuthStore.getState().servers;
  const serverByKey = new Map<string, SavedServer>();
  for (const s of allServers) {
    if (isServerReady(s)) {
      serverByKey.set(getServerSyncKey(s), s);
    }
  }

  store.setFlushingQueue(true);
  let processed = 0;
  try {
    const chainPromises: Promise<void>[] = [];
    for (const task of tasks) {
      const liveStore = usePlaybackSyncStore.getState();
      const targetServer = serverByKey.get(task.targetServerKey);
      const sourceServer = serverByKey.get(task.sourceServerKey);
      if (!targetServer) {
        // 目标服务器已被删除，清理该待办
        liveStore.removePendingTask(task.id);
        continue;
      }
      if (getEffectiveServerSyncMode(targetServer, liveStore.settings) !== 'both') {
        liveStore.removePendingTask(task.id);
        continue;
      }
      processed += 1;
      // 复用目标服串行通道，避免与实时播放推送产生并发写竞态
      chainPromises.push(
        enqueueTargetSerialJob({
          sourceServer: sourceServer || {
            ...targetServer,
            id: '__deleted_source__',
            name: task.sourceServerName,
          },
          sourceServerKey: task.sourceServerKey,
          targetServer,
          targetServerKey: task.targetServerKey,
          sourceIdentity: task.sourceIdentity,
          positionSeconds: task.positionSeconds,
          durationSeconds: task.durationSeconds,
          completed: task.completed,
          timestampMs: task.timestampMs,
          pendingTaskId: task.id,
        })
      );
    }
    await Promise.allSettled(chainPromises);
  } finally {
    usePlaybackSyncStore.getState().setFlushingQueue(false);
  }

  return {
    processed,
    remaining: usePlaybackSyncStore.getState().pendingTasks.length,
  };
}
