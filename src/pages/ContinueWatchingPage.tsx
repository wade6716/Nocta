import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Play,
  RefreshCw,
  Search,
  Server,
  Tv,
  Film,
  History,
  Info,
  CheckCircle2,
  Clock,
  TriangleAlert,
  X,
  Loader2,
  Sparkles,
  Heart,
  ChevronRight,
} from 'lucide-react';
import { useAuthStore, SavedServer } from '../stores/useAuthStore';
import { ContinueWatchingCacheData, useMediaStore } from '../stores/useMediaStore';
import { usePlayerStore } from '../stores/usePlayerStore';
import {
  EmbyItem,
  FederatedHistoryServerStat,
  FederatedServerTarget,
  comparePlaybackRecency,
  formatSeriesEpisodeBadge,
  getFederatedFavoriteVideoItems,
  getFederatedPlaybackHistory,
  isVideoMedia,
  resolveItemBackdropUrl,
  setVideoItemFavorite,
  stripImageFormatWebp,
  ticksToSeconds,
} from '../api/embyClient';
import {
  compareFavoriteWatchlistItems,
  isItemInProgress,
  isItemNextUp,
  isNewlyAddedNextUp,
  mergeServerPlaybackHistory,
} from '../utils/continueWatchingUtils';
import { fetchAndPreparePlaybackSession } from '../player/playbackSessionService';
import {
  MEDIA_USER_DATA_CHANGED_EVENT,
  openMediaContextMenu,
  type MediaUserDataChangedDetail,
} from '../components/common/MediaContextMenu';
import { buildServerScopedKey, detailPageCache } from '../services/pageCache';
import { ContinueWatchingSkeleton } from '../components/common/Skeletons';
import { InfoHint } from '../components/common/InfoHint';

type PageSectionTab = 'history' | 'favorites';
type HistoryStatusFilter = 'all' | 'in_progress' | 'next_up' | 'completed';
type FavoriteStatusFilter = 'all' | 'unwatched' | 'series' | 'movie';

function formatClockTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatRelativePlayedTime(dateStr?: string): string {
  if (!dateStr) return '';
  try {
    const d = new Date(dateStr);
    const ms = d.getTime();
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const diffSec = Math.floor((Date.now() - ms) / 1000);
    if (diffSec < 60) return '刚刚';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour} 小时前`;
    const diffDay = Math.floor(diffHour / 24);
    if (diffDay === 1) return '昨天';
    if (diffDay < 7) return `${diffDay} 天前`;
    const nowYear = new Date().getFullYear();
    if (d.getFullYear() !== nowYear) {
      return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
    }
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  } catch {
    return '';
  }
}

function formatFullDateTime(dateStr?: string): string {
  if (!dateStr) return '';
  try {
    const d = new Date(dateStr);
    const ms = d.getTime();
    if (!Number.isFinite(ms) || ms <= 0) return '';
    return d.toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

function buildContinueThumbnailUrl(item: EmbyItem, serverUrl: string): string {
  return resolveItemBackdropUrl(serverUrl, item, {
    maxWidth: 640,
    quality: 85,
    mode: 'card',
  });
}

function hasFavoriteUnwatched(item: EmbyItem): boolean {
  if (item.Type === 'Series') {
    return (item.UserData?.UnplayedItemCount ?? 0) > 0;
  }
  return !item.UserData?.Played || isItemInProgress(item);
}

const HISTORY_CACHE_TTL_MS = 2 * 60 * 1000;

function formatCacheAge(fetchedAt: number): string {
  if (!fetchedAt) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - fetchedAt) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  return `${Math.floor(diffHour / 24)} 天前`;
}

interface ResolvedSnapshot {
  items: EmbyItem[];
  stats: FederatedHistoryServerStat[];
  serverUsers: Record<string, string>;
  fetchedAt: number;
  isFreshInSession: boolean;
}

function resolveCachedFederatedSnapshot(
  cache: ContinueWatchingCacheData | null,
  servers: SavedServer[],
  serverKey: string,
  sortFn?: (a: EmbyItem, b: EmbyItem) => number
): ResolvedSnapshot | null {
  if (!cache || servers.length === 0) return null;

  const serverById = new Map(servers.map((s) => [s.id, s]));
  const cachedUsers = cache.serverUsers;
  const isServerCacheAuthorized = (srv: SavedServer): boolean => {
    if (!srv.userId || !srv.accessToken) return false;
    if (cachedUsers) {
      return cachedUsers[srv.id] === srv.userId;
    }
    return cache.serverKey === serverKey;
  };

  const validItems: EmbyItem[] = [];
  const resolvedUsers: Record<string, string> = {};
  for (const it of cache.items) {
    if (!it.ServerId) continue;
    const srv = serverById.get(it.ServerId);
    if (!srv || !isServerCacheAuthorized(srv)) continue;
    resolvedUsers[srv.id] = srv.userId;
    validItems.push(
      it.ServerUrl === srv.url && it.ServerName === srv.name
        ? it
        : { ...it, ServerUrl: srv.url, ServerName: srv.name }
    );
  }

  const validStats = cache.stats.filter((st) => {
    const srv = serverById.get(st.serverId);
    return Boolean(srv && isServerCacheAuthorized(srv));
  });
  const exactMatch = cache.serverKey === serverKey;
  if (exactMatch || validItems.length > 0) {
    if (sortFn) {
      validItems.sort(sortFn);
    }
    return {
      items: validItems,
      stats: validStats,
      serverUsers: resolvedUsers,
      fetchedAt: cache.fetchedAt,
      isFreshInSession: exactMatch && !cache.hydratedFromDisk,
    };
  }
  return null;
}

function resolveInitialHistorySnapshot(
  cache: ContinueWatchingCacheData | null,
  servers: SavedServer[],
  serverKey: string
): ResolvedSnapshot {
  if (servers.length === 0) {
    return { items: [], stats: [], serverUsers: {}, fetchedAt: 0, isFreshInSession: true };
  }

  const fromCache = resolveCachedFederatedSnapshot(
    cache,
    servers,
    serverKey,
    comparePlaybackRecency
  );
  if (fromCache) return fromCache;

  // 首次尚无本地历史缓存时，若首页已拉取当前服的续播/待播/最近播放数据，先作为瞬时首屏展示
  const mediaState = useMediaStore.getState();
  if (mediaState.isLoaded && mediaState.serverId) {
    const homeServer = servers.find((s) => s.id === mediaState.serverId);
    if (homeServer && homeServer.userId && homeServer.accessToken) {
      const seeded = mergeServerPlaybackHistory({
        resumeItems: mediaState.resumeItems,
        nextUpItems: mediaState.nextUpItems,
        recentlyPlayedItems: mediaState.recentlyPlayedItems,
        filterFn: isVideoMedia,
      }).map((it) => ({
        ...it,
        ServerId: homeServer.id,
        ServerName: homeServer.name,
        ServerUrl: homeServer.url,
      }));
      if (seeded.length > 0) {
        return {
          items: seeded,
          stats: [],
          serverUsers: { [homeServer.id]: homeServer.userId },
          fetchedAt: 0,
          isFreshInSession: false,
        };
      }
    }
  }

  return { items: [], stats: [], serverUsers: {}, fetchedAt: 0, isFreshInSession: false };
}

function resolveInitialFavoritesSnapshot(
  cache: ContinueWatchingCacheData | null,
  servers: SavedServer[],
  serverKey: string
): ResolvedSnapshot {
  if (servers.length === 0) {
    return { items: [], stats: [], serverUsers: {}, fetchedAt: 0, isFreshInSession: true };
  }
  return (
    resolveCachedFederatedSnapshot(
      cache,
      servers,
      serverKey,
      compareFavoriteWatchlistItems
    ) || {
      items: [],
      stats: [],
      serverUsers: {},
      fetchedAt: 0,
      isFreshInSession: false,
    }
  );
}

export const ContinueWatchingPage: React.FC<{ isActive?: boolean }> = React.memo(({
  isActive = true,
}) => {
  const navigate = useNavigate();
  const servers = useAuthStore((s) => s.servers);
  const currentServer = useAuthStore((s) => s.getCurrentServer());
  const setCurrentServer = useAuthStore((s) => s.setCurrentServer);
  const clearMediaCache = useMediaStore((s) => s.clearMediaCache);
  const continueWatchingCache = useMediaStore((s) => s.continueWatchingCache);
  const setContinueWatchingCache = useMediaStore((s) => s.setContinueWatchingCache);
  const favoritesCache = useMediaStore((s) => s.favoritesCache);
  const setFavoritesCache = useMediaStore((s) => s.setFavoritesCache);
  const playbackDirtyRevision = useMediaStore((s) => s.playbackDirtyRevision);
  const favoritesDirtyRevision = useMediaStore((s) => s.favoritesDirtyRevision);
  const setPlaybackContext = usePlayerStore((s) => s.setPlaybackContext);

  const serverKey = useMemo(
    () => servers.map((s) => `${s.id}:${s.url}:${s.userId}`).join('|'),
    [servers]
  );

  const initialHistorySnap = useMemo(
    () => resolveInitialHistorySnapshot(continueWatchingCache, servers, serverKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const initialFavSnap = useMemo(
    () => resolveInitialFavoritesSnapshot(favoritesCache, servers, serverKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const [sectionTab, setSectionTab] = useState<PageSectionTab>('history');

  // 观看记录状态
  const [items, setItems] = useState<EmbyItem[]>(() => initialHistorySnap.items);
  const [stats, setStats] = useState<FederatedHistoryServerStat[]>(() => initialHistorySnap.stats);
  const [lastFetchedAt, setLastFetchedAt] = useState<number>(() => initialHistorySnap.fetchedAt);
  const [loading, setLoading] = useState(
    () =>
      initialHistorySnap.items.length === 0 &&
      !initialHistorySnap.isFreshInSession &&
      servers.length > 0
  );
  const [refreshing, setRefreshing] = useState(false);

  // 追剧与收藏状态
  const [favoriteItems, setFavoriteItems] = useState<EmbyItem[]>(() => initialFavSnap.items);
  const [favoriteStats, setFavoriteStats] = useState<FederatedHistoryServerStat[]>(
    () => initialFavSnap.stats
  );
  const [favoritesFetchedAt, setFavoritesFetchedAt] = useState<number>(
    () => initialFavSnap.fetchedAt
  );
  const [favoritesLoading, setFavoritesLoading] = useState(false);
  const [favoritesRefreshing, setFavoritesRefreshing] = useState(false);
  const [removingFavKey, setRemovingFavKey] = useState<string | null>(null);

  // 共享筛选状态
  const [selectedServerId, setSelectedServerId] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<HistoryStatusFilter>('all');
  const [favoriteFilter, setFavoriteFilter] = useState<FavoriteStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [playingItemKey, setPlayingItemKey] = useState<string | null>(null);

  // 若所选服务器已被删除，自动回退到“全部服务器”视图
  useEffect(() => {
    if (selectedServerId !== 'ALL' && !servers.some((s) => s.id === selectedServerId)) {
      setSelectedServerId('ALL');
    }
  }, [selectedServerId, servers]);

  const reqIdRef = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const cachedServerUsersRef = useRef<Record<string, string>>({
    ...initialHistorySnap.serverUsers,
  });
  const lastFetchedAtRef = useRef(lastFetchedAt);
  lastFetchedAtRef.current = lastFetchedAt;
  const lastSyncedServerKeyRef = useRef<string | null>(
    initialHistorySnap.isFreshInSession ? serverKey : null
  );
  const lastHandledDirtyRef = useRef(playbackDirtyRevision);

  const favReqIdRef = useRef(0);
  const favItemsRef = useRef(favoriteItems);
  favItemsRef.current = favoriteItems;
  const favCachedServerUsersRef = useRef<Record<string, string>>({
    ...initialFavSnap.serverUsers,
  });
  const favLastFetchedAtRef = useRef(favoritesFetchedAt);
  favLastFetchedAtRef.current = favoritesFetchedAt;
  const favLastSyncedServerKeyRef = useRef<string | null>(
    initialFavSnap.isFreshInSession ? serverKey : null
  );
  const favLastHandledDirtyRef = useRef(favoritesDirtyRevision);
  const favLastHandledPlaybackDirtyRef = useRef(playbackDirtyRevision);

  useEffect(() => {
    if (servers.length === 0) {
      reqIdRef.current += 1;
      favReqIdRef.current += 1;
      cachedServerUsersRef.current = {};
      favCachedServerUsersRef.current = {};
      lastSyncedServerKeyRef.current = null;
      favLastSyncedServerKeyRef.current = null;
      setItems([]);
      setStats([]);
      setLastFetchedAt(0);
      setLoading(false);
      setRefreshing(false);
      setFavoriteItems([]);
      setFavoriteStats([]);
      setFavoritesFetchedAt(0);
      setFavoritesLoading(false);
      setFavoritesRefreshing(false);
      setContinueWatchingCache(null);
      setFavoritesCache(null);
      if (isActive) {
        navigate('/login');
      }
    }
  }, [isActive, servers.length, navigate, setContinueWatchingCache, setFavoritesCache]);

  const fetchHistory = useCallback(
    async (isManual = false) => {
      if (servers.length === 0) {
        cachedServerUsersRef.current = {};
        setItems([]);
        setStats([]);
        setLastFetchedAt(0);
        setContinueWatchingCache(null);
        setLoading(false);
        setRefreshing(false);
        return;
      }

      const reqId = ++reqIdRef.current;
      const serverById = new Map(servers.map((s) => [s.id, s]));
      const itemsByServer = new Map<string, EmbyItem[]>();
      const retainedUsers: Record<string, string> = {};
      let hadInvalidatedServers = false;

      for (const existingItem of itemsRef.current) {
        const sid = existingItem.ServerId;
        if (!sid) continue;
        const srv = serverById.get(sid);
        const cachedUid = cachedServerUsersRef.current[sid];
        if (!srv || !srv.userId || !srv.accessToken || cachedUid !== srv.userId) {
          hadInvalidatedServers = true;
          continue;
        }
        retainedUsers[sid] = srv.userId;
        const updatedItem =
          existingItem.ServerUrl === srv.url && existingItem.ServerName === srv.name
            ? existingItem
            : { ...existingItem, ServerUrl: srv.url, ServerName: srv.name };
        const list = itemsByServer.get(sid) || [];
        list.push(updatedItem);
        itemsByServer.set(sid, list);
      }

      const hasCachedDisplay = itemsByServer.size > 0;
      if (isManual || hasCachedDisplay) {
        setRefreshing(true);
        setLoading(false);
      } else {
        setLoading(true);
      }

      const statsByServer = new Map<string, FederatedHistoryServerStat>();
      const buildMergedItems = () => {
        const merged: EmbyItem[] = [];
        for (const list of itemsByServer.values()) {
          merged.push(...list);
        }
        merged.sort(comparePlaybackRecency);
        return merged;
      };

      if (hadInvalidatedServers) {
        setItems(buildMergedItems());
      }

      try {
        const targets: FederatedServerTarget[] = servers.map((s) => ({
          id: s.id,
          name: s.name,
          url: s.url,
          userId: s.userId,
          accessToken: s.accessToken,
        }));

        const res = await getFederatedPlaybackHistory(targets, 36, {
          timeoutMs: 10000,
          onServerResult: ({ stat, items: srvItems }) => {
            if (reqId !== reqIdRef.current) return;
            statsByServer.set(stat.serverId, stat);
            if (stat.ok) {
              itemsByServer.set(stat.serverId, srvItems);
              const srv = serverById.get(stat.serverId);
              if (srv?.userId) {
                retainedUsers[stat.serverId] = srv.userId;
              }
            }
            const nextItems = buildMergedItems();
            setItems(nextItems);
            setStats(Array.from(statsByServer.values()));
            if (nextItems.length > 0 || statsByServer.size >= targets.length) {
              setLoading(false);
            }
          },
        });
        if (reqId !== reqIdRef.current) return;

        for (const st of res.stats) {
          statsByServer.set(st.serverId, st);
        }
        const finalItems = buildMergedItems();
        const finalStats = Array.from(statsByServer.values());
        const anySucceeded = finalStats.some((st) => st.ok);
        const now = Date.now();

        cachedServerUsersRef.current = { ...retainedUsers };
        setItems(finalItems);
        setStats(finalStats);
        if (anySucceeded || !hasCachedDisplay || hadInvalidatedServers) {
          const nextFetchedAt = anySucceeded ? now : lastFetchedAtRef.current;
          if (anySucceeded) {
            setLastFetchedAt(now);
          }
          setContinueWatchingCache({
            serverKey,
            serverUsers: { ...retainedUsers },
            items: finalItems,
            stats: finalStats,
            fetchedAt: nextFetchedAt,
          });
        }
      } catch (err) {
        if (reqId !== reqIdRef.current) return;
        console.error('[ContinueWatchingPage] 获取多服播放记录失败:', err);
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [servers, serverKey, setContinueWatchingCache]
  );

  const fetchFavorites = useCallback(
    async (isManual = false) => {
      if (servers.length === 0) {
        favCachedServerUsersRef.current = {};
        setFavoriteItems([]);
        setFavoriteStats([]);
        setFavoritesFetchedAt(0);
        setFavoritesCache(null);
        setFavoritesLoading(false);
        setFavoritesRefreshing(false);
        return;
      }

      const reqId = ++favReqIdRef.current;
      const serverById = new Map(servers.map((s) => [s.id, s]));
      const itemsByServer = new Map<string, EmbyItem[]>();
      const retainedUsers: Record<string, string> = {};
      let hadInvalidatedServers = false;

      for (const existingItem of favItemsRef.current) {
        const sid = existingItem.ServerId;
        if (!sid) continue;
        const srv = serverById.get(sid);
        const cachedUid = favCachedServerUsersRef.current[sid];
        if (!srv || !srv.userId || !srv.accessToken || cachedUid !== srv.userId) {
          hadInvalidatedServers = true;
          continue;
        }
        retainedUsers[sid] = srv.userId;
        const updatedItem =
          existingItem.ServerUrl === srv.url && existingItem.ServerName === srv.name
            ? existingItem
            : { ...existingItem, ServerUrl: srv.url, ServerName: srv.name };
        const list = itemsByServer.get(sid) || [];
        list.push(updatedItem);
        itemsByServer.set(sid, list);
      }

      const hasCachedDisplay = itemsByServer.size > 0;
      if (isManual || hasCachedDisplay) {
        setFavoritesRefreshing(true);
        setFavoritesLoading(false);
      } else {
        setFavoritesLoading(true);
      }

      const statsByServer = new Map<string, FederatedHistoryServerStat>();
      const buildMergedFavorites = () => {
        const merged: EmbyItem[] = [];
        for (const list of itemsByServer.values()) {
          merged.push(...list);
        }
        merged.sort(compareFavoriteWatchlistItems);
        return merged;
      };

      if (hadInvalidatedServers) {
        setFavoriteItems(buildMergedFavorites());
      }

      try {
        const targets: FederatedServerTarget[] = servers.map((s) => ({
          id: s.id,
          name: s.name,
          url: s.url,
          userId: s.userId,
          accessToken: s.accessToken,
        }));

        const res = await getFederatedFavoriteVideoItems(targets, 60, {
          timeoutMs: 10000,
          onServerResult: ({ stat, items: srvItems }) => {
            if (reqId !== favReqIdRef.current) return;
            statsByServer.set(stat.serverId, stat);
            if (stat.ok) {
              itemsByServer.set(stat.serverId, srvItems);
              const srv = serverById.get(stat.serverId);
              if (srv?.userId) {
                retainedUsers[stat.serverId] = srv.userId;
              }
            }
            const nextItems = buildMergedFavorites();
            setFavoriteItems(nextItems);
            setFavoriteStats(Array.from(statsByServer.values()));
            if (nextItems.length > 0 || statsByServer.size >= targets.length) {
              setFavoritesLoading(false);
            }
          },
        });
        if (reqId !== favReqIdRef.current) return;

        for (const st of res.stats) {
          statsByServer.set(st.serverId, st);
        }
        const finalItems = buildMergedFavorites();
        const finalStats = Array.from(statsByServer.values());
        const anySucceeded = finalStats.some((st) => st.ok);
        const now = Date.now();

        favCachedServerUsersRef.current = { ...retainedUsers };
        setFavoriteItems(finalItems);
        setFavoriteStats(finalStats);
        if (anySucceeded || !hasCachedDisplay || hadInvalidatedServers) {
          const nextFetchedAt = anySucceeded ? now : favLastFetchedAtRef.current;
          if (anySucceeded) {
            setFavoritesFetchedAt(now);
          }
          setFavoritesCache({
            serverKey,
            serverUsers: { ...retainedUsers },
            items: finalItems,
            stats: finalStats,
            fetchedAt: nextFetchedAt,
          });
        }
      } catch (err) {
        if (reqId !== favReqIdRef.current) return;
        console.error('[ContinueWatchingPage] 获取多服追剧收藏失败:', err);
      } finally {
        if (reqId === favReqIdRef.current) {
          setFavoritesLoading(false);
          setFavoritesRefreshing(false);
        }
      }
    },
    [servers, serverKey, setFavoritesCache]
  );

  // 观看记录自动同步
  useEffect(() => {
    if (!isActive || servers.length === 0) return;

    const serverChanged = lastSyncedServerKeyRef.current !== serverKey;
    const dirtyChanged = lastHandledDirtyRef.current !== playbackDirtyRevision;
    const cacheExpired =
      lastFetchedAtRef.current > 0 &&
      Date.now() - lastFetchedAtRef.current >= HISTORY_CACHE_TTL_MS;
    if (!serverChanged && !dirtyChanged && !cacheExpired) return;

    lastSyncedServerKeyRef.current = serverKey;
    lastHandledDirtyRef.current = playbackDirtyRevision;
    fetchHistory(false);
  }, [isActive, servers.length, serverKey, playbackDirtyRevision, fetchHistory]);

  // 追剧与收藏按需自动同步（进入收藏标签或收藏状态变更时触发）
  useEffect(() => {
    if (!isActive || servers.length === 0) return;
    if (sectionTab !== 'favorites') return;

    const serverChanged = favLastSyncedServerKeyRef.current !== serverKey;
    const favDirtyChanged = favLastHandledDirtyRef.current !== favoritesDirtyRevision;
    const playbackDirtyChanged = favLastHandledPlaybackDirtyRef.current !== playbackDirtyRevision;
    const cacheExpired =
      favLastFetchedAtRef.current > 0 &&
      Date.now() - favLastFetchedAtRef.current >= HISTORY_CACHE_TTL_MS;
    if (!serverChanged && !favDirtyChanged && !playbackDirtyChanged && !cacheExpired) return;

    favLastSyncedServerKeyRef.current = serverKey;
    favLastHandledDirtyRef.current = favoritesDirtyRevision;
    favLastHandledPlaybackDirtyRef.current = playbackDirtyRevision;
    fetchFavorites(false);
  }, [
    isActive,
    sectionTab,
    servers.length,
    serverKey,
    favoritesDirtyRevision,
    playbackDirtyRevision,
    fetchFavorites,
  ]);

  const syncServerIfNeeded = (item: EmbyItem): SavedServer | null => {
    if (item.ServerId && item.ServerId !== currentServer?.id) {
      const target = servers.find((s) => s.id === item.ServerId);
      if (target) {
        clearMediaCache();
        setCurrentServer(target.id);
        return target;
      }
    }
    return currentServer;
  };

  const handleOpenDetail = (item: EmbyItem) => {
    syncServerIfNeeded(item);
    navigate(`/detail/${item.Id}`, { state: { previewItem: item } });
  };

  const handlePlayItem = async (item: EmbyItem) => {
    if (item.Type === 'Series') {
      handleOpenDetail(item);
      return;
    }

    const key = `${item.ServerId || ''}_${item.Id}`;
    if (playingItemKey !== null) return;

    const targetServer = item.ServerId
      ? servers.find((s) => s.id === item.ServerId) || null
      : currentServer;
    if (!targetServer) return;

    try {
      setPlayingItemKey(key);
      const engineType = usePlayerStore.getState().engineType;
      const session = await fetchAndPreparePlaybackSession(
        targetServer,
        item.Id,
        engineType,
        item
      );
      syncServerIfNeeded(item);
      setPlaybackContext(session);
      navigate(`/player/${item.Id}`);
    } catch (err: any) {
      window.dispatchEvent(
        new CustomEvent('nocta:toast', {
          detail: {
            message: `无法起播: ${err?.message || '请检查服务器连接状态'}`,
            type: 'error',
          },
        })
      );
    } finally {
      setPlayingItemKey(null);
    }
  };

  // 响应全局右键菜单（标记已看/取消收藏/移除继续观看）原地更新列表状态
  useEffect(() => {
    const onUserDataChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<MediaUserDataChangedDetail>).detail;
      if (!detail) return;
      const matches = (it: EmbyItem) => {
        const srvId = it.ServerId || currentServer?.id;
        if (detail.serverId && srvId && detail.serverId !== srvId) return false;
        return (
          it.Id === detail.itemId ||
          (detail.secondaryItemId && it.Id === detail.secondaryItemId) ||
          (it.SeriesId && it.SeriesId === detail.itemId)
        );
      };

      setItems((prev) =>
        prev.map((it) =>
          matches(it)
            ? { ...it, UserData: { ...(it.UserData || {}), ...detail.patch } }
            : it
        )
      );
      setFavoriteItems((prev) => {
        if (detail.patch.IsFavorite === false) {
          return prev.filter((it) => !matches(it));
        }
        return prev.map((it) =>
          matches(it)
            ? { ...it, UserData: { ...(it.UserData || {}), ...detail.patch } }
            : it
        );
      });
    };
    window.addEventListener(MEDIA_USER_DATA_CHANGED_EVENT, onUserDataChanged);
    return () => window.removeEventListener(MEDIA_USER_DATA_CHANGED_EVENT, onUserDataChanged);
  }, [currentServer?.id]);

  const handleRemoveFavorite = async (item: EmbyItem) => {
    const key = `${item.ServerId || ''}_${item.Id}`;
    if (removingFavKey !== null) return;
    const targetServer = item.ServerId
      ? servers.find((s) => s.id === item.ServerId) || null
      : currentServer;
    if (!targetServer) return;

    const prevItems = favoriteItems;
    const nextItems = prevItems.filter(
      (it) => !(it.Id === item.Id && (it.ServerId || '') === (item.ServerId || ''))
    );

    setRemovingFavKey(key);
    setFavoriteItems(nextItems);
    try {
      await setVideoItemFavorite(
        targetServer.url,
        targetServer.userId,
        item.Id,
        false,
        targetServer.accessToken
      );
      setFavoritesCache({
        serverKey,
        serverUsers: { ...favCachedServerUsersRef.current },
        items: nextItems,
        stats: favoriteStats,
        fetchedAt: favLastFetchedAtRef.current || Date.now(),
      });
      const cachedDetailKey = buildServerScopedKey(targetServer.id, item.Id);
      const cachedDetail = detailPageCache.get(cachedDetailKey)?.data;
      if (cachedDetail) {
        detailPageCache.set(cachedDetailKey, {
          ...cachedDetail,
          item:
            cachedDetail.item.Id === item.Id
              ? {
                  ...cachedDetail.item,
                  UserData: { ...(cachedDetail.item.UserData || {}), IsFavorite: false },
                }
              : cachedDetail.item,
        });
      }
    } catch (err: any) {
      setFavoriteItems(prevItems);
      window.dispatchEvent(
        new CustomEvent('nocta:toast', {
          detail: {
            message: `取消收藏失败: ${err?.message || '请检查服务器连接状态'}`,
            type: 'error',
          },
        })
      );
    } finally {
      setRemovingFavKey(null);
    }
  };

  const isFavoritesView = sectionTab === 'favorites';
  const activeStats = isFavoritesView ? favoriteStats : stats;
  const activeItems = isFavoritesView ? favoriteItems : items;
  const activeLoading = isFavoritesView ? favoritesLoading : loading;
  const activeRefreshing = isFavoritesView ? favoritesRefreshing : refreshing;
  const activeFetchedAt = isFavoritesView ? favoritesFetchedAt : lastFetchedAt;

  const failedStats = useMemo(() => activeStats.filter((s) => !s.ok), [activeStats]);

  const filteredHistoryByServer = useMemo(() => {
    if (selectedServerId === 'ALL') return items;
    return items.filter((it) => it.ServerId === selectedServerId);
  }, [items, selectedServerId]);

  const historyStatusCounts = useMemo(() => {
    let inProgress = 0;
    let nextUp = 0;
    let completed = 0;
    for (const it of filteredHistoryByServer) {
      if (isItemInProgress(it)) {
        inProgress += 1;
      } else if (isItemNextUp(it)) {
        nextUp += 1;
      } else {
        completed += 1;
      }
    }
    return {
      all: filteredHistoryByServer.length,
      in_progress: inProgress,
      next_up: nextUp,
      completed,
    };
  }, [filteredHistoryByServer]);

  const totalNextUpCount = useMemo(
    () => items.filter((it) => isItemNextUp(it)).length,
    [items]
  );

  const displayedHistoryItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return filteredHistoryByServer.filter((it) => {
      if (statusFilter === 'in_progress' && !isItemInProgress(it)) return false;
      if (statusFilter === 'next_up' && !isItemNextUp(it)) return false;
      if (statusFilter === 'completed' && (isItemInProgress(it) || isItemNextUp(it))) return false;
      if (!q) return true;
      return (
        (it.Name || '').toLowerCase().includes(q) ||
        (it.SeriesName || '').toLowerCase().includes(q) ||
        (it.Overview || '').toLowerCase().includes(q) ||
        (it.ServerName || '').toLowerCase().includes(q)
      );
    });
  }, [filteredHistoryByServer, statusFilter, searchQuery]);

  const filteredFavoritesByServer = useMemo(() => {
    if (selectedServerId === 'ALL') return favoriteItems;
    return favoriteItems.filter((it) => it.ServerId === selectedServerId);
  }, [favoriteItems, selectedServerId]);

  const favoriteStatusCounts = useMemo(() => {
    let unwatched = 0;
    let series = 0;
    let movie = 0;
    for (const it of filteredFavoritesByServer) {
      if (hasFavoriteUnwatched(it)) unwatched += 1;
      if (it.Type === 'Series') series += 1;
      if (it.Type === 'Movie') movie += 1;
    }
    return {
      all: filteredFavoritesByServer.length,
      unwatched,
      series,
      movie,
    };
  }, [filteredFavoritesByServer]);

  const displayedFavoriteItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return filteredFavoritesByServer.filter((it) => {
      if (favoriteFilter === 'unwatched' && !hasFavoriteUnwatched(it)) return false;
      if (favoriteFilter === 'series' && it.Type !== 'Series') return false;
      if (favoriteFilter === 'movie' && it.Type !== 'Movie') return false;
      if (!q) return true;
      return (
        (it.Name || '').toLowerCase().includes(q) ||
        (it.OriginalTitle || '').toLowerCase().includes(q) ||
        (it.Overview || '').toLowerCase().includes(q) ||
        (it.ServerName || '').toLowerCase().includes(q)
      );
    });
  }, [filteredFavoritesByServer, favoriteFilter, searchQuery]);

  const handleManualRefresh = () => {
    if (isFavoritesView) {
      fetchFavorites(true);
    } else {
      fetchHistory(true);
    }
  };

  return (
    <div className="w-full py-6 px-8 max-w-6xl mx-auto space-y-6 pb-20">
      {/* 顶部标题、视图切换与刷新 */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-bold tracking-tight text-white flex items-center space-x-2.5">
            {isFavoritesView ? (
              <Heart className="w-5 h-5 text-rose-400 fill-rose-400/25" />
            ) : (
              <History className="w-5 h-5 text-[#38BDF8]" />
            )}
            <span>{isFavoritesView ? '追剧与收藏' : '继续观看与最近播放'}</span>
          </h1>
          <p className="text-xs text-slate-400">
            {isFavoritesView
              ? `共 ${favoriteItems.length} 部追剧/收藏`
              : `共 ${items.length} 条观看与待播记录`}
            {activeRefreshing
              ? ' · 正在后台同步最新记录...'
              : activeFetchedAt > 0
              ? ` · 上次同步 ${formatCacheAge(activeFetchedAt)}`
              : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 self-start sm:self-auto">
          {/* 一级视图切换：观看记录 / 追剧与收藏 */}
          <div className="flex items-center bg-black/35 p-1 rounded-xl border border-white/[0.08]">
            <button
              type="button"
              onClick={() => setSectionTab('history')}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer inline-flex items-center space-x-1.5 ${
                !isFavoritesView
                  ? 'bg-primary text-white shadow'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>观看记录</span>
              {totalNextUpCount > 0 && (
                <span
                  className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono leading-none ${
                    !isFavoritesView
                      ? 'bg-white/20 text-white'
                      : 'bg-sky-500/20 text-sky-300'
                  }`}
                  title={`${totalNextUpCount} 部剧集有待播下一集`}
                >
                  +{totalNextUpCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setSectionTab('favorites')}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer inline-flex items-center space-x-1.5 ${
                isFavoritesView
                  ? 'bg-primary text-white shadow'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              <Heart className="w-3.5 h-3.5" />
              <span>追剧与收藏</span>
              {favoriteItems.length > 0 && (
                <span className="text-[10px] font-mono opacity-80">
                  ({favoriteItems.length})
                </span>
              )}
            </button>
          </div>

          {failedStats.length > 0 && (
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-200/90">
              <TriangleAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>部分服务器暂未同步</span>
              <InfoHint
                align="right"
                placement="bottom"
                content={
                  <div className="space-y-1">
                    {failedStats.map((s) => (
                      <div key={s.serverId}>
                        {s.serverName}
                        {s.error ? `：${s.error}` : ''}
                      </div>
                    ))}
                  </div>
                }
              />
            </div>
          )}

          <button
            onClick={handleManualRefresh}
            disabled={activeRefreshing || activeLoading}
            className="px-3.5 py-2 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] text-slate-200 hover:text-white border border-white/[0.08] text-xs font-medium transition inline-flex items-center space-x-2 cursor-pointer disabled:opacity-50"
            title={isFavoritesView ? '刷新追剧与收藏' : '刷新播放记录'}
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${activeRefreshing ? 'animate-spin text-primary' : ''}`}
            />
            <span>{activeRefreshing ? '同步中...' : '刷新'}</span>
          </button>
        </div>
      </div>

      {/* 多服务器筛选与状态/搜索工具条 */}
      <div className="space-y-3 bg-white/[0.02] border border-white/[0.06] rounded-2xl p-3.5">
        {/* 服务器胶囊切换栏 */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 custom-scrollbar">
          <button
            onClick={() => setSelectedServerId('ALL')}
            className={`shrink-0 px-3 py-1.5 rounded-full text-xs font-medium transition border cursor-pointer inline-flex items-center space-x-1.5 ${
              selectedServerId === 'ALL'
                ? 'bg-[#38BDF8]/15 border-[#38BDF8] text-[#38BDF8]'
                : 'bg-white/[0.04] border-white/[0.08] text-slate-300 hover:bg-white/[0.08]'
            }`}
          >
            <Server className="w-3.5 h-3.5" />
            <span>全部服务器 ({activeItems.length})</span>
          </button>

          {servers.map((srv) => {
            const stat = activeStats.find((s) => s.serverId === srv.id);
            const isSelected = selectedServerId === srv.id;
            const isOnline = stat ? stat.ok : srv.lastTestOk !== false;
            const count = activeItems.filter((i) => i.ServerId === srv.id).length;

            return (
              <button
                key={srv.id}
                onClick={() => setSelectedServerId(srv.id)}
                className={`shrink-0 px-3 py-1.5 rounded-full text-xs font-medium transition border cursor-pointer inline-flex items-center space-x-2 ${
                  isSelected
                    ? 'bg-[#38BDF8]/15 border-[#38BDF8] text-[#38BDF8]'
                    : 'bg-white/[0.04] border-white/[0.08] text-slate-300 hover:bg-white/[0.08]'
                }`}
                title={stat?.error ? `${srv.name}: ${stat.error}` : srv.url}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isOnline ? 'bg-emerald-400' : 'bg-amber-400'
                  }`}
                />
                <span>{srv.name}</span>
                <span className="text-[11px] font-mono opacity-75">({count})</span>
              </button>
            );
          })}
        </div>

        {/* 状态筛选 + 搜索框 */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
          {!isFavoritesView ? (
            <div className="flex flex-wrap items-center bg-black/35 p-1 rounded-xl border border-white/[0.06] self-start">
              {(
                [
                  { id: 'all', label: `全部 (${historyStatusCounts.all})` },
                  { id: 'in_progress', label: `进行中 (${historyStatusCounts.in_progress})` },
                  { id: 'next_up', label: `待播下一集 (${historyStatusCounts.next_up})` },
                  { id: 'completed', label: `已看完 (${historyStatusCounts.completed})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                    statusFilter === tab.id
                      ? 'bg-primary text-white shadow'
                      : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          ) : (
            <div className="flex flex-wrap items-center bg-black/35 p-1 rounded-xl border border-white/[0.06] self-start">
              {(
                [
                  { id: 'all', label: `全部 (${favoriteStatusCounts.all})` },
                  { id: 'unwatched', label: `有未看 (${favoriteStatusCounts.unwatched})` },
                  { id: 'series', label: `剧集 (${favoriteStatusCounts.series})` },
                  { id: 'movie', label: `电影 (${favoriteStatusCounts.movie})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setFavoriteFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                    favoriteFilter === tab.id
                      ? 'bg-primary text-white shadow'
                      : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}

          <div className="relative w-full sm:w-72">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="筛选片名、剧名、服务器..."
              className="w-full bg-black/40 border border-white/10 rounded-xl pl-8 pr-8 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-primary"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                title="清除搜索"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 正文列表区 */}
      {activeLoading ? (
        <ContinueWatchingSkeleton count={6} />
      ) : !isFavoritesView ? (
        displayedHistoryItems.length === 0 ? (
          <div className="py-24 rounded-2xl border border-white/[0.06] bg-white/[0.02] flex flex-col items-center justify-center text-center px-6 space-y-2">
            <History className="w-8 h-8 text-slate-600 mb-1" />
            <p className="text-sm font-medium text-slate-300">暂无符合条件的播放记录</p>
            <p className="text-xs text-slate-500 max-w-md">
              {searchQuery || statusFilter !== 'all' || selectedServerId !== 'ALL'
                ? '试试清空搜索词或切换筛选条件。'
                : '观看影片后将自动记录在此；追更剧集更新新集时也会自动出现在「待播下一集」。'}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {displayedHistoryItems.map((item) => {
              const effectiveServerUrl = item.ServerUrl || currentServer?.url || '';
              const thumbUrl = buildContinueThumbnailUrl(item, effectiveServerUrl);
              const isEpisode = item.Type === 'Episode';
              const mainTitle = isEpisode ? item.SeriesName || item.Name : item.Name;
              const seasonNum = item.ParentIndexNumber ?? 1;
              const epNum = item.IndexNumber;
              const episodeTag = isEpisode
                ? `${
                    epNum !== undefined
                      ? `S${String(seasonNum).padStart(2, '0')}E${String(epNum).padStart(2, '0')}`
                      : '分集'
                  }${item.Name && item.Name !== mainTitle ? ` · ${item.Name}` : ''}`
                : item.ProductionYear
                ? String(item.ProductionYear)
                : '';

              const posSec = ticksToSeconds(item.UserData?.PlaybackPositionTicks || 0);
              const totalSec = ticksToSeconds(item.RunTimeTicks || 0);
              const progressPercent =
                totalSec > 0 && posSec > 0
                  ? Math.min(100, Math.round((posSec / totalSec) * 100))
                  : 0;
              const remainingMin =
                posSec > 0 && totalSec > posSec
                  ? Math.max(1, Math.round((totalSec - posSec) / 60))
                  : 0;
              const inProgress = isItemInProgress(item);
              const nextUp = isItemNextUp(item);
              const newlyAdded = nextUp && isNewlyAddedNextUp(item);
              const relativePlayed = formatRelativePlayedTime(item.UserData?.LastPlayedDate);
              const fullPlayedTitle = formatFullDateTime(item.UserData?.LastPlayedDate);
              const relativeCreated = nextUp ? formatRelativePlayedTime(item.DateCreated) : '';
              const fullCreatedTitle = nextUp ? formatFullDateTime(item.DateCreated) : '';
              const seriesBadge = formatSeriesEpisodeBadge(item);
              const itemKey = `${item.ServerId || ''}_${item.Id}`;
              const isThisPlaying = playingItemKey === itemKey;

              return (
                <div
                  key={itemKey}
                  onContextMenu={(e) =>
                    openMediaContextMenu(e, {
                      kind: 'video',
                      item,
                      onQuickPlay: handlePlayItem,
                    })
                  }
                  className="cv-auto-card group rounded-2xl bg-[#131826]/80 hover:bg-[#171d2e] border border-white/[0.08] hover:border-[#38BDF8]/40 p-3.5 transition-all duration-200 flex flex-col md:flex-row items-stretch md:items-center gap-4 shadow-md shadow-black/25"
                >
                  {/* 1. 左侧 16:9 剧照 */}
                  <button
                    type="button"
                    onClick={() => handlePlayItem(item)}
                    disabled={playingItemKey !== null}
                    className="preserve-dark relative w-full md:w-52 lg:w-56 aspect-video rounded-xl overflow-hidden bg-black/60 shrink-0 border border-white/10 cursor-pointer group/thumb text-left disabled:cursor-wait"
                    title={`点击立即播放「${mainTitle}」`}
                  >
                    {thumbUrl ? (
                      <img
                        key={thumbUrl}
                        src={thumbUrl}
                        alt={mainTitle}
                        loading="lazy"
                        decoding="async"
                        className="w-full h-full object-cover transition-transform duration-300 group-hover/thumb:scale-105"
                        onError={(e) => {
                          const target = e.currentTarget;
                          const step = target.dataset.fallbackStep;
                          if (step === 'done') return;
                          if (!step) {
                            const noWebp = stripImageFormatWebp(target.src);
                            if (noWebp) {
                              target.dataset.fallbackStep = '1';
                              target.src = noWebp;
                              return;
                            }
                          }
                          target.dataset.fallbackStep = 'done';
                          target.src =
                            'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="100%" height="100%" fill="%23131826"/><text x="50%" y="50%" fill="%2364748B" font-family="sans-serif" font-size="13" text-anchor="middle" dominant-baseline="middle">暂无封面</text></svg>';
                        }}
                      />
                    ) : (
                      <div className="w-full h-full bg-[#131826] flex items-center justify-center text-xs text-slate-500">
                        暂无封面
                      </div>
                    )}

                    <div className="absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/80 to-transparent pointer-events-none" />

                    {/* 左上角服务器微标 */}
                    {item.ServerName && (
                      <div className="absolute top-2 left-2 px-2 py-0.5 rounded-md bg-black/75 backdrop-blur-md border border-white/15 text-[10px] font-medium text-sky-300 flex items-center space-x-1 max-w-[140px] truncate">
                        <Server className="w-2.5 h-2.5 shrink-0" />
                        <span className="truncate">{item.ServerName}</span>
                      </div>
                    )}

                    {/* 右上角待播/新集微标 */}
                    {nextUp && (
                      <div
                        className={`absolute top-2 right-2 px-2 py-0.5 rounded-md backdrop-blur-md border text-[10px] font-semibold flex items-center space-x-1 ${
                          newlyAdded
                            ? 'bg-emerald-500/85 border-emerald-300/40 text-slate-950'
                            : 'bg-sky-500/85 border-sky-300/40 text-slate-950'
                        }`}
                      >
                        <Sparkles className="w-2.5 h-2.5 shrink-0" />
                        <span>{newlyAdded ? '新集更新' : '下一集'}</span>
                      </div>
                    )}

                    {/* 右下角时长 */}
                    {totalSec > 0 && (
                      <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded-md bg-black/80 backdrop-blur-md border border-white/10 text-[10px] font-mono text-slate-200 tabular-nums inline-flex items-center">
                        <span>{formatClockTime(totalSec)}</span>
                      </div>
                    )}

                    {/* 居中播放悬浮按钮 */}
                    <div className="absolute inset-0 bg-black/35 opacity-0 group-hover/thumb:opacity-100 transition-opacity flex items-center justify-center">
                      <div className="w-10 h-10 rounded-full bg-[#38BDF8] text-slate-950 flex items-center justify-center shadow-lg shadow-sky-500/35">
                        {isThisPlaying ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Play className="w-4 h-4 fill-current ml-0.5" />
                        )}
                      </div>
                    </div>

                    {/* 底部进度条 */}
                    {progressPercent > 0 && (
                      <div className="absolute bottom-0 inset-x-0 h-1 bg-white/20">
                        <div
                          className="h-full bg-[#38BDF8]"
                          style={{ width: `${progressPercent}%` }}
                        />
                      </div>
                    )}
                  </button>

                  {/* 2. 中部详情区 */}
                  <div className="flex-1 min-w-0 flex flex-col justify-between space-y-2 py-0.5">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-md bg-white/[0.06] border border-white/[0.08] text-[10px] text-slate-300 font-medium">
                          {isEpisode ? (
                            <Tv className="w-3 h-3 text-sky-400" />
                          ) : (
                            <Film className="w-3 h-3 text-indigo-400" />
                          )}
                          <span>{isEpisode ? '剧集' : '电影'}</span>
                        </span>

                        <h2
                          onClick={() => handleOpenDetail(item)}
                          className="text-base font-bold text-slate-50 hover:text-[#38BDF8] transition-colors truncate cursor-pointer max-w-full"
                          title={mainTitle}
                        >
                          {mainTitle}
                        </h2>

                        {episodeTag && (
                          <span className="text-xs font-mono font-semibold text-sky-300 bg-sky-500/15 border border-sky-400/25 px-2 py-0.5 rounded-md truncate max-w-xs">
                            {episodeTag}
                          </span>
                        )}

                        {seriesBadge && !episodeTag && (
                          <span className="text-[11px] font-mono text-slate-300 bg-white/[0.06] px-2 py-0.5 rounded-md">
                            {seriesBadge}
                          </span>
                        )}
                      </div>

                      {item.Overview ? (
                        <p
                          className="text-xs text-slate-300/90 line-clamp-2 leading-relaxed"
                          title={item.Overview}
                        >
                          {item.Overview}
                        </p>
                      ) : (
                        <p className="text-xs text-slate-500 italic">暂无简介信息</p>
                      )}
                    </div>

                    {/* 底部状态与元数据行 */}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-slate-400 pt-1">
                      {inProgress ? (
                        <span className="inline-flex items-center space-x-1.5 text-sky-300 font-medium tabular-nums">
                          <Clock className="w-3.5 h-3.5 text-sky-400" />
                          <span>
                            观看至 {formatClockTime(posSec)}
                            {totalSec > 0
                              ? ` / ${formatClockTime(totalSec)} (${progressPercent}%)`
                              : ''}
                            {remainingMin > 0 ? ` · 剩余约 ${remainingMin} 分钟` : ''}
                          </span>
                        </span>
                      ) : nextUp ? (
                        <span
                          className={`inline-flex items-center space-x-1.5 font-medium ${
                            newlyAdded ? 'text-emerald-300' : 'text-sky-300'
                          }`}
                          title={fullCreatedTitle ? `入库时间：${fullCreatedTitle}` : undefined}
                        >
                          <Sparkles
                            className={`w-3.5 h-3.5 ${
                              newlyAdded ? 'text-emerald-400' : 'text-sky-400'
                            }`}
                          />
                          <span>
                            {newlyAdded
                              ? `新集已更新${relativeCreated ? ` · ${relativeCreated}入库` : ''}`
                              : '待播下一集'}
                          </span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center space-x-1 text-emerald-300 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                          <span>已看完</span>
                        </span>
                      )}

                      {relativePlayed && (
                        <span
                          className="inline-flex items-center space-x-1 text-slate-400"
                          title={fullPlayedTitle || undefined}
                        >
                          <History className="w-3.5 h-3.5 text-slate-500" />
                          <span>{nextUp ? `上次追剧 ${relativePlayed}` : `${relativePlayed}播放`}</span>
                        </span>
                      )}

                      {item.ServerName && (
                        <span className="inline-flex items-center space-x-1 text-slate-400">
                          <Server className="w-3.5 h-3.5 text-slate-500" />
                          <span>{item.ServerName}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* 3. 右侧快捷操作 */}
                  <div className="flex md:flex-col items-center md:items-stretch justify-end gap-2 shrink-0 pt-2 md:pt-0 border-t md:border-t-0 border-white/[0.06]">
                    <button
                      onClick={() => handlePlayItem(item)}
                      disabled={playingItemKey !== null}
                      className="flex-1 md:flex-none px-4 py-2 rounded-xl bg-[#38BDF8] hover:bg-[#0ea5e9] text-slate-950 font-bold text-xs transition flex items-center justify-center space-x-1.5 shadow-lg shadow-sky-500/20 cursor-pointer disabled:opacity-50"
                    >
                      {isThisPlaying ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Play className="w-3.5 h-3.5 fill-current" />
                      )}
                      <span>
                        {isThisPlaying
                          ? '加载中...'
                          : inProgress
                          ? '继续播放'
                          : nextUp
                          ? '播放下一集'
                          : '重新播放'}
                      </span>
                    </button>

                    <button
                      onClick={() => handleOpenDetail(item)}
                      className="flex-1 md:flex-none px-4 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 hover:text-white border border-white/[0.08] font-medium text-xs transition flex items-center justify-center space-x-1.5 cursor-pointer"
                    >
                      <Info className="w-3.5 h-3.5" />
                      <span>{isEpisode ? '剧集详情' : '影片详情'}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : displayedFavoriteItems.length === 0 ? (
        <div className="py-24 rounded-2xl border border-white/[0.06] bg-white/[0.02] flex flex-col items-center justify-center text-center px-6 space-y-2">
          <Heart className="w-8 h-8 text-slate-600 mb-1" />
          <p className="text-sm font-medium text-slate-300">
            {searchQuery || favoriteFilter !== 'all' || selectedServerId !== 'ALL'
              ? '暂无符合条件的追剧或收藏'
              : '还没有收藏任何剧集或电影'}
          </p>
          <p className="text-xs text-slate-500 max-w-md">
            {searchQuery || favoriteFilter !== 'all' || selectedServerId !== 'ALL'
              ? '试试清空搜索词或切换筛选条件。'
              : '在任意剧集或电影详情页点击「追剧 / 收藏」，即可同步至 Emby 并在此跨服追踪更新与未看集数。'}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {displayedFavoriteItems.map((item) => {
            const effectiveServerUrl = item.ServerUrl || currentServer?.url || '';
            const thumbUrl = buildContinueThumbnailUrl(item, effectiveServerUrl);
            const isSeries = item.Type === 'Series';
            const unplayedCount = item.UserData?.UnplayedItemCount ?? 0;
            const isContinuing = (item.Status || '').toLowerCase() === 'continuing';
            const seriesBadge = isSeries ? formatSeriesEpisodeBadge(item) : null;
            const yearLabel = item.ProductionYear ? String(item.ProductionYear) : '';
            const posSec = ticksToSeconds(item.UserData?.PlaybackPositionTicks || 0);
            const totalSec = ticksToSeconds(item.RunTimeTicks || 0);
            const progressPercent =
              !isSeries && totalSec > 0 && posSec > 0
                ? Math.min(100, Math.round((posSec / totalSec) * 100))
                : 0;
            const movieInProgress = !isSeries && isItemInProgress(item);
            const relativeActivity = formatRelativePlayedTime(
              item.UserData?.LastPlayedDate || item.DateCreated
            );
            const itemKey = `${item.ServerId || ''}_${item.Id}`;
            const isThisPlaying = playingItemKey === itemKey;
            const isRemoving = removingFavKey === itemKey;

            return (
              <div
                key={itemKey}
                onContextMenu={(e) =>
                  openMediaContextMenu(e, {
                    kind: 'video',
                    item,
                    onQuickPlay: isSeries ? undefined : handlePlayItem,
                  })
                }
                className="cv-auto-card group rounded-2xl bg-[#131826]/80 hover:bg-[#171d2e] border border-white/[0.08] hover:border-[#38BDF8]/40 p-3.5 transition-all duration-200 flex flex-col md:flex-row items-stretch md:items-center gap-4 shadow-md shadow-black/25"
              >
                {/* 1. 左侧 16:9 剧照 */}
                <button
                  type="button"
                  onClick={() => (isSeries ? handleOpenDetail(item) : handlePlayItem(item))}
                  disabled={playingItemKey !== null}
                  className="preserve-dark relative w-full md:w-52 lg:w-56 aspect-video rounded-xl overflow-hidden bg-black/60 shrink-0 border border-white/10 cursor-pointer group/thumb text-left disabled:cursor-wait"
                  title={isSeries ? `查看「${item.Name}」剧集详情` : `点击播放「${item.Name}」`}
                >
                  {thumbUrl ? (
                    <img
                      key={thumbUrl}
                      src={thumbUrl}
                      alt={item.Name}
                      loading="lazy"
                      decoding="async"
                      className="w-full h-full object-cover transition-transform duration-300 group-hover/thumb:scale-105"
                      onError={(e) => {
                        const target = e.currentTarget;
                        const step = target.dataset.fallbackStep;
                        if (step === 'done') return;
                        if (!step) {
                          const noWebp = stripImageFormatWebp(target.src);
                          if (noWebp) {
                            target.dataset.fallbackStep = '1';
                            target.src = noWebp;
                            return;
                          }
                        }
                        target.dataset.fallbackStep = 'done';
                        target.src =
                          'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="100%" height="100%" fill="%23131826"/><text x="50%" y="50%" fill="%2364748B" font-family="sans-serif" font-size="13" text-anchor="middle" dominant-baseline="middle">暂无封面</text></svg>';
                      }}
                    />
                  ) : (
                    <div className="w-full h-full bg-[#131826] flex items-center justify-center text-xs text-slate-500">
                      暂无封面
                    </div>
                  )}

                  <div className="absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/80 to-transparent pointer-events-none" />

                  {item.ServerName && (
                    <div className="absolute top-2 left-2 px-2 py-0.5 rounded-md bg-black/75 backdrop-blur-md border border-white/15 text-[10px] font-medium text-sky-300 flex items-center space-x-1 max-w-[140px] truncate">
                      <Server className="w-2.5 h-2.5 shrink-0" />
                      <span className="truncate">{item.ServerName}</span>
                    </div>
                  )}

                  {isSeries && unplayedCount > 0 ? (
                    <div className="absolute top-2 right-2 px-2 py-0.5 rounded-md bg-emerald-500/85 backdrop-blur-md border border-emerald-300/40 text-[10px] font-semibold text-slate-950 tabular-nums">
                      {unplayedCount} 集未看
                    </div>
                  ) : isSeries && isContinuing ? (
                    <div className="absolute top-2 right-2 px-2 py-0.5 rounded-md bg-black/75 backdrop-blur-md border border-white/15 text-[10px] font-medium text-sky-200">
                      已追平
                    </div>
                  ) : null}

                  <div className="absolute inset-0 bg-black/35 opacity-0 group-hover/thumb:opacity-100 transition-opacity flex items-center justify-center">
                    <div className="w-10 h-10 rounded-full bg-[#38BDF8] text-slate-950 flex items-center justify-center shadow-lg shadow-sky-500/35">
                      {isThisPlaying ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : isSeries ? (
                        <ChevronRight className="w-5 h-5" />
                      ) : (
                        <Play className="w-4 h-4 fill-current ml-0.5" />
                      )}
                    </div>
                  </div>

                  {progressPercent > 0 && (
                    <div className="absolute bottom-0 inset-x-0 h-1 bg-white/20">
                      <div
                        className="h-full bg-[#38BDF8]"
                        style={{ width: `${progressPercent}%` }}
                      />
                    </div>
                  )}
                </button>

                {/* 2. 中部详情区 */}
                <div className="flex-1 min-w-0 flex flex-col justify-between space-y-2 py-0.5">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-md bg-white/[0.06] border border-white/[0.08] text-[10px] text-slate-300 font-medium">
                        {isSeries ? (
                          <Tv className="w-3 h-3 text-sky-400" />
                        ) : (
                          <Film className="w-3 h-3 text-indigo-400" />
                        )}
                        <span>{isSeries ? '追剧' : '电影'}</span>
                      </span>

                      <h2
                        onClick={() => handleOpenDetail(item)}
                        className="text-base font-bold text-slate-50 hover:text-[#38BDF8] transition-colors truncate cursor-pointer max-w-full"
                        title={item.Name}
                      >
                        {item.Name}
                      </h2>

                      {seriesBadge && (
                        <span className="text-[11px] font-mono font-medium text-sky-300 bg-sky-500/15 border border-sky-400/25 px-2 py-0.5 rounded-md">
                          {seriesBadge}
                        </span>
                      )}

                      {yearLabel && (
                        <span className="text-[11px] font-mono text-slate-400 bg-white/[0.05] px-2 py-0.5 rounded-md">
                          {yearLabel}
                        </span>
                      )}
                    </div>

                    {item.Overview ? (
                      <p
                        className="text-xs text-slate-300/90 line-clamp-2 leading-relaxed"
                        title={item.Overview}
                      >
                        {item.Overview}
                      </p>
                    ) : (
                      <p className="text-xs text-slate-500 italic">暂无简介信息</p>
                    )}
                  </div>

                  {/* 底部状态行 */}
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-slate-400 pt-1">
                    {isSeries ? (
                      unplayedCount > 0 ? (
                        <span className="inline-flex items-center space-x-1.5 text-emerald-300 font-medium tabular-nums">
                          <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
                          <span>
                            还有 {unplayedCount} 集未看{isContinuing ? ' · 连载中' : ''}
                          </span>
                        </span>
                      ) : isContinuing ? (
                        <span className="inline-flex items-center space-x-1.5 text-sky-300 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />
                          <span>已追平 · 连载中（等待更新）</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center space-x-1 text-emerald-300 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                          <span>已全部看完</span>
                        </span>
                      )
                    ) : movieInProgress ? (
                      <span className="inline-flex items-center space-x-1.5 text-sky-300 font-medium tabular-nums">
                        <Clock className="w-3.5 h-3.5 text-sky-400" />
                        <span>
                          观看至 {formatClockTime(posSec)} ({progressPercent}%)
                        </span>
                      </span>
                    ) : item.UserData?.Played ? (
                      <span className="inline-flex items-center space-x-1 text-emerald-300 font-medium">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                        <span>已看完</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center space-x-1 text-sky-300 font-medium">
                        <Clock className="w-3.5 h-3.5 text-sky-400" />
                        <span>待观看</span>
                      </span>
                    )}

                    {relativeActivity && (
                      <span className="inline-flex items-center space-x-1 text-slate-400">
                        <History className="w-3.5 h-3.5 text-slate-500" />
                        <span>
                          {item.UserData?.LastPlayedDate
                            ? `最近观看 ${relativeActivity}`
                            : `入库 ${relativeActivity}`}
                        </span>
                      </span>
                    )}

                    {item.ServerName && (
                      <span className="inline-flex items-center space-x-1 text-slate-400">
                        <Server className="w-3.5 h-3.5 text-slate-500" />
                        <span>{item.ServerName}</span>
                      </span>
                    )}
                  </div>
                </div>

                {/* 3. 右侧快捷操作 */}
                <div className="flex md:flex-col items-center md:items-stretch justify-end gap-2 shrink-0 pt-2 md:pt-0 border-t md:border-t-0 border-white/[0.06]">
                  <button
                    onClick={() => (isSeries ? handleOpenDetail(item) : handlePlayItem(item))}
                    disabled={playingItemKey !== null}
                    className="flex-1 md:flex-none px-4 py-2 rounded-xl bg-[#38BDF8] hover:bg-[#0ea5e9] text-slate-950 font-bold text-xs transition flex items-center justify-center space-x-1.5 shadow-lg shadow-sky-500/20 cursor-pointer disabled:opacity-50"
                  >
                    {isThisPlaying ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : isSeries ? (
                      <ChevronRight className="w-3.5 h-3.5" />
                    ) : (
                      <Play className="w-3.5 h-3.5 fill-current" />
                    )}
                    <span>
                      {isThisPlaying
                        ? '加载中...'
                        : isSeries
                        ? '进入选集'
                        : movieInProgress
                        ? '继续播放'
                        : '立即播放'}
                    </span>
                  </button>

                  <button
                    onClick={() => handleRemoveFavorite(item)}
                    disabled={removingFavKey !== null}
                    className="flex-1 md:flex-none px-4 py-2 rounded-xl bg-white/[0.06] hover:bg-rose-500/20 text-slate-200 hover:text-rose-400 border border-white/[0.08] hover:border-rose-400/35 font-medium text-xs transition flex items-center justify-center space-x-1.5 cursor-pointer disabled:opacity-50"
                    title={isSeries ? '从 Emby 取消追剧收藏' : '从 Emby 取消收藏'}
                  >
                    {isRemoving ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Heart className="w-3.5 h-3.5 fill-rose-400 text-rose-400" />
                    )}
                    <span>{isSeries ? '取消追剧' : '取消收藏'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});

export default ContinueWatchingPage;
