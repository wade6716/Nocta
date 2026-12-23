// src/api/emby/streams.ts

import { httpClient } from '../http';
import {
  buildExternalSubtitleCandidateUrls,
  normalizeSubtitleFormatExtension,
} from '../../player/subtitleTrackUtils';
import { buildEmbyHeaders, normalizeServerUrl } from './headers';
import type {
  EmbyItem,
  EmbyMediaSource,
  EmbyPlaybackInfoResponse,
  MappedTrack,
} from './types';

export async function getPlaybackInfo(
  serverUrl: string,
  userId: string,
  itemId: string,
  accessToken: string
): Promise<EmbyPlaybackInfoResponse> {
  const base = normalizeServerUrl(serverUrl);
  const url = `${base}/emby/Items/${itemId}/PlaybackInfo?UserId=${userId}`;
  const res = await httpClient(url, {
    method: 'POST',
    headers: buildEmbyHeaders(userId, accessToken, { serverUrl: base }),
    body: JSON.stringify({
      DeviceProfile: {
        MaxStreamingBitrate: 200000000,
        DirectPlayProfiles: [
          {
            Container: 'mkv,mp4,avi,mov,ts,m2ts,webm,flv,iso,wmv',
            Type: 'Video',
          },
        ],
      },
      EnableDirectPlay: true,
      EnableDirectStream: true,
      AllowVideoStreamCopy: true,
      AllowAudioStreamCopy: true,
    }),
  });
  if (!res.ok) throw new Error(`获取播放流信息失败: ${res.status}`);
  return res.json();
}

/**
 * 生成直连原始媒体流地址 (100% 原画直传，static=true)
 * 坚决不向 Emby 服务端请求任何实时转码 (VideoCodec/AudioCodec) 或重封装 (MP4 Remux)，保证服务端 0% CPU 额外开销
 */
export function buildDirectStreamUrl(
  serverUrl: string,
  itemId: string,
  mediaSource: EmbyMediaSource,
  playSessionId: string,
  accessToken: string
): string {
  return buildNativeDirectStreamUrl(serverUrl, itemId, mediaSource, playSessionId, accessToken);
}

function isLoopbackOrPrivateHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (
      host === 'localhost' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.local') ||
      host.endsWith('.lan') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^fe80:/i.test(host) ||
      /^f[cd][0-9a-f]{2}:/i.test(host)
    ) {
      return true;
    }
    const match172 = host.match(/^172\.(\d+)\./);
    if (match172) {
      const secondOctet = Number(match172[1]);
      if (secondOctet >= 16 && secondOctet <= 31) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 构造标准 Emby 原画直出接口地址 (/emby/Videos/{itemId}/stream.{ext}?static=true)
 */
export function buildStandardEmbyStaticStreamUrl(
  serverUrl: string,
  itemId: string,
  mediaSource: EmbyMediaSource,
  playSessionId: string,
  accessToken: string
): string {
  const base = normalizeServerUrl(serverUrl);
  const targetItemId = mediaSource.ItemId || itemId;
  const rawContainer = (mediaSource.Container || 'mkv').toLowerCase().split(',')[0].trim();
  const normalizedContainer = rawContainer === 'matroska' ? 'mkv' : rawContainer || 'mkv';
  return `${base}/emby/Videos/${encodeURIComponent(targetItemId)}/stream.${normalizedContainer}?static=true&MediaSourceId=${encodeURIComponent(mediaSource.Id)}&PlaySessionId=${encodeURIComponent(playSessionId)}&api_key=${encodeURIComponent(accessToken)}&X-Emby-Token=${encodeURIComponent(accessToken)}`;
}

/**
 * 生成原生硬解播放器 (libmpv) 直连流地址
 * 100% 原始容器直出 (static=true)，无任何服务端重封装与音频转码，保留 DTS/TrueHD/Atmos 多声道与全画质
 *
 * 注意：对于 `.strm` (`IsRemote: true`) 媒体，服务端入库记录的 `mediaSource.Path` 往往包含过期签名或已下线的网盘穿透节点；
 * 必须优先使用服务端返回的 `DirectStreamUrl`（含相对路径 `/videos/...`）或标准 `/emby/Videos/{id}/stream` 接口，
 * 以便经过 Emby 服务端 302/307 中间件动态重写并重签最新直链。
 */
export function buildNativeDirectStreamUrl(
  serverUrl: string,
  itemId: string,
  mediaSource: EmbyMediaSource,
  playSessionId: string,
  accessToken: string
): string {
  const directCandidate = resolveEmbyDirectStreamCandidate(serverUrl, mediaSource, accessToken);
  if (directCandidate) {
    return directCandidate;
  }
  return buildStandardEmbyStaticStreamUrl(
    serverUrl,
    itemId,
    mediaSource,
    playSessionId,
    accessToken
  );
}

/**
 * 将绝对地址形式的 DirectStreamUrl 重写到目标备用线路 origin（切线热切时避免静默连回旧线路）
 */
export function rebaseMediaSourceForServerUrl(
  mediaSource: EmbyMediaSource,
  targetServerUrl: string
): EmbyMediaSource {
  const raw = mediaSource.DirectStreamUrl?.trim();
  if (!raw || !/^https?:\/\//i.test(raw)) {
    return mediaSource;
  }
  try {
    const srcUrl = new URL(raw);
    const targetBase = new URL(normalizeServerUrl(targetServerUrl));
    const targetPathPrefix = targetBase.pathname.replace(/\/+$/, '');
    let nextPath = srcUrl.pathname;
    if (
      targetPathPrefix &&
      targetPathPrefix !== '/' &&
      !nextPath.toLowerCase().startsWith(`${targetPathPrefix.toLowerCase()}/`)
    ) {
      nextPath = `${targetPathPrefix}${nextPath.startsWith('/') ? '' : '/'}${nextPath}`;
    }
    const rebased = `${targetBase.origin}${nextPath}${srcUrl.search}${srcUrl.hash}`;
    return { ...mediaSource, DirectStreamUrl: rebased };
  } catch {
    return { ...mediaSource, DirectStreamUrl: undefined };
  }
}

/**
 * 解析服务端 PlaybackInfo 返回的 DirectStreamUrl 作为无转码直连地址
 * 严格排除含 VideoCodec/AudioCodec/TranscodingProtocol 的转码流，防止触发服务端转码
 */
export function resolveEmbyDirectStreamCandidate(
  serverUrl: string,
  mediaSource: EmbyMediaSource,
  accessToken: string
): string | null {
  const raw = mediaSource.DirectStreamUrl?.trim();
  if (!raw) return null;

  if (/(?:^|[?&])(VideoCodec|AudioCodec|TranscodingProtocol)=/i.test(raw)) {
    return null;
  }

  let joined: string;
  if (/^https?:\/\//i.test(raw)) {
    joined = raw;
  } else if (raw.startsWith('/')) {
    const base = normalizeServerUrl(serverUrl);
    joined =
      base.toLowerCase().endsWith('/emby') && raw.toLowerCase().startsWith('/emby/')
        ? `${base}${raw.slice(5)}`
        : `${base}${raw}`;
  } else {
    return null;
  }

  if (!/[?&]static=/i.test(joined)) {
    joined += `${joined.includes('?') ? '&' : '?'}static=true`;
  }

  if (accessToken && !/[?&](api_key|X-Emby-Token)=/i.test(joined)) {
    joined += `${joined.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(accessToken)}`;
  }

  return joined;
}

/**
 * 按优先级生成不触发转码的备选直连候选列表（已去重并排除当前失败地址）
 */
export function resolveEmbyFallbackStreamCandidates(
  serverUrl: string,
  itemId: string,
  mediaSource: EmbyMediaSource,
  playSessionId: string,
  accessToken: string,
  currentUrl?: string | null
): string[] {
  const base = normalizeServerUrl(serverUrl);
  const rawCandidates: Array<string | null | undefined> = [
    resolveEmbyDirectStreamCandidate(serverUrl, mediaSource, accessToken),
    buildStandardEmbyStaticStreamUrl(serverUrl, itemId, mediaSource, playSessionId, accessToken),
  ];

  if (mediaSource.IsRemote && mediaSource.Path && /^https?:\/\//i.test(mediaSource.Path)) {
    if (!isLoopbackOrPrivateHost(mediaSource.Path) || isLoopbackOrPrivateHost(base)) {
      rawCandidates.push(mediaSource.Path.trim());
    }
  }

  const seen = new Set<string>();
  const currentTrimmed = currentUrl?.trim();
  const result: string[] = [];
  for (const candidate of rawCandidates) {
    const trimmed = candidate?.trim();
    if (!trimmed || trimmed === currentTrimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function buildExternalSubtitleUrl(
  serverUrl: string,
  itemId: string,
  mediaSourceId: string,
  streamIndex: number,
  codec = 'srt',
  accessToken: string,
  deliveryUrl?: string
): string {
  const candidates = buildExternalSubtitleCandidateUrls(
    serverUrl,
    itemId,
    mediaSourceId,
    { Index: streamIndex, Codec: codec, DeliveryUrl: deliveryUrl, IsExternal: true },
    accessToken
  );
  if (candidates.length > 0) {
    return candidates[0];
  }
  const base = normalizeServerUrl(serverUrl);
  const ext = normalizeSubtitleFormatExtension(codec);
  return `${base}/emby/Videos/${itemId}/${mediaSourceId}/Subtitles/${streamIndex}/Stream.${ext}?api_key=${encodeURIComponent(accessToken)}`;
}

/**
 * 音轨与字幕轨映射算法 (关键避坑点 6)
 * Emby 的 MediaStream.Index 是全局索引，而 libmpv 的 aid/sid 分别从 1 开始独立自增
 */
export function mapStreamTracks(
  serverUrl: string,
  itemId: string,
  mediaSource: EmbyMediaSource,
  accessToken: string
): {
  audioTracks: MappedTrack[];
  subtitleTracks: MappedTrack[];
} {
  const audioTracks: MappedTrack[] = [];
  const subtitleTracks: MappedTrack[] = [];

  const streams = mediaSource.MediaStreams || [];

  let audioCounter = 1;
  let internalSubCounter = 1;

  for (const stream of streams) {
    if (stream.Type === 'Audio') {
      audioTracks.push({
        id: `audio-${stream.Index}`,
        type: 'audio',
        mpvId: audioCounter++, // 对应 mpv 的 aid
        title: stream.DisplayTitle || stream.Language || `音轨 ${audioCounter - 1}`,
        language: stream.Language || stream.DisplayLanguage,
        codec: stream.Codec,
        isExternal: false,
        isDefault: !!stream.IsDefault,
        originalIndex: stream.Index,
      });
    } else if (stream.Type === 'Subtitle') {
      if (stream.IsExternal) {
        // 外挂字幕：优先复用 Emby DeliveryUrl 并规范化 subrip->srt / webvtt->vtt，同时保留候选回退 URL 列表
        const candidateUrls = buildExternalSubtitleCandidateUrls(
          serverUrl,
          itemId,
          mediaSource.Id,
          stream,
          accessToken
        );
        const subUrl =
          candidateUrls[0] ||
          buildExternalSubtitleUrl(
            serverUrl,
            itemId,
            mediaSource.Id,
            stream.Index,
            stream.Codec || 'srt',
            accessToken,
            stream.DeliveryUrl
          );
        subtitleTracks.push({
          id: `sub-${stream.Index}`,
          type: 'subtitle',
          mpvId: subUrl,
          title: stream.DisplayTitle || `外挂字幕 (${stream.Language || '未知'})`,
          language: stream.Language || stream.DisplayLanguage,
          codec: stream.Codec,
          isExternal: true,
          isDefault: !!stream.IsDefault,
          originalIndex: stream.Index,
          externalUrls: candidateUrls.length > 0 ? candidateUrls : [subUrl],
        });
      } else {
        // 内封字幕：对应 mpv 的 sid
        subtitleTracks.push({
          id: `sub-${stream.Index}`,
          type: 'subtitle',
          mpvId: internalSubCounter++,
          title: stream.DisplayTitle || stream.Language || `内封字幕 ${internalSubCounter - 1}`,
          language: stream.Language || stream.DisplayLanguage,
          codec: stream.Codec,
          isExternal: false,
          isDefault: !!stream.IsDefault,
          originalIndex: stream.Index,
        });
      }
    }
  }

  return { audioTracks, subtitleTracks };
}

