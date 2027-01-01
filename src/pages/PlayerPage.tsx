import React, { useEffect, useReducer, useRef, useState, useCallback, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  getServerAllLines,
  getServerLibraryProxyConfig,
  hasBackupLines,
  useAuthStore,
} from '../stores/useAuthStore';
import {
  resolveLineProxyPolicy,
  resolveServerPlaybackProxyOptions,
} from '../utils/serverLines';
import { usePlayerStore } from '../stores/usePlayerStore';
import { usePlaybackTimeStore } from '../stores/usePlaybackTimeStore';
import { useDanmuStore } from '../stores/useDanmuStore';
import { useEmbyHostsStore } from '../stores/useEmbyHostsStore';
import { useMediaStore } from '../stores/useMediaStore';
import { clearAllPageCaches } from '../services/pageCache';
import { extractHostFromUrl } from '../services/embyHostCollector';
import {
  EmbyChapter,
  EmbyItem,
  EmbyMediaSource,
  MappedTrack,
  ticksToSeconds,
  getItemDetail,
  getPlaybackInfo,
  mapStreamTracks,
  resolveItemBackdropUrl,
  buildEmbyStreamHeaders,
  resolveEmbyUserAgent,
  rebaseMediaSourceForServerUrl,
  testServerConnection,
} from '../api/embyClient';
import { resolveMpvProxyDetailed } from '../player/MpvPlayerEngine';
import {
  computeNextDeltaSeekState,
  createInitialDeltaSeekState,
  DeltaSeekSessionState,
  evaluateBufferStallEpisode,
  isSeekOrFastForwardBuffering,
  MkvCuesStatus,
  shouldDanmakuRun,
  shouldProactivelySliceOnSeek,
} from '../player/playbackStateGuard';
import {
  INITIAL_PLAYBACK_MACHINE_STATE,
  playbackMachineReducer,
} from '../player/playbackMachine';
import {
  IPlayerEngine,
  PlayerTelemetry,
  ResolvedStreamProxyInfo,
  StreamProxyOverride,
} from '../player/types';
import { PlayerEngineFactory } from '../player/PlayerEngineFactory';
import { httpClient, isTauriEnvironment } from '../api/http';
import {
  buildHtml5VttCandidateUrls,
  extractSubtitleExtFromUrl,
  isRejectedSubtitleContentType,
  isValidWebVttContent,
  languagesMatch,
  looksLikeHtmlErrorPayload,
  normalizeSubtitleFormatExtension,
  normalizeSubtitlePathKey,
  redactSubtitleUrlForLog,
} from '../player/subtitleTrackUtils';
import { MpvDanmakuBridge } from '../components/player/MpvDanmakuBridge';
import { DanmakuLayer } from '../components/player/DanmakuLayer';
import { PlayerOsd, formatTime } from '../components/player/PlayerOsd';
import { BufferingIndicator } from '../components/player/BufferingIndicator';
import { MiniActionHud, MiniHudState } from '../components/player/MiniActionHud';
import { UpNextOverlay } from '../components/player/UpNextOverlay';
import { PlayerLoadingOverlay } from '../components/player/PlayerLoadingOverlay';
import { PlayerPanelsHost, type ActivePanelType } from '../components/player/PlayerPanelsHost';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { streamCommands, systemCommands, windowCommands } from '../bridge/tauriCommands';
import {
  buildStreamUrlForEngine,
  fetchAndPreparePlaybackSession,
} from '../player/playbackSessionService';
import { useEmbyPlaybackReporter } from '../player/hooks/useEmbyPlaybackReporter';
import { useSkipSegmentsController } from '../player/hooks/useSkipSegmentsController';
import { useDanmakuSession } from '../player/hooks/useDanmakuSession';
import { useNextEpisodePreloader, type ConsumedPreloadResult } from '../player/hooks/useNextEpisodePreloader';
import { useEpisodeNavigation } from '../player/hooks/useEpisodeNavigation';
import { formatEpisodeShortLabel } from '../player/episodeNavigationUtils';
import { useMediaSessionController } from '../player/hooks/useMediaSessionController';
import { usePlayerKeyboardAndGestures } from '../player/hooks/usePlayerKeyboardAndGestures';
import {
  useStreamDiagnosticsAndRelay,
  type PendingSeekEntry,
  type ProbedMkvCuesCacheEntry,
  type StreamDiagnosticReport,
} from '../player/hooks/useStreamDiagnosticsAndRelay';
import {
  computeEffectiveSubPos,
  DEFAULT_SAFE_MAX_SUB_POS,
} from '../player/subtitleStyleUtils';
import { usePlaybackSyncStore } from '../stores/usePlaybackSyncStore';
import {
  evaluatePlayerResumeSuggestion,
  extractCanonicalProviderIds,
  extractYearFromItem,
  findMatchingWatchRecord,
  type PlayerResumeSuggestion,
} from '../services/watchHistoryLedger';
import { getOrFetchSeriesDetailForLedger } from '../services/watchHistoryRecorder';

const RATE_STEPS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0];

function formatPlayerSubtitle(item: EmbyItem): string | undefined {
  if (!item.SeriesName) return undefined;
  if (typeof item.IndexNumber === 'number' && item.IndexNumber > 0) {
    return item.ParentIndexNumber === 0
      ? `${item.SeriesName} · 特别篇 ${item.IndexNumber}`
      : `${item.SeriesName} · 第 ${item.IndexNumber} 集`;
  }
  if (item.IndexNumber === 0 || item.ParentIndexNumber === 0) {
    return `${item.SeriesName} · 特别篇`;
  }
  return item.SeriesName;
}

type PlayerOsdLiveProps = Omit<React.ComponentProps<typeof PlayerOsd>, 'currentTime'>;

function areHiddenOsdPropsEqual(prev: PlayerOsdLiveProps, next: PlayerOsdLiveProps): boolean {
  // 控制栏隐藏态（95% 观影稳态）跳过低频网速/遥测变化引发的 1700 行 OSD 组件重算，仅当可见或中间点击层属性变化时重绘
  if (!prev.visible && !next.visible) {
    return (
      prev.disableCenterClick === next.disableCenterClick &&
      prev.onVideoClick === next.onVideoClick &&
      prev.onVideoDoubleClick === next.onVideoDoubleClick &&
      prev.onBottomBarMetricsChange === next.onBottomBarMetricsChange
    );
  }
  const keys = Object.keys(next) as Array<keyof PlayerOsdLiveProps>;
  if (keys.length !== Object.keys(prev).length) return false;
  for (const k of keys) {
    if (!Object.is(prev[k], next[k])) return false;
  }
  return true;
}

// 局部按需订阅高频播放进度：隐藏态退订 250ms 唤醒，显式唤起首帧同步读取实时时间
const PlayerOsdWithLiveTime: React.FC<PlayerOsdLiveProps> = React.memo((props) => {
  const subscribedTime = usePlaybackTimeStore((s) => (props.visible ? s.currentTime : -1));
  const currentTime = props.visible
    ? subscribedTime
    : usePlaybackTimeStore.getState().currentTime;
  return <PlayerOsd {...props} currentTime={currentTime} />;
}, areHiddenOsdPropsEqual);

export const PlayerPage: React.FC = () => {
  const { itemId } = useParams<{ itemId: string }>();
  const navigate = useNavigate();

  const currentServer = useAuthStore((s) => s.getCurrentServer());
  const getActiveDanmuServer = useDanmuStore((s) => s.getActiveServer);
  const danmuServers = useDanmuStore((s) => s.servers);
  const activeDanmuServerId = useDanmuStore((s) => s.activeServerId);
  const activeDanmuServer = useMemo(
    () =>
      danmuServers.find((s) => s.id === activeDanmuServerId) ||
      getActiveDanmuServer() ||
      null,
    [danmuServers, activeDanmuServerId, getActiveDanmuServer]
  );

  // 精细化 Store 选择器，防止非播放页配置变更或全量订阅扩大渲染范围
  const item = usePlayerStore((s) => s.item);
  const mediaSource = usePlayerStore((s) => s.mediaSource);
  const availableMediaSources = usePlayerStore((s) => s.availableMediaSources);
  const playSessionId = usePlayerStore((s) => s.playSessionId);
  const streamUrl = usePlayerStore((s) => s.streamUrl);
  const initialTime = usePlayerStore((s) => s.initialTime);
  const duration = usePlayerStore((s) => s.duration);
  const paused = usePlayerStore((s) => s.paused);
  const volume = usePlayerStore((s) => s.volume);
  const playbackRate = usePlayerStore((s) => s.playbackRate);
  const audioTracks = usePlayerStore((s) => s.audioTracks);
  const subtitleTracks = usePlayerStore((s) => s.subtitleTracks);
  const selectedAudioId = usePlayerStore((s) => s.selectedAudioId);
  const selectedSubtitleId = usePlayerStore((s) => s.selectedSubtitleId);
  const selectedSecondarySubtitleId = usePlayerStore((s) => s.selectedSecondarySubtitleId);
  const videoLayouts = usePlayerStore((s) => s.videoLayouts);
  const playerPreferences = usePlayerStore((s) => s.playerPreferences);
  const skipSegments = usePlayerStore((s) => s.skipSegments);
  const engineType = usePlayerStore((s) => s.engineType);
  const setEngineType = usePlayerStore((s) => s.setEngineType);
  const setPlaybackContext = usePlayerStore((s) => s.setPlaybackContext);
  const updateTracks = usePlayerStore((s) => s.updateTracks);
  const mergeEmbyMediaSourceTracks = usePlayerStore((s) => s.mergeEmbyMediaSourceTracks);
  const mergeAvailableMediaSources = usePlayerStore((s) => s.mergeAvailableMediaSources);
  const enrichCurrentItem = usePlayerStore((s) => s.enrichCurrentItem);
  const updateTime = usePlayerStore((s) => s.updateTime);
  const setPaused = usePlayerStore((s) => s.setPaused);
  const setBuffering = usePlayerStore((s) => s.setBuffering);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const setPlaybackRate = usePlayerStore((s) => s.setPlaybackRate);
  const selectAudioTrack = usePlayerStore((s) => s.selectAudioTrack);
  const selectSubtitleTrack = usePlayerStore((s) => s.selectSubtitleTrack);
  const selectSecondarySubtitleTrack = usePlayerStore((s) => s.selectSecondarySubtitleTrack);
  const updateDanmakuSettings = usePlayerStore((s) => s.updateDanmakuSettings);
  const setItemOffset = usePlayerStore((s) => s.setItemOffset);
  const setVideoLayout = usePlayerStore((s) => s.setVideoLayout);
  const updatePlayerPreferences = usePlayerStore((s) => s.updatePlayerPreferences);
  const updateSkipSettings = usePlayerStore((s) => s.updateSkipSettings);
  const resetPlayer = usePlayerStore((s) => s.resetPlayer);

  // Bridge ref for 120Hz interpolation
  const bridgeRef = useRef<MpvDanmakuBridge>(new MpvDanmakuBridge());
  const bridge = bridgeRef.current;

  // Video playback & telemetry status
  const [currentStreamUrl, setCurrentStreamUrl] = useState<string | null>(streamUrl);
  const currentStreamUrlRef = useRef<string | null>(streamUrl);
  currentStreamUrlRef.current = currentStreamUrl;
  const [reloadToken, setReloadToken] = useState(0);
  const reloadTokenRef = useRef(0);
  reloadTokenRef.current = reloadToken;
  const subtitleSelectSeqRef = useRef(0);
  const manualSubtitleSelectionRef = useRef<{
    id: string | null;
    at: number;
    streamKey: string;
  } | null>(null);
  const externalSubTempPathCacheRef = useRef<Map<string, string>>(new Map());
  const activateSubtitleTrackRef = useRef<
    (track: MappedTrack | null, prevSelectedId?: string | null) => Promise<void>
  >(async () => {});
  const [playbackState, dispatchPlayback] = useReducer(
    playbackMachineReducer,
    INITIAL_PLAYBACK_MACHINE_STATE
  );
  const { isLoadingVideo, isBuffering, hasFirstFrame, videoError } = playbackState;
  const [videoDimensions, setVideoDimensions] = useState<{ width: number; height: number } | null>(null);
  const [networkSpeed, setNetworkSpeed] = useState<number>(0);
  const [speedHistory, setSpeedHistory] = useState<number[]>([]);
  const speedHistoryRef = useRef<number[]>([]);
  const [telemetry, setTelemetry] = useState<PlayerTelemetry>({});
  const [proxyOverride, setProxyOverride] = useState<StreamProxyOverride>('follow');
  const [proxyInfo, setProxyInfo] = useState<ResolvedStreamProxyInfo | null>(null);
  const [pendingSeekSeq, setPendingSeekSeq] = useState(0);
  const [osdSafeMaxSubPos, setOsdSafeMaxSubPos] = useState<number>(DEFAULT_SAFE_MAX_SUB_POS);
  const [isSubPosPreviewing, setIsSubPosPreviewing] = useState<boolean>(false);
  const [debouncedOsdVisibleForSub, setDebouncedOsdVisibleForSub] = useState<boolean>(true);
  const subAvoidSettleTimerRef = useRef<number | null>(null);
  const effectiveSubPosRef = useRef<number>(
    computeEffectiveSubPos({
      baseSubPos: usePlayerStore.getState().playerPreferences.subPos,
      avoidOsd: usePlayerStore.getState().playerPreferences.subAvoidOsd,
      osdVisible: true,
      safeMaxSubPos: DEFAULT_SAFE_MAX_SUB_POS,
    })
  );
  const probedRedirectKeysRef = useRef<Set<string>>(new Set());
  const probedMkvCuesByKeyRef = useRef<Map<string, ProbedMkvCuesCacheEntry>>(new Map());
  const pendingSeekRef = useRef<PendingSeekEntry | null>(null);
  const seekSeqCounterRef = useRef(0);
  const preserveInitialTimeOnceRef = useRef(false);
  const userSeekedItemIdRef = useRef<string | null>(null);
  const [abLoopA, setAbLoopA] = useState<number | null>(null);
  const [abLoopB, setAbLoopB] = useState<number | null>(null);

  // Chapters & Series Episodes state
  const [chapters, setChapters] = useState<EmbyChapter[]>(item?.Chapters || []);
  // Seasons/episodes & auto-next state are managed by useEpisodeNavigation

  // Refs to prevent stale closures, race conditions & accidental 0s progress wipe
  const hasInitialSeekedRef = useRef(false);
  const hasFirstFrameRef = useRef(false);
  const isLoadingVideoRef = useRef(true);
  const isBufferingRef = useRef(false);
  const pausedRef = useRef(paused);
  const videoErrorRef = useRef<string | null>(null);
  const telemetryRef = useRef<PlayerTelemetry>({});
  const isMountedRef = useRef(true);
  const skipInitialIntroOnceRef = useRef(false);
  const initialTimeRef = useRef<number>(initialTime);
  const lastValidTimeRef = useRef<number>(initialTime);
  const lastStoreTimeUpdateRef = useRef<{ at: number; time: number; dur: number }>({
    at: 0,
    time: 0,
    dur: 0,
  });
  const autoSwitchedItemIdRef = useRef<string | null>(null);
  const itemIdRef = useRef<string | undefined>(itemId);
  itemIdRef.current = itemId;
  const appliedPrefAudioSessionRef = useRef<string | null>(null);
  const appliedPrefSubSessionRef = useRef<string | null>(null);
  const restoredAudioStreamKeyRef = useRef<string | null>(null);
  const restoredSubStreamKeyRef = useRef<string | null>(null);
  const restoredSecondarySubStreamKeyRef = useRef<string | null>(null);
  const userAudioChoiceRef = useRef<{ sessionKey: string; trackId: string } | null>(null);
  const userSubtitleChoiceRef = useRef<{ sessionKey: string; trackId: string | null } | null>(null);
  const episodeSwitchReqIdRef = useRef(0);
  const mediaSourceSwitchReqIdRef = useRef(0);
  const networkSpeedRef = useRef(0);
  const lastMpvNonZeroSpeedAtRef = useRef(0);
  const transferSampleRef = useRef<{ token: string; bytes: number; at: number } | null>(null);
  const handleVideoErrorRef = useRef<(errMsg?: string) => void>(() => {});
  const runStreamDiagnosticRef = useRef<(autoRelay: boolean) => void>(() => {});
  const relayFallbackAttemptedRef = useRef(false);
  const altCandidateFallbackAttemptedRef = useRef(false);
  const sliceAttemptedRef = useRef(false);
  const activeSliceStartSecRef = useRef<number | null>(null);
  const preserveStreamTimestampsRef = useRef(false);
  const isMkvMediaRef = useRef(false);
  const effectiveMkvCuesRef = useRef<boolean | null>(null);
  const effectiveMkvCuesStatusRef = useRef<MkvCuesStatus | null>(null);
  const effectiveMkvCuesCoverageSecRef = useRef<number | null>(null);
  const effectiveMidRangeSupportedRef = useRef<boolean | null>(null);
  const diagReqIdRef = useRef(0);
  const relayStartReqIdRef = useRef(0);
  const activeRelayTokenRef = useRef<string | null>(null);
  const proxyOverrideRef = useRef<StreamProxyOverride>('follow');
  const upstreamStreamUrlRef = useRef<string | null>(
    streamUrl && !/^https?:\/\/127\.0\.0\.1:\d+\/(stream|relay)\//.test(streamUrl) ? streamUrl : null
  );
  const seekRef = useRef<
    (targetSeconds: number, opts?: { fromDeltaFlush?: boolean; prevSecondsOverride?: number }) => void
  >(() => {});
  const seekDeltaRef = useRef<(delta: number) => void>(() => {});
  const isSwitchingEpisodeRef = useRef(false);
  const switchingTargetIdRef = useRef<string | null>(null);
  const nextEpisodeRef = useRef<EmbyItem | null>(null);
  const cancelAutoNextRef = useRef(false);
  const switchToEpisodeRef = useRef<(targetEp: EmbyItem) => Promise<void>>(async () => {});
  const consumePreloadedSessionRef = useRef<(targetEpId: string) => Promise<ConsumedPreloadResult | null>>(async () => null);
  const releaseActivePreloadRef = useRef<() => void>(() => {});
  const setOsdHoveredRef = useRef<(hovered: boolean) => void>(() => {});
  // 追踪当前全屏会话是否是在 PlayerPage 内主动进入的（保留进入播放页前已有的全屏，且避免 StrictMode 合成卸载误退全屏）
  const enteredFullscreenInPlayerRef = useRef(false);
  const lastKnownFullscreenRef = useRef<boolean | null>(null);

  pausedRef.current = paused;
  videoErrorRef.current = videoError;
  hasFirstFrameRef.current = hasFirstFrame;
  isLoadingVideoRef.current = isLoadingVideo;
  isBufferingRef.current = isBuffering;
  telemetryRef.current = telemetry;

  useEffect(() => {
    proxyOverrideRef.current = proxyOverride;
  }, [proxyOverride]);

  // Player Engine and Container refs
  const containerRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<IPlayerEngine | null>(null);

  // Per-series or per-item video layout configuration
  const layoutKey = item?.SeriesId ? `series_${item.SeriesId}` : item ? `item_${item.Id}` : '';
  const currentLayout = (layoutKey && videoLayouts[layoutKey]) || {
    bottomAlign: playerPreferences.defaultBottomAlign,
    verticalOffset: 100,
  };
  const videoAspectRatio = videoDimensions
    ? videoDimensions.width / videoDimensions.height
    : undefined;
  const isWidescreen = videoAspectRatio
    ? videoAspectRatio > window.innerWidth / window.innerHeight + 0.05
    : false;

  // 互斥面板 & 弹窗状态
  const [activePanel, setActivePanel] = useState<ActivePanelType>('none');
  const activePanelRef = useRef<ActivePanelType>('none');
  activePanelRef.current = activePanel;
  const [isProxyModalOpen, setIsProxyModalOpen] = useState(false);
  const [isDanmuServerModalOpen, setIsDanmuServerModalOpen] = useState(false);
  const [isServerUaModalOpen, setIsServerUaModalOpen] = useState(false);
  const [pendingUaSwitch, setPendingUaSwitch] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ visible: boolean; x: number; y: number }>({
    visible: false,
    x: 0,
    y: 0,
  });

  // Mini HUD & Long-Press Fast Forward
  const [miniHud, setMiniHud] = useState<MiniHudState | null>(null);
  const [fastForwardRate, setFastForwardRate] = useState<number | null>(null);
  const miniHudIdRef = useRef(1);
  const miniHudTimerRef = useRef<number | null>(null);
  const deltaSeekSessionRef = useRef<DeltaSeekSessionState>(createInitialDeltaSeekState());
  const deltaSeekTimerRef = useRef<number | null>(null);
  const deltaSeekOriginTimeRef = useRef<number | null>(null);
  // 用户主动 Seek / 临时长按倍速活动追踪（用于排除快进/快退引起的正常拉流缓冲，避免误弹切线提醒）
  const lastSeekIssuedAtRef = useRef(0);
  const lastSeekCompletedAtRef = useRef(0);
  const wasEngineSeekingRef = useRef(false);
  const fastForwardActiveRef = useRef(false);
  const lastFastForwardEndedAtRef = useRef(0);
  const longStallTimerRef = useRef<number | null>(null);
  const wasBufferingForStallCheckRef = useRef(false);
  // OSD and Window interaction
  const [isOsdVisible, setIsOsdVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const resetHideTimerRef = useRef<() => void>(() => {});

  const isAnyPanelOpen =
    activePanel !== 'none' ||
    isProxyModalOpen ||
    isDanmuServerModalOpen ||
    isServerUaModalOpen ||
    pendingUaSwitch !== null ||
    contextMenu.visible;

  const clearLongStallTimer = useCallback(() => {
    if (longStallTimerRef.current !== null) {
      window.clearTimeout(longStallTimerRef.current);
      longStallTimerRef.current = null;
    }
  }, []);

  const markUserSeekActivity = useCallback(() => {
    lastSeekIssuedAtRef.current = Date.now();
    clearLongStallTimer();
  }, [clearLongStallTimer]);

  useEffect(() => {
    if (fastForwardRate !== null) {
      fastForwardActiveRef.current = true;
      clearLongStallTimer();
    } else if (fastForwardActiveRef.current) {
      fastForwardActiveRef.current = false;
      lastFastForwardEndedAtRef.current = Date.now();
    }
  }, [fastForwardRate, clearLongStallTimer]);

  const resetDeltaSeekSession = useCallback(() => {
    if (deltaSeekTimerRef.current !== null) {
      window.clearTimeout(deltaSeekTimerRef.current);
      deltaSeekTimerRef.current = null;
    }
    deltaSeekOriginTimeRef.current = null;
    deltaSeekSessionRef.current = createInitialDeltaSeekState();
  }, []);

  const showMiniHud = useCallback(
    (payload: Omit<MiniHudState, 'id'>, durationMs = 1500) => {
      const id = ++miniHudIdRef.current;
      setMiniHud({ ...payload, id });
      if (miniHudTimerRef.current) {
        window.clearTimeout(miniHudTimerRef.current);
      }
      miniHudTimerRef.current = window.setTimeout(() => {
        setMiniHud(null);
      }, durationMs);
    },
    []
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      episodeSwitchReqIdRef.current += 1;
      mediaSourceSwitchReqIdRef.current += 1;
      diagReqIdRef.current += 1;
      relayStartReqIdRef.current += 1;
      if (miniHudTimerRef.current) {
        window.clearTimeout(miniHudTimerRef.current);
      }
      if (deltaSeekTimerRef.current !== null) {
        window.clearTimeout(deltaSeekTimerRef.current);
        deltaSeekTimerRef.current = null;
      }
      if (longStallTimerRef.current !== null) {
        window.clearTimeout(longStallTimerRef.current);
        longStallTimerRef.current = null;
      }
      if (isTauriEnvironment()) {
        streamCommands.stopStreamRelay(null).catch(() => {});
      }
    };
  }, []);

  const effectiveDuration = duration || ticksToSeconds(item?.RunTimeTicks || 0);

  const effectiveBitrateBps = useMemo(() => {
    if (mediaSource?.Bitrate && mediaSource.Bitrate > 0) {
      return mediaSource.Bitrate;
    }
    if (mediaSource?.Size && mediaSource.Size > 0 && effectiveDuration > 1) {
      return Math.round((mediaSource.Size * 8) / effectiveDuration);
    }
    return undefined;
  }, [mediaSource?.Bitrate, mediaSource?.Size, effectiveDuration]);

  const effectiveBitrateBpsRef = useRef<number | undefined>(effectiveBitrateBps);
  effectiveBitrateBpsRef.current = effectiveBitrateBps;

  // 领域 Hook 1：弹幕会话（竞态锁、同剧延续、v2.1 零搜索连播与多源过滤、零闪烁格式化与热力曲线）
  const {
    danmakuSettings,
    rawComments,
    matchedTitle,
    sourceDuration,
    danmuSources,
    suggestedOffset,
    disabledDanmuSources,
    toggleDanmuSource,
    danmuToast,
    durationAlert,
    setDurationAlert,
    savedOffset,
    formattedComments,
    danmakuHeatmap,
    danmakuPeakPhrases,
    alignmentSuggestion,
    triggerDanmakuLoad,
    handleCommentsLoaded,
  } = useDanmakuSession({
    item,
    itemId,
    currentServer,
    effectiveDuration,
    bridge,
    activeDanmuServer,
  });

  // 领域 Hook 2：Emby 播放生命周期上报
  const { reportStoppedNow, reportEventProgress } = useEmbyPlaybackReporter({
    serverId: currentServer?.id,
    serverUrl: currentServer?.url,
    serverUserId: currentServer?.userId,
    serverAccessToken: currentServer?.accessToken,
    item,
    mediaSource,
    playSessionId,
    initialTime,
    initialTimeRef,
    lastValidTimeRef,
    engineRef,
  });

  // 本地观影账本 0ms 续播轻提示 / 自动续播（零跨服网络请求，StrictMode 与切集安全）
  const playbackSyncSettings = usePlaybackSyncStore((s) => s.settings);
  const [ledgerResumePrompt, setLedgerResumePrompt] = useState<{
    itemId: string;
    suggestion: PlayerResumeSuggestion;
    autoApplied?: boolean;
  } | null>(null);
  const ledgerCheckedSessionRef = useRef<string | null>(null);
  const ledgerPromptTimerRef = useRef<number | null>(null);
  const ledgerMountedRef = useRef(true);
  const ledgerServerRef = useRef(currentServer);
  const ledgerItemRef = useRef(item);
  const ledgerDurationRef = useRef(effectiveDuration);

  ledgerServerRef.current = currentServer;
  ledgerItemRef.current = item;
  ledgerDurationRef.current = effectiveDuration;

  useEffect(() => {
    ledgerMountedRef.current = true;
    return () => {
      ledgerMountedRef.current = false;
      if (ledgerPromptTimerRef.current) {
        window.clearTimeout(ledgerPromptTimerRef.current);
        ledgerPromptTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setLedgerResumePrompt(null);
    if (ledgerPromptTimerRef.current) {
      window.clearTimeout(ledgerPromptTimerRef.current);
      ledgerPromptTimerRef.current = null;
    }
  }, [item?.Id, playSessionId]);

  const ledgerServerId = currentServer?.id;
  const ledgerItemId = item?.Id;
  const ledgerHasError = Boolean(videoError);

  useEffect(() => {
    if (
      isLoadingVideo ||
      ledgerHasError ||
      !ledgerServerId ||
      !ledgerItemId ||
      !playSessionId ||
      !playbackSyncSettings.enabled ||
      playbackSyncSettings.promptMode === 'off'
    ) {
      return;
    }

    const liveServer = ledgerServerRef.current;
    const liveItem = ledgerItemRef.current;
    if (!liveServer || !liveItem) return;
    if (liveItem.Type !== 'Episode' && liveItem.Type !== 'Movie') return;
    if (liveItem.Type === 'Episode' && !playbackSyncSettings.syncEpisodes) return;
    if (liveItem.Type === 'Movie' && !playbackSyncSettings.syncMovies) return;

    const sessionTag = `${ledgerServerId}::${ledgerItemId}::${playSessionId}`;
    if (ledgerCheckedSessionRef.current === sessionTag) return;

    let cancelled = false;
    const resolveAndEvaluate = async () => {
      const parentSeries =
        liveItem.Type === 'Episode' && liveItem.SeriesId
          ? await getOrFetchSeriesDetailForLedger(liveServer, liveItem.SeriesId)
          : null;
      if (cancelled || !ledgerMountedRef.current) return;
      ledgerCheckedSessionRef.current = sessionTag;

      const records = usePlaybackSyncStore.getState().records;
      const entity = liveItem.Type === 'Episode' ? parentSeries : liveItem;
      const matched = findMatchingWatchRecord(records, {
        mediaKind: liveItem.Type === 'Episode' ? 'Episode' : 'Movie',
        providerIds: extractCanonicalProviderIds(entity?.ProviderIds),
        title: entity?.Name || (liveItem.Type === 'Episode' ? liveItem.SeriesName : liveItem.Name),
        originalTitle: entity?.OriginalTitle,
        productionYear: extractYearFromItem(entity) ?? extractYearFromItem(liveItem),
      });
      if (!matched) return;

      const liveSec = Math.max(lastValidTimeRef.current || 0, initialTimeRef.current || 0);
      const suggestion = evaluatePlayerResumeSuggestion({
        record: matched,
        currentItem: liveItem,
        liveSeconds: liveSec,
        liveDurationSeconds: ledgerDurationRef.current,
      });
      if (!suggestion) return;

      if (playbackSyncSettings.promptMode === 'auto') {
        seekRef.current(suggestion.resumeSeconds);
        setLedgerResumePrompt({
          itemId: liveItem.Id,
          suggestion,
          autoApplied: true,
        });
        if (ledgerPromptTimerRef.current) {
          window.clearTimeout(ledgerPromptTimerRef.current);
        }
        ledgerPromptTimerRef.current = window.setTimeout(() => {
          ledgerPromptTimerRef.current = null;
          setLedgerResumePrompt(null);
        }, 5000);
        return;
      }

      setLedgerResumePrompt({
        itemId: liveItem.Id,
        suggestion,
        autoApplied: false,
      });
      if (ledgerPromptTimerRef.current) {
        window.clearTimeout(ledgerPromptTimerRef.current);
      }
      ledgerPromptTimerRef.current = window.setTimeout(() => {
        ledgerPromptTimerRef.current = null;
        setLedgerResumePrompt(null);
      }, 12000);
    };

    void resolveAndEvaluate();

    return () => {
      cancelled = true;
    };
  }, [
    isLoadingVideo,
    ledgerHasError,
    ledgerServerId,
    ledgerItemId,
    playSessionId,
    playbackSyncSettings.enabled,
    playbackSyncSettings.promptMode,
    playbackSyncSettings.syncEpisodes,
    playbackSyncSettings.syncMovies,
  ]);

  const handleApplyLedgerResume = useCallback(() => {
    if (!ledgerResumePrompt) return;
    const targetSec = ledgerResumePrompt.suggestion.resumeSeconds;
    setLedgerResumePrompt(null);
    if (ledgerPromptTimerRef.current) {
      window.clearTimeout(ledgerPromptTimerRef.current);
      ledgerPromptTimerRef.current = null;
    }
    if (targetSec > 0) {
      seekRef.current(targetSec);
    }
  }, [ledgerResumePrompt]);

  // 领域 Hook 3：片头/片尾跳过控制与倒计时
  const {
    currentSkipSegments,
    skipSettings,
    showSkipIntro,
    skipNotice,
    outroToast,
    outroRemainingMs,
    resolveInitialPlaybackTime,
    checkOutroAtTime,
    resetOutroForNewStream,
    clearOutroOnEnded,
    handleMarkIntroEnd,
    handleMarkOutroStart,
    handleClearSkipSegment,
    handleSkipOutro,
    handleCancelOutro,
    handleSkipIntro,
  } = useSkipSegmentsController({
    currentServer,
    item,
    itemId,
    initialTime,
    effectiveDuration,
    chapters,
    isLoadingVideo,
    hasFirstFrame,
    videoError,
    initialTimeRef,
    lastValidTimeRef,
    preserveInitialTimeOnceRef,
    skipInitialIntroOnceRef,
    userSeekedItemIdRef,
    engineRef,
    onSeek: (target) => seekRef.current(target),
    onSeekDelta: (delta) => seekDeltaRef.current(delta),
    onPlayNextEpisode: () => {
      const ep = nextEpisodeRef.current;
      if (!ep) return false;
      void switchToEpisodeRef.current(ep);
      return true;
    },
    showMiniHud,
  });

  const beginLoadState = useCallback(() => {
    isLoadingVideoRef.current = true;
    hasFirstFrameRef.current = false;
    isBufferingRef.current = false;
    videoErrorRef.current = null;
    dispatchPlayback({ type: 'BEGIN_LOAD' });
  }, []);

  const startRelayState = useCallback(() => {
    isLoadingVideoRef.current = true;
    hasFirstFrameRef.current = false;
    isBufferingRef.current = false;
    videoErrorRef.current = null;
    dispatchPlayback({ type: 'START_RELAY' });
  }, []);

  const setLoadingState = useCallback((loading: boolean) => {
    if (loading && videoErrorRef.current) return;
    isLoadingVideoRef.current = loading;
    dispatchPlayback({ type: 'SET_LOADING', loading });
  }, []);

  const setFirstFrameState = useCallback((ready: boolean) => {
    hasFirstFrameRef.current = ready;
    if (ready) {
      isLoadingVideoRef.current = false;
      dispatchPlayback({ type: 'FIRST_FRAME_READY' });
    } else {
      dispatchPlayback({ type: 'RESET_FIRST_FRAME' });
    }
  }, []);

  const updateBuffering = useCallback(
    (next: boolean) => {
      if (next && videoErrorRef.current) return;
      isBufferingRef.current = next;
      dispatchPlayback({ type: 'SET_BUFFERING', buffering: next });
      setBuffering(next);
    },
    [setBuffering]
  );

  const setVideoErrorState = useCallback((error: string | null) => {
    videoErrorRef.current = error;
    if (error !== null) {
      isLoadingVideoRef.current = false;
      isBufferingRef.current = false;
    }
    dispatchPlayback({ type: 'SET_ERROR', error });
  }, []);

  const syncBridgePlaybackState = useCallback(() => {
    const canRun = shouldDanmakuRun({
      paused: pausedRef.current,
      isLoadingVideo: isLoadingVideoRef.current,
      isBuffering: isBufferingRef.current,
      hasFirstFrame: hasFirstFrameRef.current,
      hasError: Boolean(videoErrorRef.current),
    });
    bridge.onMpvPauseChange(!canRun);
  }, [bridge]);

  const proxySummaryLabel =
    proxyInfo?.mode === 'system_http' ||
    proxyInfo?.mode === 'manual_http' ||
    proxyInfo?.mode === 'socks5_bridge'
      ? '代理'
      : '直连';

  const {
    stallNotice,
    setStallNotice,
    stallReport,
    setStallReport,
    showErrorDiagnostics,
    setShowErrorDiagnostics,
    diagnosticReport,
    setDiagnosticReport,
    diagnosingStream,
    diagnosticCopied,
    setDiagnosticCopied,
    usingRelayStream,
    currentRedirectHosts,
    setCurrentRedirectHosts,
    setProbedMkvCues,
    setProbedMkvCuesDetail,
    setProbedMidRangeSupported,
    currentUserAgent,
    directStreamCandidate,
    canRetryDirectStreamCandidate,
    effectiveMkvCues,
    effectiveMkvCuesStatus,
    effectiveMkvCuesCoverageSec,
    stopActiveRelay,
    startRelayPlayback,
    handlePlayFromStart,
    runStreamDiagnostic,
    handleRetryDirect,
    handleRetryWithUrl,
    renegotiateAndRetryPlayback,
    applyUaSwitchAndRetry,
    handleQuickSwitchUa,
    handleCopyDiagnostic,
    handleSwitchToMpv,
  } = useStreamDiagnosticsAndRelay({
    currentServer,
    item,
    mediaSource,
    playSessionId,
    engineType,
    effectiveDuration,
    currentStreamUrl,
    setCurrentStreamUrl,
    reloadToken,
    setReloadToken,
    hasFirstFrame,
    isLoadingVideo,
    isBuffering,
    videoError,
    telemetry,
    proxyInfo,
    proxySummaryLabel,
    pendingSeekSeq,
    setPendingSeekSeq,
    setProxyOverride,
    setPaused,
    setEngineType,
    setPendingUaSwitch,
    setNetworkSpeed,
    setChapters,
    setPlaybackContext,
    updateTime,
    beginLoadState,
    startRelayState,
    setLoadingState,
    setFirstFrameState,
    updateBuffering,
    setVideoErrorState,
    syncBridgePlaybackState,
    resetDeltaSeekSession,
    resetOutroForNewStream,
    resolveInitialPlaybackTime,
    showMiniHud,
    isMountedRef,
    engineRef,
    telemetryRef,
    pausedRef,
    hasFirstFrameRef,
    isLoadingVideoRef,
    isBufferingRef,
    videoErrorRef,
    networkSpeedRef,
    lastMpvNonZeroSpeedAtRef,
    upstreamStreamUrlRef,
    proxyOverrideRef,
    initialTimeRef,
    lastValidTimeRef,
    hasInitialSeekedRef,
    preserveInitialTimeOnceRef,
    skipInitialIntroOnceRef,
    pendingSeekRef,
    probedMkvCuesByKeyRef,
    diagReqIdRef,
    relayStartReqIdRef,
    activeRelayTokenRef,
    transferSampleRef,
    relayFallbackAttemptedRef,
    altCandidateFallbackAttemptedRef,
    sliceAttemptedRef,
    activeSliceStartSecRef,
    preserveStreamTimestampsRef,
    handleVideoErrorRef,
    runStreamDiagnosticRef,
    isMkvMediaRef,
    effectiveMkvCuesRef,
    effectiveMkvCuesStatusRef,
    effectiveMkvCuesCoverageSecRef,
    effectiveMidRangeSupportedRef,
  });

  // Sync streamUrl when store changes
  useEffect(() => {
    if (streamUrl) {
      if (!/^https?:\/\/127\.0\.0\.1:\d+\/(stream|relay)\//.test(streamUrl)) {
        upstreamStreamUrlRef.current = streamUrl;
      }
      if (!/\/relay\//.test(streamUrl)) {
        relayFallbackAttemptedRef.current = false;
        altCandidateFallbackAttemptedRef.current = false;
        sliceAttemptedRef.current = false;
        stopActiveRelay();
        setProbedMkvCues(null);
        setProbedMkvCuesDetail(null);
        setProbedMidRangeSupported(null);
        setDiagnosticReport(null);
        setDiagnosticCopied(false);
      }
      resetDeltaSeekSession();
      pendingSeekRef.current = null;
      setPendingSeekSeq(0);
      setCurrentStreamUrl(streamUrl);
      beginLoadState();
      setStallNotice(null);
      setStallReport(null);
      setAbLoopA(null);
      setAbLoopB(null);
      setCancelAutoNext(false);
      setAutoNextCountdown(null);
      hasInitialSeekedRef.current = false;
      autoSwitchedItemIdRef.current = null;
      restoredAudioStreamKeyRef.current = null;
      restoredSubStreamKeyRef.current = null;
      restoredSecondarySubStreamKeyRef.current = null;
      manualSubtitleSelectionRef.current = null;
      lastStoreTimeUpdateRef.current = { at: 0, time: 0, dur: 0 };
      resetOutroForNewStream();
      syncBridgePlaybackState();
    }
  }, [
    streamUrl,
    resetDeltaSeekSession,
    resetOutroForNewStream,
    beginLoadState,
    stopActiveRelay,
    syncBridgePlaybackState,
  ]);

  // 切换条目或片源版本（sessionKey 变化）时清空会话级音轨/字幕选择锁定，
  // 而在同会话流重载（MKV 切片、中转回退、代理热切、切备用线路）时保留用户/首帧选择。
  const activeSessionKey = `${item?.Id || itemId || ''}|${mediaSource?.Id || 'default'}`;
  const prevSessionKeyRef = useRef<string>(activeSessionKey);
  useEffect(() => {
    if (prevSessionKeyRef.current !== activeSessionKey) {
      prevSessionKeyRef.current = activeSessionKey;
      if (userAudioChoiceRef.current?.sessionKey !== activeSessionKey) {
        userAudioChoiceRef.current = null;
      }
      if (userSubtitleChoiceRef.current?.sessionKey !== activeSessionKey) {
        userSubtitleChoiceRef.current = null;
      }
      if (appliedPrefAudioSessionRef.current !== activeSessionKey) {
        appliedPrefAudioSessionRef.current = null;
      }
      if (appliedPrefSubSessionRef.current !== activeSessionKey) {
        appliedPrefSubSessionRef.current = null;
      }
      restoredAudioStreamKeyRef.current = null;
      restoredSubStreamKeyRef.current = null;
      restoredSecondarySubStreamKeyRef.current = null;
    }
  }, [activeSessionKey]);

  // 采样 30 秒实时下载速率历史曲线：后台仅写 Ref，仅当网络浮窗打开时同步 state，避免稳态观影每秒重渲染整页
  useEffect(() => {
    const timer = window.setInterval(() => {
      const next = [...speedHistoryRef.current.slice(-29), networkSpeedRef.current];
      speedHistoryRef.current = next;
      if (activePanelRef.current === 'network') {
        setSpeedHistory(next);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (activePanel === 'network') {
      setSpeedHistory([...speedHistoryRef.current]);
    }
  }, [activePanel]);

  // 应用持久化 Pro 偏好到底层播放引擎的辅助函数
  const applyAllPreferencesToEngine = useCallback(
    (engine: IPlayerEngine | null) => {
      if (!engine) return;
      const state = usePlayerStore.getState();
      const prefs = state.playerPreferences;
      engine.setVolume(state.volume);
      engine.setPlaybackRate(state.playbackRate);
      bridge.onMpvSpeedChange(state.playbackRate);
      engine.setBufferConfig?.({
        bufferDurationSeconds: prefs.bufferDurationSeconds,
        mediaBitrateBps: effectiveBitrateBpsRef.current,
        cacheMemoryCapMB: prefs.cacheMemoryCapMB,
      });
      engine.setHwdecMode?.(prefs.hwdecMode);
      engine.setVideoAspect?.(prefs.videoAspect);
      engine.setVideoEnhancement?.({
        toneMapping: prefs.toneMapping,
        deband: prefs.deband,
        brightness: prefs.colorAdjust.brightness,
        contrast: prefs.colorAdjust.contrast,
        saturation: prefs.colorAdjust.saturation,
        gamma: prefs.colorAdjust.gamma,
      });
      engine.setAudioEnhancement?.({
        audioDelay: prefs.audioDelay,
        nightMode: prefs.nightMode,
        volumeMax: 200,
      });
      engine.setSubtitleStyle?.({
        delay: prefs.subDelay,
        scale: prefs.subScale,
        pos: effectiveSubPosRef.current,
        opacity: prefs.subOpacity,
        color: prefs.subColor,
        borderSize: prefs.subBorderSize,
        backOpacity: prefs.subBackOpacity,
        bold: prefs.subBold,
        overrideAssStyle: prefs.subOverrideAssStyle,
      });
    },
    [bridge]
  );

  // 0. Player Engine Lifecycle (MpvPlayerEngine / Html5PlayerEngine)
  useEffect(() => {
    let active = true;
    const engine = PlayerEngineFactory.create(engineType);
    engineRef.current = engine;

    engine
      .init(containerRef.current)
      .then(() => {
        if (!active) return;
        applyAllPreferencesToEngine(engine);
      })
      .catch((err) => {
        console.warn('[Engine Init Warning]', err);
      });

    const unlistenTime = engine.onTimeUpdate((cur, dur) => {
      if (!active || isSwitchingEpisodeRef.current) return;
      const targetInitSec = initialTimeRef.current;
      // 记忆进度起播防护：首跳未完成且当前仍处于起播 0 秒时拦截，防止 0 秒冲刷全局进度并保持加载层
      if (!hasInitialSeekedRef.current && targetInitSec > 0 && cur < 1) {
        return;
      }
      // MPV 首帧就绪门控：引擎仍处于 loading 且尚未确认首帧/VO 时，禁止仅凭静态 time-pos 撤掉加载页
      if (
        engineType === 'mpv' &&
        engine.state === 'loading' &&
        !telemetryRef.current.firstFrameReady &&
        !telemetryRef.current.voConfigured
      ) {
        return;
      }
      hasInitialSeekedRef.current = true;
      // 连续方向键步进防抖窗口内（<= 140ms）忽略在途旧 time-pos，避免进度条来回抖动回弹
      if (hasFirstFrameRef.current && deltaSeekSessionRef.current.queuedTarget !== null) {
        return;
      }
      lastValidTimeRef.current = cur;
      const pendingSeek = pendingSeekRef.current;
      if (
        pendingSeek &&
        Date.now() - pendingSeek.startedAt > 500 &&
        !telemetryRef.current.isSeeking &&
        !isBufferingRef.current &&
        cur > 0
      ) {
        pendingSeekRef.current = null;
        setPendingSeekSeq(0);
      }
      setFirstFrameState(true);
      setStallNotice(null);
      setStallReport(null);
      syncBridgePlaybackState();
      bridge.onMpvTimePos(cur);
      checkOutroAtTime(cur, dur);

      // 节流 React Store 进度刷新（约 250ms 一次），消除 120Hz 弹幕旁无谓的整页重渲染
      const now = Date.now();
      const last = lastStoreTimeUpdateRef.current;
      if (
        now - last.at >= 250 ||
        Math.abs(cur - last.time) >= 0.5 ||
        (dur !== undefined && dur !== last.dur)
      ) {
        lastStoreTimeUpdateRef.current = {
          at: now,
          time: cur,
          dur: dur !== undefined ? dur : last.dur,
        };
        updateTime(cur, dur);
      }
    });

    const unlistenState = engine.onStateChange((st) => {
      if (!active || isSwitchingEpisodeRef.current) return;
      switch (st) {
        case 'loading':
          beginLoadState();
          syncBridgePlaybackState();
          break;
        case 'playing': {
          updateBuffering(false);
          pausedRef.current = false;
          setPaused(false);
          const pendingSeek = pendingSeekRef.current;
          if (
            pendingSeek &&
            Date.now() - pendingSeek.startedAt > 300 &&
            !telemetryRef.current.isSeeking
          ) {
            pendingSeekRef.current = null;
            setPendingSeekSeq(0);
          }
          if (
            (engineType === 'html5' ||
              telemetryRef.current.firstFrameReady ||
              telemetryRef.current.voConfigured ||
              hasInitialSeekedRef.current) &&
            !(!hasInitialSeekedRef.current && initialTimeRef.current > 0)
          ) {
            setFirstFrameState(true);
            setStallNotice(null);
            setStallReport(null);
          }
          syncBridgePlaybackState();
          break;
        }
        case 'paused':
          updateBuffering(false);
          pausedRef.current = true;
          setPaused(true);
          if (
            (hasFirstFrameRef.current || engineType === 'html5') &&
            !(!hasInitialSeekedRef.current && initialTimeRef.current > 0)
          ) {
            setLoadingState(false);
          }
          syncBridgePlaybackState();
          break;
        case 'buffering':
          updateBuffering(true);
          syncBridgePlaybackState();
          break;
        case 'ended':
          resetDeltaSeekSession();
          setLoadingState(false);
          updateBuffering(false);
          pausedRef.current = true;
          setPaused(true);
          clearOutroOnEnded();
          syncBridgePlaybackState();
          if (
            nextEpisodeRef.current &&
            usePlayerStore.getState().playerPreferences.autoPlayNext &&
            !cancelAutoNextRef.current &&
            autoSwitchedItemIdRef.current !== nextEpisodeRef.current.Id
          ) {
            autoSwitchedItemIdRef.current = nextEpisodeRef.current.Id;
            void switchToEpisodeRef.current(nextEpisodeRef.current);
          }
          break;
      }
    });

    const unlistenError = engine.onError((errMsg) => {
      if (!active || isSwitchingEpisodeRef.current) return;
      console.warn('[Engine Playback Error]', errMsg);
      handleVideoErrorRef.current(errMsg);
    });

    const unlistenDim = engine.onVideoDimensions((width, height) => {
      if (!active) return;
      setVideoDimensions({ width, height });
    });

    const unlistenTracks = engine.onTracksLoaded((aTracks, sTracks) => {
      if (!active) return;
      const preState = usePlayerStore.getState();
      const curItem = preState.item;
      const curMs = preState.mediaSource;
      const sessionKey = `${curItem?.Id || itemIdRef.current || ''}|${curMs?.Id || 'default'}`;
      const streamKey = `${currentStreamUrlRef.current || ''}|${reloadTokenRef.current}`;

      const MANUAL_SUBTITLE_SETTLE_MS = 2500;
      const manualSel = manualSubtitleSelectionRef.current;
      const hasPendingManualSelect =
        manualSel !== null &&
        manualSel.streamKey === streamKey &&
        Date.now() - manualSel.at < MANUAL_SUBTITLE_SETTLE_MS;
      if (manualSel && !hasPendingManualSelect) {
        manualSubtitleSelectionRef.current = null;
      }

      if (userAudioChoiceRef.current && userAudioChoiceRef.current.sessionKey !== sessionKey) {
        userAudioChoiceRef.current = null;
      }
      if (userSubtitleChoiceRef.current && userSubtitleChoiceRef.current.sessionKey !== sessionKey) {
        userSubtitleChoiceRef.current = null;
      }

      const isSameSessionSubReload =
        !hasPendingManualSelect &&
        appliedPrefSubSessionRef.current === sessionKey &&
        restoredSubStreamKeyRef.current !== streamKey;
      const reloadDesiredSubId =
        userSubtitleChoiceRef.current?.sessionKey === sessionKey
          ? userSubtitleChoiceRef.current.trackId
          : preState.selectedSubtitleId;

      updateTracks(
        aTracks,
        sTracks,
        hasPendingManualSelect
          ? { hasPendingManualSelect: true, pendingManualSelectId: manualSel!.id }
          : isSameSessionSubReload
          ? { hasPendingManualSelect: true, pendingManualSelectId: reloadDesiredSubId }
          : undefined
      );

      // 当 mpv 的 track-list 已确认用户手动切换的字幕状态时，提前结束保护窗口
      if (hasPendingManualSelect && manualSel) {
        if (manualSel.id === null) {
          if (!sTracks.some((t) => t.isSelected)) {
            manualSubtitleSelectionRef.current = null;
          }
        } else {
          const curStore = usePlayerStore.getState();
          const effectiveManualId =
            curStore.selectedSubtitleId && curStore.selectedSubtitleId !== manualSel.id
              ? curStore.selectedSubtitleId
              : manualSel.id;
          if (effectiveManualId !== manualSel.id) {
            manualSubtitleSelectionRef.current = { ...manualSel, id: effectiveManualId };
          }
          const targetTrack = curStore.subtitleTracks.find((t) => t.id === effectiveManualId);
          let confirmed = false;
          if (targetTrack) {
            if (targetTrack.isExternal) {
              const activeItemKey = curStore.item?.Id || itemIdRef.current || 'unknown';
              const activeMsKey = curStore.mediaSource?.Id || 'default';
              const cachedPath = externalSubTempPathCacheRef.current.get(
                `${activeItemKey}|${activeMsKey}|${targetTrack.id}`
              );
              const expectedKeys = new Set<string>();
              if (cachedPath) expectedKeys.add(normalizeSubtitlePathKey(cachedPath));
              if (targetTrack.externalFilename) {
                expectedKeys.add(normalizeSubtitlePathKey(targetTrack.externalFilename));
              }
              if (typeof targetTrack.mpvId === 'string' && targetTrack.mpvId) {
                expectedKeys.add(normalizeSubtitlePathKey(targetTrack.mpvId));
              }
              for (const u of targetTrack.externalUrls || []) {
                if (u) expectedKeys.add(normalizeSubtitlePathKey(u));
              }
              confirmed = sTracks.some(
                (t) =>
                  t.isExternal &&
                  t.isSelected &&
                  Boolean(
                    t.externalFilename &&
                      expectedKeys.has(normalizeSubtitlePathKey(t.externalFilename))
                  )
              );
            } else {
              confirmed = sTracks.some(
                (t) =>
                  !t.isExternal && t.isSelected && String(t.mpvId) === String(targetTrack.mpvId)
              );
            }
          }
          if (confirmed) {
            manualSubtitleSelectionRef.current = null;
          }
        }
      }

      // 分别按音轨与字幕轨独立锁定偏好应用，并在同会话流重载时恢复用户或初始选择
      const latestState = usePlayerStore.getState();
      const prefs = latestState.playerPreferences;
      const mergedAudio = latestState.audioTracks;
      const mergedSubs = latestState.subtitleTracks;

      if (appliedPrefAudioSessionRef.current !== sessionKey && mergedAudio.length > 0) {
        appliedPrefAudioSessionRef.current = sessionKey;
        restoredAudioStreamKeyRef.current = streamKey;
        if (prefs.preferredAudioLang) {
          const matchAudio = mergedAudio.find((t) =>
            languagesMatch(t.language, prefs.preferredAudioLang)
          );
          if (matchAudio) {
            selectAudioTrack(matchAudio.id);
            void engine.selectAudioTrack(String(matchAudio.mpvId));
          }
        }
      } else if (
        appliedPrefAudioSessionRef.current === sessionKey &&
        restoredAudioStreamKeyRef.current !== streamKey &&
        mergedAudio.length > 0
      ) {
        restoredAudioStreamKeyRef.current = streamKey;
        const desiredAudioId =
          userAudioChoiceRef.current?.sessionKey === sessionKey
            ? userAudioChoiceRef.current.trackId
            : preState.selectedAudioId ?? latestState.selectedAudioId;
        if (desiredAudioId) {
          const prevAudioTrack = preState.audioTracks.find((t) => t.id === desiredAudioId);
          const matchAudio =
            mergedAudio.find((t) => t.id === desiredAudioId) ||
            (prevAudioTrack
              ? mergedAudio.find((t) => String(t.mpvId) === String(prevAudioTrack.mpvId))
              : undefined);
          if (matchAudio) {
            const alreadySelectedInMpv = aTracks.some(
              (t) => t.isSelected && String(t.mpvId) === String(matchAudio.mpvId)
            );
            if (latestState.selectedAudioId !== matchAudio.id) {
              selectAudioTrack(matchAudio.id);
            }
            if (!alreadySelectedInMpv) {
              void engine.selectAudioTrack(String(matchAudio.mpvId));
            }
          }
        }
      }

      const activeManualAfterConfirm =
        manualSubtitleSelectionRef.current !== null &&
        manualSubtitleSelectionRef.current.streamKey === streamKey &&
        Date.now() - manualSubtitleSelectionRef.current.at < MANUAL_SUBTITLE_SETTLE_MS;
      if (
        appliedPrefSubSessionRef.current !== sessionKey &&
        mergedSubs.length > 0 &&
        !activeManualAfterConfirm
      ) {
        appliedPrefSubSessionRef.current = sessionKey;
        restoredSubStreamKeyRef.current = streamKey;
        const matchSub = prefs.preferredSubLang
          ? mergedSubs.find((t) => languagesMatch(t.language, prefs.preferredSubLang))
          : undefined;
        if (matchSub) {
          selectSubtitleTrack(matchSub.id);
          void activateSubtitleTrackRef.current(matchSub, latestState.selectedSubtitleId);
        } else if (latestState.selectedSubtitleId) {
          const defaultSelected = mergedSubs.find(
            (t) => t.id === latestState.selectedSubtitleId
          );
          if (defaultSelected && !defaultSelected.isSelected) {
            void activateSubtitleTrackRef.current(defaultSelected, latestState.selectedSubtitleId);
          }
        }
      } else if (
        appliedPrefSubSessionRef.current === sessionKey &&
        restoredSubStreamKeyRef.current !== streamKey &&
        mergedSubs.length > 0 &&
        !activeManualAfterConfirm
      ) {
        restoredSubStreamKeyRef.current = streamKey;
        const desiredSubId =
          reloadDesiredSubId === null ? null : latestState.selectedSubtitleId;
        if (reloadDesiredSubId === null) {
          manualSubtitleSelectionRef.current = { id: null, at: Date.now(), streamKey };
          if (latestState.selectedSubtitleId !== null) {
            selectSubtitleTrack(null);
          }
          void activateSubtitleTrackRef.current(null, null);
        } else if (desiredSubId) {
          const targetSub = mergedSubs.find((t) => t.id === desiredSubId);
          if (targetSub) {
            const alreadySelectedInMpv =
              !targetSub.isExternal &&
              sTracks.some(
                (t) =>
                  !t.isExternal && t.isSelected && String(t.mpvId) === String(targetSub.mpvId)
              );
            if (targetSub.isExternal || !alreadySelectedInMpv) {
              manualSubtitleSelectionRef.current = {
                id: targetSub.id,
                at: Date.now(),
                streamKey,
              };
              void activateSubtitleTrackRef.current(targetSub, targetSub.id);
            }
          }
        }
      }

      // MKV 切片寻址/中转回退/代理热重载后重置了 mpv secondary-sid='no'，恢复双语副字幕轨（避免与主字幕冲突）
      if (restoredSecondarySubStreamKeyRef.current !== streamKey && mergedSubs.length > 0) {
        restoredSecondarySubStreamKeyRef.current = streamKey;
        const postSubState = usePlayerStore.getState();
        if (postSubState.selectedSecondarySubtitleId) {
          const secTrack = mergedSubs.find(
            (t) => t.id === postSubState.selectedSecondarySubtitleId
          );
          const primaryTrack = postSubState.selectedSubtitleId
            ? mergedSubs.find((t) => t.id === postSubState.selectedSubtitleId)
            : undefined;
          const collidesWithPrimary =
            !secTrack ||
            secTrack.id === postSubState.selectedSubtitleId ||
            Boolean(
              primaryTrack &&
                !primaryTrack.isExternal &&
                String(secTrack.mpvId) === String(primaryTrack.mpvId)
            );
          if (secTrack && !secTrack.isExternal && !collidesWithPrimary) {
            void engine.selectSecondarySubtitleTrack?.(String(secTrack.mpvId));
          }
        }
      }
    });

    const unlistenSpeed = engine.onNetworkSpeed?.((spd) => {
      if (!active) return;
      if (spd > 0) {
        lastMpvNonZeroSpeedAtRef.current = Date.now();
      } else if (
        transferSampleRef.current &&
        Date.now() - transferSampleRef.current.at < 1500
      ) {
        return;
      }
      networkSpeedRef.current = spd;
      setNetworkSpeed(spd);
    });

    const unlistenTelemetry = engine.onTelemetry?.((t) => {
      if (!active) return;
      const nextIsSeeking = Boolean(t.isSeeking);
      if (nextIsSeeking) {
        wasEngineSeekingRef.current = true;
        lastSeekIssuedAtRef.current = Date.now();
        clearLongStallTimer();
      } else if (wasEngineSeekingRef.current) {
        wasEngineSeekingRef.current = false;
        lastSeekCompletedAtRef.current = Date.now();
      }
      telemetryRef.current = t;
      setTelemetry(t);
    });

    const unlistenProxy = engine.onProxyResolved?.((info) => {
      if (!active) return;
      setProxyInfo(info);
    });

    return () => {
      active = false;
      subtitleSelectSeqRef.current += 1;
      manualSubtitleSelectionRef.current = null;
      resetDeltaSeekSession();
      unlistenTime();
      unlistenState();
      unlistenError();
      unlistenDim();
      unlistenTracks();
      unlistenSpeed?.();
      unlistenTelemetry?.();
      unlistenProxy?.();
      updateBuffering(false);
      engine.destroy();
      engineRef.current = null;
    };
  }, [
    engineType,
    beginLoadState,
    resetDeltaSeekSession,
    setFirstFrameState,
    setLoadingState,
    syncBridgePlaybackState,
    updateBuffering,
  ]);

  // Sync streamUrl / reloadToken into active engine
  useEffect(() => {
    let cancelled = false;
    if (currentStreamUrl && engineRef.current) {
      subtitleSelectSeqRef.current += 1;
      resetDeltaSeekSession();
      const preserveTimestamps = preserveStreamTimestampsRef.current;
      const preserveInitialTimeOnce = preserveInitialTimeOnceRef.current;
      preserveInitialTimeOnceRef.current = false;
      const resolved =
        preserveTimestamps || preserveInitialTimeOnce
          ? { seconds: initialTimeRef.current, skippedIntro: false }
          : skipInitialIntroOnceRef.current
          ? { seconds: 0, skippedIntro: false }
          : resolveInitialPlaybackTime(initialTimeRef.current);
      skipInitialIntroOnceRef.current = false;
      initialTimeRef.current = resolved.seconds;
      const prefs = usePlayerStore.getState().playerPreferences;
      const liveServer = useAuthStore.getState().getCurrentServer();
      const effectiveUserAgent = resolveEmbyUserAgent(liveServer?.userAgent, liveServer?.url);
      const streamHeaders = liveServer
        ? buildEmbyStreamHeaders(liveServer.userId, liveServer.accessToken, {
            userAgent: liveServer.userAgent,
            serverUrl: liveServer.url,
          })
        : undefined;
      isSwitchingEpisodeRef.current = false;
      switchingTargetIdRef.current = null;
      const playbackProxyOpts = resolveServerPlaybackProxyOptions(
        liveServer,
        useAuthStore.getState().globalProxyConfig
      );
      const activeEngine = engineRef.current;
      activeEngine
        .load({
          url: currentStreamUrl,
          upstreamUrl: upstreamStreamUrlRef.current ?? undefined,
          initialTime: resolved.seconds,
          title: item?.Name,
          userAgent: effectiveUserAgent,
          headers: streamHeaders,
          proxyOverride: proxyOverrideRef.current,
          directPlayback: playbackProxyOpts.directPlayback,
          forceProxy: playbackProxyOpts.forceProxy,
          serverProxyConfig: playbackProxyOpts.serverProxyConfig,
          preserveStreamTimestamps: preserveTimestamps,
          bufferConfig: {
            bufferDurationSeconds: prefs.bufferDurationSeconds,
            mediaBitrateBps: effectiveBitrateBpsRef.current,
            cacheMemoryCapMB: prefs.cacheMemoryCapMB,
          },
        })
        .then(() => {
          if (cancelled || engineRef.current !== activeEngine) return;
          applyAllPreferencesToEngine(activeEngine);
          const latestState = usePlayerStore.getState();
          if (latestState.engineType === 'html5' && latestState.selectedSubtitleId) {
            const targetSub = latestState.subtitleTracks.find(
              (t) => t.id === latestState.selectedSubtitleId
            );
            if (targetSub) {
              void activateSubtitleTrackRef.current(targetSub);
            }
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [engineType, currentStreamUrl, reloadToken, resetDeltaSeekSession, resolveInitialPlaybackTime]);

  // 收集当前播放涉及的视频直链、.strm 路径、外挂字幕（静态 URL 立即记录，302 并发探测延后至首帧就绪后避免干扰起播）
  useEffect(() => {
    const liveServer = useAuthStore.getState().getCurrentServer();
    if (!liveServer?.id) return;

    const hostsState = useEmbyHostsStore.getState();
    if (!hostsState.settings.enabled) return;

    const targetStreamUrl = upstreamStreamUrlRef.current || currentStreamUrl;
    const toRecord: Array<{ url: string; category: 'stream' | 'redirect' | 'subtitle' }> = [];

    if (targetStreamUrl && /^https?:\/\//i.test(targetStreamUrl)) {
      toRecord.push({ url: targetStreamUrl, category: 'stream' });
    }
    if (mediaSource?.DirectStreamUrl && /^https?:\/\//i.test(mediaSource.DirectStreamUrl)) {
      toRecord.push({ url: mediaSource.DirectStreamUrl, category: 'stream' });
    }
    if (mediaSource?.Path && /^https?:\/\//i.test(mediaSource.Path)) {
      toRecord.push({ url: mediaSource.Path, category: 'redirect' });
    }
    if (mediaSource?.MediaStreams) {
      for (const ms of mediaSource.MediaStreams) {
        if (ms.Type === 'Subtitle' && ms.IsExternal && ms.DeliveryUrl) {
          const fullSubUrl = /^https?:\/\//i.test(ms.DeliveryUrl)
            ? ms.DeliveryUrl
            : `${liveServer.url.replace(/\/+$/, '')}/${ms.DeliveryUrl.replace(/^\/+/, '')}`;
          toRecord.push({ url: fullSubUrl, category: 'subtitle' });
        }
      }
    }

    if (toRecord.length > 0) {
      hostsState.recordUrls(liveServer.id, toRecord);
    }

    setCurrentRedirectHosts([]);
  }, [currentStreamUrl, mediaSource?.Id, item?.Id]);

  // 首帧出画后再静默探测 302 重定向链与 MKV Cues 完整度（仅在开启域名收集时记录域名，避免起播期并发干扰单连接 302 节点）
  useEffect(() => {
    if (!hasFirstFrame) return;
    const liveServer = useAuthStore.getState().getCurrentServer();
    if (!liveServer?.id) return;

    const hostsState = useEmbyHostsStore.getState();
    const collectRedirects =
      hostsState.settings.enabled && hostsState.settings.probePlaybackRedirects;
    const shouldProbeCues = engineType === 'mpv' && isMkvMediaRef.current;
    if (!collectRedirects && !shouldProbeCues) return;

    const targetStreamUrl = upstreamStreamUrlRef.current || currentStreamUrl;
    if (!isTauriEnvironment() || !targetStreamUrl || !/^https?:\/\//i.test(targetStreamUrl)) {
      return;
    }

    const dedupeKey = `${liveServer.id}::${item?.Id || ''}::${mediaSource?.Id || targetStreamUrl}`;
    if (probedRedirectKeysRef.current.has(dedupeKey)) {
      const cached = probedMkvCuesByKeyRef.current.get(dedupeKey);
      if (cached) {
        setProbedMkvCues(cached.hasMkvCues);
        setProbedMkvCuesDetail({ status: cached.status, coverageSec: cached.coverageSec });
        if (typeof cached.midRangeSupported === 'boolean') {
          setProbedMidRangeSupported(cached.midRangeSupported);
        }
      }
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (cancelled) return;
      probedRedirectKeysRef.current.add(dedupeKey);
      try {
        const ua = resolveEmbyUserAgent(liveServer.userAgent, liveServer.url);
        const streamHeaders = buildEmbyStreamHeaders(liveServer.userId, liveServer.accessToken, {
          userAgent: liveServer.userAgent,
          serverUrl: liveServer.url,
        });
        const resolvedProxy = await resolveMpvProxyDetailed(
          targetStreamUrl,
          proxyOverrideRef.current,
          resolveServerPlaybackProxyOptions(liveServer, useAuthStore.getState().globalProxyConfig)
        );
        const report = (await streamCommands.diagnoseStreamUrl({
          url: targetStreamUrl,
          proxyUrl: (resolvedProxy.rustProxy ?? resolvedProxy.effectiveProxy) || null,
          headers: {
            'User-Agent': ua,
            ...streamHeaders,
          },
        })) as StreamDiagnosticReport;
        if (cancelled) return;
        if (typeof report?.midRangeSupported === 'boolean') {
          setProbedMidRangeSupported(report.midRangeSupported);
        }
        if (typeof report?.hasMkvCues === 'boolean') {
          const detailStatus: MkvCuesStatus =
            report.mkvCuesStatus ?? (report.hasMkvCues ? 'valid' : 'missing');
          const detailCov =
            typeof report.mkvCuesCoverageSec === 'number' ? report.mkvCuesCoverageSec : null;
          probedMkvCuesByKeyRef.current.set(dedupeKey, {
            hasMkvCues: report.hasMkvCues,
            status: detailStatus,
            coverageSec: detailCov,
            midRangeSupported: report.midRangeSupported ?? null,
          });
          setProbedMkvCues(report.hasMkvCues);
          setProbedMkvCuesDetail({ status: detailStatus, coverageSec: detailCov });
        }
        if (!collectRedirects || !report?.hops) return;

        const serverHost = extractHostFromUrl(liveServer.url)?.host;
        const foundRedirectHosts: string[] = [];
        for (const hop of report.hops) {
          for (const candidate of [hop.url, hop.location]) {
            if (!candidate) continue;
            const parsed = extractHostFromUrl(candidate);
            if (
              parsed &&
              parsed.host &&
              parsed.host !== serverHost &&
              !foundRedirectHosts.includes(parsed.host)
            ) {
              foundRedirectHosts.push(parsed.host);
            }
          }
        }
        if (foundRedirectHosts.length > 0) {
          setCurrentRedirectHosts(foundRedirectHosts);
        }
      } catch {
        // 静默探测失败不影响正常播放
      }
    }, 1500);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hasFirstFrame, currentStreamUrl, mediaSource?.Id, item?.Id]);

  // 响应缓冲时长与内存上限实时变化
  useEffect(() => {
    engineRef.current?.setBufferConfig?.({
      bufferDurationSeconds: playerPreferences.bufferDurationSeconds,
      mediaBitrateBps: effectiveBitrateBps,
      cacheMemoryCapMB: playerPreferences.cacheMemoryCapMB,
    });
  }, [
    playerPreferences.bufferDurationSeconds,
    playerPreferences.cacheMemoryCapMB,
    effectiveBitrateBps,
  ]);

  // 响应 Pro 画质/字幕/音频偏好实时变化
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setHwdecMode?.(playerPreferences.hwdecMode);
  }, [playerPreferences.hwdecMode]);

  useEffect(() => {
    engineRef.current?.setVideoAspect?.(playerPreferences.videoAspect);
  }, [playerPreferences.videoAspect]);

  useEffect(() => {
    engineRef.current?.setVideoEnhancement?.({
      toneMapping: playerPreferences.toneMapping,
      deband: playerPreferences.deband,
      brightness: playerPreferences.colorAdjust.brightness,
      contrast: playerPreferences.colorAdjust.contrast,
      saturation: playerPreferences.colorAdjust.saturation,
      gamma: playerPreferences.colorAdjust.gamma,
    });
  }, [
    playerPreferences.toneMapping,
    playerPreferences.deband,
    playerPreferences.colorAdjust,
  ]);

  useEffect(() => {
    engineRef.current?.setAudioEnhancement?.({
      audioDelay: playerPreferences.audioDelay,
      nightMode: playerPreferences.nightMode,
      volumeMax: 200,
    });
  }, [playerPreferences.audioDelay, playerPreferences.nightMode]);

  // Sync widescreen bottom-alignment into active engine
  useEffect(() => {
    if (engineRef.current) {
      engineRef.current.setVideoAlignment(
        currentLayout.verticalOffset,
        currentLayout.bottomAlign
      );
    }
  }, [currentLayout.bottomAlign, currentLayout.verticalOffset]);

  // Tauri 本地外挂字幕文件拖放加载
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let unlistenFn: (() => void) | null = null;
    let cancelled = false;

    getCurrentWebview()
      .onDragDropEvent(async (event) => {
        if (event.payload.type === 'drop') {
          const subExts = /\.(srt|ass|ssa|vtt|sub|sup|idx)$/i;
          const subPath = event.payload.paths.find((p) => subExts.test(p));
          if (subPath && engineRef.current?.addExternalSubtitle) {
            const curState = usePlayerStore.getState();
            const sessionKey = `${curState.item?.Id || itemIdRef.current || ''}|${
              curState.mediaSource?.Id || 'default'
            }`;
            const streamKey = `${currentStreamUrlRef.current || ''}|${reloadTokenRef.current}`;
            const prevManual = manualSubtitleSelectionRef.current;
            const prevUserChoice = userSubtitleChoiceRef.current;
            const prevAppliedSubSession = appliedPrefSubSessionRef.current;
            const prevRestoredSubStream = restoredSubStreamKeyRef.current;

            manualSubtitleSelectionRef.current = null;
            userSubtitleChoiceRef.current = null;
            appliedPrefSubSessionRef.current = sessionKey;
            restoredSubStreamKeyRef.current = streamKey;
            try {
              await engineRef.current.addExternalSubtitle(subPath);
              const fileName = subPath.split(/[/\\]/).pop() || subPath;
              showMiniHud({
                icon: 'subtitle',
                label: '已加载本地外挂字幕',
                subLabel: fileName,
              });
            } catch (e: any) {
              if (
                appliedPrefSubSessionRef.current === sessionKey &&
                restoredSubStreamKeyRef.current === streamKey
              ) {
                manualSubtitleSelectionRef.current = prevManual;
                userSubtitleChoiceRef.current = prevUserChoice;
                appliedPrefSubSessionRef.current = prevAppliedSubSession;
                restoredSubStreamKeyRef.current = prevRestoredSubStream;
              }
              showMiniHud({
                icon: 'info',
                label: '加载外挂字幕失败',
                subLabel: e?.message || '当前播放模式不支持外挂字幕',
                progressWarn: true,
              });
            }
          }
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlistenFn = fn;
      })
      .catch(console.warn);

    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [showMiniHud]);

  // Restore playback context if item was not loaded (e.g. page refresh)
  useEffect(() => {
    if (!item && currentServer && itemId) {
      let cancelled = false;
      (async () => {
        try {
          beginLoadState();
          const session = await fetchAndPreparePlaybackSession(
            currentServer,
            itemId,
            engineType
          );
          if (cancelled) return;
          setChapters(session.item.Chapters || []);
          setPlaybackContext(session);
        } catch (err: any) {
          if (cancelled) return;
          setVideoErrorState(err.message || '加载媒体失败');
        }
      })();
      return () => {
        cancelled = true;
      };
    }
  }, [item, currentServer, itemId, engineType, setPlaybackContext, beginLoadState]);

  // 补充拉取 Emby Chapters 与完整多版本列表（从首页继续观看直达或部分反代 PlaybackInfo 可能缺少全部版本）
  useEffect(() => {
    if (!item || !currentServer) return;
    if (item.Chapters) {
      setChapters(item.Chapters);
    }
    if (item.MediaSources && item.MediaSources.length > 0) {
      mergeAvailableMediaSources(
        item.MediaSources.map((ms) => ({ ...ms, ItemId: ms.ItemId || item.Id }))
      );
    }
    const currentPlayerState = usePlayerStore.getState();
    const currentSourcesCount = currentPlayerState.availableMediaSources.length;
    const activeHasSubStreams = Boolean(
      currentPlayerState.mediaSource?.MediaStreams?.some((s) => s.Type === 'Subtitle')
    );
    const missingSeriesIdentity =
      item.Type === 'Episode' && (!item.SeriesId || !item.SeriesName || !item.SeasonId);
    if (item.Chapters && currentSourcesCount > 1 && !missingSeriesIdentity && activeHasSubStreams) {
      return;
    }
    let cancelled = false;
    getItemDetail(currentServer.url, currentServer.userId, item.Id, currentServer.accessToken)
      .then((detail) => {
        if (cancelled) return;
        enrichCurrentItem(detail);
        if (detail.Chapters) {
          setChapters(detail.Chapters);
        }
        if (detail.MediaSources && detail.MediaSources.length > 0) {
          const enrichedSources = detail.MediaSources.map((ms) => ({
            ...ms,
            ItemId: ms.ItemId || detail.Id,
          }));
          mergeAvailableMediaSources(enrichedSources);

          // 补齐 PlaybackInfo 缺失的外挂/多版本字幕元数据（如 .strm 或部分反代精简响应）
          const liveStore = usePlayerStore.getState();
          if (liveStore.item?.Id !== detail.Id) return;
          const activeMediaSource = liveStore.mediaSource;
          const matchedSource = activeMediaSource?.Id
            ? enrichedSources.find((ms) => ms.Id === activeMediaSource.Id)
            : enrichedSources[0];
          if (matchedSource?.MediaStreams && matchedSource.MediaStreams.length > 0) {
            const { audioTracks: mappedAudio, subtitleTracks: mappedSubs } = mapStreamTracks(
              currentServer.url,
              detail.Id,
              matchedSource,
              currentServer.accessToken
            );
            if (mappedAudio.length > 0 || mappedSubs.length > 0) {
              mergeEmbyMediaSourceTracks(mappedAudio, mappedSubs);
              const activeEngine = engineRef.current;
              const engineLoaded =
                Boolean(currentStreamUrlRef.current) &&
                (activeEngine?.state === 'playing' ||
                  activeEngine?.state === 'paused' ||
                  activeEngine?.state === 'buffering');
              const latestState = usePlayerStore.getState();
              const sessionKey = `${latestState.item?.Id || itemIdRef.current || ''}|${
                latestState.mediaSource?.Id || 'default'
              }`;
              const streamKey = `${currentStreamUrlRef.current || ''}|${reloadTokenRef.current}`;
              const manualSel = manualSubtitleSelectionRef.current;
              const hasActiveManual =
                manualSel !== null &&
                manualSel.streamKey === streamKey &&
                Date.now() - manualSel.at < 2500;
              if (
                engineLoaded &&
                appliedPrefSubSessionRef.current !== sessionKey &&
                latestState.subtitleTracks.length > 0 &&
                !hasActiveManual
              ) {
                appliedPrefSubSessionRef.current = sessionKey;
                restoredSubStreamKeyRef.current = streamKey;
                const prefLang = latestState.playerPreferences.preferredSubLang;
                const matchSub = prefLang
                  ? latestState.subtitleTracks.find((t) => languagesMatch(t.language, prefLang))
                  : undefined;
                if (matchSub) {
                  selectSubtitleTrack(matchSub.id);
                  void activateSubtitleTrackRef.current(matchSub, latestState.selectedSubtitleId);
                } else if (latestState.selectedSubtitleId) {
                  const defaultSelected = latestState.subtitleTracks.find(
                    (t) => t.id === latestState.selectedSubtitleId
                  );
                  if (defaultSelected && !defaultSelected.isSelected) {
                    void activateSubtitleTrackRef.current(
                      defaultSelected,
                      latestState.selectedSubtitleId
                    );
                  }
                }
              }
            }
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    item?.Id,
    currentServer?.id,
    mergeAvailableMediaSources,
    mergeEmbyMediaSourceTracks,
    enrichCurrentItem,
    selectSubtitleTrack,
  ]);

  // 若当前是剧集，后台加载全部季与当前季分集，支持选集列表与自动连播下一集
  const {
    seasons,
    selectedSeasonId,
    episodes,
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
  } = useEpisodeNavigation({
    currentServer,
    item,
    mediaSource,
    availableMediaSources,
    playSessionId,
    currentStreamUrl,
    engineType,
    effectiveDuration,
    autoPlayNext: playerPreferences.autoPlayNext,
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
  });

  // 领域 Hook 4：下一集纯内存预加载与片头跳过缓存调度
  const { nextPreloadStatus, consumePreloadedSession, releaseActivePreload } =
    useNextEpisodePreloader({
      currentServer,
      currentItem: item,
      nextEpisode,
      engineType,
      duration: effectiveDuration,
      paused,
      isLoadingVideo,
      isBuffering,
      hasFirstFrame,
      videoError,
      telemetry,
      proxyOverride,
      playerPreferences,
      skipSegments,
      skipSettings,
    });
  consumePreloadedSessionRef.current = consumePreloadedSession;
  releaseActivePreloadRef.current = releaseActivePreload;

  // Sync window fullscreen (macOS Legacy Fullscreen + Windows/Linux native fullscreen), maximized & alwaysOnTop states
  useEffect(() => {
    if (!isTauriEnvironment()) {
      const handleFs = () => setIsFullscreen(!!document.fullscreenElement);
      document.addEventListener('fullscreenchange', handleFs);
      return () => document.removeEventListener('fullscreenchange', handleFs);
    }

    let disposed = false;
    try {
      const win = getCurrentWindow();
      windowCommands
        .isWindowFullscreen()
        .then((fs) => {
          if (!disposed && lastKnownFullscreenRef.current === null) {
            lastKnownFullscreenRef.current = fs;
            setIsFullscreen(fs);
          }
        })
        .catch(() => {});
      win
        .isMaximized()
        .then((max) => {
          if (!disposed) setIsMaximized(max);
        })
        .catch(() => {});
      win.isAlwaysOnTop?.()
        .then((pinned) => {
          if (!disposed) setIsPinned(pinned);
        })
        .catch(() => {});

      const unlistenResizePromise = win.onResized(async () => {
        try {
          const [fs, max] = await Promise.all([
            windowCommands.isWindowFullscreen(),
            win.isMaximized(),
          ]);
          if (disposed) return;
          if (fs && lastKnownFullscreenRef.current === false) {
            enteredFullscreenInPlayerRef.current = true;
          } else if (!fs) {
            enteredFullscreenInPlayerRef.current = false;
          }
          lastKnownFullscreenRef.current = fs;
          setIsFullscreen(fs);
          setIsMaximized(max);
          if (fs) setIsOsdVisible(true);
        } catch (e) {
          console.warn(e);
        }
      });

      const unlistenFsEventPromise = listen<boolean>('nocta://fullscreen-changed', (ev) => {
        if (disposed || typeof ev.payload !== 'boolean') return;
        if (ev.payload) {
          if (lastKnownFullscreenRef.current !== true) {
            enteredFullscreenInPlayerRef.current = true;
          }
        } else {
          enteredFullscreenInPlayerRef.current = false;
        }
        lastKnownFullscreenRef.current = ev.payload;
        setIsFullscreen(ev.payload);
        if (ev.payload) {
          setIsOsdVisible(true);
        } else {
          win
            .isMaximized()
            .then((max) => {
              if (!disposed) setIsMaximized(max);
            })
            .catch(() => {});
        }
      });

      return () => {
        disposed = true;
        unlistenResizePromise.then((unlisten) => unlisten()).catch(() => {});
        unlistenFsEventPromise.then((unlisten) => unlisten()).catch(() => {});
        if (enteredFullscreenInPlayerRef.current) {
          enteredFullscreenInPlayerRef.current = false;
          lastKnownFullscreenRef.current = false;
          windowCommands.setWindowFullscreen(false).catch(() => {});
        }
      };
    } catch (e) {
      console.warn(e);
    }
  }, []);

  // 6. Playback controls
  const applyPlaybackPaused = useCallback(
    (nextPaused: boolean, fromKeyboard = false) => {
      if (isLoadingVideo || videoError) return;
      pausedRef.current = nextPaused;
      setPaused(nextPaused);
      syncBridgePlaybackState();

      if (engineRef.current) {
        nextPaused ? engineRef.current.pause() : engineRef.current.play();
      }
      if (!fromKeyboard) {
        resetHideTimerRef.current();
      }

      const liveTime = lastValidTimeRef.current || usePlaybackTimeStore.getState().currentTime;
      reportEventProgress(liveTime, nextPaused, nextPaused ? 'Pause' : 'Unpause');
    },
    [
      isLoadingVideo,
      videoError,
      setPaused,
      syncBridgePlaybackState,
      reportEventProgress,
    ]
  );

  const handleTogglePlay = (fromKeyboard = false) => {
    applyPlaybackPaused(!usePlayerStore.getState().paused, fromKeyboard);
  };

  const handleExplicitPlay = useCallback(() => {
    applyPlaybackPaused(false, false);
  }, [applyPlaybackPaused]);

  const handleExplicitPause = useCallback(() => {
    applyPlaybackPaused(true, false);
  }, [applyPlaybackPaused]);

  const mediaSessionTitle = item?.Name || 'Nocta · 诺塔';
  const mediaSessionSubtitle =
    (item ? formatPlayerSubtitle(item) : undefined) ||
    (item?.ProductionYear ? String(item.ProductionYear) : undefined);

  useMediaSessionController({
    isTauri: isTauriEnvironment(),
    itemId: item?.Id,
    title: mediaSessionTitle,
    subtitle: mediaSessionSubtitle,
    duration: effectiveDuration,
    paused,
    isLoadingVideo,
    hasError: Boolean(videoError),
    getCurrentTime: () => lastValidTimeRef.current || usePlaybackTimeStore.getState().currentTime,
    pauseOnHeadphoneDisconnect: playerPreferences.pauseOnHeadphoneDisconnect,
    onPlay: handleExplicitPlay,
    onPause: handleExplicitPause,
    onTogglePlay: () => handleTogglePlay(true),
    onNextEpisode: nextEpisode ? () => switchToEpisode(nextEpisode) : undefined,
    onPrevEpisode: prevEpisode ? () => switchToEpisode(prevEpisode) : undefined,
    onAudioOutputChanged: (payload) => {
      void engineRef.current?.reloadAudioOutput?.(payload.reason);
    },
    showMiniHud,
  });

  const exitSliceAndReloadAt = (targetSeconds: number) => {
    pendingSeekRef.current = null;
    setPendingSeekSeq(0);
    if (targetSeconds < 5) {
      handlePlayFromStart();
      return;
    }
    preserveInitialTimeOnceRef.current = true;
    relayFallbackAttemptedRef.current = false;
    sliceAttemptedRef.current = false;
    stopActiveRelay();
    initialTimeRef.current = targetSeconds;
    hasInitialSeekedRef.current = false;
    lastValidTimeRef.current = targetSeconds;
    updateTime(targetSeconds);
    beginLoadState();
    setStallNotice(null);
    setStallReport(null);
    syncBridgePlaybackState();
    if (upstreamStreamUrlRef.current && upstreamStreamUrlRef.current !== currentStreamUrl) {
      setCurrentStreamUrl(upstreamStreamUrlRef.current);
    } else {
      setReloadToken((t) => t + 1);
    }
    showMiniHud({
      icon: 'seek-backward',
      label: `正在定位至 ${formatTime(targetSeconds)}`,
    });
  };

  const handleSeek = (
    targetSeconds: number,
    opts?: { fromDeltaFlush?: boolean; prevSecondsOverride?: number }
  ) => {
    userSeekedItemIdRef.current = item?.Id || itemIdRef.current || null;
    markUserSeekActivity();
    if (!opts?.fromDeltaFlush) {
      resetDeltaSeekSession();
    }
    const clamped = Math.max(
      0,
      effectiveDuration > 0 ? Math.min(effectiveDuration, targetSeconds) : targetSeconds
    );
    const prevValidSec = opts?.prevSecondsOverride ?? (lastValidTimeRef.current || 0);
    lastValidTimeRef.current = clamped;
    lastStoreTimeUpdateRef.current = {
      at: Date.now(),
      time: clamped,
      dur: lastStoreTimeUpdateRef.current.dur,
    };
    updateTime(clamped);
    bridge.onMpvTimePos(clamped);

    const decision = shouldProactivelySliceOnSeek({
      isTauri: isTauriEnvironment(),
      engineType,
      isMkvMedia: isMkvMediaRef.current,
      activeSliceStartSec: activeSliceStartSecRef.current,
      targetSeconds: clamped,
      currentSeconds: prevValidSec,
      bufferedEndSeconds: telemetryRef.current.bufferedEnd,
      midRangeSupported: effectiveMidRangeSupportedRef.current,
      hasMkvCues: effectiveMkvCuesRef.current,
      mkvCuesStatus: effectiveMkvCuesStatusRef.current,
      mkvCuesCoverageSec: effectiveMkvCuesCoverageSecRef.current,
    });

    if (decision === 'exit_slice_to_direct') {
      resetDeltaSeekSession();
      exitSliceAndReloadAt(clamped);
      reportEventProgress(clamped < 5 ? 0 : clamped, paused, 'Seek');
      return;
    }

    if (decision === 'slice') {
      resetDeltaSeekSession();
      initialTimeRef.current = clamped;
      pendingSeekRef.current = null;
      setPendingSeekSeq(0);
      showMiniHud({
        icon: clamped >= prevValidSec ? 'seek-forward' : 'seek-backward',
        label: `正在定位至 ${formatTime(clamped)}`,
      });
      void startRelayPlayback(undefined, {
        sliceTargetSec: clamped,
        allowAfterFirstFrame: true,
        requireSlice: true,
      }).then((ok) => {
        if (!ok && engineRef.current) {
          engineRef.current.seek(clamped);
          const seq = ++seekSeqCounterRef.current;
          pendingSeekRef.current = {
            targetSec: clamped,
            startedAt: Date.now(),
            seq,
            sliceAttempted: true,
            relayAttempted: false,
          };
          setPendingSeekSeq(seq);
        }
      });
      reportEventProgress(clamped, paused, 'Seek');
      return;
    }

    if (engineRef.current) {
      engineRef.current.seek(clamped);
      if (
        engineType === 'mpv' &&
        isTauriEnvironment() &&
        hasFirstFrameRef.current &&
        Math.abs(clamped - prevValidSec) >= 15
      ) {
        const seq = ++seekSeqCounterRef.current;
        pendingSeekRef.current = {
          targetSec: clamped,
          startedAt: Date.now(),
          seq,
          sliceAttempted: false,
          relayAttempted: false,
        };
        setPendingSeekSeq(seq);
      } else {
        pendingSeekRef.current = null;
        setPendingSeekSeq(0);
      }
    }

    reportEventProgress(clamped, paused, 'Seek');
  };
  seekRef.current = handleSeek;

  // 轻量无打扰 Seek（累加锚点 + 140ms 短窗口合并防抖，避免连按方向键被旧 time-pos 覆盖造成原地抽搐）
  const handleSeekDelta = useCallback(
    (delta: number) => {
      if (
        isSwitchingEpisodeRef.current ||
        isLoadingVideoRef.current ||
        !hasFirstFrameRef.current ||
        Boolean(videoErrorRef.current) ||
        !Number.isFinite(delta) ||
        delta === 0
      ) {
        return;
      }
      userSeekedItemIdRef.current =
        usePlayerStore.getState().item?.Id || itemIdRef.current || null;
      markUserSeekActivity();
      const liveTime = lastValidTimeRef.current ?? usePlaybackTimeStore.getState().currentTime;
      if (deltaSeekOriginTimeRef.current === null) {
        deltaSeekOriginTimeRef.current = liveTime;
      }
      const now = Date.now();
      const { target, totalDelta, nextState } = computeNextDeltaSeekState({
        prev: deltaSeekSessionRef.current,
        delta,
        liveTime,
        duration: effectiveDuration,
        now,
        isSeeking: Boolean(telemetryRef.current.isSeeking),
      });
      deltaSeekSessionRef.current = nextState;

      // 立即同步 UI 进度条与弹幕时间轴，给予零延迟视觉反馈
      lastValidTimeRef.current = target;
      lastStoreTimeUpdateRef.current = {
        at: now,
        time: target,
        dur: lastStoreTimeUpdateRef.current.dur,
      };
      updateTime(target);
      bridge.onMpvTimePos(target);

      showMiniHud({
        icon: totalDelta >= 0 ? 'seek-forward' : 'seek-backward',
        label: `${totalDelta >= 0 ? `+${totalDelta}s` : `${totalDelta}s`}`,
        subLabel: `${formatTime(target)} / ${formatTime(effectiveDuration)}`,
      });

      if (deltaSeekTimerRef.current !== null) {
        window.clearTimeout(deltaSeekTimerRef.current);
      }
      deltaSeekTimerRef.current = window.setTimeout(() => {
        deltaSeekTimerRef.current = null;
        if (!isMountedRef.current || isSwitchingEpisodeRef.current) {
          deltaSeekOriginTimeRef.current = null;
          deltaSeekSessionRef.current = createInitialDeltaSeekState();
          return;
        }
        const finalTarget = deltaSeekSessionRef.current.queuedTarget;
        const originTime = deltaSeekOriginTimeRef.current;
        deltaSeekSessionRef.current = {
          ...deltaSeekSessionRef.current,
          queuedTarget: null,
        };
        deltaSeekOriginTimeRef.current = null;
        if (finalTarget !== null) {
          seekRef.current(finalTarget, {
            fromDeltaFlush: true,
            prevSecondsOverride: originTime ?? undefined,
          });
        }
      }, 140);
    },
    [effectiveDuration, showMiniHud, updateTime, bridge, markUserSeekActivity]
  );
  seekDeltaRef.current = handleSeekDelta;

  const handleVolumeChange = useCallback(
    (vol: number, withHud = false) => {
      const maxVol = engineType === 'mpv' ? 200 : 100;
      const clamped = Math.max(0, Math.min(maxVol, Math.round(vol)));
      setVolume(clamped);
      engineRef.current?.setVolume(clamped);

      if (withHud) {
        showMiniHud({
          icon: clamped === 0 ? 'mute' : 'volume',
          label: clamped === 0 ? '已静音' : `音量 ${clamped}%`,
          progress: (clamped / maxVol) * 100,
          progressWarn: clamped > 100,
        });
      }
    },
    [engineType, setVolume, showMiniHud]
  );

  const handleRateChange = useCallback(
    (rate: number, withHud = false) => {
      const clamped = Math.max(0.5, Math.min(3.0, Math.round(rate * 100) / 100));
      setPlaybackRate(clamped);
      bridge.onMpvSpeedChange(clamped);
      engineRef.current?.setPlaybackRate(clamped);
      if (withHud) {
        showMiniHud({
          icon: 'speed',
          label: `播放倍速 ${clamped}x`,
        });
      }
    },
    [bridge, setPlaybackRate, showMiniHud]
  );

  const handleSelectAudioTrack = (trackId: string | null) => {
    const curState = usePlayerStore.getState();
    const sessionKey = `${curState.item?.Id || itemIdRef.current || ''}|${
      curState.mediaSource?.Id || 'default'
    }`;
    const streamKey = `${currentStreamUrlRef.current || ''}|${reloadTokenRef.current}`;
    if (trackId) {
      userAudioChoiceRef.current = { sessionKey, trackId };
      appliedPrefAudioSessionRef.current = sessionKey;
      restoredAudioStreamKeyRef.current = streamKey;
    }
    selectAudioTrack(trackId);
    if (trackId && engineRef.current) {
      const track = curState.audioTracks.find((t) => t.id === trackId);
      if (track?.language) {
        updatePlayerPreferences({ preferredAudioLang: track.language });
      }
      const engineTrackId =
        engineType === 'mpv' && track?.mpvId !== undefined ? String(track.mpvId) : trackId;
      engineRef.current.selectAudioTrack(engineTrackId);
    }
  };

  const activateSubtitleTrackOnEngine = useCallback(
    async (track: MappedTrack | null, prevSelectedId?: string | null) => {
      const reqId = ++subtitleSelectSeqRef.current;
      const engine = engineRef.current;
      if (!engine) return;

      const revertSelectionIfCurrent = () => {
        if (prevSelectedId !== undefined && reqId === subtitleSelectSeqRef.current) {
          manualSubtitleSelectionRef.current = null;
          const curState = usePlayerStore.getState();
          const curSessionKey = `${curState.item?.Id || itemIdRef.current || ''}|${
            curState.mediaSource?.Id || 'default'
          }`;
          if (userSubtitleChoiceRef.current?.sessionKey === curSessionKey) {
            userSubtitleChoiceRef.current = { sessionKey: curSessionKey, trackId: prevSelectedId };
          }
          selectSubtitleTrack(prevSelectedId);
        }
      };

      if (!track) {
        try {
          await engine.selectSubtitleTrack(null);
        } catch (err) {
          console.warn('[Subtitle] 关闭字幕失败:', err);
          revertSelectionIfCurrent();
        }
        return;
      }

      const liveServer = useAuthStore.getState().getCurrentServer();
      const playerState = usePlayerStore.getState();
      const activeItemId = playerState.item?.Id || itemId || 'unknown';
      const activeMediaSourceId = playerState.mediaSource?.Id || 'default';
      const activeEngineType = playerState.engineType;

      // HTML5 兼容模式：通过 Emby VTT 接口经统一代理拉取 WebVTT 并挂载 <track>
      if (activeEngineType === 'html5') {
        if (!liveServer) {
          revertSelectionIfCurrent();
          return;
        }
        const vttCandidates = buildHtml5VttCandidateUrls(
          liveServer.url,
          activeItemId,
          activeMediaSourceId,
          track.originalIndex,
          liveServer.accessToken,
          track.externalUrls
        );
        const headers = buildEmbyStreamHeaders(liveServer.userId, liveServer.accessToken, {
          userAgent: liveServer.userAgent,
          serverUrl: liveServer.url,
        });
        const proxy = getServerLibraryProxyConfig(liveServer);

        for (const candidateUrl of vttCandidates) {
          try {
            const res = await httpClient(candidateUrl, { method: 'GET', headers, proxy });
            if (reqId !== subtitleSelectSeqRef.current) return;
            if (!res.ok) continue;
            if (isRejectedSubtitleContentType(res.headers?.get?.('content-type'))) continue;
            const vttText = await res.text();
            if (reqId !== subtitleSelectSeqRef.current) return;
            if (!isValidWebVttContent(vttText)) continue;
            const blobUrl = URL.createObjectURL(
              new Blob([vttText], { type: 'text/vtt;charset=utf-8' })
            );
            if (reqId !== subtitleSelectSeqRef.current || engineRef.current !== engine) {
              URL.revokeObjectURL(blobUrl);
              return;
            }
            await engine.selectSubtitleTrack(blobUrl);
            return;
          } catch (err) {
            console.warn(
              '[Subtitle HTML5 Fetch Candidate Failed]',
              redactSubtitleUrlForLog(candidateUrl),
              err
            );
          }
        }

        if (reqId === subtitleSelectSeqRef.current) {
          revertSelectionIfCurrent();
          showMiniHud({
            icon: 'subtitle',
            label: '字幕加载失败',
            subLabel: `${track.title}（兼容模式仅支持文本字幕）`,
            progressWarn: true,
          });
        }
        return;
      }

      // libmpv 内封字幕：直接切换 sid
      if (!track.isExternal) {
        try {
          await engine.selectSubtitleTrack(String(track.mpvId));
        } catch (err) {
          console.warn('[Subtitle MPV Internal Select Failed]', track, err);
          if (reqId === subtitleSelectSeqRef.current) {
            revertSelectionIfCurrent();
            showMiniHud({
              icon: 'subtitle',
              label: '字幕切换失败',
              subLabel: track.title,
              progressWarn: true,
            });
          }
        }
        return;
      }

      // libmpv 外挂字幕：优先经由 httpClient 按服务器媒体库代理/UA/TLS 策略下载并落盘至临时文件，
      // 避免 mpv 在本地中转/预载或代理环境下直接 sub-add 远端 URL 静默失败。
      const candidateUrls =
        track.externalUrls && track.externalUrls.length > 0
          ? track.externalUrls
          : track.externalFilename
          ? [track.externalFilename]
          : [String(track.mpvId)];
      const cacheKey = `${activeItemId}|${activeMediaSourceId}|${track.id}`;
      const cachedLocalPath = externalSubTempPathCacheRef.current.get(cacheKey);
      if (cachedLocalPath) {
        try {
          await engine.selectSubtitleTrack(cachedLocalPath);
          return;
        } catch (err) {
          console.warn('[Subtitle MPV Cached Local Path Failed, re-fetching]', err);
          externalSubTempPathCacheRef.current.delete(cacheKey);
        }
      }

      if (isTauriEnvironment() && liveServer && candidateUrls.some((u) => /^https?:\/\//i.test(u))) {
        const headers = buildEmbyStreamHeaders(liveServer.userId, liveServer.accessToken, {
          userAgent: liveServer.userAgent,
          serverUrl: liveServer.url,
        });
        const proxy = getServerLibraryProxyConfig(liveServer);
        const fallbackExt = normalizeSubtitleFormatExtension(track.codec);

        for (const candidateUrl of candidateUrls) {
          if (!/^https?:\/\//i.test(candidateUrl)) continue;
          try {
            const res = await httpClient(candidateUrl, { method: 'GET', headers, proxy });
            if (reqId !== subtitleSelectSeqRef.current) return;
            if (!res.ok) continue;
            if (isRejectedSubtitleContentType(res.headers?.get?.('content-type'))) continue;
            const buf = await res.arrayBuffer();
            if (reqId !== subtitleSelectSeqRef.current) return;
            const bytes = new Uint8Array(buf);
            if (bytes.byteLength === 0 || looksLikeHtmlErrorPayload(bytes)) continue;

            const ext = extractSubtitleExtFromUrl(candidateUrl, fallbackExt);
            const fileName = `sub_${activeItemId}_${activeMediaSourceId}_${track.originalIndex}.${ext}`;
            const localPath = await systemCommands.saveTempSubtitle(bytes, fileName);
            if (reqId !== subtitleSelectSeqRef.current || engineRef.current !== engine) return;

            await engine.selectSubtitleTrack(localPath);
            externalSubTempPathCacheRef.current.set(cacheKey, localPath);
            return;
          } catch (err) {
            console.warn(
              '[Subtitle External Fetch Candidate Failed]',
              redactSubtitleUrlForLog(candidateUrl),
              err
            );
          }
        }
      }

      // 兜底：若为本机拖入路径或前端下载异常，回退交由 mpv 直接 sub-add
      for (const fallbackTarget of candidateUrls) {
        if (reqId !== subtitleSelectSeqRef.current || engineRef.current !== engine) return;
        try {
          await engine.selectSubtitleTrack(fallbackTarget);
          return;
        } catch (err) {
          console.warn(
            '[Subtitle MPV Fallback sub-add Failed]',
            redactSubtitleUrlForLog(fallbackTarget),
            err
          );
        }
      }

      if (reqId === subtitleSelectSeqRef.current) {
        revertSelectionIfCurrent();
        showMiniHud({
          icon: 'subtitle',
          label: '外挂字幕加载失败',
          subLabel: track.title,
          progressWarn: true,
        });
      }
    },
    [itemId, selectSubtitleTrack, showMiniHud]
  );

  activateSubtitleTrackRef.current = activateSubtitleTrackOnEngine;

  const handleSelectSubtitleTrack = (trackId: string | null, silentHud = false) => {
    const prevState = usePlayerStore.getState();
    const prevSelectedId = prevState.selectedSubtitleId;
    const sessionKey = `${prevState.item?.Id || itemIdRef.current || ''}|${
      prevState.mediaSource?.Id || 'default'
    }`;
    const streamKey = `${currentStreamUrlRef.current || ''}|${reloadTokenRef.current}`;

    manualSubtitleSelectionRef.current = { id: trackId, at: Date.now(), streamKey };
    userSubtitleChoiceRef.current = { sessionKey, trackId };
    appliedPrefSubSessionRef.current = sessionKey;
    restoredSubStreamKeyRef.current = streamKey;

    const track = trackId
      ? prevState.subtitleTracks.find((t) => t.id === trackId) || null
      : null;

    const prevSecondaryTrack = prevState.selectedSecondarySubtitleId
      ? prevState.subtitleTracks.find((t) => t.id === prevState.selectedSecondarySubtitleId)
      : undefined;
    const secondaryCollidesWithNextPrimary =
      trackId !== null &&
      (prevState.selectedSecondarySubtitleId === trackId ||
        Boolean(
          track &&
            prevSecondaryTrack &&
            !track.isExternal &&
            !prevSecondaryTrack.isExternal &&
            track.mpvId !== undefined &&
            prevSecondaryTrack.mpvId !== undefined &&
            String(track.mpvId) === String(prevSecondaryTrack.mpvId)
        ));
    if (secondaryCollidesWithNextPrimary) {
      selectSecondarySubtitleTrack(null);
      void engineRef.current?.selectSecondarySubtitleTrack?.(null);
    }

    selectSubtitleTrack(trackId);

    if (!silentHud) {
      showMiniHud({
        icon: 'subtitle',
        label: track ? `字幕: ${track.title}` : trackId ? '正在切换字幕' : '字幕已关闭',
      });
    }

    if (!engineRef.current) return;
    if (!trackId) {
      void activateSubtitleTrackOnEngine(null, prevSelectedId);
      return;
    }
    if (track?.language) {
      updatePlayerPreferences({ preferredSubLang: track.language });
    }
    if (track) {
      void activateSubtitleTrackOnEngine(track, prevSelectedId);
    } else {
      const reqId = ++subtitleSelectSeqRef.current;
      void engineRef.current.selectSubtitleTrack(trackId).catch(() => {
        if (reqId === subtitleSelectSeqRef.current) {
          manualSubtitleSelectionRef.current = null;
          if (userSubtitleChoiceRef.current?.sessionKey === sessionKey) {
            userSubtitleChoiceRef.current = { sessionKey, trackId: prevSelectedId };
          }
          selectSubtitleTrack(prevSelectedId);
        }
      });
    }
  };

  const handleSelectSecondarySubtitleTrack = (trackId: string | null) => {
    const latestState = usePlayerStore.getState();
    const prevSecondaryId = latestState.selectedSecondarySubtitleId;
    const streamKey = `${currentStreamUrlRef.current || ''}|${reloadTokenRef.current}`;

    if (!trackId) {
      restoredSecondarySubStreamKeyRef.current = streamKey;
      selectSecondarySubtitleTrack(null);
      if (!engineRef.current?.selectSecondarySubtitleTrack) return;
      void engineRef.current.selectSecondarySubtitleTrack(null).catch((err) => {
        console.warn('[Subtitle] 关闭双语次字幕失败:', err);
        if (usePlayerStore.getState().selectedSecondarySubtitleId === null) {
          selectSecondarySubtitleTrack(prevSecondaryId);
        }
      });
      return;
    }

    const latestSubs = latestState.subtitleTracks;
    const track = latestSubs.find((t) => t.id === trackId);
    const primaryTrack = latestState.selectedSubtitleId
      ? latestSubs.find((t) => t.id === latestState.selectedSubtitleId)
      : undefined;
    const collidesWithPrimary =
      trackId === latestState.selectedSubtitleId ||
      Boolean(
        track &&
          primaryTrack &&
          !track.isExternal &&
          !primaryTrack.isExternal &&
          track.mpvId !== undefined &&
          primaryTrack.mpvId !== undefined &&
          String(track.mpvId) === String(primaryTrack.mpvId)
      );
    if (collidesWithPrimary) {
      showMiniHud({
        icon: 'subtitle',
        label: '主/次字幕不能选择同一轨道',
      });
      return;
    }

    restoredSecondarySubStreamKeyRef.current = streamKey;
    selectSecondarySubtitleTrack(trackId);
    if (!engineRef.current?.selectSecondarySubtitleTrack) return;
    const engineTrackId = track?.mpvId !== undefined ? String(track.mpvId) : trackId;
    void engineRef.current.selectSecondarySubtitleTrack(engineTrackId).catch((err) => {
      console.warn('[Subtitle] 切换双语次字幕失败:', err);
      if (usePlayerStore.getState().selectedSecondarySubtitleId === trackId) {
        selectSecondarySubtitleTrack(prevSecondaryId);
      }
      showMiniHud({
        icon: 'subtitle',
        label: '次字幕切换失败',
        subLabel: track?.title,
        progressWarn: true,
      });
    });
  };

  const handleTogglePin = async () => {
    if (!isTauriEnvironment()) return;
    try {
      const win = getCurrentWindow();
      const next = !isPinned;
      await win.setAlwaysOnTop(next);
      setIsPinned(next);
      showMiniHud({
        icon: 'pin',
        label: next ? '窗口已置顶' : '已取消窗口置顶',
      });
    } catch (e) {
      console.warn(e);
    }
  };

  const handleTakeScreenshot = async () => {
    if (engineType !== 'mpv' || !engineRef.current?.takeScreenshot) {
      showMiniHud({
        icon: 'screenshot',
        label: '当前播放模式不支持截图',
        progressWarn: true,
      });
      return;
    }
    try {
      const dir = isTauriEnvironment() ? await systemCommands.getScreenshotDir() : '';
      await engineRef.current.takeScreenshot(dir, 'subtitles');
      showMiniHud(
        {
          icon: 'screenshot',
          label: '截图已保存',
          subLabel: dir || undefined,
          actionLabel: dir ? '打开目录' : undefined,
          onAction: dir ? () => systemCommands.showInFileManager(dir).catch(() => {}) : undefined,
        },
        3500
      );
    } catch (e: any) {
      showMiniHud({
        icon: 'screenshot',
        label: '截图失败',
        subLabel: e?.message,
        progressWarn: true,
      });
    }
  };

  const handleSetAbLoop = async (point: 'a' | 'b' | 'clear') => {
    const live = lastValidTimeRef.current || usePlaybackTimeStore.getState().currentTime;
    if (point === 'a') {
      setAbLoopA(live);
      await engineRef.current?.setAbLoop?.('a', live);
      showMiniHud({ icon: 'loop', label: `已设 A 点: ${formatTime(live)}` });
    } else if (point === 'b') {
      setAbLoopB(live);
      await engineRef.current?.setAbLoop?.('b', live);
      showMiniHud({ icon: 'loop', label: `A-B 片段循环开始 (${formatTime(abLoopA || 0)} → ${formatTime(live)})` });
    } else {
      setAbLoopA(null);
      setAbLoopB(null);
      await engineRef.current?.setAbLoop?.('clear');
      showMiniHud({ icon: 'loop', label: '已清除 A-B 循环' });
    }
  };

  // 主窗口快捷键与 macOS 全屏浮层命令共用的操作实现
  const handleStepRate = useCallback(
    (direction: 'up' | 'down' | 'reset') => {
      if (direction === 'reset') {
        handleRateChange(1.0, true);
        return;
      }
      if (direction === 'down') {
        const idx = RATE_STEPS.findIndex((r) => r >= playbackRate);
        const next = RATE_STEPS[Math.max(0, (idx === -1 ? RATE_STEPS.length : idx) - 1)];
        handleRateChange(next, true);
        return;
      }
      const idx = RATE_STEPS.findIndex((r) => r > playbackRate);
      const next = idx === -1 ? RATE_STEPS[RATE_STEPS.length - 1] : RATE_STEPS[idx];
      handleRateChange(next, true);
    },
    [playbackRate, handleRateChange]
  );

  const handleFrameStep = useCallback(
    (direction: 'forward' | 'backward') => {
      if (isLoadingVideo || engineType !== 'mpv') return;
      markUserSeekActivity();
      resetDeltaSeekSession();
      engineRef.current?.frameStep?.(direction);
      showMiniHud({
        icon: direction === 'forward' ? 'seek-forward' : 'seek-backward',
        label: direction === 'forward' ? '下一帧' : '上一帧',
      });
    },
    [isLoadingVideo, engineType, markUserSeekActivity, resetDeltaSeekSession, showMiniHud]
  );

  const handleToggleDanmakuWithHud = useCallback(() => {
    const nextVis = !danmakuSettings.visible;
    updateDanmakuSettings({ visible: nextVis });
    showMiniHud({
      icon: 'danmaku',
      label: nextVis ? '弹幕已开启' : '弹幕已关闭',
    });
  }, [danmakuSettings.visible, updateDanmakuSettings, showMiniHud]);

  const handleAdjustDanmakuOffset = useCallback(
    (delta: number) => {
      if (!itemId) return;
      const next = Math.round((savedOffset + delta) * 10) / 10;
      bridge.offset = next;
      setItemOffset(itemId, next);
      showMiniHud({
        icon: 'danmaku',
        label: `弹幕偏移 ${next >= 0 ? `+${next.toFixed(1)}` : next.toFixed(1)}s`,
      });
    },
    [itemId, savedOffset, bridge, setItemOffset, showMiniHud]
  );

  const handleAdjustSubDelay = useCallback(
    (delta: number) => {
      if (engineType !== 'mpv') return;
      const next = Math.round((playerPreferences.subDelay + delta) * 10) / 10;
      updatePlayerPreferences({ subDelay: next });
      showMiniHud({
        icon: 'subtitle',
        label: `字幕延迟 ${next >= 0 ? `+${next.toFixed(1)}` : next.toFixed(1)}s`,
      });
    },
    [engineType, playerPreferences.subDelay, updatePlayerPreferences, showMiniHud]
  );

  const handleCycleSubtitle = useCallback(() => {
    if (subtitleTracks.length === 0) return;
    const idx = selectedSubtitleId
      ? subtitleTracks.findIndex((t) => t.id === selectedSubtitleId)
      : -1;
    const nextTrack = idx + 1 < subtitleTracks.length ? subtitleTracks[idx + 1] : null;
    handleSelectSubtitleTrack(nextTrack ? nextTrack.id : null, true);
    showMiniHud({
      icon: 'subtitle',
      label: nextTrack ? `字幕: ${nextTrack.title}` : '字幕已关闭',
    });
  }, [subtitleTracks, selectedSubtitleId, showMiniHud]);

  const handleCycleAudio = useCallback(() => {
    if (audioTracks.length <= 1) return;
    const idx = selectedAudioId ? audioTracks.findIndex((t) => t.id === selectedAudioId) : 0;
    const nextTrack = audioTracks[(idx + 1) % audioTracks.length];
    handleSelectAudioTrack(nextTrack.id);
    showMiniHud({
      icon: 'volume',
      label: `音轨: ${nextTrack.title}`,
    });
  }, [audioTracks, selectedAudioId, showMiniHud]);

  // 原地热切流代理路由并保留精确当前进度
  const handleHotReloadStreamWithProxy = useCallback(
    (nextOverride: StreamProxyOverride) => {
      setProxyOverride(nextOverride);
      proxyOverrideRef.current = nextOverride;
      if (!currentStreamUrl || !engineRef.current) return;

      diagReqIdRef.current += 1;
      relayFallbackAttemptedRef.current = false;
      altCandidateFallbackAttemptedRef.current = false;
      sliceAttemptedRef.current = false;
      stopActiveRelay();
      setDiagnosticReport(null);
      setDiagnosticCopied(false);
      setStallNotice(null);
      setStallReport(null);

      const liveSec =
        lastValidTimeRef.current ||
        engineRef.current.currentTime ||
        usePlaybackTimeStore.getState().currentTime;
      preserveInitialTimeOnceRef.current = true;
      initialTimeRef.current = liveSec;
      hasInitialSeekedRef.current = liveSec <= 0;
      beginLoadState();
      syncBridgePlaybackState();
      if (upstreamStreamUrlRef.current && upstreamStreamUrlRef.current !== currentStreamUrl) {
        releaseActivePreload();
        setCurrentStreamUrl(upstreamStreamUrlRef.current);
      } else {
        setReloadToken((t) => t + 1);
      }
      showMiniHud({
        icon: 'info',
        label:
          nextOverride === 'direct'
            ? '正在切换直连模式重连...'
            : nextOverride === 'proxy'
            ? '正在切换代理通道重连...'
            : '正按默认网络配置重连...',
      });
    },
    [
      currentStreamUrl,
      releaseActivePreload,
      beginLoadState,
      showMiniHud,
      stopActiveRelay,
      syncBridgePlaybackState,
    ]
  );

  // 智能弹幕时长偏差一键对齐（支持仅本集或整剧同步）
  const handleApplyRecommendedDanmakuOffset = useCallback(
    (offset: number, applyToSeries = false) => {
      if (!item) return;
      const quantized = Math.round(offset * 2) / 2;
      bridge.offset = quantized;
      setItemOffset(item.Id, quantized);
      if (applyToSeries && item.SeriesId) {
        usePlayerStore.getState().setSeriesOffset(item.SeriesId, quantized);
      }
      setDurationAlert(null);
      const sign = quantized > 0 ? '+' : '';
      showMiniHud({
        icon: 'danmaku',
        label: applyToSeries ? '已对齐整剧弹幕' : '已对齐弹幕时间轴',
        subLabel: `${sign}${quantized}s`,
      });
    },
    [item, bridge, setItemOffset, setDurationAlert, showMiniHud]
  );

  // 播放中缓冲卡顿监测：若当前服配有多条备用线路，在连续卡顿或单次长缓冲时提供无感测速择优热切
  const [stallSwitchHint, setStallSwitchHint] = useState<{
    visible: boolean;
    reason: string;
    switching?: boolean;
  } | null>(null);
  const stallHintDismissedKeyRef = useRef<string | null>(null);
  const bufferStallTimesRef = useRef<number[]>([]);
  const stallSwitchInProgressRef = useRef(false);

  useEffect(() => {
    bufferStallTimesRef.current = [];
    wasBufferingForStallCheckRef.current = false;
    lastSeekIssuedAtRef.current = 0;
    lastSeekCompletedAtRef.current = 0;
    wasEngineSeekingRef.current = false;
    clearLongStallTimer();
    setStallSwitchHint(null);
  }, [
    item?.Id,
    currentServer?.id,
    currentServer?.activeLineId,
    currentStreamUrl,
    reloadToken,
    clearLongStallTimer,
  ]);

  useEffect(() => {
    if (!currentServer || !hasBackupLines(currentServer)) {
      wasBufferingForStallCheckRef.current = false;
      clearLongStallTimer();
      setStallSwitchHint(null);
      return;
    }
    const dismissKey = `${item?.Id || ''}::${currentServer.id}::${
      currentServer.activeLineId || 'primary'
    }`;
    if (stallHintDismissedKeyRef.current === dismissKey) {
      clearLongStallTimer();
      return;
    }
    const isActiveMidPlaybackBuffering = Boolean(
      isBuffering && hasFirstFrame && !paused && !isLoadingVideo && !videoError
    );
    if (!isActiveMidPlaybackBuffering) {
      wasBufferingForStallCheckRef.current = false;
      clearLongStallTimer();
      return;
    }

    const risingEdge = !wasBufferingForStallCheckRef.current;
    wasBufferingForStallCheckRef.current = true;
    if (!risingEdge) {
      return;
    }

    const evaluation = evaluateBufferStallEpisode({
      now: Date.now(),
      isBuffering: true,
      hasFirstFrame,
      paused,
      isLoadingVideo,
      hasError: Boolean(videoError),
      isSeeking: Boolean(telemetryRef.current.isSeeking),
      hasQueuedDeltaSeek: deltaSeekSessionRef.current.queuedTarget !== null,
      hasPendingSeek: pendingSeekRef.current !== null,
      fastForwardActive: fastForwardActiveRef.current,
      lastSeekIssuedAt: lastSeekIssuedAtRef.current,
      lastSeekCompletedAt: lastSeekCompletedAtRef.current,
      lastFastForwardEndedAt: lastFastForwardEndedAtRef.current,
      prevStallTimestamps: bufferStallTimesRef.current,
    });
    bufferStallTimesRef.current = evaluation.nextStallTimestamps;

    if (evaluation.ignoreForLineSwitch) {
      clearLongStallTimer();
      return;
    }

    if (evaluation.shouldPromptImmediateCongestion) {
      clearLongStallTimer();
      setStallSwitchHint({
        visible: true,
        reason: '当前线路连续缓冲拥堵，可测速择优热切备用线路（保留播放进度）',
      });
      return;
    }

    if (evaluation.shouldScheduleLongStallTimer) {
      clearLongStallTimer();
      longStallTimerRef.current = window.setTimeout(() => {
        longStallTimerRef.current = null;
        if (
          isBufferingRef.current &&
          !pausedRef.current &&
          hasFirstFrameRef.current &&
          !isLoadingVideoRef.current &&
          !videoErrorRef.current &&
          !isSeekOrFastForwardBuffering({
            now: Date.now(),
            isBuffering: isBufferingRef.current,
            hasFirstFrame: hasFirstFrameRef.current,
            paused: pausedRef.current,
            isLoadingVideo: isLoadingVideoRef.current,
            hasError: Boolean(videoErrorRef.current),
            isSeeking: Boolean(telemetryRef.current.isSeeking),
            hasQueuedDeltaSeek: deltaSeekSessionRef.current.queuedTarget !== null,
            hasPendingSeek: pendingSeekRef.current !== null,
            fastForwardActive: fastForwardActiveRef.current,
            lastSeekIssuedAt: lastSeekIssuedAtRef.current,
            lastSeekCompletedAt: lastSeekCompletedAtRef.current,
            lastFastForwardEndedAt: lastFastForwardEndedAtRef.current,
          })
        ) {
          setStallSwitchHint({
            visible: true,
            reason: '当前线路缓冲缓慢，可测速择优热切备用线路（保留播放进度）',
          });
        }
      }, 6500);
    }
  }, [
    isBuffering,
    hasFirstFrame,
    paused,
    isLoadingVideo,
    videoError,
    item?.Id,
    currentServer?.id,
    currentServer?.activeLineId,
    clearLongStallTimer,
  ]);

  const handleDismissStallHint = useCallback(() => {
    if (currentServer) {
      stallHintDismissedKeyRef.current = `${item?.Id || ''}::${currentServer.id}::${
        currentServer.activeLineId || 'primary'
      }`;
    }
    setStallSwitchHint(null);
  }, [item?.Id, currentServer]);

  const handleSwitchBestBackupLine = useCallback(async () => {
    if (stallSwitchInProgressRef.current) return;
    const authState = useAuthStore.getState();
    const server = authState.getCurrentServer();
    if (!server || !item || !mediaSource) return;

    const allLines = getServerAllLines(server);
    const activeId = server.activeLineId || allLines[0]?.id;
    const candidates = allLines.filter((l) => l.id !== activeId && l.url);
    if (candidates.length === 0) {
      setStallSwitchHint(null);
      return;
    }

    stallSwitchInProgressRef.current = true;
    const expectedItemId = item.Id;
    setStallSwitchHint((prev) => ({
      visible: true,
      reason: prev?.reason || '正在探测备用线路连通性与延迟...',
      switching: true,
    }));

    try {
      const probeResults = await Promise.all(
        candidates.map(async (line) => {
          const started = performance.now();
          try {
            const lineProxy = resolveLineProxyPolicy(
              line.proxyMode,
              server,
              authState.globalProxyConfig,
              'library'
            );
            await Promise.race([
              testServerConnection(line.url, {
                proxy: lineProxy.proxyConfig,
                userAgent: server.userAgent,
              }),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error('timeout')), 4000)
              ),
            ]);
            return { line, ok: true, latencyMs: Math.round(performance.now() - started) };
          } catch {
            return { line, ok: false, latencyMs: Number.POSITIVE_INFINITY };
          }
        })
      );

      if (!isMountedRef.current || usePlayerStore.getState().item?.Id !== expectedItemId) {
        return;
      }
      {
        const liveSrv = useAuthStore.getState().getCurrentServer();
        const liveActive = liveSrv?.activeLineId || (liveSrv ? getServerAllLines(liveSrv)[0]?.id : undefined);
        if (!liveSrv || liveSrv.id !== server.id || liveActive !== activeId) {
          return;
        }
      }

      const healthy = probeResults
        .filter((r) => r.ok)
        .sort((a, b) => a.latencyMs - b.latencyMs);
      const best = healthy[0];

      if (!best) {
        setStallSwitchHint({
          visible: true,
          reason: '所有备用线路均暂不可达，已保持当前线路播放',
          switching: false,
        });
        showMiniHud({
          icon: 'info',
          label: '备用线路暂不可用',
          subLabel: '已保留当前播放线路',
        });
        return;
      }

      authState.switchServerLine(server.id, best.line.id);
      useMediaStore.getState().clearMediaCache();
      clearAllPageCaches();

      const liveSec =
        lastValidTimeRef.current ||
        engineRef.current?.currentTime ||
        usePlaybackTimeStore.getState().currentTime ||
        0;

      const knownLineUrls = getServerAllLines(server).map((l) => l.url);
      const rebasedMediaSource = rebaseMediaSourceForServerUrl(
        mediaSource,
        best.line.url,
        knownLineUrls
      );
      const nextUrl = buildStreamUrlForEngine(
        best.line.url,
        item.Id,
        rebasedMediaSource,
        playSessionId || '',
        server.accessToken,
        engineType,
        knownLineUrls
      );

      diagReqIdRef.current += 1;
      relayFallbackAttemptedRef.current = false;
      altCandidateFallbackAttemptedRef.current = false;
      sliceAttemptedRef.current = false;
      stopActiveRelay();
      releaseActivePreload();
      setDiagnosticReport(null);
      setStallNotice(null);
      setStallReport(null);
      bufferStallTimesRef.current = [];
      setStallSwitchHint(null);

      preserveInitialTimeOnceRef.current = true;
      initialTimeRef.current = liveSec;
      hasInitialSeekedRef.current = liveSec <= 0;
      upstreamStreamUrlRef.current = nextUrl;
      usePlayerStore.setState((state) => ({
        mediaSource: rebasedMediaSource,
        streamUrl: nextUrl,
        availableMediaSources: state.availableMediaSources.map((s) =>
          s.Id === rebasedMediaSource.Id ? rebasedMediaSource : s
        ),
      }));
      beginLoadState();
      syncBridgePlaybackState();
      setCurrentStreamUrl(nextUrl);
      setReloadToken((t) => t + 1);

      showMiniHud({
        icon: 'info',
        label: `已热切至「${best.line.name}」`,
        subLabel: `延迟 ${best.latencyMs}ms · 保留 ${formatTime(liveSec)}`,
      });
    } finally {
      stallSwitchInProgressRef.current = false;
    }
  }, [
    item,
    mediaSource,
    playSessionId,
    engineType,
    beginLoadState,
    stopActiveRelay,
    releaseActivePreload,
    syncBridgePlaybackState,
    showMiniHud,
  ]);

  const handleToggleFullscreen = async () => {
    if (isTauriEnvironment()) {
      try {
        const win = getCurrentWindow();
        const cur = await windowCommands.isWindowFullscreen();
        const next = await windowCommands.setWindowFullscreen(!cur);
        if (next && !cur) {
          enteredFullscreenInPlayerRef.current = true;
        } else if (!next) {
          enteredFullscreenInPlayerRef.current = false;
        }
        lastKnownFullscreenRef.current = next;
        setIsFullscreen(next);
        if (!next) {
          const max = await win.isMaximized();
          setIsMaximized(max);
        }
        resetHideTimerRef.current();
      } catch (e) {
        console.warn(e);
      }
    } else {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen();
        setIsFullscreen(true);
      } else {
        document.exitFullscreen();
        setIsFullscreen(false);
      }
    }
  };

  const handleToggleWindowMode = async () => {
    if (isTauriEnvironment()) {
      try {
        const win = getCurrentWindow();
        const full = await windowCommands.isWindowFullscreen();
        if (full) {
          await windowCommands.setWindowFullscreen(false);
          enteredFullscreenInPlayerRef.current = false;
          lastKnownFullscreenRef.current = false;
          setIsFullscreen(false);
          const max = await win.isMaximized();
          setIsMaximized(max);
        } else {
          const curMax = await win.isMaximized();
          if (curMax) {
            await win.unmaximize();
            setIsMaximized(false);
          } else {
            await win.maximize();
            setIsMaximized(true);
          }
        }
        resetHideTimerRef.current();
      } catch (e) {
        console.warn(e);
      }
    } else if (document.fullscreenElement) {
      document.exitFullscreen();
      setIsFullscreen(false);
    }
  };

  const handleBack = () => {
    const returningItem = item;
    resetPlayer();
    if (returningItem) {
      navigate(`/detail/${returningItem.Id}`, {
        replace: true,
        state: { previewItem: returningItem },
      });
    } else if (window.history.length > 1) {
      navigate(-1);
    } else {
      navigate('/', { replace: true });
    }
  };

  const handleHome = () => {
    resetPlayer();
    navigate('/', { replace: true });
  };

  const {
    resetHideTimer,
    setOsdHovered,
    handleVideoClick,
    handleVideoDoubleClick,
    handleVideoWheel,
    handleContextMenu,
  } = usePlayerKeyboardAndGestures<ActivePanelType>({
    activePanel,
    setActivePanel,
    isAnyPanelOpen,
    isProxyModalOpen,
    setIsProxyModalOpen,
    isDanmuServerModalOpen,
    setIsDanmuServerModalOpen,
    isServerUaModalOpen,
    setIsServerUaModalOpen,
    pendingUaSwitch,
    setPendingUaSwitch,
    contextMenu,
    setContextMenu,
    setIsOsdVisible,
    setFastForwardRate,
    paused,
    volume,
    playbackRate,
    longPressSpeed: playerPreferences.longPressSpeed,
    isLoadingVideo,
    videoError,
    engineType,
    isFullscreen,
    isPinned,
    nextEpisode,
    prevEpisode,
    handleTogglePlay,
    handleSeekDelta,
    handleVolumeChange,
    handleRateChange,
    handleStepRate,
    handleFrameStep,
    handleToggleDanmakuWithHud,
    handleAdjustDanmakuOffset,
    handleAdjustSubDelay,
    handleCycleSubtitle,
    handleCycleAudio,
    handleSkipIntro,
    handleTogglePin,
    handleTakeScreenshot,
    handleToggleFullscreen,
    handleBack,
    switchToEpisode,
  });
  resetHideTimerRef.current = resetHideTimer;
  setOsdHoveredRef.current = setOsdHovered;

  // 顶部标题旁画质微标（如 4K · HDR）
  const vStream = mediaSource?.MediaStreams?.find((s) => s.Type === 'Video');
  const specParts: string[] = [];
  if (vStream?.Width && vStream.Width >= 3800) specParts.push('4K');
  else if (vStream?.Width && vStream.Width >= 1900) specParts.push('1080p');
  if (vStream?.VideoRange && vStream.VideoRange !== 'SDR') specParts.push(vStream.VideoRange);
  const videoSpecLabel = specParts.join(' · ') || undefined;

  const rawOsdVisibleForSub = isOsdVisible || isLoadingVideo || !!videoError;

  useEffect(() => {
    if (subAvoidSettleTimerRef.current !== null) {
      window.clearTimeout(subAvoidSettleTimerRef.current);
      subAvoidSettleTimerRef.current = null;
    }
    if (rawOsdVisibleForSub) {
      setDebouncedOsdVisibleForSub(true);
    } else {
      subAvoidSettleTimerRef.current = window.setTimeout(() => {
        subAvoidSettleTimerRef.current = null;
        setDebouncedOsdVisibleForSub(false);
      }, 200);
    }
  }, [rawOsdVisibleForSub]);

  useEffect(() => {
    return () => {
      if (subAvoidSettleTimerRef.current !== null) {
        window.clearTimeout(subAvoidSettleTimerRef.current);
        subAvoidSettleTimerRef.current = null;
      }
    };
  }, []);

  const effectiveSubPos = useMemo(
    () =>
      computeEffectiveSubPos({
        baseSubPos: playerPreferences.subPos,
        avoidOsd: playerPreferences.subAvoidOsd,
        osdVisible: debouncedOsdVisibleForSub,
        safeMaxSubPos: osdSafeMaxSubPos,
        previewingBasePos: isSubPosPreviewing,
      }),
    [
      playerPreferences.subPos,
      playerPreferences.subAvoidOsd,
      debouncedOsdVisibleForSub,
      osdSafeMaxSubPos,
      isSubPosPreviewing,
    ]
  );
  effectiveSubPosRef.current = effectiveSubPos;

  useEffect(() => {
    engineRef.current?.setSubtitleStyle?.({
      delay: playerPreferences.subDelay,
      scale: playerPreferences.subScale,
      pos: effectiveSubPos,
      opacity: playerPreferences.subOpacity,
      color: playerPreferences.subColor,
      borderSize: playerPreferences.subBorderSize,
      backOpacity: playerPreferences.subBackOpacity,
      bold: playerPreferences.subBold,
      overrideAssStyle: playerPreferences.subOverrideAssStyle,
    });
  }, [
    playerPreferences.subDelay,
    playerPreferences.subScale,
    effectiveSubPos,
    playerPreferences.subOpacity,
    playerPreferences.subColor,
    playerPreferences.subBorderSize,
    playerPreferences.subBackOpacity,
    playerPreferences.subBold,
    playerPreferences.subOverrideAssStyle,
  ]);

  const osdActionBridgeRef = useRef({
    handleBack,
    handleHome,
    handleTogglePlay,
    handleSeek,
    handleSeekDelta,
    updatePlayerPreferences,
    showRemainingTime: playerPreferences.showRemainingTime,
    nextEpisode,
    switchToEpisode,
    handleVolumeChange,
    handleRateChange,
    handleSelectAudioTrack,
    handleSelectSubtitleTrack,
    handleTogglePin,
    handleToggleWindowMode,
    handleToggleFullscreen,
    handleMarkIntroEnd,
    handleMarkOutroStart,
    handleClearSkipSegment,
  });
  osdActionBridgeRef.current = {
    handleBack,
    handleHome,
    handleTogglePlay,
    handleSeek,
    handleSeekDelta,
    updatePlayerPreferences,
    showRemainingTime: playerPreferences.showRemainingTime,
    nextEpisode,
    switchToEpisode,
    handleVolumeChange,
    handleRateChange,
    handleSelectAudioTrack,
    handleSelectSubtitleTrack,
    handleTogglePin,
    handleToggleWindowMode,
    handleToggleFullscreen,
    handleMarkIntroEnd,
    handleMarkOutroStart,
    handleClearSkipSegment,
  };

  const stableOsdCallbacks = useMemo(
    () => ({
      onBack: () => osdActionBridgeRef.current.handleBack(),
      onHome: () => osdActionBridgeRef.current.handleHome(),
      onTogglePlay: () => osdActionBridgeRef.current.handleTogglePlay(false),
      onSeek: (sec: number) => osdActionBridgeRef.current.handleSeek(sec),
      onSeekDelta: (delta: number) => osdActionBridgeRef.current.handleSeekDelta(delta),
      onSeekStepChange: (seconds: number) =>
        osdActionBridgeRef.current.updatePlayerPreferences({ seekStepSeconds: seconds }),
      onToggleRemainingTime: () =>
        osdActionBridgeRef.current.updatePlayerPreferences({
          showRemainingTime: !osdActionBridgeRef.current.showRemainingTime,
        }),
      onNextEpisode: () => {
        const ep = osdActionBridgeRef.current.nextEpisode;
        if (ep) void osdActionBridgeRef.current.switchToEpisode(ep);
      },
      onVolumeChange: (v: number) => osdActionBridgeRef.current.handleVolumeChange(v, false),
      onRateChange: (r: number) => osdActionBridgeRef.current.handleRateChange(r, false),
      onToggleDanmakuDrawer: () =>
        setActivePanel((p) => (p === 'danmaku' ? 'none' : 'danmaku')),
      onToggleVideoProPanel: () =>
        setActivePanel((p) => (p === 'videoPro' ? 'none' : 'videoPro')),
      onToggleEpisodeDrawer: () =>
        setActivePanel((p) => (p === 'episodes' ? 'none' : 'episodes')),
      onToggleNetworkPopover: () =>
        setActivePanel((p) => (p === 'network' ? 'none' : 'network')),
      onTogglePlaybackInfo: () => setActivePanel((p) => (p === 'info' ? 'none' : 'info')),
      onSelectAudioTrack: (id: string | null) =>
        osdActionBridgeRef.current.handleSelectAudioTrack(id),
      onSelectSubtitleTrack: (id: string | null) =>
        osdActionBridgeRef.current.handleSelectSubtitleTrack(id),
      onTogglePin: () => void osdActionBridgeRef.current.handleTogglePin(),
      onMinimizeWindow: () => {
        if (!isTauriEnvironment()) return;
        try {
          void getCurrentWindow().minimize().catch(() => {});
        } catch {}
      },
      onCloseWindow: () => {
        if (!isTauriEnvironment()) return;
        try {
          void getCurrentWindow().close().catch(() => {});
        } catch {}
      },
      onToggleWindowMode: () => void osdActionBridgeRef.current.handleToggleWindowMode(),
      onToggleFullscreen: () => void osdActionBridgeRef.current.handleToggleFullscreen(),
      onMarkIntroEnd: () => osdActionBridgeRef.current.handleMarkIntroEnd(),
      onMarkOutroStart: () => osdActionBridgeRef.current.handleMarkOutroStart(),
      onClearSkipSegment: (field: 'introEnd' | 'outroStart') =>
        osdActionBridgeRef.current.handleClearSkipSegment(field),
      onOsdHoverChange: (hovered: boolean) => setOsdHoveredRef.current(hovered),
    }),
    []
  );

  if (!item) {
    return (
      <div className="nocta-player-scope w-full h-full min-h-screen bg-[#F5F5F7] dark:bg-[#0A0A0C] flex flex-col items-center justify-center space-y-4 text-[#48484A] dark:text-white/75">
        <div className="w-8 h-8 border-2 border-[#1D1D1F] dark:border-white border-t-transparent rounded-full animate-spin" />
        <p className="text-sm">正在加载媒体信息...</p>
        <button
          onClick={() => navigate('/')}
          className="px-4 py-2 bg-black/[0.06] hover:bg-black/[0.12] text-[#1D1D1F] dark:bg-white/10 dark:hover:bg-white/20 dark:text-white rounded-xl text-xs transition cursor-pointer"
        >
          返回首页
        </button>
      </div>
    );
  }

  const backdropUrl = currentServer
    ? resolveItemBackdropUrl(currentServer.url, item, {
        maxWidth: 1920,
        quality: 75,
        mode: 'hero',
        allowPrimaryFallback: true,
      })
    : '';

  const isCursorHidden =
    !isOsdVisible && !isAnyPanelOpen && !paused && !isLoadingVideo && !videoError;

  return (
    <div
      onWheel={handleVideoWheel}
      onContextMenu={handleContextMenu}
      className={`nocta-player-scope relative w-screen h-screen overflow-hidden select-none bg-transparent ${
        isCursorHidden ? 'nocta-cursor-hidden' : ''
      }`}
    >
      {/* 无打扰 Mini HUD & 长按倍速顶部胶囊 */}
      <MiniActionHud hud={miniHud} fastForwardRate={fastForwardRate} />

      {/* 播放中卡顿/缓冲时仅显示当前加载网速，不遮挡画面 */}
      <BufferingIndicator
        visible={isBuffering && !isLoadingVideo && !videoError}
        networkSpeed={networkSpeed}
        isSeeking={Boolean(telemetry.isSeeking)}
      />

      {/* 底层：原生视频表面穿透层与交互层 */}
      <div
        ref={containerRef}
        className={`absolute inset-0 z-0 overflow-hidden bg-transparent ${
          isCursorHidden ? 'cursor-none' : 'cursor-pointer'
        }`}
        onClick={handleVideoClick}
        onDoubleClick={handleVideoDoubleClick}
      />

      <PlayerLoadingOverlay
        item={item}
        backdropUrl={backdropUrl}
        isLoadingVideo={isLoadingVideo}
        videoError={videoError}
        isSeeking={Boolean(telemetry.isSeeking)}
        initialTimeSeconds={initialTimeRef.current}
        networkSpeed={networkSpeed}
        stallNotice={stallNotice}
        stallReport={stallReport}
        canQuickMkvSlice={activeSliceStartSecRef.current === null}
        onQuickMkvSlice={() => {
          sliceAttemptedRef.current = true;
          void startRelayPlayback(undefined, {
            sliceTargetSec: initialTimeRef.current,
            allowAfterFirstFrame: true,
            requireSlice: true,
          }).then((ok) => {
            if (!ok) {
              showMiniHud({
                icon: 'info',
                label: '定位失败，继续常规加载',
              });
            }
          });
        }}
        onPlayFromStart={handlePlayFromStart}
        onRetryDirect={handleRetryDirect}
        onRetryWithUrl={handleRetryWithUrl}
        onStartRelay={() => void startRelayPlayback()}
        onCopyDiagnostic={() => void handleCopyDiagnostic()}
        diagnosticCopied={diagnosticCopied}
        onBack={handleBack}
        engineType={engineType}
        currentServer={currentServer}
        currentUserAgent={currentUserAgent}
        proxyInfo={proxyInfo}
        proxySummaryLabel={proxySummaryLabel}
        usingRelayStream={usingRelayStream}
        showErrorDiagnostics={showErrorDiagnostics}
        onToggleErrorDiagnostics={() => setShowErrorDiagnostics((prev) => !prev)}
        diagnosingStream={diagnosingStream}
        diagnosticReport={diagnosticReport}
        onRunDiagnostic={(autoRelay) => void runStreamDiagnostic(autoRelay)}
        onOpenServerUaModal={() => setIsServerUaModalOpen(true)}
        onQuickSwitchUa={(nextUa) => void handleQuickSwitchUa(nextUa)}
        onSwitchToMpv={handleSwitchToMpv}
        onOpenProxyModal={() => setIsProxyModalOpen(true)}
        canRetryDirectStreamCandidate={canRetryDirectStreamCandidate}
        directStreamCandidate={directStreamCandidate}
      />

      {/* 中层：Danmaku Canvas 120Hz 零闪烁渲染层 */}
      <DanmakuLayer
        bridge={bridge}
        comments={formattedComments}
        visible={danmakuSettings.visible}
        speed={danmakuSettings.speed}
        opacity={danmakuSettings.opacity}
        area={danmakuSettings.area}
        maxLines={danmakuSettings.maxLines}
        bottomMargin={danmakuSettings.bottomMargin}
      />

      {/* 跳过片头胶囊 & 下一集自动连播倒计时浮窗 */}
      <UpNextOverlay
        showSkipIntro={showSkipIntro}
        onSkipIntro={handleSkipIntro}
        nextEpisode={nextEpisode}
        serverUrl={currentServer?.url}
        countdownSeconds={outroToast ? null : autoNextCountdown}
        onPlayNextNow={() => nextEpisode && switchToEpisode(nextEpisode)}
        onCancelAutoNext={() => {
          setCancelAutoNext(true);
          setAutoNextCountdown(null);
        }}
      />

      {/* 顶层：播放器 OSD 控制栏 */}
      <PlayerOsdWithLiveTime
        title={item.Name}
        subtitle={formatPlayerSubtitle(item)}
        visible={isOsdVisible || isLoadingVideo || !!videoError}
        disableCenterClick={isLoadingVideo || !!videoError}
        dimBottomBar={isSubPosPreviewing}
        onBottomBarMetricsChange={setOsdSafeMaxSubPos}
        paused={paused}
        duration={effectiveDuration}
        volume={volume}
        playbackRate={playbackRate}
        engineType={engineType}
        telemetry={telemetry}
        videoSpecLabel={videoSpecLabel}
        networkSpeed={networkSpeed}
        proxyInfo={proxyInfo}
        chapters={chapters}
        danmakuHeatmap={danmakuHeatmap}
        danmakuPeakPhrases={danmakuPeakPhrases}
        showHeatmap={danmakuSettings.showHeatmap}
        abLoopA={abLoopA}
        abLoopB={abLoopB}
        showRemainingTime={playerPreferences.showRemainingTime}
        onToggleRemainingTime={stableOsdCallbacks.onToggleRemainingTime}
        hasNextEpisode={!!nextEpisode}
        nextEpisodeLabel={formatEpisodeShortLabel(nextEpisode, item)}
        episodesLoading={episodesLoading}
        isSwitchingEpisode={isSwitchingEpisode}
        isEpisodeItem={item.Type === 'Episode'}
        onNextEpisode={stableOsdCallbacks.onNextEpisode}
        availableMediaSources={availableMediaSources}
        activeMediaSourceId={mediaSource?.Id}
        onSelectMediaSource={switchMediaSource}
        danmakuVisible={danmakuSettings.visible}
        danmakuCount={rawComments.length}
        danmakuOffset={savedOffset}
        matchedTitle={matchedTitle}
        skipSegments={currentSkipSegments}
        skipSettings={skipSettings}
        seekStepSeconds={playerPreferences.seekStepSeconds}
        audioTracks={audioTracks}
        subtitleTracks={subtitleTracks}
        selectedAudioId={selectedAudioId}
        selectedSubtitleId={selectedSubtitleId}
        selectedSecondarySubtitleId={selectedSecondarySubtitleId}
        isFullscreen={isFullscreen}
        isMaximized={isMaximized}
        isPinned={isPinned}
        isTauri={isTauriEnvironment()}
        isDanmakuDrawerOpen={activePanel === 'danmaku'}
        isVideoProPanelOpen={activePanel === 'videoPro'}
        isEpisodeDrawerOpen={activePanel === 'episodes'}
        isNetworkPopoverOpen={activePanel === 'network'}
        isPlaybackInfoOpen={activePanel === 'info'}
        onBack={stableOsdCallbacks.onBack}
        onHome={stableOsdCallbacks.onHome}
        onTogglePlay={stableOsdCallbacks.onTogglePlay}
        onSeek={stableOsdCallbacks.onSeek}
        onSeekDelta={stableOsdCallbacks.onSeekDelta}
        onSeekStepChange={stableOsdCallbacks.onSeekStepChange}
        onVolumeChange={stableOsdCallbacks.onVolumeChange}
        onRateChange={stableOsdCallbacks.onRateChange}
        onToggleDanmaku={handleToggleDanmakuWithHud}
        onToggleDanmakuDrawer={stableOsdCallbacks.onToggleDanmakuDrawer}
        onToggleVideoProPanel={stableOsdCallbacks.onToggleVideoProPanel}
        onToggleEpisodeDrawer={
          episodes.length > 0 || availableMediaSources.length > 1
            ? stableOsdCallbacks.onToggleEpisodeDrawer
            : undefined
        }
        onToggleNetworkPopover={stableOsdCallbacks.onToggleNetworkPopover}
        onTogglePlaybackInfo={stableOsdCallbacks.onTogglePlaybackInfo}
        onSelectAudioTrack={stableOsdCallbacks.onSelectAudioTrack}
        onSelectSubtitleTrack={stableOsdCallbacks.onSelectSubtitleTrack}
        onTogglePin={stableOsdCallbacks.onTogglePin}
        onMinimizeWindow={stableOsdCallbacks.onMinimizeWindow}
        onCloseWindow={stableOsdCallbacks.onCloseWindow}
        onToggleWindowMode={stableOsdCallbacks.onToggleWindowMode}
        onToggleFullscreen={stableOsdCallbacks.onToggleFullscreen}
        onMarkIntroEnd={stableOsdCallbacks.onMarkIntroEnd}
        onMarkOutroStart={stableOsdCallbacks.onMarkOutroStart}
        onClearSkipSegment={stableOsdCallbacks.onClearSkipSegment}
        onUpdateSkipSettings={updateSkipSettings}
        onVideoClick={handleVideoClick}
        onVideoDoubleClick={handleVideoDoubleClick}
        onOsdHoverChange={stableOsdCallbacks.onOsdHoverChange}
      />

      <PlayerPanelsHost
        item={item}
        currentServer={currentServer}
        mediaSource={mediaSource}
        resolvedInfoStreamUrl={upstreamStreamUrlRef.current || currentStreamUrl || streamUrl}
        engineType={engineType}
        effectiveDuration={effectiveDuration}
        paused={paused}
        volume={volume}
        playbackRate={playbackRate}
        isFullscreen={isFullscreen}
        isPinned={isPinned}
        activePanel={activePanel}
        setActivePanel={setActivePanel}
        contextMenu={contextMenu}
        onCloseContextMenu={() => setContextMenu((prev) => ({ ...prev, visible: false }))}
        isProxyModalOpen={isProxyModalOpen}
        setIsProxyModalOpen={setIsProxyModalOpen}
        isDanmuServerModalOpen={isDanmuServerModalOpen}
        setIsDanmuServerModalOpen={setIsDanmuServerModalOpen}
        isServerUaModalOpen={isServerUaModalOpen}
        setIsServerUaModalOpen={setIsServerUaModalOpen}
        pendingUaSwitch={pendingUaSwitch}
        setPendingUaSwitch={setPendingUaSwitch}
        bridge={bridge}
        layoutKey={layoutKey}
        currentLayoutBottomAlign={currentLayout.bottomAlign}
        videoAspectRatio={videoAspectRatio}
        isWidescreen={isWidescreen}
        playerPreferences={playerPreferences}
        danmakuVisible={danmakuSettings.visible}
        skipSettings={skipSettings}
        telemetry={telemetry}
        proxyInfo={proxyInfo}
        proxyOverride={proxyOverride}
        proxySummaryLabel={proxySummaryLabel}
        currentRedirectHosts={currentRedirectHosts}
        currentUserAgent={currentUserAgent}
        networkSpeed={networkSpeed}
        speedHistory={speedHistory}
        audioTracks={audioTracks}
        subtitleTracks={subtitleTracks}
        selectedAudioId={selectedAudioId}
        selectedSubtitleId={selectedSubtitleId}
        selectedSecondarySubtitleId={selectedSecondarySubtitleId}
        abLoopA={abLoopA}
        abLoopB={abLoopB}
        nextPreloadStatus={nextPreloadStatus}
        effectiveMkvCues={effectiveMkvCues}
        effectiveMkvCuesStatus={effectiveMkvCuesStatus}
        effectiveMkvCuesCoverageSec={effectiveMkvCuesCoverageSec}
        matchedTitle={matchedTitle}
        rawComments={rawComments}
        sourceDuration={sourceDuration}
        danmuSources={danmuSources}
        suggestedOffset={suggestedOffset}
        disabledDanmuSources={disabledDanmuSources}
        onToggleDanmuSource={toggleDanmuSource}
        savedOffset={savedOffset}
        danmuToast={danmuToast}
        durationAlert={durationAlert}
        setDurationAlert={setDurationAlert}
        alignmentSuggestion={alignmentSuggestion}
        onApplyRecommendedDanmakuOffset={handleApplyRecommendedDanmakuOffset}
        stallSwitchHint={stallSwitchHint}
        onSwitchBestBackupLine={handleSwitchBestBackupLine}
        onDismissStallHint={handleDismissStallHint}
        outroToast={outroToast}
        outroRemainingMs={outroRemainingMs}
        skipNotice={skipNotice}
        ledgerResumePrompt={ledgerResumePrompt}
        onDismissLedgerResume={() => setLedgerResumePrompt(null)}
        onApplyLedgerResume={handleApplyLedgerResume}
        seasons={seasons}
        selectedSeasonId={selectedSeasonId}
        episodes={episodes}
        episodesLoading={episodesLoading || drawerEpisodesLoading}
        nextEpisode={nextEpisode}
        prevEpisode={prevEpisode}
        availableMediaSources={availableMediaSources}
        onTogglePlay={handleTogglePlay}
        onSeek={handleSeek}
        onVolumeChange={handleVolumeChange}
        onRateChange={handleRateChange}
        onSkipIntro={handleSkipIntro}
        onSkipOutro={handleSkipOutro}
        onCancelOutro={handleCancelOutro}
        onToggleDanmakuWithHud={handleToggleDanmakuWithHud}
        onToggleBottomAlign={() =>
          layoutKey && setVideoLayout(layoutKey, { bottomAlign: !currentLayout.bottomAlign })
        }
        onCycleAspect={(next) => updatePlayerPreferences({ videoAspect: next })}
        onTogglePin={handleTogglePin}
        onTakeScreenshot={handleTakeScreenshot}
        onSelectSubtitleTrack={handleSelectSubtitleTrack}
        onSelectSecondarySubtitleTrack={handleSelectSecondarySubtitleTrack}
        onSetAbLoop={handleSetAbLoop}
        onSubPosPreviewChange={setIsSubPosPreviewing}
        onSelectSeason={handleSelectSeasonInDrawer}
        onSelectEpisode={switchToEpisode}
        onSelectMediaSource={switchMediaSource}
        onUpdatePlayerPreferences={updatePlayerPreferences}
        onHotReloadStreamWithProxy={handleHotReloadStreamWithProxy}
        onCommentsLoaded={handleCommentsLoaded}
        onReAutoMatch={() => triggerDanmakuLoad(true)}
        onRenegotiateAndRetry={renegotiateAndRetryPlayback}
        onApplyUaSwitchAndRetry={applyUaSwitchAndRetry}
        showMiniHud={showMiniHud}
      />
    </div>
  );
};

export default PlayerPage;
