export interface ContinueWatchingUserDataLike {
  PlaybackPositionTicks?: number;
  PlayCount?: number;
  IsFavorite?: boolean;
  Played?: boolean;
  LastPlayedDate?: string;
  UnplayedItemCount?: number;
}

export interface ContinueWatchingItemLike {
  Id: string;
  Name: string;
  Type: string;
  MediaType?: string;
  SeriesId?: string;
  SeriesName?: string;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  DateCreated?: string;
  PremiereDate?: string;
  Status?: string;
  RunTimeTicks?: number;
  Overview?: string;
  MediaSources?: unknown[];
  IsNextUp?: boolean;
  ActivityDate?: string;
  UserData?: ContinueWatchingUserDataLike;
}

const NEW_EPISODE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

function normalizeTitleKey(name?: string): string {
  return (name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function parseIsoTimestampMs(dateStr?: string): number {
  if (!dateStr) return 0;
  const ms = Date.parse(dateStr);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export function isItemInProgress(item: Pick<ContinueWatchingItemLike, 'UserData'>): boolean {
  const pos = item.UserData?.PlaybackPositionTicks || 0;
  return pos > 0 && !item.UserData?.Played;
}

export function isItemNextUp(
  item: Pick<ContinueWatchingItemLike, 'IsNextUp' | 'UserData'>
): boolean {
  return Boolean(item.IsNextUp) && !isItemInProgress(item) && !item.UserData?.Played;
}

export function isNewlyAddedNextUp(
  item: Pick<ContinueWatchingItemLike, 'IsNextUp' | 'DateCreated' | 'UserData'>,
  nowMs = Date.now(),
  windowMs = NEW_EPISODE_WINDOW_MS
): boolean {
  if (!isItemNextUp(item)) return false;
  const createdMs = parseIsoTimestampMs(item.DateCreated);
  if (createdMs <= 0) return false;
  if (nowMs - createdMs > windowMs || createdMs - nowMs > 24 * 60 * 60 * 1000) {
    return false;
  }
  const lastPlayedMs = parseIsoTimestampMs(item.UserData?.LastPlayedDate);
  // 若有同剧上次播放记录，要求新集入库晚于（或接近于）上次观看，避免把很久前已存在的下一集标成「新集更新」
  if (lastPlayedMs > 0 && createdMs + 60 * 60 * 1000 < lastPlayedMs) {
    return false;
  }
  return true;
}

/**
 * 获取条目的有效播放时间戳（毫秒）：
 * 严格基于 Emby 播放时间 UserData.LastPlayedDate（NextUp 已在聚合阶段继承同剧上次播放时间），
 * 不混入入库时间 DateCreated，避免单服旧观看记录因重新入库/刷新或缺失时间而排到列表最前。
 */
export function getItemActivityTimestampMs(
  item: Pick<ContinueWatchingItemLike, 'ActivityDate' | 'DateCreated' | 'IsNextUp' | 'UserData'>
): number {
  return parseIsoTimestampMs(item.UserData?.LastPlayedDate);
}

export function comparePlaybackActivity(
  a: ContinueWatchingItemLike,
  b: ContinueWatchingItemLike
): number {
  const aMs = getItemActivityTimestampMs(a);
  const bMs = getItemActivityTimestampMs(b);

  // 跨服混合排序：严格按播放时间由近到远，有播放时间的记录始终排在缺失时间的记录之前
  if (aMs !== bMs) return bMs - aMs;

  const aHasPos = isItemInProgress(a);
  const bHasPos = isItemInProgress(b);
  if (aHasPos !== bHasPos) return aHasPos ? -1 : 1;

  const aNext = isItemNextUp(a);
  const bNext = isItemNextUp(b);
  if (aNext !== bNext) return aNext ? -1 : 1;

  return 0;
}

function getSeriesKeys(item: ContinueWatchingItemLike): { idKey: string; nameKey: string } {
  if (item.Type === 'Series') {
    return {
      idKey: item.Id ? String(item.Id) : '',
      nameKey: normalizeTitleKey(item.Name),
    };
  }
  if (item.Type === 'Episode') {
    return {
      idKey: item.SeriesId ? String(item.SeriesId) : '',
      nameKey: normalizeTitleKey(item.SeriesName),
    };
  }
  return { idKey: '', nameKey: '' };
}

function resolveActivityDateIso(
  baseDate?: string,
  candidateDate?: string
): string | undefined {
  const baseMs = parseIsoTimestampMs(baseDate);
  const candMs = parseIsoTimestampMs(candidateDate);
  if (candMs > baseMs) return candidateDate;
  if (baseMs > 0) return baseDate;
  return undefined;
}

function buildSeriesLastPlayedMap<T extends ContinueWatchingItemLike>(
  items: T[]
): { byId: Map<string, string>; byName: Map<string, string> } {
  const byId = new Map<string, string>();
  const byName = new Map<string, string>();

  for (const item of items) {
    const playedDate = item.UserData?.LastPlayedDate;
    const playedMs = parseIsoTimestampMs(playedDate);
    if (!playedDate || playedMs <= 0) continue;

    const { idKey, nameKey } = getSeriesKeys(item);
    if (idKey) {
      const prev = byId.get(idKey);
      if (!prev || playedMs > parseIsoTimestampMs(prev)) {
        byId.set(idKey, playedDate);
      }
    }
    if (nameKey) {
      const prev = byName.get(nameKey);
      if (!prev || playedMs > parseIsoTimestampMs(prev)) {
        byName.set(nameKey, playedDate);
      }
    }
  }

  return { byId, byName };
}

function dedupeBySeriesOrder<T extends ContinueWatchingItemLike>(items: T[]): T[] {
  const seenItemIds = new Set<string>();
  const seenSeriesIds = new Set<string>();
  const seenSeriesNames = new Set<string>();
  const result: T[] = [];

  for (const item of items) {
    const idKey = item.Id ? String(item.Id) : '';
    if (idKey && seenItemIds.has(idKey)) continue;

    if (item.Type === 'Series' || item.Type === 'Episode') {
      const { idKey: seriesIdKey, nameKey: seriesNameKey } = getSeriesKeys(item);
      if (seriesIdKey) {
        if (seenSeriesIds.has(seriesIdKey)) continue;
      } else if (seriesNameKey && seenSeriesNames.has(seriesNameKey)) {
        continue;
      }
      if (idKey) seenItemIds.add(idKey);
      if (seriesIdKey) seenSeriesIds.add(seriesIdKey);
      if (seriesNameKey) seenSeriesNames.add(seriesNameKey);
      result.push(item);
    } else {
      if (idKey) seenItemIds.add(idKey);
      result.push(item);
    }
  }

  return result;
}

function enrichNextUpItem<T extends ContinueWatchingItemLike>(
  item: T,
  seriesLastPlayed: { byId: Map<string, string>; byName: Map<string, string> }
): T {
  const { idKey, nameKey } = getSeriesKeys(item);
  const seriesPlayedDate =
    (idKey ? seriesLastPlayed.byId.get(idKey) : undefined) ||
    (nameKey ? seriesLastPlayed.byName.get(nameKey) : undefined);

  const effectiveLastPlayed = resolveActivityDateIso(
    item.UserData?.LastPlayedDate,
    seriesPlayedDate
  );

  // 如果该 NextUp 条目本身已有未完播断点，视作断点续播，不打 NextUp 标记
  if (isItemInProgress(item)) {
    return {
      ...item,
      IsNextUp: false,
      ...(effectiveLastPlayed ? { ActivityDate: effectiveLastPlayed } : {}),
      UserData: {
        ...(item.UserData || {}),
        ...(effectiveLastPlayed ? { LastPlayedDate: effectiveLastPlayed } : {}),
      },
    };
  }

  return {
    ...item,
    IsNextUp: true,
    ...(effectiveLastPlayed ? { ActivityDate: effectiveLastPlayed } : {}),
    UserData: {
      ...(item.UserData || {}),
      ...(effectiveLastPlayed ? { LastPlayedDate: effectiveLastPlayed } : {}),
    },
  };
}

function normalizeResumeItems<T extends ContinueWatchingItemLike>(
  validResume: T[],
  validRecent: T[]
): T[] {
  // 在同一 Item.Id 内合并 Resume 与 Recent 的元数据（保留最大断点与最新播放时间）
  const recentById = new Map<string, T>();
  for (const it of validRecent) {
    recentById.set(it.Id, it);
  }

  const normalizedResume: T[] = [];
  for (const it of validResume) {
    const rec = recentById.get(it.Id);
    const mergedLastPlayed = resolveActivityDateIso(
      it.UserData?.LastPlayedDate,
      rec?.UserData?.LastPlayedDate
    );
    const mergedItem: T = rec
      ? {
          ...it,
          IsNextUp: false,
          Overview: it.Overview || rec.Overview,
          RunTimeTicks: it.RunTimeTicks || rec.RunTimeTicks,
          MediaSources: it.MediaSources || rec.MediaSources,
          DateCreated: it.DateCreated || rec.DateCreated,
          ...(mergedLastPlayed ? { ActivityDate: mergedLastPlayed } : {}),
          UserData: {
            ...(rec.UserData || {}),
            ...(it.UserData || {}),
            PlaybackPositionTicks: Math.max(
              it.UserData?.PlaybackPositionTicks || 0,
              rec.UserData?.PlaybackPositionTicks || 0
            ),
            ...(mergedLastPlayed ? { LastPlayedDate: mergedLastPlayed } : {}),
          },
        }
      : {
          ...it,
          IsNextUp: false,
          ...(mergedLastPlayed ? { ActivityDate: mergedLastPlayed } : {}),
        };
    normalizedResume.push(mergedItem);
  }
  return normalizedResume;
}

/**
 * 合并单服务器的播放记录（Resume + NextUp + RecentlyPlayed）：
 * - 同一部剧严格按优先级保留：未播完断点 (Resume) > 待播下一集 (NextUp) > 已看完旧集 (RecentlyPlayed)
 * - NextUp 继承同剧上次观看时间 LastPlayedDate，全局按最近观看时间由近到远排序
 */
export function mergeServerPlaybackHistory<T extends ContinueWatchingItemLike>(params: {
  resumeItems: T[];
  nextUpItems: T[];
  recentlyPlayedItems: T[];
  filterFn?: (item: T) => boolean;
  maxRecentItems?: number;
}): T[] {
  const { resumeItems, nextUpItems, recentlyPlayedItems, filterFn, maxRecentItems } = params;
  const allow = (item: T | undefined | null): item is T =>
    Boolean(item && item.Id && (!filterFn || filterFn(item)));

  const validResume = resumeItems.filter(allow);
  const validNextUp = nextUpItems.filter(allow);
  const validRecent = recentlyPlayedItems.filter(allow);

  const seriesLastPlayed = buildSeriesLastPlayedMap([...validResume, ...validRecent]);

  const normalizedResume = normalizeResumeItems(validResume, validRecent);
  const normalizedNextUp = validNextUp.map((it) => enrichNextUpItem(it, seriesLastPlayed));
  const normalizedRecent = validRecent.map((it) => ({ ...it, IsNextUp: false }));

  // 各分组内先按播放时间排序，再按优先级 Resume > NextUp > Recent 折叠同剧集，最后全局按播放时间排序
  normalizedResume.sort(comparePlaybackActivity);
  normalizedNextUp.sort(comparePlaybackActivity);
  normalizedRecent.sort(comparePlaybackActivity);

  const dedupedRecent = dedupeBySeriesOrder(normalizedRecent);
  const cappedRecent =
    maxRecentItems && maxRecentItems > 0 ? dedupedRecent.slice(0, maxRecentItems) : dedupedRecent;

  const prioritized = dedupeBySeriesOrder([
    ...normalizedResume,
    ...normalizedNextUp,
    ...cappedRecent,
  ]);

  return prioritized.sort(comparePlaybackActivity);
}

/**
 * 首页「继续观看」列表合并：
 * - 正常情况仅聚合 Resume（断点）与 NextUp（待播下一集），同剧集按 Resume > NextUp 去重
 * - 利用 recentlyPlayedItems 为同剧 Resume 与 NextUp 补齐上次观看时间，严格按最近播放时间由近到远排序
 * - 仅当 Resume 与 NextUp 均为空时，兜底展示最近播放记录
 */
export function mergeContinueWatchingForHome<T extends ContinueWatchingItemLike>(params: {
  resumeItems: T[];
  nextUpItems: T[];
  recentlyPlayedItems: T[];
  filterFn?: (item: T) => boolean;
}): T[] {
  const { resumeItems, nextUpItems, recentlyPlayedItems, filterFn } = params;
  const allow = (item: T | undefined | null): item is T =>
    Boolean(item && item.Id && (!filterFn || filterFn(item)));

  const validResume = resumeItems.filter(allow);
  const validNextUp = nextUpItems.filter(allow);
  const validRecent = recentlyPlayedItems.filter(allow);

  if (validResume.length === 0 && validNextUp.length === 0) {
    const normalizedRecent = validRecent
      .map((it) => ({ ...it, IsNextUp: false }))
      .sort(comparePlaybackActivity);
    return dedupeBySeriesOrder(normalizedRecent);
  }

  const seriesLastPlayed = buildSeriesLastPlayedMap([...validResume, ...validRecent]);
  const normalizedResume = normalizeResumeItems(validResume, validRecent).sort(
    comparePlaybackActivity
  );
  const normalizedNextUp = validNextUp
    .map((it) => enrichNextUpItem(it, seriesLastPlayed))
    .sort(comparePlaybackActivity);

  const merged = dedupeBySeriesOrder([...normalizedResume, ...normalizedNextUp]);
  return merged.sort(comparePlaybackActivity);
}

/**
 * 追剧与收藏列表排序：
 * 1. 有未看集数的剧集（UnplayedItemCount > 0）最优先
 * 2. 正在看或未看完的电影
 * 3. 连载中但已追平的剧集（Status === 'Continuing'）
 * 4. 其他已看完收藏
 * 同优先级内按最近入库/观看活跃时间降序
 */
export function compareFavoriteWatchlistItems(
  a: ContinueWatchingItemLike,
  b: ContinueWatchingItemLike
): number {
  const rank = (item: ContinueWatchingItemLike): number => {
    if (item.Type === 'Series') {
      const unplayed = item.UserData?.UnplayedItemCount ?? 0;
      if (unplayed > 0) return 0;
      if ((item.Status || '').toLowerCase() === 'continuing') return 2;
      return 3;
    }
    if (isItemInProgress(item)) return 1;
    if (!item.UserData?.Played) return 1;
    return 3;
  };

  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;

  const aMs = Math.max(
    parseIsoTimestampMs(a.UserData?.LastPlayedDate),
    parseIsoTimestampMs(a.DateCreated)
  );
  const bMs = Math.max(
    parseIsoTimestampMs(b.UserData?.LastPlayedDate),
    parseIsoTimestampMs(b.DateCreated)
  );
  if (aMs !== bMs) return bMs - aMs;

  return (a.Name || '').localeCompare(b.Name || '', 'zh-CN');
}
