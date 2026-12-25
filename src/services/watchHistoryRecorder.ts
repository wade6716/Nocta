// src/services/watchHistoryRecorder.ts
// 轻量本地观影进度记录器：仅在当前服务器缓存父级剧集元数据（零跨服网络请求），写入本地账本并按需通知 WebDAV/S3 同步

import { EmbyItem, getItemDetail, isVideoMedia } from '../api/embyClient';
import { type SavedServer } from '../stores/useAuthStore';
import { usePlaybackSyncStore } from '../stores/usePlaybackSyncStore';
import { getEmbyServerSemanticKey } from './configMerge';
import { isOsdOverlayWindow } from './configSyncMeta';
import { registerPageCacheClearHook } from './pageCache';
import { buildWatchRecordFromItem } from './watchHistoryLedger';

const SERIES_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_SERIES_CACHE = 200;

const seriesDetailCache = new Map<string, { item: EmbyItem; fetchedAt: number }>();
const inflightSeriesFetches = new Map<string, Promise<EmbyItem | null>>();

registerPageCacheClearHook(() => {
  seriesDetailCache.clear();
  inflightSeriesFetches.clear();
});

export function primeSeriesDetailCache(server: SavedServer, series: EmbyItem | null | undefined): void {
  if (!series || !series.Id) return;
  const key = `${getEmbyServerSemanticKey(server)}::${String(series.Id)}`;
  if (seriesDetailCache.size >= MAX_SERIES_CACHE && !seriesDetailCache.has(key)) {
    const oldest = seriesDetailCache.keys().next().value;
    if (oldest) seriesDetailCache.delete(oldest);
  }
  seriesDetailCache.set(key, { item: series, fetchedAt: Date.now() });
}

export async function getOrFetchSeriesDetailForLedger(
  server: SavedServer,
  seriesId: string
): Promise<EmbyItem | null> {
  const cleanId = String(seriesId || '').trim();
  if (!cleanId) return null;
  const cacheKey = `${getEmbyServerSemanticKey(server)}::${cleanId}`;
  const cached = seriesDetailCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < SERIES_CACHE_TTL_MS) {
    return cached.item;
  }

  const inflight = inflightSeriesFetches.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const task = (async () => {
    try {
      const detail = await getItemDetail(server.url, server.userId, cleanId, server.accessToken);
      primeSeriesDetailCache(server, detail);
      return detail;
    } catch {
      return null;
    }
  })();

  inflightSeriesFetches.set(cacheKey, task);
  try {
    return await task;
  } finally {
    if (inflightSeriesFetches.get(cacheKey) === task) {
      inflightSeriesFetches.delete(cacheKey);
    }
  }
}

export function getCachedSeriesDetailForLedger(
  server: SavedServer,
  seriesId?: string | null
): EmbyItem | null {
  if (!seriesId) return null;
  const cacheKey = `${getEmbyServerSemanticKey(server)}::${String(seriesId)}`;
  const cached = seriesDetailCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < SERIES_CACHE_TTL_MS) {
    return cached.item;
  }
  return null;
}

export interface RecordWatchProgressInput {
  server: SavedServer;
  item: EmbyItem;
  parentSeries?: EmbyItem | null;
  positionSeconds: number;
  durationSeconds?: number;
  completed?: boolean;
  /** 仅停播 / 切集 / 完播传 true，触发一次防抖后的 WebDAV/S3 同步；暂停/拖动/心跳仅写本地 */
  triggerCloudSync?: boolean;
}

/**
 * 将当前服务器播放进度写入本地通用观影账本（纯本地持久化，零跨 Emby 服务器请求）
 */
export async function recordLocalWatchProgress(input: RecordWatchProgressInput): Promise<void> {
  if (isOsdOverlayWindow()) return;

  // 在任何异步 await 之前固定本次进度采样时间，防止乱序完成覆盖后续更新进度
  const recordedAt = Date.now();

  const syncStore = usePlaybackSyncStore.getState();
  const settings = syncStore.settings;
  if (!settings.enabled) return;

  if (!isVideoMedia(input.item)) return;
  if (input.item.Type === 'Episode' && !settings.syncEpisodes) return;
  if (input.item.Type === 'Movie' && !settings.syncMovies) return;
  if (input.item.Type !== 'Episode' && input.item.Type !== 'Movie') return;

  let resolvedSeries: EmbyItem | null = input.parentSeries || null;
  if (input.item.Type === 'Episode') {
    if (resolvedSeries) {
      primeSeriesDetailCache(input.server, resolvedSeries);
    } else if (input.item.SeriesId) {
      resolvedSeries = await getOrFetchSeriesDetailForLedger(input.server, input.item.SeriesId);
    }
  }

  const record = buildWatchRecordFromItem({
    item: input.item,
    parentSeries: resolvedSeries,
    positionSeconds: input.positionSeconds,
    durationSeconds: input.durationSeconds,
    completed: input.completed,
    sourceServerName: input.server.name,
    sourceServerKey: getEmbyServerSemanticKey(input.server),
    now: recordedAt,
  });

  if (!record) return;
  usePlaybackSyncStore
    .getState()
    .upsertRecord(record, { triggerCloudSync: Boolean(input.triggerCloudSync) });
}
