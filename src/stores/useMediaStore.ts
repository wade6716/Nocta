import { readStorageRaw, removeStorageKey, writeStorageRaw } from '../utils/storageAdapter';
import { create } from 'zustand';
import { EmbyItem, EmbyMediaSource, FederatedHistoryServerStat, ViewCounts } from '../api/embyClient';
import { clearAllPageCaches } from '../services/pageCache';

const CONTINUE_WATCHING_CACHE_KEY = 'nocta_continue_watching_cache_v1';
const FAVORITES_CACHE_KEY = 'nocta_favorites_cache_v1';
const MAX_PERSISTED_HISTORY_ITEMS = 120;

export interface ContinueWatchingCacheData {
  serverKey: string;
  /** 记录每个 serverId 对应的 userId，用于校验换号/登出不串读旧用户缓存 */
  serverUsers?: Record<string, string>;
  items: EmbyItem[];
  stats: FederatedHistoryServerStat[];
  fetchedAt: number;
  /** 是否来自本地持久化缓存（当前会话尚未完成一次网络刷新） */
  hydratedFromDisk?: boolean;
}

function compactMediaSourcesForCache(
  sources?: EmbyMediaSource[]
): EmbyMediaSource[] | undefined {
  if (!sources || sources.length === 0) return undefined;
  return sources.slice(0, 6).map((ms) => ({
    Id: ms.Id,
    ...(ms.ItemId ? { ItemId: ms.ItemId } : {}),
    ...(ms.Name ? { Name: ms.Name } : {}),
    ...(ms.Container ? { Container: ms.Container } : {}),
    ...(ms.Size ? { Size: ms.Size } : {}),
    ...(ms.Bitrate ? { Bitrate: ms.Bitrate } : {}),
  }));
}

function compactHistoryItemForCache(item: EmbyItem): EmbyItem {
  const trimmedOverview =
    item.Overview && item.Overview.length > 240
      ? `${item.Overview.slice(0, 240)}...`
      : item.Overview;
  return {
    Id: item.Id,
    Name: item.Name,
    Type: item.Type,
    ...(item.MediaType ? { MediaType: item.MediaType } : {}),
    ...(trimmedOverview ? { Overview: trimmedOverview } : {}),
    ...(item.SeriesName ? { SeriesName: item.SeriesName } : {}),
    ...(item.SeriesId ? { SeriesId: item.SeriesId } : {}),
    ...(item.SeasonId ? { SeasonId: item.SeasonId } : {}),
    ...(item.SeasonName ? { SeasonName: item.SeasonName } : {}),
    ...(item.IndexNumber !== undefined ? { IndexNumber: item.IndexNumber } : {}),
    ...(item.ParentIndexNumber !== undefined ? { ParentIndexNumber: item.ParentIndexNumber } : {}),
    ...(item.PremiereDate ? { PremiereDate: item.PremiereDate } : {}),
    ...(item.DateCreated ? { DateCreated: item.DateCreated } : {}),
    ...(item.ProductionYear !== undefined ? { ProductionYear: item.ProductionYear } : {}),
    ...(item.RunTimeTicks !== undefined ? { RunTimeTicks: item.RunTimeTicks } : {}),
    ...(item.PrimaryImageAspectRatio !== undefined
      ? { PrimaryImageAspectRatio: item.PrimaryImageAspectRatio }
      : {}),
    ...(item.ImageTags ? { ImageTags: item.ImageTags } : {}),
    ...(item.BackdropImageTags ? { BackdropImageTags: item.BackdropImageTags } : {}),
    ...(item.CommunityRating !== undefined ? { CommunityRating: item.CommunityRating } : {}),
    ...(item.OfficialRating ? { OfficialRating: item.OfficialRating } : {}),
    ...(item.UserData ? { UserData: item.UserData } : {}),
    ...(item.IsNextUp ? { IsNextUp: item.IsNextUp } : {}),
    ...(item.ActivityDate ? { ActivityDate: item.ActivityDate } : {}),
    ...(item.SeriesPrimaryImageTag ? { SeriesPrimaryImageTag: item.SeriesPrimaryImageTag } : {}),
    ...(item.SeriesThumbImageTag ? { SeriesThumbImageTag: item.SeriesThumbImageTag } : {}),
    ...(item.ParentThumbImageTag ? { ParentThumbImageTag: item.ParentThumbImageTag } : {}),
    ...(item.ParentThumbItemId ? { ParentThumbItemId: item.ParentThumbItemId } : {}),
    ...(item.ParentBackdropItemId ? { ParentBackdropItemId: item.ParentBackdropItemId } : {}),
    ...(item.ParentBackdropImageTags
      ? { ParentBackdropImageTags: item.ParentBackdropImageTags }
      : {}),
    ...(item.Size !== undefined ? { Size: item.Size } : {}),
    ...(item.Container ? { Container: item.Container } : {}),
    ...(item.MediaSources ? { MediaSources: compactMediaSourcesForCache(item.MediaSources) } : {}),
    ...(item.ChildCount !== undefined ? { ChildCount: item.ChildCount } : {}),
    ...(item.RecursiveItemCount !== undefined
      ? { RecursiveItemCount: item.RecursiveItemCount }
      : {}),
    ...(item.Status ? { Status: item.Status } : {}),
    ...(item.ServerId ? { ServerId: item.ServerId } : {}),
    ...(item.ServerName ? { ServerName: item.ServerName } : {}),
    ...(item.ServerUrl ? { ServerUrl: item.ServerUrl } : {}),
    ...(item.LibraryName ? { LibraryName: item.LibraryName } : {}),
    ...(item.LibraryId ? { LibraryId: item.LibraryId } : {}),
    ...(item.Genres ? { Genres: item.Genres } : {}),
    ...(item.Taglines ? { Taglines: item.Taglines } : {}),
  };
}

function loadPersistedCacheByKey(storageKey: string): ContinueWatchingCacheData | null {
  try {
    const raw = readStorageRaw(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed.serverKey !== 'string' ||
      !Array.isArray(parsed.items) ||
      !Array.isArray(parsed.stats) ||
      typeof parsed.fetchedAt !== 'number'
    ) {
      return null;
    }
    const serverUsers =
      parsed.serverUsers && typeof parsed.serverUsers === 'object'
        ? (parsed.serverUsers as Record<string, string>)
        : undefined;
    return {
      serverKey: parsed.serverKey,
      ...(serverUsers ? { serverUsers } : {}),
      items: parsed.items,
      stats: parsed.stats,
      fetchedAt: parsed.fetchedAt,
      hydratedFromDisk: true,
    };
  } catch {
    return null;
  }
}

function persistCacheByKey(storageKey: string, cache: ContinueWatchingCacheData | null): void {
  try {
    if (!cache) {
      removeStorageKey(storageKey);
      return;
    }
    const payload = {
      serverKey: cache.serverKey,
      ...(cache.serverUsers ? { serverUsers: cache.serverUsers } : {}),
      items: cache.items.slice(0, MAX_PERSISTED_HISTORY_ITEMS).map(compactHistoryItemForCache),
      stats: cache.stats,
      fetchedAt: cache.fetchedAt,
    };
    writeStorageRaw(storageKey, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

interface MediaStoreState {
  serverId: string | null;
  resumeItems: EmbyItem[];
  nextUpItems: EmbyItem[];
  recentlyPlayedItems: EmbyItem[];
  views: EmbyItem[];
  musicViews: EmbyItem[];
  latestMap: Record<string, EmbyItem[]>;
  viewCounts: Record<string, ViewCounts>;
  lastViewCountsSyncAt: number;
  playbackDirtyRevision: number;
  favoritesDirtyRevision: number;
  continueWatchingCache: ContinueWatchingCacheData | null;
  favoritesCache: ContinueWatchingCacheData | null;
  isLoaded: boolean;
  isRefreshing: boolean;
  homeScrollY: number;
  cacheVersion: number;

  setMediaData: (params: {
    serverId: string;
    resumeItems: EmbyItem[];
    nextUpItems: EmbyItem[];
    recentlyPlayedItems: EmbyItem[];
    views: EmbyItem[];
    musicViews?: EmbyItem[];
    latestMap: Record<string, EmbyItem[]>;
    viewCounts?: Record<string, ViewCounts>;
  }) => void;
  updateResumeAndRecent: (params: {
    resumeItems: EmbyItem[];
    nextUpItems: EmbyItem[];
    recentlyPlayedItems: EmbyItem[];
  }) => void;
  setViewCounts: (counts: Record<string, ViewCounts>) => void;
  updateViewCount: (viewId: string, count: ViewCounts) => void;
  setContinueWatchingCache: (cache: ContinueWatchingCacheData | null) => void;
  setFavoritesCache: (cache: ContinueWatchingCacheData | null) => void;
  markPlaybackDirty: () => void;
  markFavoritesDirty: () => void;
  setRefreshing: (isRefreshing: boolean) => void;
  setHomeScrollY: (y: number) => void;
  clearMediaCache: () => void;
}

export const useMediaStore = create<MediaStoreState>((set) => ({
  serverId: null,
  resumeItems: [],
  nextUpItems: [],
  recentlyPlayedItems: [],
  views: [],
  musicViews: [],
  latestMap: {},
  viewCounts: {},
  lastViewCountsSyncAt: 0,
  playbackDirtyRevision: 0,
  favoritesDirtyRevision: 0,
  continueWatchingCache: loadPersistedCacheByKey(CONTINUE_WATCHING_CACHE_KEY),
  favoritesCache: loadPersistedCacheByKey(FAVORITES_CACHE_KEY),
  isLoaded: false,
  isRefreshing: false,
  homeScrollY: 0,
  cacheVersion: 0,

  setMediaData: ({ serverId, resumeItems, nextUpItems, recentlyPlayedItems, views, musicViews, latestMap, viewCounts }) =>
    set((state) => {
      const serverChanged = state.serverId !== serverId;
      return {
        serverId,
        resumeItems,
        nextUpItems,
        recentlyPlayedItems,
        views,
        musicViews:
          musicViews !== undefined ? musicViews : serverChanged ? [] : state.musicViews,
        latestMap,
        viewCounts:
          viewCounts !== undefined ? viewCounts : serverChanged ? {} : state.viewCounts,
        lastViewCountsSyncAt:
          viewCounts !== undefined
            ? Date.now()
            : serverChanged
            ? 0
            : state.lastViewCountsSyncAt,
        isLoaded: true,
        isRefreshing: false,
      };
    }),

  updateResumeAndRecent: ({ resumeItems, nextUpItems, recentlyPlayedItems }) =>
    set({ resumeItems, nextUpItems, recentlyPlayedItems }),

  setViewCounts: (viewCounts) =>
    set({ viewCounts, lastViewCountsSyncAt: Date.now() }),

  updateViewCount: (viewId, count) =>
    set((state) => ({
      viewCounts: {
        ...state.viewCounts,
        [viewId]: count,
      },
    })),

  setContinueWatchingCache: (continueWatchingCache) => {
    const normalized = continueWatchingCache
      ? { ...continueWatchingCache, hydratedFromDisk: false }
      : null;
    persistCacheByKey(CONTINUE_WATCHING_CACHE_KEY, normalized);
    set({ continueWatchingCache: normalized });
  },

  setFavoritesCache: (favoritesCache) => {
    const normalized = favoritesCache
      ? { ...favoritesCache, hydratedFromDisk: false }
      : null;
    persistCacheByKey(FAVORITES_CACHE_KEY, normalized);
    set({ favoritesCache: normalized });
  },

  markPlaybackDirty: () =>
    set((state) => ({
      playbackDirtyRevision: state.playbackDirtyRevision + 1,
    })),

  markFavoritesDirty: () =>
    set((state) => ({
      favoritesDirtyRevision: state.favoritesDirtyRevision + 1,
    })),

  setRefreshing: (isRefreshing) =>
    set({ isRefreshing }),

  setHomeScrollY: (homeScrollY) =>
    set({ homeScrollY }),

  clearMediaCache: () => {
    clearAllPageCaches();
    set((state) => ({
      serverId: null,
      resumeItems: [],
      nextUpItems: [],
      recentlyPlayedItems: [],
      views: [],
      musicViews: [],
      latestMap: {},
      viewCounts: {},
      lastViewCountsSyncAt: 0,
      isLoaded: false,
      isRefreshing: false,
      homeScrollY: 0,
      cacheVersion: state.cacheVersion + 1,
    }));
  },
}));

/**
 * 从已缓存的首页/续播列表中零网络延迟反查预览条目，严格校对 serverId 防串服。
 */
export function findCachedItemById(
  serverId: string | undefined,
  itemId: string | undefined
): EmbyItem | null {
  if (!serverId || !itemId) return null;
  const state = useMediaStore.getState();

  if (state.serverId === serverId) {
    const pools = [
      state.resumeItems,
      state.nextUpItems,
      state.recentlyPlayedItems,
      ...Object.values(state.latestMap),
    ];
    for (const list of pools) {
      const hit = list.find((it) => it.Id === itemId);
      if (hit) return hit;
    }
  }

  const cwItems = state.continueWatchingCache?.items;
  if (cwItems?.length) {
    const hit = cwItems.find((it) => it.Id === itemId && it.ServerId === serverId);
    if (hit) return hit;
  }

  const favItems = state.favoritesCache?.items;
  if (favItems?.length) {
    const hit = favItems.find((it) => it.Id === itemId && it.ServerId === serverId);
    if (hit) return hit;
  }

  return null;
}

