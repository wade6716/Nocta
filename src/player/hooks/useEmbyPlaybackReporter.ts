import { MutableRefObject, useCallback, useEffect, useRef } from 'react';
import {
  EmbyItem,
  EmbyMediaSource,
  reportPlaybackProgress,
  reportPlaybackStart,
  reportPlaybackStopped,
  ticksToSeconds,
} from '../../api/embyClient';
import { useAuthStore } from '../../stores/useAuthStore';
import { usePlayerStore } from '../../stores/usePlayerStore';
import { usePlaybackTimeStore } from '../../stores/usePlaybackTimeStore';
import { isPlaybackCompleted } from '../../services/watchHistoryLedger';
import { recordLocalWatchProgress } from '../../services/watchHistoryRecorder';
import { IPlayerEngine } from '../types';

interface UseEmbyPlaybackReporterParams {
  serverId?: string;
  serverUrl?: string;
  serverUserId?: string;
  serverAccessToken?: string;
  item: EmbyItem | null;
  mediaSource: EmbyMediaSource | null;
  playSessionId: string | null;
  initialTime: number;
  initialTimeRef: MutableRefObject<number>;
  lastValidTimeRef: MutableRefObject<number>;
  engineRef: MutableRefObject<IPlayerEngine | null>;
}

const LOCAL_HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * 管理 Emby 播放会话的 Start / 10s Progress / Stopped 全生命周期上报，
 * 并通过 sessionKey 防护切集或引擎重置导致的重复上报与 0 秒冲刷；
 * 同时在安全时机写入本地通用观影进度账本（仅停播/切集/完播时触发一次 WebDAV/S3 同步）。
 */
export function useEmbyPlaybackReporter({
  serverId,
  serverUrl,
  serverUserId,
  serverAccessToken,
  item,
  mediaSource,
  playSessionId,
  initialTime,
  initialTimeRef,
  lastValidTimeRef,
  engineRef,
}: UseEmbyPlaybackReporterParams) {
  const reportedStoppedSessionRef = useRef<string | null>(null);
  const sentCompletedSessionRef = useRef<string | null>(null);
  const mediaSourceIdRef = useRef(mediaSource?.Id);
  const serverIdRef = useRef(serverId);
  const serverUrlRef = useRef(serverUrl);
  const userIdRef = useRef(serverUserId);
  const tokenRef = useRef(serverAccessToken);
  const lastLedgerHeartbeatRef = useRef<{
    itemId: string;
    atMs: number;
    sec: number;
    sentCompleted: boolean;
  }>({ itemId: '', atMs: 0, sec: 0, sentCompleted: false });

  mediaSourceIdRef.current = mediaSource?.Id;
  serverIdRef.current = serverId;
  serverUrlRef.current = serverUrl;
  userIdRef.current = serverUserId;
  tokenRef.current = serverAccessToken;

  const resolveLiveDurationSeconds = useCallback(
    (targetItem: EmbyItem | null): number | undefined => {
      const engineDur = engineRef.current?.duration;
      if (engineDur && Number.isFinite(engineDur) && engineDur > 0) return engineDur;
      const storeDur = usePlayerStore.getState().duration;
      if (storeDur && Number.isFinite(storeDur) && storeDur > 0) return storeDur;
      if (targetItem?.RunTimeTicks && targetItem.RunTimeTicks > 0) {
        return ticksToSeconds(targetItem.RunTimeTicks);
      }
      return undefined;
    },
    [engineRef]
  );

  const recordToLocalLedger = useCallback(
    (
      sourceServerId: string | undefined,
      targetItem: EmbyItem | null,
      seconds: number,
      options: { triggerCloudSync: boolean; isStopEvent?: boolean; sessionKey?: string }
    ) => {
      if (!targetItem || !sourceServerId) return;
      const sourceServer = useAuthStore.getState().servers.find((s) => s.id === sourceServerId);
      if (!sourceServer) return;
      const durationSeconds = resolveLiveDurationSeconds(targetItem);
      const completed = isPlaybackCompleted(seconds, durationSeconds);

      if (
        completed &&
        options.isStopEvent &&
        options.sessionKey &&
        sentCompletedSessionRef.current === options.sessionKey
      ) {
        return;
      }
      if (completed && options.sessionKey) {
        sentCompletedSessionRef.current = options.sessionKey;
      }

      void recordLocalWatchProgress({
        server: sourceServer,
        item: targetItem,
        positionSeconds: seconds,
        durationSeconds,
        completed,
        triggerCloudSync: options.triggerCloudSync,
      });
    },
    [resolveLiveDurationSeconds]
  );

  useEffect(() => {
    const activeMediaSourceId = mediaSourceIdRef.current;
    const activeUrl = serverUrlRef.current;
    const activeUserId = userIdRef.current;
    const activeToken = tokenRef.current;
    const sessionServerId = serverId;
    if (!activeUrl || !activeToken || !item || !activeMediaSourceId || !playSessionId) return;

    const itemId = item.Id;
    const sessionItem = item;
    const sessionKey = `${itemId}_${playSessionId}`;
    const startSec =
      initialTimeRef.current > 0 ? initialTimeRef.current : lastValidTimeRef.current;

    lastLedgerHeartbeatRef.current = {
      itemId,
      atMs: Date.now(),
      sec: startSec,
      sentCompleted: false,
    };

    reportPlaybackStart(
      activeUrl,
      {
        itemId,
        mediaSourceId: activeMediaSourceId,
        playSessionId,
        seconds: startSec,
        userId: activeUserId,
      },
      activeToken
    ).catch(console.error);

    const interval = window.setInterval(() => {
      const liveUrl = serverUrlRef.current;
      const liveUserId = userIdRef.current;
      const liveToken = tokenRef.current;
      const liveMediaSourceId = mediaSourceIdRef.current;
      if (!liveUrl || !liveToken || !liveMediaSourceId) return;

      const liveSeconds =
        lastValidTimeRef.current ??
        engineRef.current?.currentTime ??
        usePlaybackTimeStore.getState().currentTime;

      reportPlaybackProgress(
        liveUrl,
        {
          itemId,
          mediaSourceId: liveMediaSourceId,
          playSessionId,
          seconds: liveSeconds,
          isPaused: usePlayerStore.getState().paused,
          eventName: 'TimeUpdate',
          userId: liveUserId,
        },
        liveToken
      ).catch(console.error);

      // 本地账本周期保底落盘（仅写 localStorage，完播时触发一次 WebDAV 同步）
      const hb = lastLedgerHeartbeatRef.current;
      const durSec = resolveLiveDurationSeconds(sessionItem);
      const completedNow = isPlaybackCompleted(liveSeconds, durSec);
      if (completedNow && !hb.sentCompleted) {
        hb.sentCompleted = true;
        hb.atMs = Date.now();
        hb.sec = liveSeconds;
        recordToLocalLedger(sessionServerId, sessionItem, liveSeconds, {
          triggerCloudSync: true,
          sessionKey,
        });
      } else {
        const now = Date.now();
        if (
          now - hb.atMs >= LOCAL_HEARTBEAT_INTERVAL_MS &&
          Math.abs(liveSeconds - hb.sec) >= 20
        ) {
          hb.atMs = now;
          hb.sec = liveSeconds;
          recordToLocalLedger(sessionServerId, sessionItem, liveSeconds, {
            triggerCloudSync: false,
            sessionKey,
          });
        }
      }
    }, 10000);

    return () => {
      window.clearInterval(interval);
      if (reportedStoppedSessionRef.current === sessionKey) {
        return;
      }
      reportedStoppedSessionRef.current = sessionKey;
      const liveUrl = activeUrl || serverUrlRef.current;
      const liveUserId = activeUserId || userIdRef.current;
      const liveToken = activeToken || tokenRef.current;
      const liveMediaSourceId = activeMediaSourceId || mediaSourceIdRef.current;
      if (!liveUrl || !liveToken || !liveMediaSourceId) return;

      const stopSeconds =
        lastValidTimeRef.current ??
        engineRef.current?.currentTime ??
        usePlaybackTimeStore.getState().currentTime;

      reportPlaybackStopped(
        liveUrl,
        {
          itemId,
          mediaSourceId: liveMediaSourceId,
          playSessionId,
          seconds: stopSeconds,
          userId: liveUserId,
        },
        liveToken
      ).catch(console.error);

      recordToLocalLedger(sessionServerId, sessionItem, stopSeconds, {
        triggerCloudSync: true,
        isStopEvent: true,
        sessionKey,
      });
    };
  }, [
    serverId,
    item?.Id,
    playSessionId,
    initialTime,
    initialTimeRef,
    lastValidTimeRef,
    engineRef,
    resolveLiveDurationSeconds,
    recordToLocalLedger,
  ]);

  const reportStoppedNow = useCallback(
    async (secondsOverride?: number) => {
      if (!serverUrl || !serverAccessToken || !item || !mediaSource || !playSessionId) return;
      const sessionKey = `${item.Id}_${playSessionId}`;
      if (reportedStoppedSessionRef.current === sessionKey) return;
      reportedStoppedSessionRef.current = sessionKey;
      const stopSeconds =
        secondsOverride ??
        lastValidTimeRef.current ??
        engineRef.current?.currentTime ??
        usePlaybackTimeStore.getState().currentTime;

      recordToLocalLedger(serverIdRef.current, item, stopSeconds, {
        triggerCloudSync: true,
        isStopEvent: true,
        sessionKey,
      });

      await reportPlaybackStopped(
        serverUrl,
        {
          itemId: item.Id,
          mediaSourceId: mediaSource.Id,
          playSessionId,
          seconds: stopSeconds,
          userId: serverUserId,
        },
        serverAccessToken
      ).catch(() => {});
    },
    [
      serverUrl,
      serverUserId,
      serverAccessToken,
      item,
      mediaSource?.Id,
      playSessionId,
      lastValidTimeRef,
      engineRef,
      recordToLocalLedger,
    ]
  );

  const reportEventProgress = useCallback(
    (seconds: number, isPaused: boolean, eventName: 'Pause' | 'Unpause' | 'Seek') => {
      if (!serverUrl || !serverAccessToken || !item || !mediaSource || !playSessionId) return;
      reportPlaybackProgress(
        serverUrl,
        {
          itemId: item.Id,
          mediaSourceId: mediaSource.Id,
          playSessionId,
          seconds,
          isPaused,
          eventName,
          userId: serverUserId,
        },
        serverAccessToken
      ).catch(console.error);

      if (eventName === 'Pause' || eventName === 'Seek') {
        recordToLocalLedger(serverIdRef.current, item, seconds, {
          triggerCloudSync: false,
        });
      }
    },
    [
      serverUrl,
      serverUserId,
      serverAccessToken,
      item,
      mediaSource?.Id,
      playSessionId,
      recordToLocalLedger,
    ]
  );

  return {
    reportStoppedNow,
    reportEventProgress,
  };
}
