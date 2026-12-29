import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Check,
  Heart,
  History,
  Layers,
  Loader2,
  MessageSquareText,
  Play,
  Star,
  X,
} from 'lucide-react';
import { useAuthStore } from '../stores/useAuthStore';
import { findCachedItemById, useMediaStore } from '../stores/useMediaStore';
import { usePlaybackSyncStore } from '../stores/usePlaybackSyncStore';
import { resolveSeriesDanmakuBinding, usePlayerStore } from '../stores/usePlayerStore';
import {
  DetailPageSkeleton,
  EpisodeGridSkeleton,
} from '../components/common/Skeletons';
import {
  buildServerScopedKey,
  detailPageCache,
  DetailPageCacheData,
} from '../services/pageCache';
import {
  EmbyItem,
  EmbyMediaSource,
  getItemDetail,
  getSimilarItems,
  getSeriesSeasons,
  getSeriesEpisodes,
  setVideoItemFavorite,
  resolveItemBackdropUrl,
  resolveItemPosterUrl,
  stripImageFormatWebp,
  ticksToSeconds,
  formatSeriesEpisodeBadge,
} from '../api/embyClient';
import {
  collectSiblingEpisodeMediaSources,
  fetchAndPreparePlaybackSession,
  formatMediaSourceMeta,
  mergeMediaSources,
} from '../player/playbackSessionService';
import { getEmbyServerSemanticKey } from '../services/configMerge';
import {
  clampResumeSeconds,
  evaluateDetailResumeSuggestion,
  extractCanonicalProviderIds,
  extractYearFromItem,
  findMatchingWatchRecord,
  validateDurationCompatibilitySeconds,
} from '../services/watchHistoryLedger';
import { primeSeriesDetailCache } from '../services/watchHistoryRecorder';
import { EpisodeGrid } from '../components/media/EpisodeGrid';
import { CastRail } from '../components/media/CastRail';
import { MediaRail } from '../components/media/MediaRail';
import { MediaCard } from '../components/media/MediaCard';
import { DetailAboutSection } from '../components/media/DetailAboutSection';
import {
  MEDIA_USER_DATA_CHANGED_EVENT,
  type MediaUserDataChangedDetail,
} from '../components/common/MediaContextMenu';
import {
  consumePrefetchedItemDetail,
  preloadPlayerPageChunk,
} from '../services/routePrefetch';

function formatLedgerClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function formatLedgerRelativeTime(tsMs?: number): string {
  if (!tsMs || tsMs <= 0) return '';
  const diffMin = Math.floor((Date.now() - tsMs) / 60_000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}

interface DetailedSourceSpecs {
  resolution?: string;
  hdr?: string;
}

function extractDetailedSourceSpecs(source?: EmbyMediaSource): DetailedSourceSpecs {
  if (!source) return {};
  const meta = formatMediaSourceMeta(source);
  return {
    resolution: meta.resolutionLabel,
    hdr: meta.hdrLabel,
  };
}

function resolveDefaultEpisode(episodes: EmbyItem[]): EmbyItem | null {
  if (episodes.length === 0) return null;

  const inProgress = episodes.find(
    (ep) => (ep.UserData?.PlaybackPositionTicks || 0) > 0 && !ep.UserData?.Played
  );
  if (inProgress) return inProgress;

  for (let i = episodes.length - 1; i >= 0; i--) {
    if (episodes[i].UserData?.Played) {
      return episodes[i + 1] ?? episodes[i];
    }
  }
  return episodes[0];
}

interface InitialDetailSnapshot {
  fromCache: boolean;
  item: EmbyItem | null;
  seriesItem: EmbyItem | null;
  seasons: EmbyItem[];
  selectedSeasonId: string | null;
  episodes: EmbyItem[];
  similarItems: EmbyItem[];
  loading: boolean;
  episodesLoading: boolean;
}

function resolveInitialDetailSnapshot(
  serverId: string | undefined,
  itemId: string | undefined,
  routePreview: EmbyItem | null,
  cachedPlayerItem: EmbyItem | null
): InitialDetailSnapshot {
  if (serverId && itemId) {
    const cacheHit = detailPageCache.get(buildServerScopedKey(serverId, itemId));
    if (cacheHit) {
      return {
        fromCache: true,
        item: cacheHit.data.item,
        seriesItem: cacheHit.data.seriesItem,
        seasons: cacheHit.data.seasons,
        selectedSeasonId: cacheHit.data.selectedSeasonId,
        episodes: cacheHit.data.episodes,
        similarItems: cacheHit.data.similarItems,
        loading: false,
        episodesLoading: false,
      };
    }
  }

  const preview =
    (routePreview?.Id === itemId ? routePreview : null) ||
    (cachedPlayerItem?.Id === itemId ? cachedPlayerItem : null) ||
    findCachedItemById(serverId, itemId);

  if (preview) {
    const hasSeries =
      preview.Type === 'Series' || (preview.Type === 'Episode' && !!preview.SeriesId);
    return {
      fromCache: false,
      item: preview,
      seriesItem: null,
      seasons: [],
      selectedSeasonId: null,
      episodes: [],
      similarItems: [],
      loading: false,
      episodesLoading: hasSeries,
    };
  }

  return {
    fromCache: false,
    item: null,
    seriesItem: null,
    seasons: [],
    selectedSeasonId: null,
    episodes: [],
    similarItems: [],
    loading: true,
    episodesLoading: false,
  };
}

export const DetailPage: React.FC = () => {
  const { itemId } = useParams<{ itemId: string }>();
  const navigate = useNavigate();
  const location = useLocation();

  const currentServer = useAuthStore((s) => s.getCurrentServer());
  const playbackSyncSettings = usePlaybackSyncStore((s) => s.settings);
  const watchLedgerRecords = usePlaybackSyncStore((s) => s.records);
  const setPlaybackContext = usePlayerStore((s) => s.setPlaybackContext);
  const playbackDirtyRevision = useMediaStore((s) => s.playbackDirtyRevision);
  const markFavoritesDirty = useMediaStore((s) => s.markFavoritesDirty);

  const cachedPlayerItem = usePlayerStore((s) => s.item);
  const routePreview = (location.state as { previewItem?: EmbyItem } | null)?.previewItem ?? null;

  const bootSnapRef = useRef<InitialDetailSnapshot | null>(null);
  if (!bootSnapRef.current) {
    bootSnapRef.current = resolveInitialDetailSnapshot(
      currentServer?.id,
      itemId,
      routePreview,
      cachedPlayerItem
    );
  }
  const bootSnap = bootSnapRef.current;

  const [item, setItem] = useState<EmbyItem | null>(bootSnap.item);
  const [seriesItem, setSeriesItem] = useState<EmbyItem | null>(bootSnap.seriesItem);
  const [backdropStage, setBackdropStage] = useState(0);
  const [loading, setLoading] = useState(bootSnap.loading);
  const [seasons, setSeasons] = useState<EmbyItem[]>(bootSnap.seasons);
  const [selectedSeasonId, setSelectedSeasonId] = useState<string | null>(
    bootSnap.selectedSeasonId
  );
  const selectedSeasonIdRef = useRef<string | null>(bootSnap.selectedSeasonId);
  selectedSeasonIdRef.current = selectedSeasonId;
  const danmakuBindings = usePlayerStore((s) => s.danmakuBindings);
  const seriesDanmakuBindings = usePlayerStore((s) => s.seriesDanmakuBindings);
  const itemOffsets = usePlayerStore((s) => s.itemOffsets);
  const seriesOffsets = usePlayerStore((s) => s.seriesOffsets);
  const [episodes, setEpisodes] = useState<EmbyItem[]>(bootSnap.episodes);
  const [episodesLoading, setEpisodesLoading] = useState(bootSnap.episodesLoading);
  const [similarItems, setSimilarItems] = useState<EmbyItem[]>(bootSnap.similarItems);
  const [startingPlay, setStartingPlay] = useState(false);
  const [togglingFavorite, setTogglingFavorite] = useState(false);
  const [overviewExpanded, setOverviewExpanded] = useState(false);
  const [overviewMode, setOverviewMode] = useState<'episode' | 'series'>('episode');
  const [selectedEpisode, setSelectedEpisode] = useState<EmbyItem | null>(() =>
    bootSnap.item?.Type === 'Episode' ? bootSnap.item : null
  );
  const [loadingEpisodeDetail, setLoadingEpisodeDetail] = useState(false);
  const [selectedMediaSourceId, setSelectedMediaSourceId] = useState<string | undefined>(undefined);
  const [dismissedLedgerToken, setDismissedLedgerToken] = useState<string | null>(null);
  const [hasManualEpisodeSelection, setHasManualEpisodeSelection] = useState(false);
  const loadReqIdRef = useRef(0);
  const episodeDetailReqIdRef = useRef(0);
  const prevVersionItemIdRef = useRef<string | undefined>(undefined);
  const prevRouteKeyRef = useRef<string | null>(
    currentServer?.id && itemId ? `${currentServer.id}::${itemId}` : null
  );
  const didInitialFetchRef = useRef(false);
  const heroRef = useRef<HTMLElement | null>(null);

  const hasSeriesContext =
    item?.Type === 'Series' || (item?.Type === 'Episode' && !!item?.SeriesId);
  const activePlayableItem = hasSeriesContext
    ? selectedEpisode || (item?.Type === 'Episode' ? item : null)
    : item;

  const sortedItemMediaSources = useMemo(() => {
    const primarySources = activePlayableItem?.MediaSources?.map((ms) => ({
      ...ms,
      ItemId: ms.ItemId || activePlayableItem.Id,
    }));
    const siblingSources =
      activePlayableItem?.Type === 'Episode'
        ? collectSiblingEpisodeMediaSources(activePlayableItem, episodes)
        : undefined;
    return mergeMediaSources(primarySources, siblingSources);
  }, [activePlayableItem, episodes]);

  // 预热当前剧集元数据到本地缓存，起播记账时无需重复向当前服拉取父剧集
  useEffect(() => {
    if (!currentServer) return;
    const entity = seriesItem || (item?.Type === 'Series' ? item : null);
    if (entity) {
      primeSeriesDetailCache(currentServer, entity);
    }
  }, [currentServer, seriesItem, item]);

  // 0ms 纯本地观影账本匹配：无需向其他 Emby 服务器发起任何网络请求
  const watchLedgerSuggestion = useMemo(() => {
    if (
      !currentServer ||
      !item ||
      !playbackSyncSettings.enabled ||
      playbackSyncSettings.promptMode === 'off'
    ) {
      return null;
    }

    // 分集列表加载期间暂不展示提示条，防止 seasons 先到达导致的瞬时闪烁与误判
    if (hasSeriesContext && episodesLoading) {
      return null;
    }

    const mediaKind: 'Episode' | 'Movie' | null = hasSeriesContext
      ? 'Episode'
      : item.Type === 'Movie'
      ? 'Movie'
      : null;
    if (!mediaKind) return null;
    if (mediaKind === 'Episode' && !playbackSyncSettings.syncEpisodes) return null;
    if (mediaKind === 'Movie' && !playbackSyncSettings.syncMovies) return null;

    const entity =
      mediaKind === 'Episode' ? seriesItem || (item.Type === 'Series' ? item : null) : item;
    const providerIds = extractCanonicalProviderIds(entity?.ProviderIds);
    const title = entity?.Name || (mediaKind === 'Episode' ? item.SeriesName : item.Name);
    const originalTitle = entity?.OriginalTitle;
    const productionYear = extractYearFromItem(entity) ?? extractYearFromItem(item);

    const matchedRecord = findMatchingWatchRecord(watchLedgerRecords, {
      mediaKind,
      providerIds,
      title,
      originalTitle,
      productionYear,
    });
    if (!matchedRecord) return null;

    const dismissToken = `${currentServer.id}::${item.Id}::${matchedRecord.key}::${matchedRecord.updatedAt}`;
    if (dismissedLedgerToken === dismissToken) return null;

    return evaluateDetailResumeSuggestion({
      record: matchedRecord,
      currentServerKey: getEmbyServerSemanticKey(currentServer),
      mediaKind,
      currentItem: mediaKind === 'Movie' ? item : activePlayableItem,
      currentEpisodes: episodes,
      currentSeasons: seasons,
    });
  }, [
    currentServer,
    item,
    seriesItem,
    hasSeriesContext,
    episodesLoading,
    activePlayableItem,
    episodes,
    seasons,
    playbackSyncSettings.enabled,
    playbackSyncSettings.promptMode,
    playbackSyncSettings.syncEpisodes,
    playbackSyncSettings.syncMovies,
    watchLedgerRecords,
    dismissedLedgerToken,
  ]);

  useEffect(() => {
    const itemChanged = prevVersionItemIdRef.current !== activePlayableItem?.Id;
    prevVersionItemIdRef.current = activePlayableItem?.Id;
    if (sortedItemMediaSources.length === 0) {
      setSelectedMediaSourceId(undefined);
      return;
    }
    setSelectedMediaSourceId((prev) => {
      if (!itemChanged && prev && sortedItemMediaSources.some((ms) => ms.Id === prev)) {
        return prev;
      }
      return sortedItemMediaSources[0].Id;
    });
  }, [activePlayableItem?.Id, sortedItemMediaSources]);

  useEffect(() => {
    if (!currentServer || !itemId) {
      navigate('/');
      return;
    }

    const routeKey = `${currentServer.id}::${itemId}`;
    const routeChanged = prevRouteKeyRef.current !== routeKey;
    prevRouteKeyRef.current = routeKey;

    if (!didInitialFetchRef.current && !routeChanged) {
      didInitialFetchRef.current = true;
      loadItemDetail(bootSnap.item, bootSnap.fromCache);
    } else if (routeChanged) {
      didInitialFetchRef.current = true;
      setOverviewExpanded(false);
      setOverviewMode('episode');
      setLoadingEpisodeDetail(false);
      setBackdropStage(0);
      setHasManualEpisodeSelection(false);

      const snap = resolveInitialDetailSnapshot(
        currentServer.id,
        itemId,
        routePreview,
        cachedPlayerItem
      );
      setItem(snap.item);
      setSeriesItem(snap.seriesItem);
      setSeasons(snap.seasons);
      setSelectedSeasonId(snap.selectedSeasonId);
      setEpisodes(snap.episodes);
      setSimilarItems(snap.similarItems);
      setLoading(snap.loading);
      setEpisodesLoading(snap.episodesLoading);
      setSelectedEpisode(snap.item?.Type === 'Episode' ? snap.item : null);

      loadItemDetail(snap.item, snap.fromCache);
    } else {
      // 仅 playbackDirtyRevision 变更（从播放页返回）：静默刷新最新进度，不闪烁骨架屏
      loadItemDetail(item, true);
    }

    return () => {
      loadReqIdRef.current += 1;
      episodeDetailReqIdRef.current += 1;
    };
  }, [itemId, currentServer?.id, playbackDirtyRevision]);

  // 响应右键菜单乐观更新（已看/收藏/清除进度），立即原地更新本页与分集列表
  useEffect(() => {
    const onUserDataChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<MediaUserDataChangedDetail>).detail;
      if (!detail || (detail.serverId && currentServer && detail.serverId !== currentServer.id)) {
        return;
      }
      const patchIfMatch = (target: EmbyItem | null): EmbyItem | null => {
        if (!target) return target;
        const matched =
          target.Id === detail.itemId ||
          (detail.secondaryItemId && target.Id === detail.secondaryItemId);
        if (!matched) return target;
        return {
          ...target,
          UserData: {
            ...(target.UserData || {}),
            ...detail.patch,
          },
        };
      };
      setItem((prev) => patchIfMatch(prev));
      setSeriesItem((prev) => patchIfMatch(prev));
      setSelectedEpisode((prev) => patchIfMatch(prev));
      setEpisodes((prev) =>
        prev.map((ep) => patchIfMatch(ep) || ep)
      );
    };
    window.addEventListener(MEDIA_USER_DATA_CHANGED_EVENT, onUserDataChanged);
    return () => window.removeEventListener(MEDIA_USER_DATA_CHANGED_EVENT, onUserDataChanged);
  }, [currentServer]);

  const fetchEpisodeFullDetail = async (ep: EmbyItem) => {
    if (!currentServer) return;
    const reqId = ++episodeDetailReqIdRef.current;
    setLoadingEpisodeDetail(true);
    try {
      const fullEp = await getItemDetail(
        currentServer.url,
        currentServer.userId,
        ep.Id,
        currentServer.accessToken
      );
      if (reqId !== episodeDetailReqIdRef.current) return;
      setSelectedEpisode(fullEp);
    } catch (err) {
      console.warn('[DetailPage] 获取单集完整详情失败:', err);
    } finally {
      if (reqId === episodeDetailReqIdRef.current) {
        setLoadingEpisodeDetail(false);
      }
    }
  };

  const loadItemDetail = async (
    initialPreview: EmbyItem | null,
    isBackgroundRefresh: boolean
  ) => {
    if (!currentServer || !itemId) return;
    const reqId = ++loadReqIdRef.current;
    const isStale = () => reqId !== loadReqIdRef.current;
    const cacheKey = buildServerScopedKey(currentServer.id, itemId);
    const existingCache = detailPageCache.get(cacheKey)?.data;

    const cacheSnap: Partial<DetailPageCacheData> = existingCache
      ? { ...existingCache }
      : initialPreview
      ? { item: initialPreview }
      : {};

    const flushCache = () => {
      if (isStale() || !cacheSnap.item) return;
      detailPageCache.set(cacheKey, {
        item: cacheSnap.item,
        seriesItem: cacheSnap.seriesItem ?? null,
        seasons: cacheSnap.seasons ?? [],
        selectedSeasonId: cacheSnap.selectedSeasonId ?? null,
        episodes: cacheSnap.episodes ?? [],
        similarItems: cacheSnap.similarItems ?? [],
      });
    };

    if (!initialPreview && !isBackgroundRefresh) {
      setLoading(true);
    }

    const similarPromise = getSimilarItems(
      currentServer.url,
      currentServer.userId,
      itemId,
      currentServer.accessToken,
      14
    )
      .then((sim) => {
        if (!isStale()) {
          setSimilarItems(sim);
          cacheSnap.similarItems = sim;
          flushCache();
        }
        return sim;
      })
      .catch(() => [] as EmbyItem[]);

    let startedSeriesForId: string | null = null;
    const seasonHint = {
      seasonId: initialPreview?.SeasonId,
      seasonNumber: initialPreview?.ParentIndexNumber,
    };
    const seriesSyncState: {
      seasons: EmbyItem[] | null;
      pickedSeasonId: string | null;
    } = {
      seasons: null,
      pickedSeasonId: null,
    };

    const matchSeasonFromList = (
      seasonList: EmbyItem[],
      seasonIdHint?: string,
      seasonNumberHint?: number
    ): EmbyItem | undefined => {
      // 后台 SWR 刷新或 playbackDirtyRevision 触发刷新时，优先保留用户当前选中的季，避免跳回第 1 季
      if (isBackgroundRefresh) {
        const preservedId = selectedSeasonIdRef.current || existingCache?.selectedSeasonId;
        if (preservedId) {
          const preserved = seasonList.find((s) => s.Id === preservedId);
          if (preserved) return preserved;
        }
      }
      const effectiveSeasonId = seasonHint.seasonId || seasonIdHint;
      if (effectiveSeasonId) {
        const byId = seasonList.find((s) => s.Id === effectiveSeasonId);
        if (byId) return byId;
      }
      const effectiveSeasonNum = seasonHint.seasonNumber ?? seasonNumberHint;
      if (typeof effectiveSeasonNum === 'number') {
        const byNumber = seasonList.find((s) => s.IndexNumber === effectiveSeasonNum);
        if (byNumber) return byNumber;
      }
      return seasonList[0];
    };

    const runSeriesContext = async (
      targetSeriesId: string,
      isEpisode: boolean,
      seasonIdHint?: string,
      hasInitialEpisode?: boolean,
      seasonNumberHint?: number
    ) => {
      try {
        const [seasonsRes, parentSeries] = await Promise.all([
          getSeriesSeasons(
            currentServer.url,
            currentServer.userId,
            targetSeriesId,
            currentServer.accessToken
          ),
          isEpisode
            ? getItemDetail(
                currentServer.url,
                currentServer.userId,
                targetSeriesId,
                currentServer.accessToken
              ).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (isStale()) return;

        if (isEpisode) {
          setSeriesItem(parentSeries);
          cacheSnap.seriesItem = parentSeries;
        }

        const seasonList = seasonsRes.Items || [];
        setSeasons(seasonList);
        cacheSnap.seasons = seasonList;

        if (seasonList.length > 0) {
          seriesSyncState.seasons = seasonList;
          const matchSeason =
            matchSeasonFromList(seasonList, seasonIdHint, seasonNumberHint) || seasonList[0];
          seriesSyncState.pickedSeasonId = matchSeason.Id;
          setSelectedSeasonId(matchSeason.Id);
          cacheSnap.selectedSeasonId = matchSeason.Id;
          flushCache();
          loadEpisodes(
            targetSeriesId,
            matchSeason.Id,
            reqId,
            !hasInitialEpisode,
            isBackgroundRefresh,
            (eps) => {
              cacheSnap.episodes = eps;
              flushCache();
            }
          );
        } else {
          seriesSyncState.seasons = [];
          seriesSyncState.pickedSeasonId = null;
          setSelectedSeasonId(null);
          setEpisodes([]);
          setEpisodesLoading(false);
          cacheSnap.selectedSeasonId = null;
          cacheSnap.episodes = [];
          flushCache();
        }
      } catch (err) {
        if (!isStale()) {
          console.error('获取剧集季信息失败', err);
          setEpisodesLoading(false);
        }
      }
    };

    const previewSeriesId = initialPreview
      ? initialPreview.Type === 'Series'
        ? initialPreview.Id
        : initialPreview.SeriesId
      : undefined;

    if (previewSeriesId && !isBackgroundRefresh) {
      startedSeriesForId = previewSeriesId;
      void runSeriesContext(
        previewSeriesId,
        initialPreview?.Type === 'Episode',
        initialPreview?.SeasonId,
        initialPreview?.Type === 'Episode',
        initialPreview?.ParentIndexNumber
      );
    }

    try {
      preloadPlayerPageChunk();
      const prefetchedDetail = !isBackgroundRefresh
        ? consumePrefetchedItemDetail(currentServer.id, itemId)
        : null;
      const detail =
        prefetchedDetail ||
        (await getItemDetail(
          currentServer.url,
          currentServer.userId,
          itemId,
          currentServer.accessToken
        ));
      if (isStale()) return;

      setItem(detail);
      setLoading(false);
      setBackdropStage(0);
      cacheSnap.item = detail;

      const initialEp = detail.Type === 'Episode' ? detail : null;
      if (initialEp) {
        setSelectedEpisode((prev) => (prev && prev.Id !== initialEp.Id ? prev : initialEp));
      }
      flushCache();

      if (detail.SeasonId) seasonHint.seasonId = detail.SeasonId;
      if (detail.ParentIndexNumber !== undefined) {
        seasonHint.seasonNumber = detail.ParentIndexNumber;
      }

      const targetSeriesId = detail.Type === 'Series' ? detail.Id : detail.SeriesId;
      if (targetSeriesId) {
        if (startedSeriesForId !== targetSeriesId) {
          void runSeriesContext(
            targetSeriesId,
            detail.Type === 'Episode' && Boolean(detail.SeriesId),
            detail.SeasonId,
            Boolean(initialEp),
            detail.ParentIndexNumber
          );
        } else if (
          detail.Type === 'Episode' &&
          seriesSyncState.seasons &&
          seriesSyncState.seasons.length > 0
        ) {
          const resolvedSeason = matchSeasonFromList(
            seriesSyncState.seasons,
            detail.SeasonId,
            detail.ParentIndexNumber
          );
          if (resolvedSeason && resolvedSeason.Id !== seriesSyncState.pickedSeasonId) {
            seriesSyncState.pickedSeasonId = resolvedSeason.Id;
            setSelectedSeasonId(resolvedSeason.Id);
            cacheSnap.selectedSeasonId = resolvedSeason.Id;
            flushCache();
            loadEpisodes(
              targetSeriesId,
              resolvedSeason.Id,
              reqId,
              false,
              isBackgroundRefresh,
              (eps) => {
                cacheSnap.episodes = eps;
                flushCache();
              }
            );
          }
        }
        if (detail.Type === 'Episode' && detail.SeriesId) {
          const initialSimilar = await similarPromise;
          if (!isStale() && initialSimilar.length === 0) {
            const seriesSimilar = await getSimilarItems(
              currentServer.url,
              currentServer.userId,
              detail.SeriesId,
              currentServer.accessToken,
              14
            ).catch(() => [] as EmbyItem[]);
            if (!isStale() && seriesSimilar.length > 0) {
              setSimilarItems(seriesSimilar);
              cacheSnap.similarItems = seriesSimilar;
              flushCache();
            }
          }
        }
      } else {
        setSeriesItem(null);
        setSeasons([]);
        setSelectedSeasonId(null);
        setEpisodes([]);
        setEpisodesLoading(false);
        cacheSnap.seriesItem = null;
        cacheSnap.seasons = [];
        cacheSnap.selectedSeasonId = null;
        cacheSnap.episodes = [];
        flushCache();
      }
    } catch (err: any) {
      if (!isStale()) {
        console.error('获取条目详情失败', err);
        setLoading(false);
      }
    }
  };

  const loadEpisodes = async (
    seriesId: string,
    seasonId: string,
    reqId?: number,
    autoFocusDefault = false,
    silent = false,
    onLoaded?: (eps: EmbyItem[]) => void
  ) => {
    if (!currentServer) return;
    try {
      if (!silent) {
        setEpisodesLoading(true);
      }
      const res = await getSeriesEpisodes(
        currentServer.url,
        currentServer.userId,
        seriesId,
        seasonId,
        currentServer.accessToken
      );
      if (reqId !== undefined && reqId !== loadReqIdRef.current) return;
      const list = res.Items || [];
      setEpisodes(list);
      onLoaded?.(list);

      if (autoFocusDefault && list.length > 0) {
        const defaultEp = resolveDefaultEpisode(list);
        if (defaultEp) {
          setSelectedEpisode((prev) =>
            prev && list.some((e) => e.Id === prev.Id) ? prev : defaultEp
          );
          fetchEpisodeFullDetail(defaultEp);
        }
      }
    } catch (err: any) {
      if (reqId === undefined || reqId === loadReqIdRef.current) {
        console.error('获取分集失败', err);
      }
    } finally {
      if (reqId === undefined || reqId === loadReqIdRef.current) {
        setEpisodesLoading(false);
      }
    }
  };

  const handleSeasonChange = (seasonId: string) => {
    setHasManualEpisodeSelection(true);
    setSelectedSeasonId(seasonId);
    if (item) {
      const targetSeriesId = item.Type === 'Series' ? item.Id : item.SeriesId;
      if (targetSeriesId) {
        loadEpisodes(targetSeriesId, seasonId, undefined, true);
      }
    }
  };

  // 点击分集卡片：顶部 Hero 局部信息原地切换为本集（仅当 Hero 已滚出视口时平滑回滚）
  const handleSelectEpisode = (ep: EmbyItem) => {
    setHasManualEpisodeSelection(true);
    setSelectedEpisode(ep);
    setOverviewExpanded(false);
    if (ep.Overview?.trim()) {
      setOverviewMode('episode');
    }

    if (heroRef.current) {
      const rect = heroRef.current.getBoundingClientRect();
      if (rect.top < -60) {
        heroRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }

    fetchEpisodeFullDetail(ep);
  };

  const handleToggleFavorite = useCallback(async () => {
    if (!currentServer || !item || togglingFavorite) return;
    const isEpWithSeries = item.Type === 'Episode' && Boolean(item.SeriesId);
    const targetEntity = isEpWithSeries ? seriesItem : item;
    if (!targetEntity?.Id) return;

    const prevFav = Boolean(targetEntity.UserData?.IsFavorite);
    const nextFav = !prevFav;

    const applyFavoriteToStateAndCache = (favValue: boolean) => {
      const patchUserData = (entity: EmbyItem): EmbyItem => ({
        ...entity,
        UserData: {
          ...(entity.UserData || {}),
          IsFavorite: favValue,
        },
      });

      if (isEpWithSeries) {
        setSeriesItem((prev) => (prev && prev.Id === targetEntity.Id ? patchUserData(prev) : prev));
      } else {
        setItem((prev) => (prev && prev.Id === targetEntity.Id ? patchUserData(prev) : prev));
      }

      if (itemId) {
        const currentCacheKey = buildServerScopedKey(currentServer.id, itemId);
        const cached = detailPageCache.get(currentCacheKey)?.data;
        if (cached) {
          detailPageCache.set(currentCacheKey, {
            ...cached,
            item: cached.item.Id === targetEntity.Id ? patchUserData(cached.item) : cached.item,
            seriesItem:
              cached.seriesItem && cached.seriesItem.Id === targetEntity.Id
                ? patchUserData(cached.seriesItem)
                : cached.seriesItem,
          });
        }
      }

      if (targetEntity.Id !== itemId) {
        const targetCacheKey = buildServerScopedKey(currentServer.id, targetEntity.Id);
        const targetCached = detailPageCache.get(targetCacheKey)?.data;
        if (targetCached) {
          detailPageCache.set(targetCacheKey, {
            ...targetCached,
            item:
              targetCached.item.Id === targetEntity.Id
                ? patchUserData(targetCached.item)
                : targetCached.item,
          });
        }
      }
    };

    setTogglingFavorite(true);
    applyFavoriteToStateAndCache(nextFav);
    try {
      await setVideoItemFavorite(
        currentServer.url,
        currentServer.userId,
        targetEntity.Id,
        nextFav,
        currentServer.accessToken
      );
      markFavoritesDirty();
    } catch (err: any) {
      applyFavoriteToStateAndCache(prevFav);
      console.error('[DetailPage] 切换收藏状态失败:', err);
      window.dispatchEvent(
        new CustomEvent('nocta:toast', {
          detail: { message: `操作失败: ${err?.message || '请检查服务器连接'}`, type: 'error' },
        })
      );
    } finally {
      setTogglingFavorite(false);
    }
  }, [currentServer, item, itemId, seriesItem, togglingFavorite, markFavoritesDirty]);

  // Launch Playback for an item (movie or episode)
  const startPlayback = async (
    targetItem: EmbyItem,
    preferredMediaSourceId?: string,
    overrideInitialTimeSeconds?: number
  ) => {
    if (!currentServer) return;
    try {
      setStartingPlay(true);
      let effectiveTargetItem = targetItem;
      if (preferredMediaSourceId) {
        const chosenSource = sortedItemMediaSources.find((ms) => ms.Id === preferredMediaSourceId);
        if (chosenSource?.ItemId && chosenSource.ItemId !== targetItem.Id) {
          const siblingEpisode = episodes.find((ep) => ep.Id === chosenSource.ItemId);
          effectiveTargetItem = siblingEpisode || { ...targetItem, Id: chosenSource.ItemId };
        }
      }
      const engineType = usePlayerStore.getState().engineType;
      const session = await fetchAndPreparePlaybackSession(
        currentServer,
        effectiveTargetItem.Id,
        engineType,
        effectiveTargetItem,
        preferredMediaSourceId
      );

      if (
        overrideInitialTimeSeconds !== undefined &&
        Number.isFinite(overrideInitialTimeSeconds) &&
        overrideInitialTimeSeconds >= 0
      ) {
        session.initialTime = overrideInitialTimeSeconds;
      }

      setPlaybackContext(session);
      navigate(`/player/${effectiveTargetItem.Id}`);
    } catch (err: any) {
      window.dispatchEvent(
        new CustomEvent('nocta:toast', {
          detail: { message: `无法起播: ${err?.message || '请检查服务器连接'}`, type: 'error' },
        })
      );
    } finally {
      setStartingPlay(false);
    }
  };

  const handleResumeFromWatchLedger = async () => {
    if (!currentServer || !item || !watchLedgerSuggestion) return;

    if (watchLedgerSuggestion.action === 'resume_movie') {
      await startPlayback(item, selectedMediaSourceId, watchLedgerSuggestion.resumeSeconds);
      return;
    }

    // 剧集续播 / 续播下一集
    const matchedEp = watchLedgerSuggestion.matchedEpisode as EmbyItem | undefined;
    if (matchedEp) {
      const useSelectedSource =
        matchedEp.Id === activePlayableItem?.Id ||
        sortedItemMediaSources.some((ms) => ms.ItemId === matchedEp.Id)
          ? selectedMediaSourceId
          : undefined;
      await startPlayback(matchedEp, useSelectedSource, watchLedgerSuggestion.resumeSeconds);
      return;
    }

    // 目标集在另一季：向当前服务器拉取该季分集列表并定位起播（带路由/切服竞态保护与片长校验）
    const targetSeriesId = item.Type === 'Series' ? item.Id : item.SeriesId;
    if (
      targetSeriesId &&
      watchLedgerSuggestion.targetSeasonId &&
      watchLedgerSuggestion.targetEpisodeNumber !== undefined
    ) {
      const capturedReqId = loadReqIdRef.current;
      try {
        setStartingPlay(true);
        const seasonRes = await getSeriesEpisodes(
          currentServer.url,
          currentServer.userId,
          targetSeriesId,
          watchLedgerSuggestion.targetSeasonId,
          currentServer.accessToken
        );
        if (loadReqIdRef.current !== capturedReqId) return;

        const seasonEps = seasonRes.Items || [];
        const targetEpNum = watchLedgerSuggestion.targetEpisodeNumber;
        let found =
          seasonEps.find((ep) => ep.IndexNumber === targetEpNum) ||
          seasonEps.find(
            (ep) =>
              typeof ep.IndexNumber === 'number' &&
              typeof ep.IndexNumberEnd === 'number' &&
              ep.IndexNumber <= targetEpNum &&
              ep.IndexNumberEnd >= targetEpNum
          );

        // 若是跨季「续播下一集」且该季已播到末尾，自动尝试查找下一季第 1 集
        if (
          !found &&
          watchLedgerSuggestion.action === 'play_next_episode' &&
          watchLedgerSuggestion.targetSeasonNumber !== undefined
        ) {
          const nextSeason = seasons.find(
            (s) => s.IndexNumber === watchLedgerSuggestion.targetSeasonNumber! + 1
          );
          if (nextSeason?.Id) {
            const nextSeasonRes = await getSeriesEpisodes(
              currentServer.url,
              currentServer.userId,
              targetSeriesId,
              String(nextSeason.Id),
              currentServer.accessToken
            );
            if (loadReqIdRef.current !== capturedReqId) return;
            const nextEps = nextSeasonRes.Items || [];
            found = nextEps.find((ep) => ep.IndexNumber === 1) || nextEps[0];
          }
        }

        if (!found) {
          window.dispatchEvent(
            new CustomEvent('nocta:toast', {
              detail: {
                message: `当前服务器暂未找到 ${
                  watchLedgerSuggestion.nextEpisodeTag ||
                  watchLedgerSuggestion.recordEpisodeTag ||
                  '该集'
                }`,
                type: 'warning',
              },
            })
          );
          return;
        }
        const epDur = found.RunTimeTicks ? ticksToSeconds(found.RunTimeTicks) : undefined;
        const durationOk = validateDurationCompatibilitySeconds(
          watchLedgerSuggestion.record.durationSeconds,
          epDur
        );
        const resumeSec =
          watchLedgerSuggestion.action === 'resume_episode' && durationOk
            ? clampResumeSeconds(watchLedgerSuggestion.resumeSeconds, epDur)
            : 0;
        await startPlayback(found, undefined, resumeSec);
      } catch (err: any) {
        if (loadReqIdRef.current === capturedReqId) {
          window.dispatchEvent(
            new CustomEvent('nocta:toast', {
              detail: {
                message: `无法加载目标季分集: ${err?.message || '未知错误'}`,
                type: 'error',
              },
            })
          );
        }
      } finally {
        if (loadReqIdRef.current === capturedReqId) {
          setStartingPlay(false);
        }
      }
    }
  };

  const handleSimilarCardClick = useCallback(
    (clicked: EmbyItem) => {
      navigate(`/detail/${clicked.Id}`, {
        state: { previewItem: clicked },
      });
    },
    [navigate]
  );

  // 纯本地读取已缓存弹幕绑定/偏移状态（零网络请求；必须置于条件早返回之前以遵守 React Hooks 规则）
  const localDanmakuStatus = useMemo(() => {
    if (!item) return null;
    const activeId = activePlayableItem?.Id || item.Id;
    const parentSeriesId = item.Type === 'Series' ? item.Id : item.SeriesId;
    const seasonNumber =
      activePlayableItem?.ParentIndexNumber ??
      (item.Type === 'Episode' ? item.ParentIndexNumber : undefined);
    const itemBinding = activeId ? danmakuBindings[activeId] : undefined;
    const seriesBinding = parentSeriesId
      ? resolveSeriesDanmakuBinding(seriesDanmakuBindings, parentSeriesId, seasonNumber)?.binding
      : undefined;
    const boundTitle = itemBinding?.animeTitle || seriesBinding?.animeTitle || null;

    const itemOffset = activeId !== undefined ? itemOffsets[activeId] : undefined;
    const seriesOffset = parentSeriesId !== undefined ? seriesOffsets[parentSeriesId] : undefined;
    const effectiveOffset =
      typeof itemOffset === 'number' && itemOffset !== 0
        ? itemOffset
        : typeof seriesOffset === 'number' && seriesOffset !== 0
        ? seriesOffset
        : null;

    if (!boundTitle && effectiveOffset === null) return null;
    return { boundTitle, offset: effectiveOffset };
  }, [
    activePlayableItem?.Id,
    activePlayableItem?.ParentIndexNumber,
    item,
    danmakuBindings,
    seriesDanmakuBindings,
    itemOffsets,
    seriesOffsets,
  ]);

  if (loading || !item) {
    return <DetailPageSkeleton onBack={() => navigate(-1)} />;
  }

  const isSeries = item.Type === 'Series';
  const isEpisodeWithSeries = item.Type === 'Episode' && !!item.SeriesId;
  const heroEntity = isEpisodeWithSeries ? seriesItem || item : item;
  const favoriteTargetEntity = isEpisodeWithSeries ? seriesItem : item;
  const isFavorited = Boolean(favoriteTargetEntity?.UserData?.IsFavorite);
  const canToggleFavorite = Boolean(favoriteTargetEntity?.Id);
  const favoriteActionLabel = hasSeriesContext
    ? isFavorited
      ? '已追剧'
      : '追剧'
    : isFavorited
    ? '已收藏'
    : '收藏';

  const displayTitle = isEpisodeWithSeries
    ? seriesItem?.Name || item.SeriesName || item.Name
    : item.Name;

  const displayYear =
    seriesItem?.ProductionYear ||
    seriesItem?.PremiereDate?.slice(0, 4) ||
    item.ProductionYear ||
    item.PremiereDate?.slice(0, 4);
  const seriesOverview = (isEpisodeWithSeries ? seriesItem?.Overview : item.Overview)?.trim() || '';
  const episodeOverview = hasSeriesContext ? selectedEpisode?.Overview?.trim() || '' : '';
  const canToggleOverview = Boolean(hasSeriesContext && seriesOverview && episodeOverview);
  const effectiveOverviewMode =
    hasSeriesContext && overviewMode === 'episode' && episodeOverview
      ? 'episode'
      : hasSeriesContext && seriesOverview
      ? 'series'
      : episodeOverview
      ? 'episode'
      : 'series';
  const activeOverviewText = hasSeriesContext
    ? effectiveOverviewMode === 'episode'
      ? episodeOverview
      : seriesOverview
    : item.Overview?.trim() || '';

  const heroRating =
    typeof heroEntity.CommunityRating === 'number' && heroEntity.CommunityRating > 0
      ? heroEntity.CommunityRating.toFixed(1)
      : null;
  const heroOfficialRating = heroEntity.OfficialRating;
  const heroGenres = (heroEntity.Genres || []).slice(0, 3);
  const seriesEpisodeBadge = hasSeriesContext ? formatSeriesEpisodeBadge(heroEntity) : null;

  const activeMediaSource =
    sortedItemMediaSources.find((ms) => ms.Id === selectedMediaSourceId) ||
    sortedItemMediaSources[0];
  const activeSpecs = extractDetailedSourceSpecs(activeMediaSource);

  const activePlayableProgress =
    activePlayableItem?.RunTimeTicks && activePlayableItem?.UserData?.PlaybackPositionTicks
      ? Math.min(
          100,
          Math.round(
            (activePlayableItem.UserData.PlaybackPositionTicks / activePlayableItem.RunTimeTicks) *
              100
          )
        )
      : 0;
  const activeHasResume =
    (activePlayableItem?.UserData?.PlaybackPositionTicks || 0) > 0 &&
    !activePlayableItem?.UserData?.Played;

  const activeEpCode =
    hasSeriesContext && selectedEpisode
      ? `${
          selectedEpisode.ParentIndexNumber !== undefined
            ? `S${selectedEpisode.ParentIndexNumber}`
            : selectedEpisode.SeasonName || 'S1'
        }${
          selectedEpisode.IndexNumber !== undefined
            ? `E${String(selectedEpisode.IndexNumber).padStart(2, '0')}`
            : ''
        }`
      : '';

  const shouldAutoRedirectPrimaryPlay = Boolean(
    playbackSyncSettings.promptMode === 'auto' &&
      watchLedgerSuggestion &&
      (watchLedgerSuggestion.action === 'resume_movie' ||
        watchLedgerSuggestion.action === 'resume_episode' ||
        watchLedgerSuggestion.action === 'play_next_episode') &&
      (!hasManualEpisodeSelection ||
        watchLedgerSuggestion.matchedEpisode?.Id === activePlayableItem?.Id)
  );

  const primaryPlayLabel = startingPlay
    ? '准备播放...'
    : shouldAutoRedirectPrimaryPlay && watchLedgerSuggestion
    ? watchLedgerSuggestion.action === 'play_next_episode'
      ? `续播下一集 ${watchLedgerSuggestion.nextEpisodeTag || ''}`.trim()
      : watchLedgerSuggestion.action === 'resume_episode'
      ? `继续播放 ${watchLedgerSuggestion.recordEpisodeTag || ''} ${formatLedgerClock(
          watchLedgerSuggestion.resumeSeconds
        )}`.trim()
      : `继续播放 ${formatLedgerClock(watchLedgerSuggestion.resumeSeconds)}`
    : hasSeriesContext
    ? activePlayableItem
      ? `${activeHasResume ? '继续播放' : '立即播放'} 第 ${activePlayableItem.IndexNumber ?? 1} 集`
      : '正在加载分集...'
    : activeHasResume
    ? '继续播放'
    : '立即播放';

  const posterUrl = resolveItemPosterUrl(currentServer!.url, item, {
    maxWidth: 500,
    quality: 90,
    seriesItem,
  });

  const rawBackdropUrl = resolveItemBackdropUrl(currentServer!.url, item, {
    maxWidth: 1920,
    quality: 90,
    seriesItem,
    mode: 'hero',
    allowPrimaryFallback: false,
  });
  const ambientGlowUrl = resolveItemBackdropUrl(currentServer!.url, item, {
    maxWidth: 160,
    quality: 50,
    seriesItem,
    mode: 'card',
    allowPrimaryFallback: true,
  });
  const backdropCandidates = [
    rawBackdropUrl,
    stripImageFormatWebp(rawBackdropUrl),
    posterUrl,
    stripImageFormatWebp(posterUrl),
  ].filter((url, idx, arr): url is string => !!url && arr.indexOf(url) === idx);
  const effectiveBackdropUrl = backdropCandidates[backdropStage] || '';
  const isPosterBackdropFallback =
    !rawBackdropUrl ||
    (effectiveBackdropUrl !== '' && effectiveBackdropUrl === posterUrl) ||
    backdropStage >= 2;

  const seriesMetaParts: string[] = [];
  if (displayYear) seriesMetaParts.push(String(displayYear));
  if (hasSeriesContext) {
    if (seasons.length > 1) {
      seriesMetaParts.push(`共 ${seasons.length} 季`);
    }
    if (seriesEpisodeBadge) {
      seriesMetaParts.push(seriesEpisodeBadge);
    } else if (episodes.length > 0) {
      seriesMetaParts.push(`共 ${episodes.length} 集`);
    }
  }
  if (heroGenres.length > 0) {
    seriesMetaParts.push(heroGenres.join(' / '));
  }

  const heroPeople =
    isEpisodeWithSeries && seriesItem?.People?.length
      ? seriesItem.People
      : item.People || [];

  return (
    <div className="w-full text-[#1D1D1F] dark:text-[#F5F5F7] relative min-h-full flex flex-col">
      {/* 1. 全出血 Apple TV+ / Infuse 一体化沉浸 Hero */}
      <div className="relative w-full">
        {/* 动态剧照环境色柔光过渡带（160px 低清采样图减少模糊渲染开销） */}
        {ambientGlowUrl && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-20 inset-x-0 h-32 overflow-hidden z-0"
            style={{
              maskImage: 'linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0) 100%)',
              WebkitMaskImage:
                'linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0) 100%)',
            }}
          >
            <img
              src={ambientGlowUrl}
              alt=""
              decoding="async"
              className="w-full h-full object-cover object-bottom scale-110 blur-2xl saturate-150 opacity-[0.20] dark:opacity-[0.32]"
            />
          </div>
        )}

        <section
          ref={heroRef}
          className={`preserve-dark relative z-10 w-full overflow-hidden bg-[#0A0A0C] ${
            !hasSeriesContext ? 'min-h-[460px] md:min-h-[500px] flex flex-col' : ''
          }`}
        >
          {/* 真实剧照背景层 */}
          {effectiveBackdropUrl && (
            <img
              key={effectiveBackdropUrl}
              src={effectiveBackdropUrl}
              alt=""
              aria-hidden="true"
              decoding="async"
              onError={() => setBackdropStage((prev) => prev + 1)}
              className={`absolute inset-0 w-full h-full object-cover object-center pointer-events-none transition-opacity duration-500 ${
                isPosterBackdropFallback
                  ? 'opacity-30 blur-2xl scale-110'
                  : 'opacity-[0.58] scale-[1.02]'
              }`}
            />
          )}

          {/* 光学三层暗角遮罩 */}
          <div className="absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-black/55 via-black/[0.18] to-transparent pointer-events-none" />
          <div className="absolute inset-0 bg-gradient-to-t from-black/[0.88] via-black/[0.48] via-[42%] to-transparent dark:from-[#0A0A0C] dark:via-[#0A0A0C]/55 dark:via-[42%] dark:to-transparent pointer-events-none" />
          <div className="absolute inset-0 bg-gradient-to-r from-black/85 via-black/[0.52] via-[55%] to-transparent pointer-events-none" />

          {/* Hero 前景内容（顶部留白避让悬浮顶栏） */}
          <div
            className={`relative z-10 w-full max-w-[1440px] mx-auto px-8 lg:px-12 pt-16 pb-9 ${
              !hasSeriesContext ? 'flex-1 flex flex-col justify-between' : ''
            }`}
          >
          {/* 顶部导航与极简弹幕状态微标 */}
          <div className="flex items-center justify-between gap-4 mb-6">
            <button
              type="button"
              onClick={() => navigate(-1)}
              className="px-3.5 py-1.5 rounded-full bg-black/30 hover:bg-white/15 backdrop-blur-xl border border-white/[0.15] text-white/90 hover:text-white transition cursor-pointer inline-flex items-center gap-1.5 text-xs font-medium group"
              title="返回上一页"
            >
              <ArrowLeft className="w-3.5 h-3.5 group-hover:-translate-x-0.5 transition-transform" />
              <span>返回</span>
            </button>

            {localDanmakuStatus && (
              <div
                className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-black/35 backdrop-blur-xl border border-white/[0.14] text-[11px] text-white/90"
                title={
                  localDanmakuStatus.boundTitle
                    ? `已绑定弹幕库：${localDanmakuStatus.boundTitle}`
                    : '已保存本地弹幕时间轴偏移'
                }
              >
                <MessageSquareText className="w-3.5 h-3.5 text-[#F472B6] shrink-0" />
                {localDanmakuStatus.boundTitle && (
                  <span className="truncate max-w-[200px]">
                    已绑定弹幕库 · {localDanmakuStatus.boundTitle}
                  </span>
                )}
                {localDanmakuStatus.offset !== null && (
                  <span className="font-mono tabular-nums text-white/80">
                    已保存偏移 {localDanmakuStatus.offset > 0 ? '+' : ''}
                    {localDanmakuStatus.offset.toFixed(1)}s
                  </span>
                )}
              </div>
            )}
          </div>

          {/* 均衡双栏 Hero：左海报定锚 + 右侧一体化信息流 */}
          <div className="flex flex-col md:flex-row items-start md:items-end gap-7">
            {/* 左侧：剧集/电影竖版海报（稳定锚点，不重复显示单集封面图） */}
            <div className="w-40 sm:w-44 lg:w-48 aspect-[2/3] rounded-[14px] overflow-hidden shadow-[0_16px_40px_rgba(0,0,0,0.68)] ring-1 ring-inset ring-white/[0.16] shrink-0 bg-[#1C1C1E]">
              {posterUrl ? (
                <img
                  key={posterUrl}
                  src={posterUrl}
                  alt={displayTitle}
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
                      'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600"><rect width="100%" height="100%" fill="%231C1C1E"/><text x="50%" y="50%" fill="%2386868B" font-family="sans-serif" font-size="18" text-anchor="middle" dominant-baseline="middle">暂无海报</text></svg>';
                  }}
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="w-full h-full bg-[#1C1C1E] flex items-center justify-center text-sm text-white/50">
                  暂无海报
                </div>
              )}
            </div>

            {/* 右侧：一体化信息流（主体身份 -> 当前分集 -> 紧凑技术规格 -> 智能简介 -> 唯一主行动行） */}
            <div className="flex-1 min-w-0 space-y-3">
              {/* Row 1: 剧集/电影主体标题 + 评分 + 轻量点分隔元信息 */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h1 className="text-3xl sm:text-4xl font-bold text-white tracking-[-0.02em] drop-shadow-md">
                    {displayTitle}
                  </h1>
                  {heroRating && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/[0.12] border border-white/[0.18] text-white/95 text-xs font-mono font-semibold tabular-nums">
                      <Star className="w-3 h-3 fill-amber-400 text-amber-400" />
                      <span>{heroRating}</span>
                    </span>
                  )}
                  {heroOfficialRating && (
                    <span className="px-1.5 py-[1px] rounded-[4px] border border-white/30 text-[10px] font-semibold font-mono text-white/85">
                      {heroOfficialRating}
                    </span>
                  )}
                </div>

                {/* 轻量主体元信息行（点分隔，无沉重边框堆叠） */}
                {seriesMetaParts.length > 0 && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-white/80">
                    {seriesMetaParts.map((part, idx) => (
                      <React.Fragment key={`${part}-${idx}`}>
                        {idx > 0 && <span className="text-white/40">·</span>}
                        <span>{part}</span>
                      </React.Fragment>
                    ))}
                  </div>
                )}
              </div>

              {/* Row 2: 剧集当前聚焦分集行（点击下方分集时平滑切换） */}
              {hasSeriesContext && selectedEpisode && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <span className="px-2 py-0.5 rounded-md bg-white/[0.14] border border-white/[0.22] text-white text-xs font-mono font-semibold tabular-nums">
                    {activeEpCode}
                  </span>
                  <h2 className="text-base sm:text-lg font-semibold text-white truncate max-w-2xl">
                    {selectedEpisode.Name}
                  </h2>
                  {selectedEpisode.UserData?.Played ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.12] border border-white/[0.18] text-white/90 text-[11px] font-medium">
                      <Check className="w-3 h-3" />
                      <span>已看</span>
                    </span>
                  ) : activePlayableProgress > 0 ? (
                    <span className="px-2 py-0.5 rounded-md bg-white/[0.12] border border-white/[0.18] text-white/90 text-[11px] font-mono tabular-nums">
                      已播 {activePlayableProgress}%
                    </span>
                  ) : null}
                  {selectedEpisode.PremiereDate && (
                    <span className="text-[11px] font-mono text-white/60">
                      {selectedEpisode.PremiereDate.slice(0, 10)}
                    </span>
                  )}
                  {loadingEpisodeDetail && (
                    <Loader2 className="w-3.5 h-3.5 text-white/80 animate-spin shrink-0" />
                  )}
                </div>
              )}

              {/* Row 3: 精简观影元信息（仅保留片长与画质标） */}
              {activePlayableItem &&
                (activePlayableItem.RunTimeTicks || activeSpecs.resolution || activeSpecs.hdr) && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                    {activePlayableItem.RunTimeTicks && (
                      <span className="px-2 py-0.5 rounded-md bg-white/[0.08] border border-white/[0.12] text-white/90 tabular-nums">
                        {Math.round(ticksToSeconds(activePlayableItem.RunTimeTicks) / 60)} 分钟
                      </span>
                    )}
                    {activeSpecs.resolution && (
                      <span className="px-2 py-0.5 rounded-md bg-white/[0.14] border border-white/[0.22] text-white font-semibold">
                        {activeSpecs.resolution}
                      </span>
                    )}
                    {activeSpecs.hdr && (
                      <span className="px-2 py-0.5 rounded-md bg-white/[0.08] border border-white/[0.12] text-white/90">
                        {activeSpecs.hdr}
                      </span>
                    )}
                  </div>
                )}

              {/* Row 4: 智能切换简介区（支持极简「本集简介 / 剧集简介」切换） */}
              {(activeOverviewText || canToggleOverview) && (
                <div className="max-w-3xl space-y-1">
                  {activeOverviewText && (
                    <p
                      className={`text-sm text-white/85 leading-relaxed whitespace-pre-line ${
                        overviewExpanded ? '' : 'line-clamp-3'
                      }`}
                    >
                      {activeOverviewText}
                    </p>
                  )}

                  <div className="flex items-center gap-3 text-xs">
                    {activeOverviewText.length > 130 && (
                      <button
                        type="button"
                        onClick={() => setOverviewExpanded((v) => !v)}
                        className="font-medium text-white/90 hover:text-white underline-offset-2 hover:underline transition cursor-pointer"
                      >
                        {overviewExpanded ? '收起' : '展开全部'}
                      </button>
                    )}

                    {canToggleOverview && (
                      <div className="inline-flex items-center gap-1 text-[11px]">
                        <button
                          type="button"
                          onClick={() => {
                            setOverviewMode('episode');
                            setOverviewExpanded(false);
                          }}
                          className={`px-2 py-0.5 rounded-md transition cursor-pointer ${
                            effectiveOverviewMode === 'episode'
                              ? 'bg-white/[0.16] text-white font-medium'
                              : 'text-white/60 hover:text-white/90'
                          }`}
                        >
                          本集简介
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setOverviewMode('series');
                            setOverviewExpanded(false);
                          }}
                          className={`px-2 py-0.5 rounded-md transition cursor-pointer ${
                            effectiveOverviewMode === 'series'
                              ? 'bg-white/[0.16] text-white font-medium'
                              : 'text-white/60 hover:text-white/90'
                          }`}
                        >
                          剧集简介
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Row 5: 唯一主行动行（实心纯白主播放胶囊 + 同行紧凑多清晰度版本切换胶囊） */}
              <div className="pt-2 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    if (!activePlayableItem) return;
                    if (shouldAutoRedirectPrimaryPlay) {
                      void handleResumeFromWatchLedger();
                      return;
                    }
                    startPlayback(activePlayableItem, selectedMediaSourceId);
                  }}
                  disabled={startingPlay || !activePlayableItem}
                  className="px-8 py-2.5 rounded-full bg-white hover:bg-white/90 text-[#1D1D1F] font-semibold text-sm shadow-[0_8px_24px_rgba(0,0,0,0.3)] transition cursor-pointer inline-flex items-center gap-2 disabled:opacity-50 shrink-0"
                >
                  <Play className="w-4 h-4 fill-current" />
                  <span>{primaryPlayLabel}</span>
                </button>

                <button
                  type="button"
                  onClick={handleToggleFavorite}
                  disabled={togglingFavorite || !canToggleFavorite}
                  className={`px-4 py-2.5 rounded-full font-medium text-sm transition cursor-pointer inline-flex items-center gap-2 border shrink-0 disabled:opacity-50 ${
                    isFavorited
                      ? 'bg-rose-500/20 hover:bg-rose-500/30 border-rose-400/45 text-rose-100'
                      : 'bg-white/[0.12] hover:bg-white/[0.2] border-white/[0.2] text-white'
                  }`}
                  title={
                    hasSeriesContext
                      ? isFavorited
                        ? '已加入 Emby 追剧收藏（点击取消）'
                        : '加入 Emby 追剧收藏，连载更新后可在「继续观看 / 追剧收藏」快速找到'
                      : isFavorited
                      ? '已加入 Emby 收藏（点击取消）'
                      : '加入 Emby 收藏'
                  }
                >
                  {togglingFavorite ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Heart
                      className={`w-4 h-4 transition-transform ${
                        isFavorited ? 'fill-rose-400 text-rose-400 scale-105' : 'text-white/90'
                      }`}
                    />
                  )}
                  <span>{favoriteActionLabel}</span>
                </button>

                {sortedItemMediaSources.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span
                      className="inline-flex items-center gap-1 text-[11px] text-white/60 mr-0.5"
                      title="切换版本"
                    >
                      <Layers className="w-3.5 h-3.5 text-white/75" />
                    </span>
                    {sortedItemMediaSources.map((ms, idx) => {
                      const isSelected =
                        ms.Id === (selectedMediaSourceId ?? sortedItemMediaSources[0]?.Id);
                      const meta = formatMediaSourceMeta(ms);
                      const compactLabel =
                        [meta.resolutionLabel, meta.hdrLabel, meta.sizeLabel]
                          .filter(Boolean)
                          .join(' · ') ||
                        ms.Name ||
                        `版本 ${idx + 1}`;
                      const tooltipText = [
                        ms.Name,
                        [meta.resolutionLabel, meta.hdrLabel, meta.containerLabel, meta.sizeLabel]
                          .filter(Boolean)
                          .join(' · '),
                      ]
                        .filter(Boolean)
                        .join('\n');

                      return (
                        <button
                          key={ms.Id}
                          type="button"
                          onClick={() => setSelectedMediaSourceId(ms.Id)}
                          title={tooltipText}
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-mono transition cursor-pointer ${
                            isSelected
                              ? 'bg-white border-white text-[#1D1D1F] font-semibold shadow-sm'
                              : 'bg-white/[0.08] border-white/[0.15] text-white/85 hover:bg-white/[0.16] hover:text-white'
                          }`}
                        >
                          <span>{compactLabel}</span>
                          {idx === 0 && (
                            <span
                              className={`px-1.5 py-0.5 rounded-full text-[10px] font-sans font-bold leading-4 ${
                                isSelected
                                  ? 'bg-[#1D1D1F]/10 text-[#1D1D1F]'
                                  : 'bg-white/15 text-white'
                              }`}
                            >
                              最高
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 本地观影账本轻量续播提示条（0ms 本地匹配，零跨服请求） */}
              {watchLedgerSuggestion && currentServer && (
                <div className="pt-1">
                  <div className="inline-flex flex-wrap items-center gap-2.5 px-3.5 py-2 rounded-xl bg-white/[0.10] border border-white/[0.18] text-white text-xs max-w-full">
                    <History className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                    <span className="text-white/90">
                      上次在「{watchLedgerSuggestion.record.sourceServerName}」
                      {watchLedgerSuggestion.action === 'resume_episode' ? (
                        <>
                          看到
                          <strong className="font-semibold text-white mx-1 font-mono">
                            {watchLedgerSuggestion.recordEpisodeTag}{' '}
                            {formatLedgerClock(watchLedgerSuggestion.resumeSeconds)}
                          </strong>
                        </>
                      ) : watchLedgerSuggestion.action === 'play_next_episode' ? (
                        <>
                          已看完
                          <strong className="font-semibold text-white mx-1 font-mono">
                            {watchLedgerSuggestion.recordEpisodeTag}
                          </strong>
                        </>
                      ) : watchLedgerSuggestion.action === 'resume_movie' ? (
                        <>
                          看到
                          <strong className="font-semibold text-white mx-1 font-mono">
                            {formatLedgerClock(watchLedgerSuggestion.resumeSeconds)}
                          </strong>
                        </>
                      ) : (
                        <>
                          已看完
                          {watchLedgerSuggestion.recordEpisodeTag ? (
                            <strong className="font-semibold text-white mx-1 font-mono">
                              {watchLedgerSuggestion.recordEpisodeTag}
                            </strong>
                          ) : (
                            <strong className="font-semibold text-white mx-1">本片</strong>
                          )}
                        </>
                      )}
                      {watchLedgerSuggestion.record.updatedAt ? (
                        <span className="text-white/60">
                          · {formatLedgerRelativeTime(watchLedgerSuggestion.record.updatedAt)}
                        </span>
                      ) : null}
                    </span>

                    <div className="inline-flex items-center gap-1.5">
                      {watchLedgerSuggestion.action !== 'already_watched' && (
                        <button
                          type="button"
                          disabled={startingPlay}
                          onClick={() => void handleResumeFromWatchLedger()}
                          className="px-2.5 py-1 rounded-lg bg-white text-[#1D1D1F] hover:bg-white/90 font-semibold transition cursor-pointer disabled:opacity-50"
                        >
                          {watchLedgerSuggestion.action === 'play_next_episode'
                            ? `续播下一集 ${watchLedgerSuggestion.nextEpisodeTag || ''}`.trim()
                            : watchLedgerSuggestion.action === 'resume_episode'
                            ? `续播 ${watchLedgerSuggestion.recordEpisodeTag || '此集'}`
                            : '从此进度续播'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setDismissedLedgerToken(
                            `${currentServer.id}::${item.Id}::${watchLedgerSuggestion.record.key}::${watchLedgerSuggestion.record.updatedAt}`
                          )
                        }
                        title="忽略本次提示"
                        className="p-1 rounded-md text-white/60 hover:text-white hover:bg-white/[0.12] transition cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
        </section>
      </div>

      {/* 2. 剧集选集网格（紧贴 Hero 下方直接占据首屏） */}
      {hasSeriesContext && (
        <div className="w-full max-w-[1440px] mx-auto px-8 lg:px-12 mt-8">
          {episodesLoading ? (
            <EpisodeGridSkeleton count={8} />
          ) : (
            <EpisodeGrid
              episodes={episodes}
              serverUrl={currentServer!.url}
              currentEpisodeId={
                item.Type === 'Episode'
                  ? item.Id
                  : cachedPlayerItem?.Type === 'Episode' && cachedPlayerItem.SeriesId === item.Id
                  ? cachedPlayerItem.Id
                  : undefined
              }
              selectedEpisodeId={selectedEpisode?.Id}
              seriesItem={isSeries ? item : seriesItem}
              seasons={seasons}
              selectedSeasonId={selectedSeasonId}
              onSeasonChange={handleSeasonChange}
              onSelectEpisode={handleSelectEpisode}
              onPlayEpisode={(ep) =>
                startPlayback(
                  ep,
                  ep.Id === activePlayableItem?.Id ? selectedMediaSourceId : undefined
                )
              }
            />
          )}
        </div>
      )}

      {/* 3. 演职员横滑轨道 & 相关推荐海报墙 */}
      {(heroPeople.length > 0 || similarItems.length > 0) && (
        <div className="relative z-10 w-full max-w-[1440px] mx-auto px-8 lg:px-12 mt-10 space-y-10">
          {heroPeople.length > 0 && currentServer && (
            <CastRail
              people={heroPeople}
              serverUrl={currentServer.url}
              onSelectPerson={(person) =>
                navigate(`/search?q=${encodeURIComponent(person.Name)}`)
              }
            />
          )}

          {similarItems.length > 0 && currentServer && (
            <div
              className={
                heroPeople.length > 0
                  ? 'pt-9 border-t border-black/[0.06] dark:border-white/[0.07]'
                  : ''
              }
            >
              <MediaRail title="相关推荐">
                {similarItems.map((sim) => (
                  <div
                    key={sim.Id}
                    className="w-[164px] sm:w-[178px] lg:w-[192px] flex-shrink-0"
                  >
                    <MediaCard
                      item={sim}
                      serverUrl={currentServer.url}
                      onClick={handleSimilarCardClick}
                      aspectRatio="poster"
                    />
                  </div>
                ))}
              </MediaRail>
            </div>
          )}
        </div>
      )}

      {/* 4. Apple TV 风格「关于本片与媒体规格」底区 */}
      <div className="mt-auto">
        <DetailAboutSection
          item={item}
          seriesItem={seriesItem}
          activePlayableItem={activePlayableItem}
          activeMediaSource={activeMediaSource}
          mediaSourcesCount={sortedItemMediaSources.length}
          overviewText={seriesOverview || activeOverviewText}
        />
      </div>
    </div>
  );
};

export default DetailPage;
