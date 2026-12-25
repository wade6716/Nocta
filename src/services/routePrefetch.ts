import { EmbyItem, getItemDetail } from '../api/embyClient';
import {
  buildServerScopedKey,
  detailPageCache,
  MemoryLruCache,
  registerPageCacheClearHook,
} from './pageCache';

let detailChunkPreloaded = false;
let playerChunkPreloaded = false;

/**
 * 预加载 DetailPage 懒加载 chunk，消除首次进入详情页空帧
 */
export function preloadDetailPageChunk(): void {
  if (detailChunkPreloaded) return;
  detailChunkPreloaded = true;
  void import('../pages/DetailPage').catch(() => {
    detailChunkPreloaded = false;
  });
}

/**
 * 预加载 PlayerPage 懒加载 chunk，加快详情页点击播放后的切换速度
 */
export function preloadPlayerPageChunk(): void {
  if (playerChunkPreloaded) return;
  playerChunkPreloaded = true;
  void import('../pages/PlayerPage').catch(() => {
    playerChunkPreloaded = false;
  });
}

// 轻量单条目详情预热缓存（60s TTL），供 DetailPage 挂载时直接命中跳过一次 getItemDetail 往返
const prefetchedItemDetailCache = new MemoryLruCache<EmbyItem>(32, 60 * 1000);
const inFlightPrefetches = new Map<string, Promise<EmbyItem | null>>();
const hoverTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function consumePrefetchedItemDetail(serverId: string, itemId: string): EmbyItem | null {
  const key = buildServerScopedKey(serverId, itemId);
  const hit = prefetchedItemDetailCache.get(key);
  if (!hit || hit.isStale) return null;
  return hit.data;
}

export function clearPrefetchedItemDetails(): void {
  prefetchedItemDetailCache.clear();
  inFlightPrefetches.clear();
  for (const timer of hoverTimers.values()) {
    clearTimeout(timer);
  }
  hoverTimers.clear();
}

registerPageCacheClearHook(clearPrefetchedItemDetails);

export interface PrefetchServerTarget {
  id: string;
  url: string;
  userId: string;
  accessToken: string;
}

/**
 * 鼠标悬停海报卡片超过 delayMs 后自动预加载 DetailPage chunk + 预拉取条目详情
 */
export function scheduleDetailHoverPrefetch(
  server: PrefetchServerTarget | null | undefined,
  item: EmbyItem,
  delayMs = 140
): void {
  preloadDetailPageChunk();
  if (!server?.id || !server.url || !server.userId || !server.accessToken || !item?.Id) {
    return;
  }
  // 跨服搜索卡片不预拉非当前服详情，避免无意义凭据切换
  if (item.ServerId && item.ServerId !== server.id) {
    return;
  }

  const key = buildServerScopedKey(server.id, item.Id);
  const cachedDetail = detailPageCache.get(key);
  if ((cachedDetail && !cachedDetail.isStale) || consumePrefetchedItemDetail(server.id, item.Id)) {
    return;
  }
  if (inFlightPrefetches.has(key) || hoverTimers.has(key)) {
    return;
  }

  const timer = setTimeout(() => {
    hoverTimers.delete(key);
    if (inFlightPrefetches.has(key)) return;
    const task = getItemDetail(server.url, server.userId, item.Id, server.accessToken)
      .then((detail) => {
        if (detail?.Id) {
          prefetchedItemDetailCache.set(key, detail);
        }
        return detail;
      })
      .catch(() => null)
      .finally(() => {
        inFlightPrefetches.delete(key);
      });
    inFlightPrefetches.set(key, task);
  }, delayMs);

  hoverTimers.set(key, timer);
}

export function cancelDetailHoverPrefetch(serverId: string | undefined, itemId: string | undefined): void {
  if (!serverId || !itemId) return;
  const key = buildServerScopedKey(serverId, itemId);
  const timer = hoverTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    hoverTimers.delete(key);
  }
}
