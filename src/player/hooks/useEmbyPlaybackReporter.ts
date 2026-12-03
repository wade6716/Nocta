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
import { usePlaybackSyncStore } from '../../stores/usePlaybackSyncStore';
import { usePlayerStore } from '../../stores/usePlayerStore';
import { isPlaybackCompleted } from '../../services/crossServerProgressMatcher';
import {
  CrossServerPushReason,
  scheduleCrossServerProgressPush,
} from '../../services/crossServerProgressSync';
import { IPlayerEngine } from '../types';

interface UseEmbyPlaybackReporterParams {
  serverId?: string;
  serverUrl?: string;
  serverAccessToken?: string;
  item: EmbyItem | null;
  mediaSource: EmbyMediaSource | null;
  playSessionId: string | null;
  initialTime: number;
  initialTimeRef: MutableRefObject<number>;
  lastValidTimeRef: MutableRefObject<number>;
  engineRef: MutableRefObject<IPlayerEngine | null>;
}

/**
 * 管理 Emby 播放会话的 Start / 10s Progress / Stopped 全生命周期上报，
 * 并通过 sessionKey 防护切集或引擎重置导致的重复上报与 0 秒冲刷；
 * 同时在安全时机向其他已启用跨服同步的 Emby 服务器异步派发进度更新。
 */
export function useEmbyPlaybackReporter({
  serverId,
  serverUrl,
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
  const tokenRef = useRef(serverAccessToken);
  const lastCrossHeartbeatRef = useRef<{
    itemId: string;
    atMs: number;
    sec: number;
    sentCompleted: boolean;
  }>({ itemId: '', atMs: 0, sec: 0, sentCompleted: false });

  mediaSourceIdRef.current = mediaSource?.Id;
  serverIdRef.current = serverId;
  serverUrlRef.current = serverUrl;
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

  const dispatchCrossServerPush = useCallback(
    (
      sourceServerId: string | undefined,
      targetItem: EmbyItem | null,
      seconds: number,
      reason: CrossServerPushReason,
      sessionKey?: string
    ) => {
      if (!targetItem || !sourceServerId) return;
      const sourceServer = useAuthStore.getState().servers.find((s) => s.id === sourceServerId);
      if (!sourceServer) return;
      const durationSeconds = resolveLiveDurationSeconds(targetItem);
      const completed = isPlaybackCompleted(seconds, durationSeconds);

      if (completed && sessionKey && sentCompletedSessionRef.current === sessionKey && reason === 'stop') {
        return;
      }
      if (completed && sessionKey) {
        sentCompletedSessionRef.current = sessionKey;
      }

      scheduleCrossServerProgressPush({
        sourceServer,
        item: targetItem,
        positionSeconds: seconds,
        durationSeconds,
        completed,
        reason: completed && reason !== 'pause' && reason !== 'seek' ? 'completed' : reason,
      });
    },
    [resolveLiveDurationSeconds]
  );

  useEffect(() => {
    const activeMediaSourceId = mediaSourceIdRef.current;
    const activeUrl = serverUrlRef.current;
    const activeToken = tokenRef.current;
    const sessionServerId = serverId;
    if (!activeUrl || !activeToken || !item || !activeMediaSourceId || !playSessionId) return;

    const itemId = item.Id;
    const sessionItem = item;
    const sessionKey = `${itemId}_${playSessionId}`;
    const startSec =
      initialTimeRef.current > 0 ? initialTimeRef.current : lastValidTimeRef.current;

    lastCrossHeartbeatRef.current = {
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
      },
      activeToken
    ).catch(console.error);

    const interval = window.setInterval(() => {
      const liveUrl = serverUrlRef.current;
      const liveToken = tokenRef.current;
      const liveMediaSourceId = mediaSourceIdRef.current;
      if (!liveUrl || !liveToken || !liveMediaSourceId) return;

      const liveSeconds =
        lastValidTimeRef.current ??
        engineRef.current?.currentTime ??
        usePlayerStore.getState().currentTime;

      reportPlaybackProgress(
        liveUrl,
        {
          itemId,
          mediaSourceId: liveMediaSourceId,
          playSessionId,
          seconds: liveSeconds,
          isPaused: usePlayerStore.getState().paused,
          eventName: 'TimeUpdate',
        },
        liveToken
      ).catch(console.error);

      // 跨服保底心跳与完播即时同步（低频触发，避免对其他服产生高频请求）
      const hb = lastCrossHeartbeatRef.current;
      const durSec = resolveLiveDurationSeconds(sessionItem);
      const completedNow = isPlaybackCompleted(liveSeconds, durSec);
      if (completedNow && !hb.sentCompleted) {
        hb.sentCompleted = true;
        hb.atMs = Date.now();
        hb.sec = liveSeconds;
        dispatchCrossServerPush(sessionServerId, sessionItem, liveSeconds, 'completed', sessionKey);
      } else {
        const heartbeatSec = usePlaybackSyncStore.getState().settings.heartbeatIntervalSec;
        const now = Date.now();
        if (
          heartbeatSec > 0 &&
          now - hb.atMs >= heartbeatSec * 1000 &&
          Math.abs(liveSeconds - hb.sec) >= 30
        ) {
          hb.atMs = now;
          hb.sec = liveSeconds;
          dispatchCrossServerPush(sessionServerId, sessionItem, liveSeconds, 'heartbeat', sessionKey);
        }
      }
    }, 10000);

    return () => {
      window.clearInterval(interval);
      if (reportedStoppedSessionRef.current === sessionKey) {
        return;
      }
      reportedStoppedSessionRef.current = sessionKey;
      const liveUrl = serverUrlRef.current;
      const liveToken = tokenRef.current;
      const liveMediaSourceId = mediaSourceIdRef.current;
      if (!liveUrl || !liveToken || !liveMediaSourceId) return;

      const stopSeconds =
        lastValidTimeRef.current ??
        engineRef.current?.currentTime ??
        usePlayerStore.getState().currentTime;

      reportPlaybackStopped(
        liveUrl,
        {
          itemId,
          mediaSourceId: liveMediaSourceId,
          playSessionId,
          seconds: stopSeconds,
        },
        liveToken
      ).catch(console.error);

      dispatchCrossServerPush(sessionServerId, sessionItem, stopSeconds, 'stop', sessionKey);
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
    dispatchCrossServerPush,
  ]);

  const reportStoppedNow = useCallback(
    async (secondsOverride?: number) => {
      if (!serverUrl || !serverAccessToken || !item || !mediaSource || !playSessionId) return;
      const sessionKey = `${item.Id}_${playSessionId}`;
      reportedStoppedSessionRef.current = sessionKey;
      const stopSeconds =
        secondsOverride ??
        lastValidTimeRef.current ??
        engineRef.current?.currentTime ??
        usePlayerStore.getState().currentTime;

      dispatchCrossServerPush(serverIdRef.current, item, stopSeconds, 'stop', sessionKey);

      await reportPlaybackStopped(
        serverUrl,
        {
          itemId: item.Id,
          mediaSourceId: mediaSource.Id,
          playSessionId,
          seconds: stopSeconds,
        },
        serverAccessToken
      ).catch(() => {});
    },
    [
      serverUrl,
      serverAccessToken,
      item,
      mediaSource?.Id,
      playSessionId,
      lastValidTimeRef,
      engineRef,
      dispatchCrossServerPush,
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
        },
        serverAccessToken
      ).catch(console.error);

      if (eventName === 'Pause') {
        dispatchCrossServerPush(serverIdRef.current, item, seconds, 'pause');
      } else if (eventName === 'Seek') {
        dispatchCrossServerPush(serverIdRef.current, item, seconds, 'seek');
      }
    },
    [serverUrl, serverAccessToken, item, mediaSource?.Id, playSessionId, dispatchCrossServerPush]
  );

  return {
    reportStoppedNow,
    reportEventProgress,
  };
}
