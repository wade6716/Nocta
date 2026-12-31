import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import type { NavigateFunction } from 'react-router-dom';
import {
  getPlaybackInfo,
  getSeriesEpisodes,
  getSeriesSeasons,
  mapStreamTracks,
  type EmbyChapter,
  type EmbyItem,
  type EmbyMediaSource,
} from '../../api/embyClient';
import type { SavedServer } from '../../stores/useAuthStore';
import { getServerAllLines } from '../../utils/serverLines';
import { usePlaybackTimeStore } from '../../stores/usePlaybackTimeStore';
import type { usePlayerStore } from '../../stores/usePlayerStore';
import {
  buildStreamUrlForEngine,
  collectSiblingEpisodeMediaSources,
  fetchAndPreparePlaybackSession,
  mergeMediaSources,
} from '../playbackSessionService';
import { shouldTriggerAutoNext } from '../skipSegmentsUtils';
import {
  filterEpisodesForPlaybackSeason,
  findCurrentEpisodeIndex,
  findNextSeason,
  pickMatchingSeason,
  resolveAdjacentEpisodes,
} from '../episodeNavigationUtils';
import type { IPlayerEngine } from '../types';
import type { ConsumedPreloadResult } from './useNextEpisodePreloader';
import type { MiniHudState } from '../../components/player/MiniActionHud';
import type { ActivePanelType } from '../../components/player/PlayerPanelsHost';

type SetPlaybackContextFn = ReturnType<typeof usePlayerStore.getState>['setPlaybackContext'];

export interface UseEpisodeNavigationOptions {
  currentServer: SavedServer | null;
  item: EmbyItem | null;
  mediaSource: EmbyMediaSource | null;
  availableMediaSources: EmbyMediaSource[];
  playSessionId: string | null;
  currentStreamUrl: string | null;
  engineType: 'mpv' | 'html5';
  effectiveDuration: number;
  autoPlayNext: boolean;
  isLoadingVideo: boolean;
  isBuffering: boolean;
  videoError: string | null;
  navigate: NavigateFunction;
  setActivePanel: React.Dispatch<React.SetStateAction<ActivePanelType>>;
  setChapters: React.Dispatch<React.SetStateAction<EmbyChapter[]>>;
  setCurrentStreamUrl: React.Dispatch<React.SetStateAction<string | null>>;
  setReloadToken: React.Dispatch<React.SetStateAction<number>>;
  stopActiveRelay: () => void;
  setPlaybackContext: SetPlaybackContextFn;
  mergeAvailableMediaSources: (sources: EmbyMediaSource[]) => void;
  updateTime: (time: number, duration?: number) => void;
  beginLoadState: () => void;
  setVideoErrorState: (err: string | null) => void;
  setStallNotice: React.Dispatch<React.SetStateAction<string | null>>;
  setStallReport: React.Dispatch<React.SetStateAction<any>>;
  syncBridgePlaybackState: () => void;
  resetDeltaSeekSession: () => void;
  reportStoppedNow: (positionSeconds: number) => Promise<void>;
  consumePreloadedSessionRef: React.MutableRefObject<
    (targetEpId: string) => Promise<ConsumedPreloadResult | null>
  >;
  releaseActivePreloadRef: React.MutableRefObject<() => void>;
  showMiniHud: (payload: Omit<MiniHudState, 'id'>, durationMs?: number) => void;
  // Shared refs
  isMountedRef: React.MutableRefObject<boolean>;
  engineRef: React.MutableRefObject<IPlayerEngine | null>;
  upstreamStreamUrlRef: React.MutableRefObject<string | null>;
  hasInitialSeekedRef: React.MutableRefObject<boolean>;
  preserveInitialTimeOnceRef: React.MutableRefObject<boolean>;
  initialTimeRef: React.MutableRefObject<number>;
  lastValidTimeRef: React.MutableRefObject<number>;
  lastStoreTimeUpdateRef: React.MutableRefObject<{ at: number; time: number; dur: number }>;
  autoSwitchedItemIdRef: React.MutableRefObject<string | null>;
  isSwitchingEpisodeRef: React.MutableRefObject<boolean>;
  switchingTargetIdRef: React.MutableRefObject<string | null>;
  episodeSwitchReqIdRef: React.MutableRefObject<number>;
  mediaSourceSwitchReqIdRef: React.MutableRefObject<number>;
  nextEpisodeRef: React.MutableRefObject<EmbyItem | null>;
  cancelAutoNextRef: React.MutableRefObject<boolean>;
  switchToEpisodeRef: React.MutableRefObject<(targetEp: EmbyItem) => Promise<void>>;
}

export interface UseEpisodeNavigationReturn {
  seasons: EmbyItem[];
  selectedSeasonId: string | null;
  episodes: EmbyItem[];
  episodesLoading: boolean;
  drawerEpisodesLoading: boolean;
  isSwitchingEpisode: boolean;
  prevEpisode: EmbyItem | null;
  nextEpisode: EmbyItem | null;
  cancelAutoNext: boolean;
  setCancelAutoNext: React.Dispatch<React.SetStateAction<boolean>>;
  autoNextCountdown: number | null;
  setAutoNextCountdown: React.Dispatch<React.SetStateAction<number | null>>;
  handleSelectSeasonInDrawer: (seasonId: string) => Promise<void>;
  switchToEpisode: (targetEp: EmbyItem) => Promise<void>;
  switchMediaSource: (ms: EmbyMediaSource) => Promise<void>;
}

/**
 * 剧集季/集列表、上一集/下一集计算、多版本原画源热切、
 * 原地无缝切集（含进度保护上报与预加载激活）及自动连播倒计时控制器。
 */
export function useEpisodeNavigation(
  opts: UseEpisodeNavigationOptions
): UseEpisodeNavigationReturn {
  const {
    currentServer,
    item,
    mediaSource,
    availableMediaSources,
    playSessionId,
    currentStreamUrl,
    engineType,
    effectiveDuration,
    autoPlayNext,
    isLoadingVideo,
    isBuffering,
    videoError,
    navigate,
    setActivePanel,
    setChapters,
    setCurrentStreamUrl,
    setReloadToken,
    stopActiveRelay,
    setPlaybackContext,
    mergeAvailableMediaSources,
    updateTime,
    beginLoadState,
    setVideoErrorState,
    setStallNotice,
    setStallReport,
    syncBridgePlaybackState,
    resetDeltaSeekSession,
    reportStoppedNow,
    consumePreloadedSessionRef,
    releaseActivePreloadRef,
    showMiniHud,
    isMountedRef,
    engineRef,
    upstreamStreamUrlRef,
    hasInitialSeekedRef,
    preserveInitialTimeOnceRef,
    initialTimeRef,
    lastValidTimeRef,
    lastStoreTimeUpdateRef,
    autoSwitchedItemIdRef,
    isSwitchingEpisodeRef,
    switchingTargetIdRef,
    episodeSwitchReqIdRef,
    mediaSourceSwitchReqIdRef,
    nextEpisodeRef,
    cancelAutoNextRef,
    switchToEpisodeRef,
  } = opts;

  const [seasons, setSeasons] = useState<EmbyItem[]>([]);
  const [selectedSeasonId, setSelectedSeasonId] = useState<string | null>(null);
  const [playbackSeasonId, setPlaybackSeasonId] = useState<string | null>(null);
  const [playbackEpisodes, setPlaybackEpisodes] = useState<EmbyItem[]>([]);
  const [drawerEpisodes, setDrawerEpisodes] = useState<EmbyItem[]>([]);
  const [nextSeasonFirstEpisode, setNextSeasonFirstEpisode] = useState<EmbyItem | null>(null);
  const [episodesLoading, setEpisodesLoading] = useState(false);
  const [drawerEpisodesLoading, setDrawerEpisodesLoading] = useState(false);
  const [isSwitchingEpisode, setIsSwitchingEpisode] = useState(false);
  const [cancelAutoNext, setCancelAutoNext] = useState(false);
  cancelAutoNextRef.current = cancelAutoNext;
  const [autoNextCountdown, setAutoNextCountdown] = useState<number | null>(null);

  // 拉取剧集季与分集列表（支持无季目录剧集、缺失 SeasonId、跨季衔接与抽屉切季隔离）
  const seasonReqIdRef = useRef(0);
  const prevSeriesIdRef = useRef<string | null>(null);
  useEffect(() => {
    seasonReqIdRef.current += 1;
    setNextSeasonFirstEpisode(null);
    if (!item || !currentServer) {
      prevSeriesIdRef.current = null;
      setSeasons([]);
      setSelectedSeasonId(null);
      setPlaybackSeasonId(null);
      setPlaybackEpisodes([]);
      setDrawerEpisodes([]);
      setEpisodesLoading(false);
      setDrawerEpisodesLoading(false);
      setIsSwitchingEpisode(false);
      return;
    }
    const targetSeriesId = item.Type === 'Series' ? item.Id : item.SeriesId;
    if (!targetSeriesId) {
      prevSeriesIdRef.current = null;
      setSeasons([]);
      setSelectedSeasonId(null);
      setPlaybackSeasonId(null);
      setPlaybackEpisodes([]);
      setDrawerEpisodes([]);
      setEpisodesLoading(false);
      setDrawerEpisodesLoading(false);
      setIsSwitchingEpisode(false);
      return;
    }

    const seriesScopeKey = `${currentServer.id}::${targetSeriesId}`;
    if (prevSeriesIdRef.current !== seriesScopeKey) {
      prevSeriesIdRef.current = seriesScopeKey;
      setSeasons([]);
      setSelectedSeasonId(null);
      setPlaybackSeasonId(null);
      setPlaybackEpisodes([]);
      setDrawerEpisodes([]);
      setDrawerEpisodesLoading(false);
      setIsSwitchingEpisode(false);
    }

    let cancelled = false;
    (async () => {
      try {
        setEpisodesLoading(true);
        const seasonsRes = await getSeriesSeasons(
          currentServer.url,
          currentServer.userId,
          targetSeriesId,
          currentServer.accessToken
        ).catch(() => ({ Items: [] as EmbyItem[] }));
        if (cancelled) return;
        const seasonList = seasonsRes.Items || [];
        setSeasons(seasonList);

        let matchSeason = pickMatchingSeason(seasonList, item);
        let loadedEpisodes: EmbyItem[] = [];

        if (matchSeason) {
          setSelectedSeasonId(matchSeason.Id);
          setPlaybackSeasonId(matchSeason.Id);
          const epRes = await getSeriesEpisodes(
            currentServer.url,
            currentServer.userId,
            targetSeriesId,
            matchSeason.Id,
            currentServer.accessToken
          ).catch(() => ({ Items: [] as EmbyItem[] }));
          if (cancelled) return;
          loadedEpisodes = epRes.Items || [];
        }

        // 若无季列表，或预选季未命中当前集（例如首屏缺 SeasonId/第 0 季在前），兜底拉取全剧分集定位
        if (loadedEpisodes.length === 0 || findCurrentEpisodeIndex(loadedEpisodes, item) < 0) {
          const allEpRes = await getSeriesEpisodes(
            currentServer.url,
            currentServer.userId,
            targetSeriesId,
            undefined,
            currentServer.accessToken
          ).catch(() => ({ Items: [] as EmbyItem[] }));
          if (cancelled) return;
          const allEpisodes = allEpRes.Items || [];
          const matchedIdx = findCurrentEpisodeIndex(allEpisodes, item);
          if (matchedIdx >= 0) {
            const matchedEp = allEpisodes[matchedIdx];
            const resolvedSeason =
              (matchedEp.SeasonId && seasonList.find((s) => s.Id === matchedEp.SeasonId)) ||
              (typeof matchedEp.ParentIndexNumber === 'number'
                ? seasonList.find((s) => s.IndexNumber === matchedEp.ParentIndexNumber)
                : null) ||
              matchSeason;
            matchSeason = resolvedSeason || null;
            if (matchSeason) {
              setSelectedSeasonId(matchSeason.Id);
              setPlaybackSeasonId(matchSeason.Id);
            }
            loadedEpisodes = filterEpisodesForPlaybackSeason(allEpisodes, matchedEp, matchSeason);
          } else if (loadedEpisodes.length === 0 && allEpisodes.length > 0) {
            loadedEpisodes = allEpisodes;
          }
        }

        if (cancelled) return;
        setPlaybackEpisodes(loadedEpisodes);
        setDrawerEpisodes(loadedEpisodes);
        setEpisodesLoading(false);

        // 若当前已是本季最后一集，预探测下一正片季第 1 集以支持跨季连播与下一集按钮
        const { currentEpisodeIndex, nextEpisode: inSeasonNext } = resolveAdjacentEpisodes(
          loadedEpisodes,
          item
        );
        if (currentEpisodeIndex >= 0 && !inSeasonNext && seasonList.length > 1) {
          const nextSeason = findNextSeason(seasonList, matchSeason, item);
          if (nextSeason) {
            const nextSeasonRes = await getSeriesEpisodes(
              currentServer.url,
              currentServer.userId,
              targetSeriesId,
              nextSeason.Id,
              currentServer.accessToken
            ).catch(() => ({ Items: [] as EmbyItem[] }));
            if (!cancelled) {
              setNextSeasonFirstEpisode(nextSeasonRes.Items?.[0] ?? null);
            }
          }
        }
      } catch {
        if (!cancelled) setEpisodesLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    item?.Id,
    item?.Type,
    item?.SeriesId,
    item?.SeasonId,
    item?.ParentIndexNumber,
    currentServer?.id,
  ]);

  const handleSelectSeasonInDrawer = useCallback(
    async (seasonId: string) => {
      setSelectedSeasonId(seasonId);
      if (seasonId === playbackSeasonId && playbackEpisodes.length > 0) {
        seasonReqIdRef.current += 1;
        setDrawerEpisodesLoading(false);
        setDrawerEpisodes(playbackEpisodes);
        return;
      }
      const targetSeriesId = item?.Type === 'Series' ? item.Id : item?.SeriesId;
      if (!currentServer || !targetSeriesId) return;
      const reqId = ++seasonReqIdRef.current;
      try {
        setDrawerEpisodesLoading(true);
        const epRes = await getSeriesEpisodes(
          currentServer.url,
          currentServer.userId,
          targetSeriesId,
          seasonId,
          currentServer.accessToken
        );
        if (!isMountedRef.current || reqId !== seasonReqIdRef.current) return;
        setDrawerEpisodes(epRes.Items || []);
      } catch (e) {
        if (!isMountedRef.current || reqId !== seasonReqIdRef.current) return;
        console.warn(e);
      } finally {
        if (isMountedRef.current && reqId === seasonReqIdRef.current) {
          setDrawerEpisodesLoading(false);
        }
      }
    },
    [currentServer, item, isMountedRef, playbackSeasonId, playbackEpisodes]
  );

  // 当同季分集加载完毕后，同步合并当前集的多版本源（兼容 Emby 已合并 MediaSources 与未合并的同集多条目）
  useEffect(() => {
    if (!item || playbackEpisodes.length === 0) return;
    const siblingSources = collectSiblingEpisodeMediaSources(item, playbackEpisodes);
    if (siblingSources.length > 0) {
      mergeAvailableMediaSources(siblingSources);
    }
  }, [
    item?.Id,
    item?.IndexNumber,
    item?.ParentIndexNumber,
    playbackEpisodes,
    mergeAvailableMediaSources,
  ]);

  const { prevEpisode, nextEpisode } = useMemo(
    () => resolveAdjacentEpisodes(playbackEpisodes, item, nextSeasonFirstEpisode),
    [playbackEpisodes, item, nextSeasonFirstEpisode]
  );
  nextEpisodeRef.current = nextEpisode;

  // 原地无缝切换到其它分集（带 ReqId 竞态防护、防并发双击切集锁，不销毁底层 mpv 实例）
  const switchToEpisode = useCallback(
    async (targetEp: EmbyItem) => {
      if (!currentServer || !targetEp) return;
      if (isSwitchingEpisodeRef.current && switchingTargetIdRef.current === targetEp.Id) {
        return;
      }

      resetDeltaSeekSession();
      preserveInitialTimeOnceRef.current = false;
      isSwitchingEpisodeRef.current = true;
      switchingTargetIdRef.current = targetEp.Id;
      autoSwitchedItemIdRef.current = targetEp.Id;
      setIsSwitchingEpisode(true);

      const reqId = ++episodeSwitchReqIdRef.current;
      mediaSourceSwitchReqIdRef.current += 1;
      try {
        beginLoadState();
        setStallNotice(null);
        setStallReport(null);
        setActivePanel('none');
        setAutoNextCountdown(null);
        syncBridgePlaybackState();

        // 立刻暂停旧流，防止在拉取 Emby 会话期间继续触发旧流进度或 EOF 事件
        engineRef.current?.pause().catch(() => {});

        // 先使用准确现场进度上报上一集停止
        await reportStoppedNow(
          lastValidTimeRef.current || usePlaybackTimeStore.getState().currentTime
        );
        if (reqId !== episodeSwitchReqIdRef.current) return;

        const preloaded = await consumePreloadedSessionRef.current(targetEp.Id);
        if (reqId !== episodeSwitchReqIdRef.current) return;

        if (preloaded) {
          stopActiveRelay();
          upstreamStreamUrlRef.current = preloaded.session.streamUrl;
          const targetStart = Math.max(
            preloaded.session.initialTime,
            preloaded.skippedIntro ? preloaded.startSec : 0
          );
          hasInitialSeekedRef.current = targetStart <= 0;
          initialTimeRef.current = targetStart;
          lastValidTimeRef.current = targetStart;
          lastStoreTimeUpdateRef.current = { at: 0, time: targetStart, dur: 0 };
          setChapters(preloaded.session.item.Chapters || []);
          updateTime(targetStart, 0);
          setPlaybackContext({
            ...preloaded.session,
            streamUrl: preloaded.localStreamUrl,
            initialTime: targetStart,
          });
          setCurrentStreamUrl(preloaded.localStreamUrl);
          setReloadToken((t) => t + 1);
          navigate(`/player/${preloaded.session.item.Id}`, { replace: true });
          return;
        }

        const session = await fetchAndPreparePlaybackSession(
          currentServer,
          targetEp.Id,
          engineType
        );
        if (reqId !== episodeSwitchReqIdRef.current) return;

        stopActiveRelay();
        upstreamStreamUrlRef.current = session.streamUrl;
        hasInitialSeekedRef.current = session.initialTime <= 0;
        initialTimeRef.current = session.initialTime;
        lastValidTimeRef.current = session.initialTime;
        lastStoreTimeUpdateRef.current = { at: 0, time: session.initialTime, dur: 0 };
        setChapters(session.item.Chapters || []);
        updateTime(session.initialTime, 0);
        setPlaybackContext(session);
        setCurrentStreamUrl(session.streamUrl);
        setReloadToken((t) => t + 1);
        navigate(`/player/${session.item.Id}`, { replace: true });
      } catch (err: any) {
        if (reqId !== episodeSwitchReqIdRef.current) return;
        isSwitchingEpisodeRef.current = false;
        switchingTargetIdRef.current = null;
        setVideoErrorState(err?.message || '切换剧集失败');
        syncBridgePlaybackState();
      } finally {
        if (isMountedRef.current && reqId === episodeSwitchReqIdRef.current) {
          setIsSwitchingEpisode(false);
        }
      }
    },
    [
      currentServer,
      currentStreamUrl,
      engineType,
      navigate,
      reportStoppedNow,
      resetDeltaSeekSession,
      consumePreloadedSessionRef,
      setPlaybackContext,
      beginLoadState,
      setVideoErrorState,
      setActivePanel,
      setChapters,
      setCurrentStreamUrl,
      setReloadToken,
      stopActiveRelay,
      setStallNotice,
      setStallReport,
      syncBridgePlaybackState,
      updateTime,
      autoSwitchedItemIdRef,
      engineRef,
      episodeSwitchReqIdRef,
      hasInitialSeekedRef,
      initialTimeRef,
      isMountedRef,
      isSwitchingEpisodeRef,
      lastStoreTimeUpdateRef,
      lastValidTimeRef,
      mediaSourceSwitchReqIdRef,
      switchingTargetIdRef,
      upstreamStreamUrlRef,
    ]
  );
  switchToEpisodeRef.current = switchToEpisode;

  // 原地切换多版本片源 (4K / 1080p 原画直连热切，兼容已合并 MediaSources 与同集多条目，保留播放进度)
  const switchMediaSource = useCallback(
    async (ms: EmbyMediaSource) => {
      if (!currentServer || !item || !playSessionId) return;
      if (mediaSource?.Id === ms.Id) return;
      if (isSwitchingEpisodeRef.current) return;

      const reqId = ++mediaSourceSwitchReqIdRef.current;
      releaseActivePreloadRef.current();
      resetDeltaSeekSession();
      const liveSec =
        lastValidTimeRef.current ||
        engineRef.current?.currentTime ||
        usePlaybackTimeStore.getState().currentTime;
      const targetItemId = ms.ItemId || item.Id;

      initialTimeRef.current = liveSec;
      hasInitialSeekedRef.current = liveSec <= 0;
      beginLoadState();
      setStallNotice(null);
      setStallReport(null);
      syncBridgePlaybackState();
      showMiniHud({
        icon: 'info',
        label: '正在切换原画版本',
        subLabel: ms.Name || ms.Container?.toUpperCase(),
      });

      // 立刻暂停旧流，防止在拉取 PlaybackInfo 期间继续播放或触发 EOF
      engineRef.current?.pause().catch(() => {});
      if (targetItemId !== item.Id) {
        await reportStoppedNow(liveSec);
        if (
          !isMountedRef.current ||
          reqId !== mediaSourceSwitchReqIdRef.current ||
          isSwitchingEpisodeRef.current
        ) {
          return;
        }
      }

      let resolvedMs: EmbyMediaSource = { ...ms, ItemId: targetItemId };
      let resolvedPlaySessionId = playSessionId;
      let mergedSources = availableMediaSources;

      try {
        const pbInfo = await getPlaybackInfo(
          currentServer.url,
          currentServer.userId,
          targetItemId,
          currentServer.accessToken
        );
        if (
          !isMountedRef.current ||
          reqId !== mediaSourceSwitchReqIdRef.current ||
          isSwitchingEpisodeRef.current
        ) {
          return;
        }
        if (pbInfo.PlaySessionId) {
          resolvedPlaySessionId = pbInfo.PlaySessionId;
        }
        const pbSources = (pbInfo.MediaSources || []).map((s) => ({
          ...s,
          ItemId: s.ItemId || targetItemId,
        }));
        const matched =
          pbSources.find((s) => s.Id === ms.Id) ||
          (targetItemId !== item.Id ? pbSources[0] : undefined);
        if (matched) {
          const mergedMatch =
            mergeMediaSources([matched], [resolvedMs]).find((s) => s.Id === matched.Id) || matched;
          resolvedMs = {
            ...mergedMatch,
            ItemId: mergedMatch.ItemId || targetItemId,
            MediaStreams:
              mergedMatch.MediaStreams && mergedMatch.MediaStreams.length > 0
                ? mergedMatch.MediaStreams
                : resolvedMs.MediaStreams,
          };
        }
        if (pbSources.length > 0) {
          mergedSources = mergeMediaSources(pbSources, availableMediaSources);
        }
      } catch (err) {
        console.warn('[PlayerPage] 切换版本刷新 PlaybackInfo 失败，回退本地元数据:', err);
        if (
          !isMountedRef.current ||
          reqId !== mediaSourceSwitchReqIdRef.current ||
          isSwitchingEpisodeRef.current
        ) {
          return;
        }
      }

      const targetItem =
        targetItemId !== item.Id
          ? playbackEpisodes.find((ep) => ep.Id === targetItemId) || { ...item, Id: targetItemId }
          : item;

      const sUrl = buildStreamUrlForEngine(
        currentServer.url,
        targetItem.Id,
        resolvedMs,
        resolvedPlaySessionId,
        currentServer.accessToken,
        engineType,
        getServerAllLines(currentServer).map((l) => l.url)
      );
      upstreamStreamUrlRef.current = sUrl;
      const { audioTracks: aTracks, subtitleTracks: sTracks } = mapStreamTracks(
        currentServer.url,
        targetItem.Id,
        resolvedMs,
        currentServer.accessToken
      );

      stopActiveRelay();
      preserveInitialTimeOnceRef.current = true;
      setPlaybackContext({
        item: targetItem,
        mediaSource: resolvedMs,
        availableMediaSources: mergedSources,
        playSessionId: resolvedPlaySessionId,
        streamUrl: sUrl,
        audioTracks: aTracks,
        subtitleTracks: sTracks,
        initialTime: liveSec,
      });
      setCurrentStreamUrl(sUrl);
      setReloadToken((t) => t + 1);
      if (targetItem.Id !== item.Id) {
        navigate(`/player/${targetItem.Id}`, { replace: true });
      }
    },
    [
      currentServer,
      currentStreamUrl,
      item,
      mediaSource?.Id,
      playSessionId,
      availableMediaSources,
      playbackEpisodes,
      engineType,
      navigate,
      preserveInitialTimeOnceRef,
      releaseActivePreloadRef,
      reportStoppedNow,
      resetDeltaSeekSession,
      beginLoadState,
      setPlaybackContext,
      setCurrentStreamUrl,
      setReloadToken,
      stopActiveRelay,
      setStallNotice,
      setStallReport,
      showMiniHud,
      syncBridgePlaybackState,
      engineRef,
      hasInitialSeekedRef,
      initialTimeRef,
      isMountedRef,
      isSwitchingEpisodeRef,
      lastValidTimeRef,
      mediaSourceSwitchReqIdRef,
      upstreamStreamUrlRef,
    ]
  );

  // 自动连播下一集监听（订阅高频时间 Store，仅在倒计时整数秒变化时更新 UI 状态）
  useEffect(() => {
    if (
      !nextEpisode ||
      !autoPlayNext ||
      cancelAutoNext ||
      isSwitchingEpisodeRef.current ||
      isLoadingVideo ||
      isBuffering ||
      videoError ||
      effectiveDuration <= 60
    ) {
      setAutoNextCountdown(null);
      return;
    }

    const evaluate = (liveTime: number) => {
      if (isSwitchingEpisodeRef.current) return;
      const remaining = effectiveDuration - liveTime;
      if (remaining <= 15 && liveTime > 10) {
        const triggerNow = shouldTriggerAutoNext(remaining, liveTime);
        const secs = triggerNow ? 0 : Math.max(1, Math.ceil(remaining));
        setAutoNextCountdown((prev) => (prev === secs ? prev : secs));
        if (triggerNow && autoSwitchedItemIdRef.current !== nextEpisode.Id) {
          autoSwitchedItemIdRef.current = nextEpisode.Id;
          void switchToEpisode(nextEpisode);
        }
      } else {
        setAutoNextCountdown((prev) => (prev === null ? prev : null));
      }
    };

    evaluate(usePlaybackTimeStore.getState().currentTime);
    return usePlaybackTimeStore.subscribe((state, prev) => {
      if (state.currentTime !== prev.currentTime) {
        evaluate(state.currentTime);
      }
    });
  }, [
    nextEpisode?.Id,
    autoPlayNext,
    cancelAutoNext,
    isLoadingVideo,
    isBuffering,
    videoError,
    effectiveDuration,
    switchToEpisode,
    autoSwitchedItemIdRef,
    isSwitchingEpisodeRef,
  ]);

  return {
    seasons,
    selectedSeasonId,
    episodes: drawerEpisodes,
    episodesLoading,
    drawerEpisodesLoading,
    isSwitchingEpisode,
    prevEpisode,
    nextEpisode,
    cancelAutoNext,
    setCancelAutoNext,
    autoNextCountdown,
    setAutoNextCountdown,
    handleSelectSeasonInDrawer,
    switchToEpisode,
    switchMediaSource,
  };
}
