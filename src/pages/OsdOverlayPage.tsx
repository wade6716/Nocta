import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { osdOverlayCommands, systemCommands } from '../bridge/tauriCommands';
import { AlertCircle, Loader2, RefreshCw, X } from 'lucide-react';
import { isTauriEnvironment } from '../api/http';
import { shouldDanmakuRun } from '../player/playbackStateGuard';
import { formatTime, PlayerOsd } from '../components/player/PlayerOsd';
import { DanmakuLayer } from '../components/player/DanmakuLayer';
import { MpvDanmakuBridge } from '../components/player/MpvDanmakuBridge';
import { OutroSkipToast } from '../components/player/OutroSkipToast';
import { SkipNoticeToast } from '../components/player/SkipNoticeToast';
import { BufferingIndicator } from '../components/player/BufferingIndicator';
import { MiniActionHud, MiniHudState } from '../components/player/MiniActionHud';
import { PlayerContextMenu } from '../components/player/PlayerContextMenu';
import { ShortcutsModal } from '../components/player/ShortcutsModal';
import { EpisodeDrawer } from '../components/player/EpisodeDrawer';
import { VideoProPanel } from '../components/player/VideoProPanel';
import { NetworkProxyPopover } from '../components/player/NetworkProxyPopover';
import { PlaybackInfoModal } from '../components/player/PlaybackInfoModal';
import { UpNextOverlay } from '../components/player/UpNextOverlay';
import { DanmakuDrawer } from '../components/player/DanmakuDrawer';
import { NetworkProxyModal } from '../components/settings/NetworkProxyModal';
import { useAuthStore } from '../stores/useAuthStore';
import { DanmuServerEntry, useDanmuStore } from '../stores/useDanmuStore';
import { PlayerOverlayStorePatch, usePlayerStore } from '../stores/usePlayerStore';
import { usePlaybackTimeStore } from '../stores/usePlaybackTimeStore';
import { applyThemeToDom, useThemeStore } from '../stores/useThemeStore';
import {
  OSD_OVERLAY_COMMAND_EVENT,
  OSD_OVERLAY_RAW_COMMENTS_EVENT,
  OSD_OVERLAY_READY_EVENT,
  OSD_OVERLAY_SYNC_EVENT,
  OSD_OVERLAY_TICK_EVENT,
  OsdCommentsPayload,
  OsdCommand,
  OsdRawCommentsPayload,
  OsdSyncPayload,
  OsdTickPayload,
} from '../player/osdOverlaySync';
import { runDanmakuTransformAsync } from '../player/danmakuWorkerClient';
import type { DanmakuPeakPhrase } from '../player/danmakuWorkerCore';

type ActivePanelType =
  | 'none'
  | 'danmaku'
  | 'videoPro'
  | 'episodes'
  | 'network'
  | 'info'
  | 'shortcuts';

type OverlayOsdLiveProps = Omit<React.ComponentProps<typeof PlayerOsd>, 'currentTime'>;

function areHiddenOverlayOsdPropsEqual(
  prev: OverlayOsdLiveProps,
  next: OverlayOsdLiveProps
): boolean {
  if (!prev.visible && !next.visible) {
    return (
      prev.disableCenterClick === next.disableCenterClick &&
      prev.onVideoClick === next.onVideoClick &&
      prev.onVideoDoubleClick === next.onVideoDoubleClick &&
      prev.onBottomBarMetricsChange === next.onBottomBarMetricsChange
    );
  }
  const keys = Object.keys(next) as Array<keyof OverlayOsdLiveProps>;
  if (keys.length !== Object.keys(prev).length) return false;
  for (const k of keys) {
    if (!Object.is(prev[k], next[k])) return false;
  }
  return true;
}

// 局部订阅 200ms 高频播放时间：OSD 隐藏态彻底退订，实现稳态 0 次/秒根组件重渲染
const OverlayPlayerOsdWithLiveTime: React.FC<OverlayOsdLiveProps> = React.memo((props) => {
  const subscribedTime = usePlaybackTimeStore((s) => (props.visible ? s.currentTime : -1));
  const currentTime = props.visible
    ? subscribedTime
    : usePlaybackTimeStore.getState().currentTime;
  return <PlayerOsd {...props} currentTime={currentTime} />;
}, areHiddenOverlayOsdPropsEqual);

const OverlayDanmakuDrawerWithLiveTime: React.FC<
  Omit<React.ComponentProps<typeof DanmakuDrawer>, 'currentTime'>
> = React.memo((props) => {
  const currentTime = usePlaybackTimeStore((s) => (props.isOpen ? Math.floor(s.currentTime) : 0));
  return <DanmakuDrawer {...props} currentTime={currentTime} />;
});

const OverlayPlaybackInfoModalWithLiveTime: React.FC<
  Omit<React.ComponentProps<typeof PlaybackInfoModal>, 'currentTime'>
> = React.memo((props) => {
  const currentTime = usePlaybackTimeStore((s) => s.currentTime);
  return <PlaybackInfoModal {...props} currentTime={currentTime} />;
});

function serializeDanmuStructure(servers: DanmuServerEntry[], activeServerId: string): string {
  return `${activeServerId}|${servers
    .map(
      (s) =>
        `${s.id}\u0001${s.name}\u0001${s.baseUrl}\u0001${s.token || ''}\u0001${
          s.preferredPlatform || ''
        }`
    )
    .join('\u0002')}`;
}

function formatOverlaySpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 KB/s';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

export const OsdOverlayPage: React.FC = () => {
  const [sync, setSync] = useState<OsdSyncPayload | null>(null);
  const [hasSyncedStore, setHasSyncedStore] = useState(false);
  const [comments, setComments] = useState<OsdCommentsPayload>([]);
  const [overlayHeatmap, setOverlayHeatmap] = useState<number[]>([]);
  const [overlayPeakPhrases, setOverlayPeakPhrases] = useState<Array<DanmakuPeakPhrase | null>>(
    []
  );
  const [rawComments, setRawComments] = useState<OsdRawCommentsPayload>([]);
  const [osdVisible, setOsdVisible] = useState(true);
  const [bottomSafeMaxSubPos, setBottomSafeMaxSubPos] = useState<number>(86);
  const [isSubPosPreviewing, setIsSubPosPreviewing] = useState(false);

  const [activePanel, setActivePanel] = useState<ActivePanelType>('none');
  const [isProxyModalOpen, setIsProxyModalOpen] = useState(false);
  const [isDanmuServerModalOpen, setIsDanmuServerModalOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ visible: boolean; x: number; y: number }>({
    visible: false,
    x: 0,
    y: 0,
  });

  // 从本地镜像 Store 实时读取弹幕/调校/布局状态，保证全屏下拉动滑块 60fps 零等待反馈
  const danmakuSettings = usePlayerStore((s) => s.danmakuSettings);
  const playerPreferences = usePlayerStore((s) => s.playerPreferences);
  const skipSettings = usePlayerStore((s) => s.skipSettings);
  const videoLayouts = usePlayerStore((s) => s.videoLayouts);
  const itemOffsets = usePlayerStore((s) => s.itemOffsets);
  const seriesOffsets = usePlayerStore((s) => s.seriesOffsets);

  const bridgeRef = useRef(new MpvDanmakuBridge());
  const hideTimerRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const shownRef = useRef(false);
  const syncRef = useRef<OsdSyncPayload | null>(null);
  const osdVisibleRef = useRef(osdVisible);
  const activePanelRef = useRef<ActivePanelType>(activePanel);
  const latestTickRef = useRef<OsdTickPayload | null>(null);
  const lastBridgeTimePosRef = useRef<number | null>(null);
  const lastSeekSyncTickRef = useRef<number>(-1);
  const lastSyncedItemIdRef = useRef<string | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressActiveRef = useRef(false);
  const applyingRemoteStoreRef = useRef(false);
  const applyingRemoteDanmuStoreRef = useRef(false);
  const lastStoreRevisionRef = useRef<number>(0);
  const lastDanmuStoreRevisionRef = useRef<number>(0);
  const lastAuthStoreRevisionRef = useRef<number>(0);
  const isAnyPanelOpenRef = useRef(false);

  syncRef.current = sync;
  osdVisibleRef.current = osdVisible;
  activePanelRef.current = activePanel;
  const isAnyPanelOpen =
    activePanel !== 'none' || isProxyModalOpen || isDanmuServerModalOpen || contextMenu.visible;
  isAnyPanelOpenRef.current = isAnyPanelOpen;

  const send = useCallback((command: OsdCommand) => {
    if (!isTauriEnvironment()) return;
    void emit(OSD_OVERLAY_COMMAND_EVENT, command);
  }, []);

  // 双向 Store 同步桥：将全屏内各面板的设置变更实时回传主窗口持久化并作用于 libmpv
  useEffect(() => {
    const unsubPlayer = usePlayerStore.subscribe((state, prev) => {
      if (applyingRemoteStoreRef.current) return;
      const patch: PlayerOverlayStorePatch = {};
      let changed = false;

      if (state.danmakuSettings !== prev.danmakuSettings) {
        patch.danmakuSettings = state.danmakuSettings;
        changed = true;
      }
      if (state.playerPreferences !== prev.playerPreferences) {
        patch.playerPreferences = state.playerPreferences;
        changed = true;
      }
      if (state.videoLayouts !== prev.videoLayouts) {
        patch.videoLayouts = state.videoLayouts;
        changed = true;
      }
      if (state.itemOffsets !== prev.itemOffsets) {
        patch.itemOffsets = state.itemOffsets;
        changed = true;
      }
      if (state.seriesOffsets !== prev.seriesOffsets) {
        patch.seriesOffsets = state.seriesOffsets;
        changed = true;
      }
      if (state.danmakuBindings !== prev.danmakuBindings) {
        patch.danmakuBindings = state.danmakuBindings;
        changed = true;
      }
      if (state.seriesDanmakuBindings !== prev.seriesDanmakuBindings) {
        patch.seriesDanmakuBindings = state.seriesDanmakuBindings;
        changed = true;
      }
      if (state.skipSegments !== prev.skipSegments) {
        patch.skipSegments = state.skipSegments;
        changed = true;
      }
      if (state.skipSettings !== prev.skipSettings) {
        patch.skipSettings = state.skipSettings;
        changed = true;
      }
      if (state.engineType !== prev.engineType) {
        patch.engineType = state.engineType;
        changed = true;
      }

      if (changed) {
        send({ type: 'sync-player-store', patch });
      }
    });

    let lastDanmuStructSig = serializeDanmuStructure(
      useDanmuStore.getState().servers,
      useDanmuStore.getState().activeServerId
    );
    const unsubDanmu = useDanmuStore.subscribe((state) => {
      const nextSig = serializeDanmuStructure(state.servers, state.activeServerId);
      if (applyingRemoteDanmuStoreRef.current) {
        lastDanmuStructSig = nextSig;
        return;
      }
      // 忽略测速态 status/latency/errorMessage 瞬时变化，仅在节点增删改或主节点切换时回传主窗口
      if (nextSig !== lastDanmuStructSig) {
        lastDanmuStructSig = nextSig;
        send({
          type: 'sync-danmu-store',
          servers: state.servers,
          activeServerId: state.activeServerId,
        });
      }
    });

    return () => {
      unsubPlayer();
      unsubDanmu();
    };
  }, [send]);

  // 接收主窗口推送的播放状态、格式化弹幕与原始弹幕列表
  useEffect(() => {
    // 确保独立浮层窗口初始化即同步当前主题
    applyThemeToDom(useThemeStore.getState().resolvedTheme);
    if (!isTauriEnvironment()) return;

    let disposed = false;
    let lastReadyRetryAt = 0;

    const syncBridgeTimePos = (nextTime: number, force = false) => {
      if (!Number.isFinite(nextTime)) return;
      const prevTime = lastBridgeTimePosRef.current;
      if (force || prevTime === null || Math.abs(nextTime - prevTime) > 1e-4) {
        lastBridgeTimePosRef.current = nextTime;
        bridgeRef.current.onMpvTimePos(nextTime);
      }
    };

    const unlistenSync = listen<OsdSyncPayload>(OSD_OVERLAY_SYNC_EVENT, (event) => {
      if (disposed) return;
      const payload = event.payload;
      if (payload.resolvedTheme) {
        useThemeStore.setState({ resolvedTheme: payload.resolvedTheme });
        applyThemeToDom(payload.resolvedTheme);
      }
      latestTickRef.current = null;
      usePlaybackTimeStore.getState().setPlaybackTime(payload.currentTime, payload.duration);
      setSync(payload);

      if (payload.storeSnapshot) {
        setHasSyncedStore(true);
        if (payload.storeSnapshot.revision !== lastStoreRevisionRef.current) {
          lastStoreRevisionRef.current = payload.storeSnapshot.revision;
          applyingRemoteStoreRef.current = true;
          try {
            usePlayerStore
              .getState()
              .applyRemoteStoreSnapshot(payload.storeSnapshot, false);
          } finally {
            applyingRemoteStoreRef.current = false;
          }
        }
      }

      if (
        payload.danmuStoreSnapshot &&
        payload.danmuStoreSnapshot.revision !== lastDanmuStoreRevisionRef.current
      ) {
        lastDanmuStoreRevisionRef.current = payload.danmuStoreSnapshot.revision;
        applyingRemoteDanmuStoreRef.current = true;
        try {
          useDanmuStore
            .getState()
            .syncServersFromRemote(
              payload.danmuStoreSnapshot.servers,
              payload.danmuStoreSnapshot.activeServerId,
              false
            );
        } finally {
          applyingRemoteDanmuStoreRef.current = false;
        }
      }

      if (
        payload.authStoreSnapshot &&
        payload.authStoreSnapshot.revision !== lastAuthStoreRevisionRef.current
      ) {
        lastAuthStoreRevisionRef.current = payload.authStoreSnapshot.revision;
        useAuthStore.setState({
          servers: payload.authStoreSnapshot.servers,
          currentServerId: payload.authStoreSnapshot.currentServerId,
          globalProxyConfig: payload.authStoreSnapshot.globalProxyConfig,
        });
      }

      const itemId = payload.item?.Id ?? null;
      const itemChanged = itemId !== lastSyncedItemIdRef.current;
      lastSyncedItemIdRef.current = itemId;

      const seekTickChanged =
        typeof payload.osdSeekSyncTick === 'number' &&
        payload.osdSeekSyncTick !== lastSeekSyncTickRef.current;
      if (typeof payload.osdSeekSyncTick === 'number') {
        lastSeekSyncTickRef.current = payload.osdSeekSyncTick;
      }

      const bridge = bridgeRef.current;
      syncBridgeTimePos(payload.currentTime, seekTickChanged || itemChanged);
      const canRunDanmaku = shouldDanmakuRun({
        paused: payload.paused,
        isLoadingVideo: payload.isLoading,
        isBuffering: Boolean(payload.isBuffering),
        hasFirstFrame: payload.hasFirstFrame !== false,
        hasError: false,
      });
      bridge.onMpvPauseChange(!canRunDanmaku);
      bridge.onMpvSpeedChange(payload.playbackRate);
      if (bridge.offset !== payload.danmakuOffset) {
        bridge.offset = payload.danmakuOffset;
      }

      if (!shownRef.current) {
        shownRef.current = true;
        osdOverlayCommands.show().catch((err) =>
          console.warn('[OSD Overlay] show failed:', err)
        );
      }
    });

    const unlistenTick = listen<OsdTickPayload>(OSD_OVERLAY_TICK_EVENT, (event) => {
      if (disposed) return;
      const tick = event.payload;
      latestTickRef.current = tick;
      if (!syncRef.current) {
        const now = Date.now();
        if (now - lastReadyRetryAt >= 500) {
          lastReadyRetryAt = now;
          void emit(OSD_OVERLAY_READY_EVENT);
        }
        return;
      }

      // 高频 200ms 播放进度统一推入 usePlaybackTimeStore，避免唤醒 OsdOverlayPage 根组件重渲染
      usePlaybackTimeStore.getState().setPlaybackTime(tick.currentTime, tick.duration);

      const bridge = bridgeRef.current;
      syncBridgeTimePos(tick.currentTime, false);
      const canRunDanmaku = shouldDanmakuRun({
        paused: tick.paused,
        isLoadingVideo: tick.isLoading,
        isBuffering: tick.isBuffering,
        hasFirstFrame: tick.hasFirstFrame,
        hasError: false,
      });
      bridge.onMpvPauseChange(!canRunDanmaku);
      bridge.onMpvSpeedChange(tick.playbackRate);

      const prev = syncRef.current;
      const discreteChanged =
        prev.duration !== tick.duration ||
        prev.paused !== tick.paused ||
        prev.playbackRate !== tick.playbackRate ||
        prev.isLoading !== tick.isLoading ||
        Boolean(prev.isBuffering) !== tick.isBuffering ||
        (prev.hasFirstFrame !== false) !== tick.hasFirstFrame ||
        Boolean(prev.showSkipIntro) !== tick.showSkipIntro ||
        (prev.autoNextCountdown ?? null) !== tick.autoNextCountdown ||
        Boolean(prev.outroToast?.visible) !== Boolean(tick.outroToast?.visible) ||
        (Boolean(tick.outroToast?.visible) &&
          prev.outroToast?.remainingMs !== tick.outroToast?.remainingMs) ||
        Boolean(prev.telemetry?.isSeeking) !== Boolean(tick.telemetry?.isSeeking);

      const needLiveTelemetryUi =
        osdVisibleRef.current ||
        tick.isLoading ||
        tick.isBuffering ||
        activePanelRef.current === 'network' ||
        activePanelRef.current === 'info' ||
        activePanelRef.current === 'videoPro';

      if (!discreteChanged && !needLiveTelemetryUi) {
        return;
      }

      setSync((curr) => {
        if (!curr) return curr;
        return {
          ...curr,
          duration: tick.duration,
          paused: tick.paused,
          playbackRate: tick.playbackRate,
          networkSpeed: tick.networkSpeed,
          speedHistory: tick.speedHistory,
          isLoading: tick.isLoading,
          isBuffering: tick.isBuffering,
          hasFirstFrame: tick.hasFirstFrame,
          showSkipIntro: tick.showSkipIntro,
          autoNextCountdown: tick.autoNextCountdown,
          outroToast: tick.outroToast,
          telemetry: {
            ...curr.telemetry,
            ...tick.telemetry,
          },
        };
      });
    });

    const unlistenRawComments = listen<OsdRawCommentsPayload>(
      OSD_OVERLAY_RAW_COMMENTS_EVENT,
      (event) => {
        if (disposed) return;
        setRawComments(event.payload);
      }
    );

    void Promise.all([unlistenSync, unlistenTick, unlistenRawComments]).then(() => {
      if (!disposed) {
        void emit(OSD_OVERLAY_READY_EVENT);
      }
    });

    return () => {
      disposed = true;
      unlistenSync.then((unlisten) => unlisten());
      unlistenTick.then((unlisten) => unlisten());
      unlistenRawComments.then((unlisten) => unlisten());
    };
  }, []);

  // OSD 唤醒或打开监控/详情面板时立即刷入最近一次 tick 遥测，保证数据零陈旧
  useEffect(() => {
    const tick = latestTickRef.current;
    if (!tick) return;
    if (
      !osdVisible &&
      activePanel !== 'network' &&
      activePanel !== 'info' &&
      activePanel !== 'videoPro'
    ) {
      return;
    }
    setSync((curr) => {
      if (!curr) return curr;
      return {
        ...curr,
        duration: tick.duration,
        paused: tick.paused,
        playbackRate: tick.playbackRate,
        networkSpeed: tick.networkSpeed,
        speedHistory: tick.speedHistory,
        isLoading: tick.isLoading,
        isBuffering: tick.isBuffering,
        hasFirstFrame: tick.hasFirstFrame,
        showSkipIntro: tick.showSkipIntro,
        autoNextCountdown: tick.autoNextCountdown,
        outroToast: tick.outroToast,
        telemetry: {
          ...curr.telemetry,
          ...tick.telemetry,
        },
      };
    });
  }, [osdVisible, activePanel]);

  // 浮层侧本地 Web Worker 格式化原始弹幕（严格不依赖 visible/opacity/speed/area/maxLines/bottomMargin/showHeatmap）
  const disabledDanmuSourcesKey = (sync?.disabledDanmuSources || []).join(',');
  const blockedWordsKey = danmakuSettings.blockedWords.join('\u0000');
  const overlayTransformSeqRef = useRef(0);
  const overlayHeatmapSeqRef = useRef(0);
  const overlayDurationRef = useRef(sync?.duration ?? 0);
  const overlayShowHeatmapRef = useRef(
    hasSyncedStore ? danmakuSettings.showHeatmap : sync?.showHeatmap ?? true
  );
  overlayDurationRef.current = sync?.duration ?? 0;
  overlayShowHeatmapRef.current = hasSyncedStore
    ? danmakuSettings.showHeatmap
    : sync?.showHeatmap ?? true;

  useEffect(() => {
    if (rawComments.length === 0) {
      overlayTransformSeqRef.current += 1;
      overlayHeatmapSeqRef.current += 1;
      setComments([]);
      setOverlayHeatmap([]);
      setOverlayPeakPhrases([]);
      return;
    }
    const disabledSources = disabledDanmuSourcesKey
      ? disabledDanmuSourcesKey.split(',').filter(Boolean)
      : [];
    const blockedWords = blockedWordsKey ? blockedWordsKey.split('\u0000') : [];
    const seq = ++overlayTransformSeqRef.current;
    const heatSeq = ++overlayHeatmapSeqRef.current;
    const liveDur = overlayDurationRef.current;
    const wantHeatmap = overlayShowHeatmapRef.current && liveDur > 0;
    void runDanmakuTransformAsync({
      rawComments,
      options: {
        fontSize: danmakuSettings.fontSize,
        fontWeight: danmakuSettings.fontWeight,
        strokeWidth: danmakuSettings.strokeWidth,
        colorMode: danmakuSettings.colorMode,
        blockScroll: danmakuSettings.blockScroll,
        blockTop: danmakuSettings.blockTop,
        blockBottom: danmakuSettings.blockBottom,
        blockColor: danmakuSettings.blockColor,
        blockedWords,
        disabledSources,
        mergeDuplicates: danmakuSettings.mergeDuplicates,
      },
      durationSeconds: liveDur,
      computeHeatmap: wantHeatmap,
    }).then((res) => {
      if (res.superseded) return;
      if (seq === overlayTransformSeqRef.current) {
        setComments(res.formattedComments);
      }
      if (heatSeq === overlayHeatmapSeqRef.current && wantHeatmap) {
        setOverlayHeatmap(res.heatmap || []);
        setOverlayPeakPhrases(res.peakPhrases || []);
      }
    });
    return () => {
      overlayTransformSeqRef.current += 1;
    };
  }, [
    rawComments,
    disabledDanmuSourcesKey,
    blockedWordsKey,
    danmakuSettings.fontSize,
    danmakuSettings.fontWeight,
    danmakuSettings.strokeWidth,
    danmakuSettings.colorMode,
    danmakuSettings.blockScroll,
    danmakuSettings.blockTop,
    danmakuSettings.blockBottom,
    danmakuSettings.blockColor,
    danmakuSettings.mergeDuplicates,
  ]);

  const roundedOverlayDuration = Math.round(sync?.duration ?? 0);
  const effectiveShowHeatmapForWorker = hasSyncedStore
    ? danmakuSettings.showHeatmap
    : sync?.showHeatmap ?? true;
  useEffect(() => {
    if (!effectiveShowHeatmapForWorker || rawComments.length === 0 || roundedOverlayDuration <= 0) {
      overlayHeatmapSeqRef.current += 1;
      setOverlayHeatmap([]);
      setOverlayPeakPhrases([]);
      return;
    }
    const disabledSources = disabledDanmuSourcesKey
      ? disabledDanmuSourcesKey.split(',').filter(Boolean)
      : [];
    const blockedWords = blockedWordsKey ? blockedWordsKey.split('\u0000') : [];
    const heatSeq = ++overlayHeatmapSeqRef.current;
    void runDanmakuTransformAsync({
      rawComments,
      options: {
        colorMode: danmakuSettings.colorMode,
        blockScroll: danmakuSettings.blockScroll,
        blockTop: danmakuSettings.blockTop,
        blockBottom: danmakuSettings.blockBottom,
        blockColor: danmakuSettings.blockColor,
        blockedWords,
        disabledSources,
      },
      durationSeconds: overlayDurationRef.current,
      computeHeatmap: true,
      heatmapOnly: true,
    }).then((res) => {
      if (res.superseded || heatSeq !== overlayHeatmapSeqRef.current) return;
      setOverlayHeatmap(res.heatmap || []);
      setOverlayPeakPhrases(res.peakPhrases || []);
    });
  }, [
    rawComments,
    roundedOverlayDuration,
    effectiveShowHeatmapForWorker,
    disabledDanmuSourcesKey,
    blockedWordsKey,
    danmakuSettings.colorMode,
    danmakuSettings.blockScroll,
    danmakuSettings.blockTop,
    danmakuSettings.blockBottom,
    danmakuSettings.blockColor,
  ]);

  // OSD 自动显隐：与主窗口保持一致（开启任意抽屉/菜单或暂停时不自动隐藏，闲置 3.5 秒淡出）
  const resetHideTimer = useCallback(() => {
    setOsdVisible(true);
    document.body.style.cursor = 'default';

    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
    }

    if (!isAnyPanelOpenRef.current && !syncRef.current?.paused && !syncRef.current?.isLoading) {
      hideTimerRef.current = window.setTimeout(() => {
        setOsdVisible(false);
        document.body.style.cursor = 'none';
      }, 3500);
    }
  }, []);

  useEffect(() => {
    const handleMouseMove = () => resetHideTimer();
    window.addEventListener('mousemove', handleMouseMove);
    resetHideTimer();

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
      document.body.style.cursor = 'default';
    };
  }, [resetHideTimer, sync?.paused, sync?.isLoading, isAnyPanelOpen]);

  const hasSync = Boolean(sync);
  const syncIsLoading = Boolean(sync?.isLoading);
  useEffect(() => {
    if (!hasSync) return;
    send({
      type: 'osd-visibility',
      visible: osdVisible || syncIsLoading,
      safeMaxSubPos: bottomSafeMaxSubPos,
    });
  }, [hasSync, osdVisible, syncIsLoading, bottomSafeMaxSubPos, send]);

  const handleVideoClick = useCallback(() => {
    if (contextMenu.visible) {
      setContextMenu((prev) => ({ ...prev, visible: false }));
      return;
    }
    if (activePanel !== 'none') {
      setActivePanel('none');
      return;
    }
    if (clickTimerRef.current) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
      return;
    }
    clickTimerRef.current = window.setTimeout(() => {
      send({ type: 'toggle-play' });
      clickTimerRef.current = null;
    }, 240);
  }, [contextMenu.visible, activePanel, send]);

  const handleVideoDoubleClick = useCallback(
    (e?: React.MouseEvent) => {
      if (e) e.stopPropagation();
      if (activePanel !== 'none') {
        setActivePanel('none');
        return;
      }
      if (clickTimerRef.current) {
        window.clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
      send({ type: 'toggle-fullscreen' });
    },
    [activePanel, send]
  );

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      if (isAnyPanelOpenRef.current || !syncRef.current || syncRef.current.isLoading) return;
      if (Math.abs(e.deltaY) < 2) return;
      const up = e.deltaY < 0;
      if (e.shiftKey) {
        send({ type: 'seek-delta', delta: up ? 5 : -5 });
      } else {
        send({ type: 'volume-delta', delta: up ? 5 : -5 });
      }
    },
    [send]
  );

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      visible: true,
      x: e.clientX,
      y: e.clientY,
    });
  }, []);

  // 浮层是当前 key window，完整接管与 PlayerPage 一致的全部快捷键
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const state = syncRef.current;
      if (!state) return;
      if (isProxyModalOpen || isDanmuServerModalOpen) {
        if (e.code === 'Escape') {
          e.preventDefault();
          if (isDanmuServerModalOpen) {
            setIsDanmuServerModalOpen(false);
          } else if (isProxyModalOpen) {
            setIsProxyModalOpen(false);
          }
        }
        return;
      }
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement)?.tagName)) return;
      // 放行系统组合键（如 macOS Ctrl+←/→ 切换桌面、Cmd+H/Q/M 等），避免误触发快进或静音
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === '?' || (e.shiftKey && e.code === 'Slash')) {
        e.preventDefault();
        setActivePanel((prev) => (prev === 'shortcuts' ? 'none' : 'shortcuts'));
        return;
      }

      let shouldResetOsdTimer = false;
      switch (e.code) {
        case 'Space':
          e.preventDefault();
          send({ type: 'toggle-play' });
          shouldResetOsdTimer = true;
          break;
        case 'ArrowLeft':
          e.preventDefault();
          send({ type: 'seek-delta', delta: -5 });
          break;
        case 'ArrowRight':
          e.preventDefault();
          if (e.repeat) break;
          if (!longPressActiveRef.current && !longPressTimerRef.current) {
            longPressTimerRef.current = window.setTimeout(() => {
              longPressTimerRef.current = null;
              longPressActiveRef.current = true;
              send({ type: 'rate-temp', rate: syncRef.current?.longPressSpeed ?? 2.5 });
            }, 280);
          }
          break;
        case 'ArrowUp':
          e.preventDefault();
          send({ type: 'volume-delta', delta: 5 });
          break;
        case 'ArrowDown':
          e.preventDefault();
          send({ type: 'volume-delta', delta: -5 });
          break;
        case 'KeyM':
          e.preventDefault();
          send({ type: 'toggle-mute' });
          break;
        case 'BracketLeft':
          e.preventDefault();
          send({ type: 'rate-step', direction: 'down' });
          break;
        case 'BracketRight':
          e.preventDefault();
          send({ type: 'rate-step', direction: 'up' });
          break;
        case 'Backslash':
          e.preventDefault();
          send({ type: 'rate-step', direction: 'reset' });
          break;
        case 'Period':
          if (!state.isLoading) {
            e.preventDefault();
            send({ type: 'frame-step', direction: 'forward' });
          }
          break;
        case 'Comma':
          if (!state.isLoading) {
            e.preventDefault();
            send({ type: 'frame-step', direction: 'backward' });
          }
          break;
        case 'KeyD':
          e.preventDefault();
          send({ type: 'toggle-danmaku' });
          break;
        case 'KeyG':
          e.preventDefault();
          send({ type: 'danmaku-offset-delta', delta: -0.5 });
          break;
        case 'KeyH':
          e.preventDefault();
          send({ type: 'danmaku-offset-delta', delta: 0.5 });
          break;
        case 'KeyZ':
          e.preventDefault();
          send({ type: 'sub-delay-delta', delta: -0.5 });
          break;
        case 'KeyX':
          e.preventDefault();
          send({ type: 'sub-delay-delta', delta: 0.5 });
          break;
        case 'KeyC':
          e.preventDefault();
          send({ type: 'cycle-subtitle' });
          break;
        case 'KeyA':
          e.preventDefault();
          send({ type: 'cycle-audio' });
          break;
        case 'KeyL':
          e.preventDefault();
          send({ type: 'skip-intro' });
          break;
        case 'KeyN':
          if (state.hasNextEpisode) {
            e.preventDefault();
            send({ type: 'next-episode' });
          }
          break;
        case 'KeyP':
          if (state.hasPrevEpisode) {
            e.preventDefault();
            send({ type: 'prev-episode' });
          }
          break;
        case 'KeyS':
          e.preventDefault();
          send({ type: 'screenshot' });
          break;
        case 'KeyI':
          e.preventDefault();
          setActivePanel((prev) => (prev === 'info' ? 'none' : 'info'));
          break;
        case 'KeyF':
          e.preventDefault();
          if (e.repeat) break;
          send({ type: 'toggle-fullscreen' });
          shouldResetOsdTimer = true;
          break;
        case 'Escape':
          e.preventDefault();
          if (contextMenu.visible) {
            setContextMenu((prev) => ({ ...prev, visible: false }));
          } else if (isProxyModalOpen) {
            setIsProxyModalOpen(false);
          } else if (activePanel !== 'none') {
            setActivePanel('none');
          } else {
            send({ type: 'toggle-fullscreen' });
            shouldResetOsdTimer = true;
          }
          break;
      }
      if (shouldResetOsdTimer) {
        resetHideTimer();
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (
        (isProxyModalOpen || isDanmuServerModalOpen) &&
        !longPressTimerRef.current &&
        !longPressActiveRef.current
      ) {
        return;
      }
      if (e.code === 'ArrowRight') {
        if (longPressTimerRef.current) {
          window.clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
          send({ type: 'seek-delta', delta: 5 });
        } else if (longPressActiveRef.current) {
          longPressActiveRef.current = false;
          send({ type: 'rate-temp', rate: null });
        }
      }
    };

    const handleWindowBlur = () => {
      if (longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      if (longPressActiveRef.current) {
        longPressActiveRef.current = false;
        send({ type: 'rate-temp', rate: null });
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleWindowBlur);
      if (longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      if (longPressActiveRef.current) {
        longPressActiveRef.current = false;
        send({ type: 'rate-temp', rate: null });
      }
    };
  }, [
    resetHideTimer,
    send,
    contextMenu.visible,
    isProxyModalOpen,
    isDanmuServerModalOpen,
    activePanel,
  ]);

  const effectiveDanmakuStyle = hasSyncedStore ? danmakuSettings : sync?.danmakuStyle;
  const effectiveDanmakuVisible = hasSyncedStore
    ? danmakuSettings.visible
    : sync?.danmakuVisible ?? true;
  const effectiveShowHeatmap = hasSyncedStore
    ? danmakuSettings.showHeatmap
    : sync?.showHeatmap ?? true;
  const effectiveShowRemainingTime = hasSyncedStore
    ? playerPreferences.showRemainingTime
    : sync?.showRemainingTime ?? false;
  const effectiveVideoAspect = hasSyncedStore
    ? playerPreferences.videoAspect
    : 'auto';

  const effectiveOffset = useMemo(() => {
    if (!sync) return 0;
    const itemId = sync.item?.Id;
    const seriesId = sync.item?.SeriesId;
    if (itemId && itemOffsets[itemId] !== undefined) return itemOffsets[itemId];
    if (seriesId && seriesOffsets[seriesId] !== undefined) return seriesOffsets[seriesId];
    return sync.danmakuOffset;
  }, [sync, itemOffsets, seriesOffsets]);

  const layoutKey = sync?.layoutKey || '';
  const currentLayout = (layoutKey && videoLayouts[layoutKey]) || {
    bottomAlign: playerPreferences.defaultBottomAlign,
    verticalOffset: 100,
  };

  if (!sync) {
    return <div className="fixed inset-0 bg-transparent pointer-events-none" />;
  }

  const seasons = sync.seasons || [];
  const episodes = sync.episodes || [];
  const availableMediaSources =
    sync.availableMediaSources && sync.availableMediaSources.length > 0
      ? sync.availableMediaSources
      : sync.mediaSource
      ? [sync.mediaSource]
      : [];
  const miniHudState: MiniHudState | null = sync.miniHud
    ? {
        ...sync.miniHud,
        ...(sync.miniHud.icon === 'screenshot' && sync.miniHud.subLabel
          ? {
              actionLabel: '打开目录',
              onAction: () =>
                systemCommands.showInFileManager(sync.miniHud!.subLabel!).catch(() => {}),
            }
          : {}),
      }
    : null;

  return (
    <div
      onWheel={handleWheel}
      onContextMenu={handleContextMenu}
      className="nocta-player-scope fixed inset-0 bg-transparent select-none overflow-hidden"
    >
      <MiniActionHud hud={miniHudState} fastForwardRate={sync.fastForwardRate ?? null} />

      <BufferingIndicator
        visible={Boolean(sync.isBuffering) && !sync.isLoading}
        networkSpeed={sync.networkSpeed}
        isSeeking={Boolean(sync.telemetry?.isSeeking)}
      />

      {/* 全屏态切集/切线/重载/MKV 切片加载反馈（覆盖在 g_mpv_window 之上，高不透明深色底） */}
      {sync.isLoading && (
        <div className="fixed inset-0 z-[15] flex items-center justify-center pointer-events-none">
          <div className="pointer-events-auto max-w-md mx-4 px-5 py-4 rounded-2xl bg-[#0B0E17]/95 border border-white/15 text-white flex flex-col items-center text-center space-y-2.5">
            <div className="flex items-center space-x-2.5">
              <Loader2 className="w-5 h-5 text-white animate-spin shrink-0" />
              <span className="text-sm font-semibold truncate max-w-[260px]">
                {sync.title || '正在加载视频...'}
              </span>
            </div>
            <div className="text-xs text-white/70 font-mono tabular-nums">
              {sync.telemetry?.isSeeking
                ? '正在定位播放位置...'
                : sync.networkSpeed > 0
                ? `加载中 · ${formatOverlaySpeed(sync.networkSpeed)}`
                : '正在连接媒体流...'}
            </div>
            {sync.stallNotice && (
              <div className="text-xs text-amber-300 leading-relaxed max-w-sm">
                {sync.stallNotice}
              </div>
            )}
            {sync.stallNotice && (
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {sync.canQuickMkvSlice && (
                  <button
                    type="button"
                    onClick={() => send({ type: 'quick-mkv-slice' })}
                    className="px-3 py-1.5 rounded-lg bg-white text-[#1D1D1F] hover:bg-white/90 text-xs font-semibold transition cursor-pointer"
                  >
                    快速定位切流
                  </button>
                )}
                {(sync.initialTimeSeconds ?? 0) > 10 && (
                  <button
                    type="button"
                    onClick={() => send({ type: 'play-from-start' })}
                    className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs font-medium transition cursor-pointer"
                  >
                    从 00:00 播放
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => send({ type: 'start-relay' })}
                  className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs font-medium transition cursor-pointer"
                >
                  中转重试
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <DanmakuLayer
        bridge={bridgeRef.current}
        comments={comments}
        visible={effectiveDanmakuVisible}
        speed={effectiveDanmakuStyle?.speed ?? sync.danmakuStyle.speed}
        opacity={effectiveDanmakuStyle?.opacity ?? sync.danmakuStyle.opacity}
        area={effectiveDanmakuStyle?.area ?? sync.danmakuStyle.area}
        maxLines={effectiveDanmakuStyle?.maxLines ?? sync.danmakuStyle.maxLines}
        bottomMargin={effectiveDanmakuStyle?.bottomMargin ?? sync.danmakuStyle.bottomMargin}
      />

      {/* 跳过片头胶囊 & 下一集自动连播倒计时浮窗 */}
      <UpNextOverlay
        showSkipIntro={Boolean(sync.showSkipIntro)}
        onSkipIntro={() => send({ type: 'skip-intro' })}
        nextEpisode={sync.nextEpisode ?? null}
        serverUrl={sync.currentServerUrl}
        countdownSeconds={sync.outroToast?.visible ? null : sync.autoNextCountdown ?? null}
        onPlayNextNow={() => send({ type: 'next-episode' })}
        onCancelAutoNext={() => send({ type: 'cancel-auto-next' })}
      />

      <OverlayPlayerOsdWithLiveTime
        overlayMode
        disableCenterClick={sync.isLoading}
        dimBottomBar={isSubPosPreviewing}
        onBottomBarMetricsChange={setBottomSafeMaxSubPos}
        title={sync.title}
        subtitle={sync.subtitle}
        visible={osdVisible || sync.isLoading}
        paused={sync.paused}
        duration={sync.duration}
        volume={sync.volume}
        playbackRate={sync.playbackRate}
        engineType={sync.engineType}
        telemetry={sync.telemetry}
        videoSpecLabel={sync.videoSpecLabel}
        networkSpeed={sync.networkSpeed}
        proxyInfo={sync.proxyInfo}
        chapters={sync.chapters}
        danmakuHeatmap={rawComments.length > 0 ? overlayHeatmap : sync.danmakuHeatmap}
        danmakuPeakPhrases={
          rawComments.length > 0 ? overlayPeakPhrases : sync.danmakuPeakPhrases
        }
        showHeatmap={effectiveShowHeatmap}
        abLoopA={sync.abLoopA}
        abLoopB={sync.abLoopB}
        showRemainingTime={effectiveShowRemainingTime}
        onToggleRemainingTime={() => send({ type: 'toggle-remaining-time' })}
        hasNextEpisode={Boolean(sync.hasNextEpisode)}
        onNextEpisode={() => send({ type: 'next-episode' })}
        availableMediaSources={availableMediaSources}
        activeMediaSourceId={sync.mediaSource?.Id}
        onSelectMediaSource={(ms) => send({ type: 'select-media-source', mediaSourceId: ms.Id })}
        danmakuVisible={effectiveDanmakuVisible}
        danmakuCount={rawComments.length > 0 ? rawComments.length : sync.danmakuCount}
        danmakuOffset={effectiveOffset}
        matchedTitle={sync.matchedTitle}
        skipSegments={sync.skipSegments}
        skipSettings={skipSettings}
        seekStepSeconds={playerPreferences.seekStepSeconds}
        audioTracks={sync.audioTracks}
        subtitleTracks={sync.subtitleTracks}
        selectedAudioId={sync.selectedAudioId}
        selectedSubtitleId={sync.selectedSubtitleId}
        selectedSecondarySubtitleId={sync.selectedSecondarySubtitleId}
        isFullscreen
        isMaximized={false}
        isDanmakuDrawerOpen={activePanel === 'danmaku'}
        isVideoProPanelOpen={activePanel === 'videoPro'}
        isEpisodeDrawerOpen={activePanel === 'episodes'}
        isNetworkPopoverOpen={activePanel === 'network'}
        isPlaybackInfoOpen={activePanel === 'info'}
        onBack={() => send({ type: 'back' })}
        onHome={() => send({ type: 'home' })}
        onTogglePlay={() => send({ type: 'toggle-play' })}
        onSeek={(seconds) => send({ type: 'seek', seconds })}
        onSeekDelta={(delta) => send({ type: 'seek-delta', delta })}
        onSeekStepChange={(seconds) => send({ type: 'set-seek-step', seconds })}
        onVolumeChange={(volume) => send({ type: 'volume', volume })}
        onRateChange={(rate) => send({ type: 'rate', rate })}
        onToggleDanmaku={() => send({ type: 'toggle-danmaku' })}
        onToggleDanmakuDrawer={() =>
          setActivePanel((p) => (p === 'danmaku' ? 'none' : 'danmaku'))
        }
        onToggleVideoProPanel={() =>
          setActivePanel((p) => (p === 'videoPro' ? 'none' : 'videoPro'))
        }
        onToggleEpisodeDrawer={
          episodes.length > 0 || availableMediaSources.length > 1
            ? () => setActivePanel((p) => (p === 'episodes' ? 'none' : 'episodes'))
            : undefined
        }
        onToggleNetworkPopover={() =>
          setActivePanel((p) => (p === 'network' ? 'none' : 'network'))
        }
        onTogglePlaybackInfo={() =>
          setActivePanel((p) => (p === 'info' ? 'none' : 'info'))
        }
        onSelectAudioTrack={(id) => send({ type: 'select-audio', id })}
        onSelectSubtitleTrack={(id) => send({ type: 'select-subtitle', id })}
        onToggleWindowMode={() => send({ type: 'toggle-window-mode' })}
        onToggleFullscreen={() => send({ type: 'toggle-fullscreen' })}
        onMarkIntroEnd={() =>
          send({ type: 'mark-intro-end', seconds: usePlaybackTimeStore.getState().currentTime })
        }
        onMarkOutroStart={() =>
          send({ type: 'mark-outro-start', seconds: usePlaybackTimeStore.getState().currentTime })
        }
        onClearSkipSegment={(field) => send({ type: 'clear-skip', field })}
        onUpdateSkipSettings={(patch) => send({ type: 'update-skip-settings', patch })}
        onVideoClick={handleVideoClick}
        onVideoDoubleClick={handleVideoDoubleClick}
      />

      {/* 右键快捷菜单 */}
      {contextMenu.visible && (
        <PlayerContextMenu
          visible={contextMenu.visible}
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu((prev) => ({ ...prev, visible: false }))}
          paused={sync.paused}
          hasNextEpisode={Boolean(sync.hasNextEpisode)}
          hasPrevEpisode={Boolean(sync.hasPrevEpisode)}
          playbackRate={sync.playbackRate}
          danmakuVisible={effectiveDanmakuVisible}
          isPinned={false}
          isBottomAlign={currentLayout.bottomAlign}
          videoAspect={effectiveVideoAspect}
          proxySummary={sync.proxySummaryLabel || '直连'}
          showEpisodesEntry={episodes.length > 0 || availableMediaSources.length > 1}
          onTogglePlay={() => send({ type: 'toggle-play' })}
          onNextEpisode={() => send({ type: 'next-episode' })}
          onPrevEpisode={() => send({ type: 'prev-episode' })}
          onSkipIntro={() => send({ type: 'skip-intro' })}
          onRateChange={(rate) => send({ type: 'rate', rate })}
          onToggleDanmaku={() => send({ type: 'toggle-danmaku' })}
          onToggleBottomAlign={() => send({ type: 'toggle-bottom-align' })}
          onCycleAspect={() => send({ type: 'cycle-aspect' })}
          onOpenDanmakuDrawer={() => setActivePanel('danmaku')}
          onOpenVideoPro={() => setActivePanel('videoPro')}
          onOpenNetworkPopover={() => setActivePanel('network')}
          onOpenEpisodeDrawer={() => setActivePanel('episodes')}
          onTakeScreenshot={() => send({ type: 'screenshot' })}
          onOpenPlaybackInfo={() => setActivePanel('info')}
          onOpenShortcuts={() => setActivePanel('shortcuts')}
        />
      )}

      <OutroSkipToast
        visible={Boolean(sync.outroToast?.visible)}
        remainingMs={sync.outroToast?.remainingMs ?? 0}
        totalMs={sync.outroToast?.totalMs ?? 5000}
        defaultAction={sync.skipOutroAction ?? 'auto'}
        hasNextEpisode={Boolean(sync.hasNextEpisode)}
        onSkip={() => send({ type: 'skip-outro' })}
        onCancel={() => send({ type: 'cancel-outro' })}
      />

      {/* 弹幕加载或绑定提示 Toast */}
      {sync.danmuToast && (
        <div
          className={`fixed ${
            sync.stallSwitchHint?.visible ? 'top-36' : 'top-20'
          } right-6 z-40 max-w-md bg-white/[0.95] dark:bg-[#141416]/[0.94] border border-black/[0.12] dark:border-white/[0.14] text-[#1D1D1F] dark:text-white text-xs px-4 py-2.5 rounded-xl flex items-center space-x-2.5 animate-in fade-in slide-in-from-top-2`}
        >
          <span className="w-2 h-2 rounded-full bg-[#1D1D1F] dark:bg-white animate-ping flex-shrink-0" />
          <span className="font-medium truncate">{sync.danmuToast}</span>
        </div>
      )}

      <SkipNoticeToast message={sync.skipNotice ?? null} />

      {/* 跨服本地观影账本续播轻提示 */}
      {sync.ledgerResumePrompt &&
        sync.item &&
        sync.ledgerResumePrompt.itemId === sync.item.Id && (
          <div className="fixed bottom-24 left-6 z-40 max-w-md bg-[#0B0E17]/95 border border-white/15 text-white text-xs px-3.5 py-2.5 rounded-xl flex items-center gap-2.5 animate-in fade-in slide-in-from-bottom-2">
            <RefreshCw className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <div className="min-w-0 leading-snug">
              {sync.ledgerResumePrompt.autoApplied ? (
                <span className="text-white/90">
                  已按「{sync.ledgerResumePrompt.suggestion.record.sourceServerName}」进度续播至{' '}
                  <strong className="font-mono text-white">
                    {formatTime(sync.ledgerResumePrompt.suggestion.resumeSeconds)}
                  </strong>
                </span>
              ) : (
                <span className="text-white/90">
                  上次在「{sync.ledgerResumePrompt.suggestion.record.sourceServerName}」看到{' '}
                  <strong className="font-mono text-white mx-0.5">
                    {formatTime(sync.ledgerResumePrompt.suggestion.resumeSeconds)}
                  </strong>
                </span>
              )}
            </div>
            {!sync.ledgerResumePrompt.autoApplied && (
              <button
                type="button"
                onClick={() => send({ type: 'apply-ledger-resume' })}
                className="px-2.5 py-1 rounded-lg bg-white text-[#1D1D1F] hover:bg-white/90 font-semibold transition cursor-pointer shrink-0"
              >
                跳至进度
              </button>
            )}
            <button
              type="button"
              onClick={() => send({ type: 'dismiss-ledger-resume' })}
              title="忽略"
              className="p-1 rounded-md text-white/60 hover:text-white hover:bg-white/10 transition cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

      {/* 卡顿线路拥堵无感热切提示胶囊 */}
      {sync.stallSwitchHint?.visible && (
        <div className="fixed top-20 right-6 z-40 max-w-sm bg-[#141416]/[0.95] border border-sky-400/35 text-white text-xs p-3 rounded-xl flex items-start space-x-2.5 animate-in fade-in slide-in-from-top-2">
          <div className="flex-1 space-y-2">
            <div className="leading-relaxed text-white/90">{sync.stallSwitchHint.reason}</div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={sync.stallSwitchHint.switching}
                onClick={() => send({ type: 'switch-best-backup-line' })}
                className="px-2.5 py-1 rounded-lg bg-[#38BDF8] hover:bg-[#0EA5E9] text-slate-950 font-semibold transition cursor-pointer disabled:opacity-60"
              >
                {sync.stallSwitchHint.switching ? '测速切线中...' : '测速择优切线'}
              </button>
              <button
                type="button"
                onClick={() => send({ type: 'dismiss-stall-hint' })}
                className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/15 text-white/75 hover:text-white transition cursor-pointer"
              >
                暂不切换
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 时长偏差提示 Banner（支持智能一键校准） */}
      {sync.durationAlert && (
        <div className="fixed top-32 right-6 z-40 max-w-sm bg-white/[0.95] dark:bg-[#141416]/[0.94] border border-amber-600/30 dark:border-amber-400/30 text-[#B45309] dark:text-amber-300 text-xs p-3 rounded-xl flex items-start space-x-2 animate-in fade-in slide-in-from-top-2">
          <AlertCircle className="w-4 h-4 flex-shrink-0 text-[#B45309] dark:text-amber-400 mt-0.5" />
          <div className="flex-1 space-y-2">
            <div className="leading-relaxed">
              {sync.alignmentSuggestion?.reason || sync.durationAlert}
            </div>
            {sync.alignmentSuggestion &&
              !sync.alignmentSuggestion.likelyTailOnly &&
              sync.alignmentSuggestion.recommendedOffsetSec !== 0 && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      send({
                        type: 'apply-recommended-danmaku-offset',
                        offset: sync.alignmentSuggestion!.recommendedOffsetSec,
                        applyToSeries: false,
                      })
                    }
                    className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/35 text-amber-900 dark:text-amber-100 font-semibold transition cursor-pointer"
                  >
                    一键对齐{' '}
                    {sync.alignmentSuggestion.recommendedOffsetSec > 0
                      ? `+${sync.alignmentSuggestion.recommendedOffsetSec}s`
                      : `${sync.alignmentSuggestion.recommendedOffsetSec}s`}
                  </button>
                  {sync.item?.SeriesId && (
                    <button
                      type="button"
                      onClick={() =>
                        send({
                          type: 'apply-recommended-danmaku-offset',
                          offset: sync.alignmentSuggestion!.recommendedOffsetSec,
                          applyToSeries: true,
                        })
                      }
                      className="px-2 py-1 rounded-lg bg-black/[0.06] dark:bg-white/10 hover:bg-black/[0.12] dark:hover:bg-white/15 text-[#1D1D1F] dark:text-white/85 transition cursor-pointer"
                    >
                      应用整剧
                    </button>
                  )}
                </div>
              )}
          </div>
          <button
            onClick={() => send({ type: 'dismiss-duration-alert' })}
            className="text-[#6E6E73] hover:text-[#1D1D1F] dark:text-white/55 dark:hover:text-white ml-1 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 右侧专注面板 1: 弹幕控制中心 */}
      {sync.item && (
        <OverlayDanmakuDrawerWithLiveTime
          isOpen={activePanel === 'danmaku'}
          onClose={() => setActivePanel('none')}
          isServerModalOpen={isDanmuServerModalOpen}
          onServerModalOpenChange={setIsDanmuServerModalOpen}
          bridge={bridgeRef.current}
          itemId={sync.item.Id}
          seriesId={sync.item.SeriesId}
          seasonNumber={sync.item.ParentIndexNumber}
          itemTitle={sync.item.Name}
          seriesName={sync.item.SeriesName}
          episodeNumber={sync.item.IndexNumber}
          currentMatchedTitle={sync.matchedTitle}
          sourceCommentCount={
            rawComments.length > 0 ? rawComments.length : sync.danmakuCount
          }
          sourceDuration={sync.sourceDuration}
          videoDuration={sync.duration}
          danmuSources={sync.danmuSources}
          suggestedOffset={sync.suggestedOffset}
          disabledDanmuSources={sync.disabledDanmuSources}
          onToggleDanmuSource={(platform) =>
            send({ type: 'toggle-danmu-source', platform })
          }
          rawComments={rawComments}
          onSeekToTime={(sec) => send({ type: 'seek', seconds: sec })}
          onCommentsLoaded={(newComments, sourceDuration, meta) =>
            send({
              type: 'comments-loaded',
              comments: newComments,
              sourceDuration,
              meta,
            })
          }
          onReAutoMatch={() => send({ type: 're-auto-match' })}
        />
      )}

      {/* 右侧专注面板 2: 画质、硬解与音字幕 Pro 调校 */}
      {activePanel === 'videoPro' && sync.item && (
        <VideoProPanel
          isOpen
          onClose={() => setActivePanel('none')}
          layoutKey={layoutKey}
          seriesName={sync.item.SeriesName}
          videoAspectRatio={sync.videoAspectRatio}
          isWidescreen={Boolean(sync.isWidescreen)}
          telemetry={sync.telemetry || {}}
          subtitleTracks={sync.subtitleTracks}
          selectedSubtitleId={sync.selectedSubtitleId}
          selectedSecondarySubtitleId={sync.selectedSecondarySubtitleId ?? null}
          onSelectSubtitleTrack={(id) => send({ type: 'select-subtitle', id })}
          onSelectSecondarySubtitleTrack={(id) =>
            send({ type: 'select-secondary-subtitle', id })
          }
          abLoopA={sync.abLoopA ?? null}
          abLoopB={sync.abLoopB ?? null}
          onSetAbLoop={(point) => send({ type: 'set-ab-loop', point })}
          onTakeScreenshot={() => send({ type: 'screenshot' })}
          volume={sync.volume}
          onVolumeChange={(volume) => send({ type: 'volume', volume })}
          hasNextEpisode={Boolean(sync.hasNextEpisode)}
          nextPreloadStatus={sync.nextPreloadStatus ?? null}
          onSubPosPreviewChange={(active) => {
            setIsSubPosPreviewing(active);
            send({ type: 'sub-pos-preview', active });
          }}
        />
      )}

      {/* 右侧专注面板 3: 分集列表与多版本原画源 */}
      {activePanel === 'episodes' && sync.item && (
        <EpisodeDrawer
          isOpen
          onClose={() => setActivePanel('none')}
          currentItemId={sync.item.Id}
          seasons={seasons}
          selectedSeasonId={sync.selectedSeasonId ?? null}
          onSelectSeason={(seasonId) => send({ type: 'select-season', seasonId })}
          episodes={episodes}
          episodesLoading={Boolean(sync.episodesLoading)}
          serverUrl={sync.currentServerUrl}
          onSelectEpisode={(ep) => send({ type: 'select-episode', episodeId: ep.Id })}
          availableMediaSources={availableMediaSources}
          activeMediaSourceId={sync.mediaSource?.Id}
          onSelectMediaSource={(ms) =>
            send({ type: 'select-media-source', mediaSourceId: ms.Id })
          }
          autoPlayNext={playerPreferences.autoPlayNext}
          onToggleAutoPlayNext={(val) =>
            usePlayerStore.getState().updatePlayerPreferences({ autoPlayNext: val })
          }
        />
      )}

      {/* 浮动面板 4: 网络缓冲监控与代理快切 */}
      {activePanel === 'network' && (
        <NetworkProxyPopover
          isOpen
          onClose={() => setActivePanel('none')}
          networkSpeed={sync.networkSpeed}
          speedHistory={sync.speedHistory || []}
          telemetry={sync.telemetry || {}}
          proxyInfo={sync.proxyInfo ?? null}
          proxyOverride={sync.proxyOverride || 'follow'}
          redirectHosts={sync.redirectHosts}
          onChangeProxyOverride={(mode) => send({ type: 'change-proxy-override', mode })}
          onReloadStream={() => send({ type: 'reload-stream' })}
          onOpenProxySettings={() => setIsProxyModalOpen(true)}
        />
      )}

      {/* 居中浮层 5: 实时硬解与媒体技术信息 HUD */}
      {activePanel === 'info' && sync.item && (
        <OverlayPlaybackInfoModalWithLiveTime
          isOpen
          onClose={() => setActivePanel('none')}
          item={sync.item}
          mediaSource={sync.mediaSource ?? null}
          streamUrl={sync.streamUrl ?? null}
          engineType={sync.engineType || 'mpv'}
          duration={sync.duration}
          playbackRate={sync.playbackRate}
          audioTracks={sync.audioTracks}
          subtitleTracks={sync.subtitleTracks}
          selectedAudioId={sync.selectedAudioId}
          selectedSubtitleId={sync.selectedSubtitleId}
          currentServerName={sync.currentServerName}
          danmakuMatchedTitle={sync.matchedTitle}
          danmakuCount={
            rawComments.length > 0 ? rawComments.length : sync.danmakuCount
          }
          danmakuOffset={effectiveOffset}
          networkSpeed={sync.networkSpeed}
          telemetry={sync.telemetry}
          proxyInfo={sync.proxyInfo}
          userAgent={sync.userAgent}
          nextPreloadStatus={sync.nextPreloadStatus ?? null}
          mkvCuesStatus={sync.mkvCuesStatus ?? null}
          mkvCuesStatusDetail={sync.mkvCuesStatusDetail ?? null}
          mkvCuesCoverageSec={sync.mkvCuesCoverageSec ?? null}
        />
      )}

      {/* 居中浮层 6: 快捷键与手势指南 */}
      {activePanel === 'shortcuts' && (
        <ShortcutsModal isOpen onClose={() => setActivePanel('none')} />
      )}

      {/* 详细网络与代理配置弹窗（保存后回传主窗口原地热重载视频流） */}
      {isProxyModalOpen && (
        <NetworkProxyModal
          isOpen
          onClose={() => setIsProxyModalOpen(false)}
          onSaved={() =>
            send({
              type: 'sync-proxy-config',
              config: useAuthStore.getState().globalProxyConfig,
            })
          }
        />
      )}
    </div>
  );
};

export default OsdOverlayPage;
