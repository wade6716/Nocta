import { MutableRefObject, useEffect, useRef, useState } from 'react';
import { osdOverlayCommands } from '../../bridge/tauriCommands';
import { emit, listen } from '@tauri-apps/api/event';
import { FormattedDanmakuItem, RawDanmuComment } from '../../api/danmuClient';
import {
  OSD_OVERLAY_COMMAND_EVENT,
  OSD_OVERLAY_RAW_COMMENTS_EVENT,
  OSD_OVERLAY_READY_EVENT,
  OSD_OVERLAY_SYNC_EVENT,
  OSD_OVERLAY_TICK_EVENT,
  OsdCommand,
  OsdSyncPayload,
  OsdTickPayload,
} from '../osdOverlaySync';

interface UseMacOsdOverlaySyncParams {
  canUseMacOsdOverlay: boolean;
  isFullscreen: boolean;
  videoError: string | null;
  syncPayload: OsdSyncPayload | null;
  instantSyncKey: string;
  liveTimeRef: MutableRefObject<number>;
  formattedComments?: FormattedDanmakuItem[];
  rawComments: RawDanmuComment[];
  onCommand: (cmd: OsdCommand) => void;
}

/**
 * macOS 原生全屏下 `osd-overlay` 透明浮层窗口的生命周期管理与状态双向同步。
 * 采用双通道同步：200ms 高频仅广播轻量 `osd:tick` (<300B)，完整 `osd:sync` 仅在状态变更或浮层就绪时推送。
 */
export function useMacOsdOverlaySync({
  canUseMacOsdOverlay,
  isFullscreen,
  videoError,
  syncPayload,
  instantSyncKey,
  liveTimeRef,
  rawComments,
  onCommand,
}: UseMacOsdOverlaySyncParams) {
  const [osdOverlayActive, setOsdOverlayActive] = useState(false);

  const osdSyncPayloadRef = useRef<OsdSyncPayload | null>(null);
  const osdRawCommentsRef = useRef<RawDanmuComment[]>([]);
  const osdCommandHandlerRef = useRef<(cmd: OsdCommand) => void>(() => {});

  osdSyncPayloadRef.current = syncPayload;
  osdRawCommentsRef.current = rawComments;
  osdCommandHandlerRef.current = onCommand;

  useEffect(() => {
    if (!canUseMacOsdOverlay) {
      setOsdOverlayActive(false);
      return;
    }

    let cancelled = false;
    if (isFullscreen && !videoError) {
      osdOverlayCommands.open()
        .then(() => {
          if (cancelled) {
            osdOverlayCommands.close().catch(() => {});
            return;
          }
          setOsdOverlayActive(true);
        })
        .catch((err) => {
          console.warn('[OSD Overlay] open failed:', err);
          setOsdOverlayActive(false);
        });
    } else {
      osdOverlayCommands.close().catch(() => {});
      setOsdOverlayActive(false);
    }

    return () => {
      cancelled = true;
    };
  }, [canUseMacOsdOverlay, isFullscreen, videoError]);

  useEffect(() => {
    if (!canUseMacOsdOverlay) return;
    return () => {
      osdOverlayCommands.close().catch(() => {});
    };
  }, [canUseMacOsdOverlay]);

  const lastSyncedKeyRef = useRef<string | null>(null);
  const lastSyncedStoreRevisionRef = useRef<number>(-1);
  const lastSyncedDanmuRevisionRef = useRef<number>(-1);
  const lastSyncedAuthRevisionRef = useRef<number>(-1);
  const shouldOpenOverlay = Boolean(canUseMacOsdOverlay && isFullscreen && !videoError);

  const buildOutgoingSyncPayload = (
    payload: OsdSyncPayload,
    forceFullStore: boolean
  ): OsdSyncPayload => {
    const rev = payload.storeSnapshot?.revision ?? 0;
    const includeStore = forceFullStore || rev !== lastSyncedStoreRevisionRef.current;
    if (includeStore && payload.storeSnapshot) {
      lastSyncedStoreRevisionRef.current = rev;
    }

    const danmuRev = payload.danmuStoreSnapshot?.revision ?? 0;
    const includeDanmu = forceFullStore || danmuRev !== lastSyncedDanmuRevisionRef.current;
    if (includeDanmu && payload.danmuStoreSnapshot) {
      lastSyncedDanmuRevisionRef.current = danmuRev;
    }

    const authRev = payload.authStoreSnapshot?.revision ?? 0;
    const includeAuth = forceFullStore || authRev !== lastSyncedAuthRevisionRef.current;
    if (includeAuth && payload.authStoreSnapshot) {
      lastSyncedAuthRevisionRef.current = authRev;
    }

    return {
      ...payload,
      currentTime: liveTimeRef.current ?? payload.currentTime,
      storeSnapshot: includeStore ? payload.storeSnapshot : undefined,
      danmuStoreSnapshot: includeDanmu ? payload.danmuStoreSnapshot : undefined,
      authStoreSnapshot: includeAuth ? payload.authStoreSnapshot : undefined,
    };
  };

  // 先注册 osd:ready 监听再打开浮层窗口，消除 open() 早于监听注册导致的握手丢包竞态
  useEffect(() => {
    if (!shouldOpenOverlay) return;
    let disposed = false;
    const unlistenReady = listen(OSD_OVERLAY_READY_EVENT, () => {
      if (disposed) return;
      const payload = osdSyncPayloadRef.current;
      if (payload) {
        void emit(OSD_OVERLAY_SYNC_EVENT, buildOutgoingSyncPayload(payload, true));
      }
      void emit(OSD_OVERLAY_RAW_COMMENTS_EVENT, osdRawCommentsRef.current);
    });
    return () => {
      disposed = true;
      unlistenReady.then((unlisten) => unlisten());
    };
  }, [shouldOpenOverlay, liveTimeRef]);

  useEffect(() => {
    if (!osdOverlayActive) {
      lastSyncedKeyRef.current = null;
      lastSyncedStoreRevisionRef.current = -1;
      lastSyncedDanmuRevisionRef.current = -1;
      lastSyncedAuthRevisionRef.current = -1;
      return;
    }

    const pushFullSync = (forceFullStore = true) => {
      const payload = osdSyncPayloadRef.current;
      if (!payload) return;
      void emit(OSD_OVERLAY_SYNC_EVENT, buildOutgoingSyncPayload(payload, forceFullStore));
    };

    const pushTick = () => {
      const payload = osdSyncPayloadRef.current;
      if (!payload) return;
      const t = payload.telemetry;
      const tick: OsdTickPayload = {
        currentTime: liveTimeRef.current ?? payload.currentTime,
        duration: payload.duration,
        paused: payload.paused,
        playbackRate: payload.playbackRate,
        networkSpeed: payload.networkSpeed,
        speedHistory: payload.speedHistory || [],
        isLoading: payload.isLoading,
        isBuffering: Boolean(payload.isBuffering),
        hasFirstFrame: payload.hasFirstFrame !== false,
        telemetry: {
          isSeeking: t?.isSeeking,
          bufferedEnd: t?.bufferedEnd,
          cacheDuration: t?.cacheDuration,
          cacheForwardBytes: t?.cacheForwardBytes,
          fps: t?.fps,
          droppedFrames: t?.droppedFrames,
          streamPos: t?.streamPos,
          fileSize: t?.fileSize,
          seekable: t?.seekable,
          partiallySeekable: t?.partiallySeekable,
          currentDemuxer: t?.currentDemuxer,
        },
        showSkipIntro: Boolean(payload.showSkipIntro),
        autoNextCountdown: payload.autoNextCountdown ?? null,
        outroToast: payload.outroToast,
      };
      void emit(OSD_OVERLAY_TICK_EVENT, tick);
    };

    pushFullSync(true);
    lastSyncedKeyRef.current = instantSyncKey;
    const timer = window.setInterval(pushTick, 200);

    return () => {
      window.clearInterval(timer);
    };
  }, [osdOverlayActive, liveTimeRef]);

  // 关键交互状态/元数据变化时零延迟推送 `osd:sync`（仅在 Store 修订号变动时附带大体积 storeSnapshot）
  useEffect(() => {
    if (!osdOverlayActive) return;
    if (lastSyncedKeyRef.current === instantSyncKey) return;
    lastSyncedKeyRef.current = instantSyncKey;
    const payload = osdSyncPayloadRef.current;
    if (!payload) return;
    void emit(OSD_OVERLAY_SYNC_EVENT, buildOutgoingSyncPayload(payload, false));
  }, [osdOverlayActive, instantSyncKey, liveTimeRef]);

  // 仅同步一次原始弹幕；浮层侧自行在 Web Worker 内按同步的 danmakuSettings 格式化，消除重复大包 IPC
  useEffect(() => {
    if (!osdOverlayActive) return;
    void emit(OSD_OVERLAY_RAW_COMMENTS_EVENT, rawComments);
  }, [osdOverlayActive, rawComments]);

  useEffect(() => {
    if (!osdOverlayActive) return;
    const unlisten = listen<OsdCommand>(OSD_OVERLAY_COMMAND_EVENT, (event) => {
      osdCommandHandlerRef.current(event.payload);
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [osdOverlayActive]);

  return { osdOverlayActive };
}
