// src/api/emby/playbackReport.ts

import { httpClient } from '../http';
import { buildEmbyHeaders, normalizeServerUrl } from './headers';
import { secondsToTicks } from './types';

export async function reportPlaybackStart(
  serverUrl: string,
  params: {
    itemId: string;
    mediaSourceId: string;
    playSessionId: string;
    seconds: number;
    userId?: string;
  },
  accessToken: string
) {
  const base = normalizeServerUrl(serverUrl);
  return httpClient(`${base}/emby/Sessions/Playing`, {
    method: 'POST',
    headers: buildEmbyHeaders(params.userId, accessToken, { serverUrl: base }),
    body: JSON.stringify({
      ItemId: params.itemId,
      MediaSourceId: params.mediaSourceId,
      PlaySessionId: params.playSessionId,
      PositionTicks: secondsToTicks(params.seconds),
    }),
  });
}

/**
 * 播放进度心跳与事件上报 (POST /emby/Sessions/Playing/Progress)
 * 播放中每 10 秒、暂停、恢复、Seek 时调用
 */
export async function reportPlaybackProgress(
  serverUrl: string,
  params: {
    itemId: string;
    mediaSourceId: string;
    playSessionId: string;
    seconds: number;
    isPaused: boolean;
    eventName?: 'TimeUpdate' | 'Pause' | 'Unpause' | 'Seek';
    userId?: string;
  },
  accessToken: string
) {
  const base = normalizeServerUrl(serverUrl);
  return httpClient(`${base}/emby/Sessions/Playing/Progress`, {
    method: 'POST',
    headers: buildEmbyHeaders(params.userId, accessToken, { serverUrl: base }),
    body: JSON.stringify({
      ItemId: params.itemId,
      MediaSourceId: params.mediaSourceId,
      PlaySessionId: params.playSessionId,
      PositionTicks: secondsToTicks(params.seconds),
      IsPaused: params.isPaused,
      EventName: params.eventName || 'TimeUpdate',
    }),
  });
}

/**
 * 播放停止上报 (POST /emby/Sessions/Playing/Stopped)
 * 切集或关闭播放页前必调，确保 Emby 控制台与继续观看同步刷新
 */
export async function reportPlaybackStopped(
  serverUrl: string,
  params: {
    itemId: string;
    mediaSourceId: string;
    playSessionId: string;
    seconds: number;
    userId?: string;
  },
  accessToken: string
) {
  const base = normalizeServerUrl(serverUrl);
  return httpClient(`${base}/emby/Sessions/Playing/Stopped`, {
    method: 'POST',
    headers: buildEmbyHeaders(params.userId, accessToken, { serverUrl: base }),
    body: JSON.stringify({
      ItemId: params.itemId,
      MediaSourceId: params.mediaSourceId,
      PlaySessionId: params.playSessionId,
      PositionTicks: secondsToTicks(params.seconds),
    }),
  });
}
