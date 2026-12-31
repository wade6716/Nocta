// src/api/emby/media.ts

import { httpClient, ProxyConfig } from '../http';
import { buildEmbyHeaders, normalizeServerUrl } from './headers';
import { parseIsoTimestampMs } from '../../utils/continueWatchingUtils';
import {
  type EmbyAuthResponse,
  type EmbyItem,
  type EmbyServerInfo,
  type LibraryItemsQueryOptions,
  type ViewCounts,
  isVideoMedia,
  mergeMediaBySeries,
} from './types';

export async function testServerConnection(
  serverUrl: string,
  options?: { proxy?: ProxyConfig; userAgent?: string }
): Promise<EmbyServerInfo> {
  const base = normalizeServerUrl(serverUrl);
  const res = await httpClient(`${base}/emby/System/Info/Public`, {
    method: 'GET',
    headers: buildEmbyHeaders(undefined, undefined, {
      userAgent: options?.userAgent,
      serverUrl: base,
    }),
    proxy: options?.proxy,
  });
  if (!res.ok) {
    throw new Error(`连接失败，状态码: ${res.status}`);
  }
  return res.json();
}

/**
 * 用户账号密码登录 (POST /emby/Users/AuthenticateByName)
 */
export async function authenticateByName(
  serverUrl: string,
  username: string,
  password?: string,
  options?: { proxy?: ProxyConfig; userAgent?: string }
): Promise<EmbyAuthResponse> {
  const base = normalizeServerUrl(serverUrl);
  const res = await httpClient(`${base}/emby/Users/AuthenticateByName`, {
    method: 'POST',
    headers: buildEmbyHeaders(undefined, undefined, {
      userAgent: options?.userAgent,
      serverUrl: base,
    }),
    body: JSON.stringify({
      Username: username.trim(),
      Pw: password || '',
    }),
    proxy: options?.proxy,
  });
  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`登录失败: ${errorText || res.statusText}`);
  }
  return res.json();
}

/**
 * 获取媒体库分类列表 (GET /emby/Users/{UserId}/Views)
 */
export async function getUserViews(
  serverUrl: string,
  userId: string,
  accessToken: string
): Promise<{ Items: EmbyItem[]; TotalRecordCount: number }> {
  const base = normalizeServerUrl(serverUrl);
  const res = await httpClient(`${base}/emby/Users/${userId}/Views`, {
    method: 'GET',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
  });
  if (!res.ok) throw new Error(`获取媒体库分类失败: ${res.status}`);
  return res.json();
}

/**
 * 获取继续观看列表 (GET /emby/Users/{UserId}/Items/Resume)
 * 支持双重降级兜底，兼容所有 Emby 服务器版本
 */
const PLAYBACK_MEDIA_FIELDS =
  'PrimaryImageAspectRatio,BasicSyncInfo,MediaSources,Path,Overview,UserData,SeriesPrimaryImageTag,SeriesThumbImageTag,ParentThumbImageTag,ParentBackdropImageTags,ImageTags,BackdropImageTags,SeriesInfo,ChildCount,RecursiveItemCount,Status,CommunityRating,ParentLogoItemId,ParentLogoImageTag,ProductionYear,PremiereDate,DateCreated,Genres,OfficialRating,RunTimeTicks,Taglines';

/**
 * Emby 4.8+ / 4.9 批量列表接口默认省略 UserData.LastPlayedDate / PlayCount，
 * 必须显式请求 UserDataLastPlayedDate,UserDataPlayCount 才会返回播放时间；
 * 若遇到严格校验 ItemFields 枚举并返回 HTTP 400 的服务端（如部分 Jellyfin 版本），自动回退到基础 Fields 并记忆。
 */
const PLAYBACK_MEDIA_FIELDS_WITH_USER_DATA = `${PLAYBACK_MEDIA_FIELDS},UserDataLastPlayedDate,UserDataPlayCount`;
const serversWithoutExtendedUserDataFields = new Set<string>();

async function fetchWithPlaybackFieldsFallback(
  base: string,
  buildUrl: (fields: string) => string,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<Response> {
  if (serversWithoutExtendedUserDataFields.has(base)) {
    return httpClient(buildUrl(PLAYBACK_MEDIA_FIELDS), {
      method: 'GET',
      headers,
      signal,
    });
  }
  const res = await httpClient(buildUrl(PLAYBACK_MEDIA_FIELDS_WITH_USER_DATA), {
    method: 'GET',
    headers,
    signal,
  });
  if (res.status === 400) {
    serversWithoutExtendedUserDataFields.add(base);
    return httpClient(buildUrl(PLAYBACK_MEDIA_FIELDS), {
      method: 'GET',
      headers,
      signal,
    });
  }
  return res;
}

/**
 * 获取继续观看列表 (GET /emby/Users/{UserId}/Items/Resume)
 * 支持双重降级兜底，兼容所有 Emby 服务器版本，限定 MediaTypes=Video 彻底杜绝音乐
 */
export async function getResumeItems(
  serverUrl: string,
  userId: string,
  accessToken: string,
  limit = 24,
  options?: { throwOnError?: boolean; signal?: AbortSignal }
): Promise<{ Items: EmbyItem[] }> {
  const base = normalizeServerUrl(serverUrl);
  const headers = buildEmbyHeaders(userId, accessToken, { serverUrl: base });
  const signal = options?.signal;
  let lastError: unknown = null;
  // 1. 标准 Resume 接口
  try {
    const res = await fetchWithPlaybackFieldsFallback(
      base,
      (fields) =>
        `${base}/emby/Users/${userId}/Items/Resume?MediaTypes=Video&Limit=${limit}&EnableUserData=true&Fields=${fields}`,
      headers,
      signal
    );
    if (res.ok) {
      lastError = null;
      const data = await res.json();
      if (Array.isArray(data?.Items)) {
        return {
          Items: data.Items.filter(isVideoMedia),
        };
      }
    } else {
      lastError = new Error(`HTTP ${res.status}`);
    }
  } catch (e) {
    lastError = e;
    if (signal?.aborted) {
      if (options?.throwOnError) {
        throw e instanceof Error ? e : new Error(String(e));
      }
      return { Items: [] };
    }
    console.warn('[getResumeItems endpoint error, falling back]', e);
  }

  // 2. 通用 IsResumable 降级查询（仅在标准 Resume 接口不可用或返回异常结构时执行）
  try {
    const res = await fetchWithPlaybackFieldsFallback(
      base,
      (fields) =>
        `${base}/emby/Users/${userId}/Items?Recursive=true&MediaTypes=Video&IncludeItemTypes=Movie,Episode&IsResumable=true&SortBy=DatePlayed&SortOrder=Descending&Limit=${limit}&EnableUserData=true&Fields=${fields}`,
      headers,
      signal
    );
    if (res.ok) {
      lastError = null;
      const data = await res.json();
      if (Array.isArray(data?.Items)) {
        return {
          Items: data.Items.filter(isVideoMedia),
        };
      }
    } else {
      lastError = new Error(`HTTP ${res.status}`);
    }
  } catch (e) {
    lastError = e;
    if (!signal?.aborted) {
      console.warn('[getResumeItems fallback error]', e);
    }
  }

  if (options?.throwOnError && lastError) {
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  return { Items: [] };
}

/**
 * 获取最近播放过的影片和剧集 (GET /emby/Users/{UserId}/Items)
 * 按 DatePlayed 降序排列，严格限定 MediaTypes=Video 且排除任何音乐，并携带 SeriesPrimaryImageTag
 */
export async function getRecentlyPlayedItems(
  serverUrl: string,
  userId: string,
  accessToken: string,
  limit = 30,
  options?: { throwOnError?: boolean; signal?: AbortSignal }
): Promise<EmbyItem[]> {
  const base = normalizeServerUrl(serverUrl);
  try {
    const res = await fetchWithPlaybackFieldsFallback(
      base,
      (fields) =>
        `${base}/emby/Users/${userId}/Items?Recursive=true&MediaTypes=Video&IncludeItemTypes=Movie,Episode&SortBy=DatePlayed&SortOrder=Descending&Limit=${limit}&EnableUserData=true&Fields=${fields}`,
      buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
      options?.signal
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    const rawList: EmbyItem[] = data.Items || [];
    // 客户端严格二次过滤：非音乐/音频，且具备播放记录
    return rawList.filter((item) => {
      if (!isVideoMedia(item)) return false;
      const ud = item.UserData;
      if (!ud) return false;
      return (
        parseIsoTimestampMs(ud.LastPlayedDate) > 0 ||
        !!ud.Played ||
        (ud.PlayCount !== undefined && ud.PlayCount > 0) ||
        (ud.PlaybackPositionTicks !== undefined && ud.PlaybackPositionTicks > 0)
      );
    });
  } catch (e) {
    if (!options?.signal?.aborted) {
      console.warn('[getRecentlyPlayedItems error]', e);
    }
    if (options?.throwOnError) {
      throw e instanceof Error ? e : new Error(String(e));
    }
  }
  return [];
}

/**
 * 获取剧集待播下一集 (GET /emby/Shows/NextUp)
 * 当看完了某一集时，Emby 会自动计算下一集在此推荐
 */
export async function getNextUpEpisodes(
  serverUrl: string,
  userId: string,
  accessToken: string,
  limit = 24,
  options?: { signal?: AbortSignal }
): Promise<EmbyItem[]> {
  const base = normalizeServerUrl(serverUrl);
  try {
    const res = await fetchWithPlaybackFieldsFallback(
      base,
      (fields) =>
        `${base}/emby/Shows/NextUp?UserId=${userId}&Limit=${limit}&EnableUserData=true&Fields=${fields}`,
      buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
      options?.signal
    );
    if (res.ok) {
      const data = await res.json();
      const items: EmbyItem[] = data.Items || [];
      return items.filter(isVideoMedia);
    }
  } catch (e) {
    if (!options?.signal?.aborted) {
      console.warn('[getNextUpEpisodes error]', e);
    }
  }
  return [];
}

export async function getLatestItems(
  serverUrl: string,
  userId: string,
  parentId: string,
  accessToken: string,
  limit = 16
): Promise<EmbyItem[]> {
  const base = normalizeServerUrl(serverUrl);
  const url = `${base}/emby/Users/${userId}/Items/Latest?ParentId=${parentId}&Limit=${limit}&Fields=PrimaryImageAspectRatio,BasicSyncInfo,Overview,ChildCount,RecursiveItemCount,Status,CommunityRating,MediaSources,ImageTags,BackdropImageTags,ParentLogoItemId,ParentLogoImageTag,ProductionYear,PremiereDate,Genres,OfficialRating,RunTimeTicks,Taglines`;
  const res = await httpClient(url, {
    method: 'GET',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
  });
  if (!res.ok) throw new Error(`获取最新入库失败: ${res.status}`);
  return res.json();
}

/**
 * 获取指定媒体条目详情 (GET /emby/Users/{UserId}/Items/{ItemId})
 */
export async function getItemDetail(
  serverUrl: string,
  userId: string,
  itemId: string,
  accessToken: string
): Promise<EmbyItem> {
  const base = normalizeServerUrl(serverUrl);
  const url = `${base}/emby/Users/${userId}/Items/${itemId}?Fields=Overview,MediaSources,MediaStreams,Path,People,Genres,Chapters,Studios,OriginalTitle,ProductionLocations,Taglines,OfficialRating,DateCreated,ProviderIds,ParentBackdropImageTags,ImageTags,BackdropImageTags`;
  const res = await httpClient(url, {
    method: 'GET',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
  });
  if (!res.ok) throw new Error(`获取条目详情失败: ${res.status}`);
  return res.json();
}

/**
 * 获取相似影片/剧集推荐 (GET /emby/Items/{Id}/Similar)
 */
export async function getSimilarItems(
  serverUrl: string,
  userId: string,
  itemId: string,
  accessToken: string,
  limit = 14
): Promise<EmbyItem[]> {
  const base = normalizeServerUrl(serverUrl);
  const fields =
    'PrimaryImageAspectRatio,BasicSyncInfo,Overview,ChildCount,RecursiveItemCount,Status,CommunityRating,ProductionYear,PremiereDate,Genres,OfficialRating,RunTimeTicks,ImageTags,BackdropImageTags';
  const url = `${base}/emby/Items/${itemId}/Similar?UserId=${userId}&Limit=${limit}&Fields=${fields}`;
  const res = await httpClient(url, {
    method: 'GET',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
  });
  if (!res.ok) return [];
  const data = await res.json();
  const list: EmbyItem[] = Array.isArray(data?.Items) ? data.Items : Array.isArray(data) ? data : [];
  return list.filter(isVideoMedia);
}

/**
 * 从 Emby/Jellyfin 章节元数据中提取片头 (Intro/OP) 起止秒数区间
 */

export async function getSeriesEpisodes(
  serverUrl: string,
  userId: string,
  seriesId: string,
  seasonId: string | undefined,
  accessToken: string
): Promise<{ Items: EmbyItem[] }> {
  const base = normalizeServerUrl(serverUrl);
  const seasonParam = seasonId ? `SeasonId=${encodeURIComponent(seasonId)}&` : '';
  const url = `${base}/emby/Shows/${seriesId}/Episodes?${seasonParam}UserId=${userId}&Fields=Overview,MediaSources,MediaStreams,Path,PrimaryImageAspectRatio,ParentBackdropImageTags,ImageTags,BackdropImageTags,Chapters`;
  const res = await httpClient(url, {
    method: 'GET',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
  });
  if (!res.ok) throw new Error(`获取分集列表失败: ${res.status}`);
  return res.json();
}

/**
 * 获取剧集的所有季 (GET /emby/Shows/{SeriesId}/Seasons)
 */
export async function getSeriesSeasons(
  serverUrl: string,
  userId: string,
  seriesId: string,
  accessToken: string
): Promise<{ Items: EmbyItem[] }> {
  const base = normalizeServerUrl(serverUrl);
  const url = `${base}/emby/Shows/${seriesId}/Seasons?UserId=${userId}&Fields=Overview,PrimaryImageAspectRatio`;
  const res = await httpClient(url, {
    method: 'GET',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
  });
  if (!res.ok) throw new Error(`获取季列表失败: ${res.status}`);
  return res.json();
}

/**
 * 起播前拉取 PlaybackInfo 并获取 DirectPlay 流信息
 * (POST /emby/Items/{ItemId}/PlaybackInfo?UserId={UserId})
 */

export async function getViewItemCounts(
  serverUrl: string,
  userId: string,
  parentId: string,
  collectionType: string | undefined,
  accessToken: string
): Promise<ViewCounts> {
  const base = normalizeServerUrl(serverUrl);
  const counts: ViewCounts = {};

  const fetchCount = async (type: string): Promise<number> => {
    try {
      const url = `${base}/emby/Users/${userId}/Items?ParentId=${parentId}&Recursive=true&IncludeItemTypes=${type}&Limit=0`;
      const res = await httpClient(url, {
        method: 'GET',
        headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
      });
      if (res.ok) {
        const data = await res.json();
        return typeof data.TotalRecordCount === 'number' ? data.TotalRecordCount : 0;
      }
    } catch (e) {
      console.warn(`[getViewItemCounts error for ${type}]`, e);
    }
    return 0;
  };

  if (collectionType === 'movies') {
    counts.movieCount = await fetchCount('Movie');
  } else if (collectionType === 'tvshows') {
    const [series, episodes] = await Promise.all([
      fetchCount('Series'),
      fetchCount('Episode'),
    ]);
    counts.seriesCount = series;
    counts.episodeCount = episodes;
  } else if (collectionType === 'music') {
    const [albums, songs] = await Promise.all([
      fetchCount('MusicAlbum'),
      fetchCount('Audio'),
    ]);
    counts.albumCount = albums;
    counts.songCount = songs;
  } else {
    // 混合库或自定义库
    const [movies, series] = await Promise.all([
      fetchCount('Movie'),
      fetchCount('Series'),
    ]);
    if (movies > 0) counts.movieCount = movies;
    if (series > 0) counts.seriesCount = series;
  }

  return counts;
}

export async function getLibraryItems(
  serverUrl: string,
  userId: string,
  parentId: string,
  accessToken: string,
  options: LibraryItemsQueryOptions = {}
): Promise<{ Items: EmbyItem[]; TotalRecordCount: number }> {
  const base = normalizeServerUrl(serverUrl);
  const params = new URLSearchParams();
  params.set('ParentId', parentId);
  params.set('Recursive', 'true');
  params.set('IncludeItemTypes', options.includeItemTypes || 'Movie,Series,Video,BoxSet');
  params.set('StartIndex', String(options.startIndex ?? 0));
  params.set('Limit', String(options.limit ?? 48));
  params.set('SortBy', options.sortBy || 'DateCreated,SortName');
  params.set('SortOrder', options.sortOrder || 'Descending');
  params.set(
    'Fields',
    'PrimaryImageAspectRatio,BasicSyncInfo,Overview,ChildCount,RecursiveItemCount,Status,CommunityRating,Genres,ProductionYear,PremiereDate,ImageTags'
  );

  if (options.genres && options.genres.length > 0) {
    params.set('Genres', options.genres.join('|'));
  }
  if (options.years && options.years.length > 0) {
    params.set('Years', options.years.join(','));
  }
  if (options.filters && options.filters.length > 0) {
    params.set('Filters', options.filters.join(','));
  }
  if (options.searchTerm && options.searchTerm.trim()) {
    params.set('SearchTerm', options.searchTerm.trim());
  }

  const url = `${base}/emby/Users/${userId}/Items?${params.toString()}`;
  const res = await httpClient(url, {
    method: 'GET',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
  });
  if (!res.ok) {
    throw new Error(`加载媒体库列表失败: HTTP ${res.status}`);
  }
  const data = await res.json();
  const rawItems: EmbyItem[] = Array.isArray(data?.Items) ? data.Items : [];
  return {
    Items: rawItems.filter(isVideoMedia),
    TotalRecordCount:
      typeof data?.TotalRecordCount === 'number' ? data.TotalRecordCount : rawItems.length,
  };
}

/**
 * 获取指定媒体库内的全部流派/类型标签列表
 */
export async function getLibraryGenres(
  serverUrl: string,
  userId: string,
  parentId: string,
  accessToken: string
): Promise<string[]> {
  try {
    const base = normalizeServerUrl(serverUrl);
    const params = new URLSearchParams({
      UserId: userId,
      ParentId: parentId,
      Recursive: 'true',
      SortBy: 'SortName',
      SortOrder: 'Ascending',
    });
    const url = `${base}/emby/Genres?${params.toString()}`;
    const res = await httpClient(url, {
      method: 'GET',
      headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const items = Array.isArray(data?.Items) ? data.Items : [];
    return items
      .map((g: { Name?: string }) => (typeof g?.Name === 'string' ? g.Name.trim() : ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 标记影视条目为已看 / 未看（POST/DELETE /emby/Users/{UserId}/PlayedItems/{ItemId}）
 */
export async function setItemPlayedStatus(
  serverUrl: string,
  userId: string,
  itemId: string,
  played: boolean,
  accessToken: string
): Promise<boolean> {
  const base = normalizeServerUrl(serverUrl);
  const url = `${base}/emby/Users/${encodeURIComponent(userId)}/PlayedItems/${encodeURIComponent(itemId)}`;
  const res = await httpClient(url, {
    method: played ? 'POST' : 'DELETE',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
  });
  if (!res.ok) {
    throw new Error(`更新观看状态失败: HTTP ${res.status}`);
  }
  return true;
}

/**
 * 收藏 / 取消收藏条目（POST/DELETE /emby/Users/{UserId}/FavoriteItems/{ItemId}）
 */
export async function setItemFavoriteStatus(
  serverUrl: string,
  userId: string,
  itemId: string,
  isFavorite: boolean,
  accessToken: string
): Promise<boolean> {
  const base = normalizeServerUrl(serverUrl);
  const url = `${base}/emby/Users/${encodeURIComponent(userId)}/FavoriteItems/${encodeURIComponent(itemId)}`;
  const res = await httpClient(url, {
    method: isFavorite ? 'POST' : 'DELETE',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
  });
  if (!res.ok) {
    throw new Error(`更新收藏状态失败: HTTP ${res.status}`);
  }
  return true;
}

export const setVideoItemFavorite = setItemFavoriteStatus;

/**
 * 获取单台 Emby 服务器中用户收藏的影视条目（仅 Series / Movie，严格排除音乐音频）
 */
export async function getFavoriteVideoItems(
  serverUrl: string,
  userId: string,
  accessToken: string,
  limit = 60,
  options?: { throwOnError?: boolean; signal?: AbortSignal }
): Promise<EmbyItem[]> {
  const base = normalizeServerUrl(serverUrl);
  try {
    const res = await fetchWithPlaybackFieldsFallback(
      base,
      (fields) => {
        const params = new URLSearchParams({
          Recursive: 'true',
          Filters: 'IsFavorite',
          IncludeItemTypes: 'Series,Movie',
          SortBy: 'DateLastContentAdded,DatePlayed,DateCreated,SortName',
          SortOrder: 'Descending',
          Limit: String(limit),
          EnableUserData: 'true',
          Fields: fields,
        });
        return `${base}/emby/Users/${encodeURIComponent(userId)}/Items?${params.toString()}`;
      },
      buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
      options?.signal
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    const rawList: EmbyItem[] = Array.isArray(data?.Items) ? data.Items : [];
    return rawList.filter((it) => (it.Type === 'Series' || it.Type === 'Movie') && isVideoMedia(it));
  } catch (e) {
    if (!options?.signal?.aborted) {
      console.warn('[getFavoriteVideoItems error]', e);
    }
    if (options?.throwOnError) {
      throw e instanceof Error ? e : new Error(String(e));
    }
    return [];
  }
}

/**
 * 从「继续观看」中移除进度断点（先标已看再标未看以清空 Emby PlaybackPositionTicks）
 */
export async function clearItemResumeProgress(
  serverUrl: string,
  userId: string,
  itemId: string,
  accessToken: string
): Promise<boolean> {
  await setItemPlayedStatus(serverUrl, userId, itemId, true, accessToken);
  await setItemPlayedStatus(serverUrl, userId, itemId, false, accessToken);
  return true;
}

