// src/api/emby/streams.ts

import { httpClient } from '../http';
import {
  buildExternalSubtitleCandidateUrls,
  formatSubtitleCodecLabel,
  normalizeSubtitleFormatExtension,
} from '../../player/subtitleTrackUtils';
import { buildEmbyHeaders, normalizeServerUrl } from './headers';
import type {
  EmbyItem,
  EmbyMediaSource,
  EmbyMediaStream,
  EmbyPlaybackInfoResponse,
  MappedTrack,
} from './types';

const DIRECT_SUBTITLE_FORMATS = [
  'srt',
  'subrip',
  'ass',
  'ssa',
  'vtt',
  'webvtt',
  'sub',
  'smi',
  'pgssub',
  'dvdsub',
  'ttml',
  'lrc',
  'mov_text',
  'tx3g',
] as const;

/**
 * 构造 100% 零转码原画直出 PlaybackInfo 请求体：
 * - 显式声明 SubtitleProfiles（External + Embed），促使 Emby/Jellyfin 直接返回外挂字幕 DeliveryUrl
 *   而非将其标记为 Encode/转码烧录；
 * - 严禁声明任何 TranscodingProfiles，严格维持零转码直出红线。
 */
export function buildPlaybackInfoRequestBody() {
  return {
    DeviceProfile: {
      MaxStreamingBitrate: 200000000,
      DirectPlayProfiles: [
        {
          Container: 'mkv,mp4,avi,mov,ts,m2ts,webm,flv,iso,wmv',
          Type: 'Video',
        },
      ],
      SubtitleProfiles: [
        ...DIRECT_SUBTITLE_FORMATS.map((Format) => ({ Format, Method: 'External' as const })),
        ...DIRECT_SUBTITLE_FORMATS.map((Format) => ({ Format, Method: 'Embed' as const })),
      ],
    },
    EnableDirectPlay: true,
    EnableDirectStream: true,
    AllowVideoStreamCopy: true,
    AllowAudioStreamCopy: true,
  };
}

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
    body: JSON.stringify(buildPlaybackInfoRequestBody()),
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
  accessToken: string,
  knownLineUrls?: string[]
): string {
  return buildNativeDirectStreamUrl(
    serverUrl,
    itemId,
    mediaSource,
    playSessionId,
    accessToken,
    knownLineUrls
  );
}

interface ParsedLineBase {
  origin: string;
  pathPrefix: string;
}

function parseKnownLineBases(lineUrls: Array<string | undefined | null>): ParsedLineBase[] {
  const seen = new Set<string>();
  const bases: ParsedLineBase[] = [];
  for (const raw of lineUrls) {
    if (!raw || !raw.trim()) continue;
    try {
      const normalized = normalizeServerUrl(raw);
      const parsed = new URL(normalized);
      const rawPrefix = parsed.pathname.replace(/\/+$/, '');
      const pathPrefix = rawPrefix === '/' ? '' : rawPrefix;
      const key = `${parsed.origin.toLowerCase()}|${pathPrefix.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bases.push({ origin: parsed.origin, pathPrefix });
    } catch {
      // ignore invalid URL
    }
  }
  // 最长子路径前缀优先匹配，确保准确剥离源线路子路径
  bases.sort((a, b) => b.pathPrefix.length - a.pathPrefix.length);
  return bases;
}

function matchKnownLineBase(srcUrl: URL, knownBases: ParsedLineBase[]): ParsedLineBase | null {
  const srcOriginLower = srcUrl.origin.toLowerCase();
  const srcPathLower = srcUrl.pathname.toLowerCase();

  for (const base of knownBases) {
    if (base.origin.toLowerCase() !== srcOriginLower) continue;
    if (!base.pathPrefix) return base;
    const prefixLower = base.pathPrefix.toLowerCase();
    if (srcPathLower === prefixLower || srcPathLower.startsWith(`${prefixLower}/`)) {
      return base;
    }
  }

  for (const base of knownBases) {
    if (base.origin.toLowerCase() === srcOriginLower) {
      return { origin: base.origin, pathPrefix: '' };
    }
  }

  return null;
}

function hasSearchParamCaseInsensitive(params: URLSearchParams, names: string[]): boolean {
  const targets = new Set(names.map((n) => n.toLowerCase()));
  for (const key of params.keys()) {
    if (targets.has(key.toLowerCase())) return true;
  }
  return false;
}

function stripLeadingPathPrefix(pathname: string, prefix: string): string {
  if (!prefix) return pathname || '/';
  const lowerPath = pathname.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();
  if (lowerPath === lowerPrefix) return '/';
  if (lowerPath.startsWith(`${lowerPrefix}/`)) {
    const rest = pathname.slice(prefix.length);
    return rest.startsWith('/') ? rest : `/${rest}`;
  }
  return pathname || '/';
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
  accessToken: string,
  knownLineUrls?: string[]
): string {
  const directCandidate = resolveEmbyDirectStreamCandidate(
    serverUrl,
    mediaSource,
    accessToken,
    knownLineUrls
  );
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

const THIRD_PARTY_SIGNATURE_QUERY_KEYS = [
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'ossaccesskeyid',
  'q-signature',
  'q-sign-algorithm',
  'x-cos-security-token',
  'signature',
  'auth_key',
];

function isLikelyEmbyOriginStreamUrl(url: URL): boolean {
  if (hasSearchParamCaseInsensitive(url.searchParams, THIRD_PARTY_SIGNATURE_QUERY_KEYS)) {
    return false;
  }
  return /(?:^|\/)(?:emby\/)?videos\/[^/]+\/stream(?:\.[^/?#]+)?$/i.test(url.pathname);
}

/**
 * 将绝对地址形式的 DirectStreamUrl 重写到目标备用线路 origin（切线热切时避免静默连回旧线路）
 * - 传入 knownLineUrls 时严格校验原地址 origin 必须属于该服务器已配置的任一线路，避免误篡改外部 CDN / S3 签名直链；
 * - 未传 knownLineUrls 时（兼容旧 2 参调用）仅对同 origin 或无第三方签名参数的标准 Emby /Videos/{id}/stream 路径执行重写；
 * - 切换子路径部署线路时先剥离源线路子路径前缀，再拼接目标线路前缀并保留查询参数与 #fragment。
 */
export function rebaseMediaSourceForServerUrl(
  mediaSource: EmbyMediaSource,
  targetServerUrl: string,
  knownLineUrls?: string[]
): EmbyMediaSource {
  const raw = mediaSource.DirectStreamUrl?.trim();
  if (!raw || !/^https?:\/\//i.test(raw)) {
    return mediaSource;
  }
  try {
    const srcUrl = new URL(raw);
    const targetBase = new URL(normalizeServerUrl(targetServerUrl));
    const hasExplicitKnownLines = Array.isArray(knownLineUrls) && knownLineUrls.length > 0;
    const knownBases = parseKnownLineBases(
      hasExplicitKnownLines ? [targetServerUrl, ...knownLineUrls] : [targetServerUrl]
    );
    const matchedSourceBase = matchKnownLineBase(srcUrl, knownBases);
    if (!matchedSourceBase && (hasExplicitKnownLines || !isLikelyEmbyOriginStreamUrl(srcUrl))) {
      // 外部第三方 CDN / S3 签名地址不属于服务器自身线路，保持原样避免破坏签名或误指 Emby 导致 404
      return mediaSource;
    }

    const strippedPath = matchedSourceBase
      ? stripLeadingPathPrefix(srcUrl.pathname, matchedSourceBase.pathPrefix)
      : srcUrl.pathname || '/';
    const rawTargetPrefix = targetBase.pathname.replace(/\/+$/, '');
    const targetPathPrefix = rawTargetPrefix === '/' ? '' : rawTargetPrefix;

    let nextPath = strippedPath;
    if (targetPathPrefix) {
      if (
        targetPathPrefix.toLowerCase().endsWith('/emby') &&
        nextPath.toLowerCase().startsWith('/emby/')
      ) {
        nextPath = `${targetPathPrefix}${nextPath.slice(5)}`;
      } else if (
        !nextPath.toLowerCase().startsWith(`${targetPathPrefix.toLowerCase()}/`) &&
        nextPath.toLowerCase() !== targetPathPrefix.toLowerCase()
      ) {
        nextPath = `${targetPathPrefix}${nextPath.startsWith('/') ? '' : '/'}${nextPath}`;
      }
    }

    const rebased = `${targetBase.origin}${nextPath}${srcUrl.search}${srcUrl.hash}`;
    return { ...mediaSource, DirectStreamUrl: rebased };
  } catch {
    return { ...mediaSource, DirectStreamUrl: undefined };
  }
}

/**
 * 解析服务端 PlaybackInfo 返回的 DirectStreamUrl 作为无转码直连地址
 * 严格排除含 VideoCodec/AudioCodec/TranscodingProtocol 的转码流，防止触发服务端转码；
 * 对外部跨域绝对直链（如预签名 S3/OSS/CDN）严禁附加 api_key / static=true，防止凭据泄露与破坏签名。
 */
export function resolveEmbyDirectStreamCandidate(
  serverUrl: string,
  mediaSource: EmbyMediaSource,
  accessToken: string,
  knownLineUrls?: string[]
): string | null {
  const raw = mediaSource.DirectStreamUrl?.trim();
  if (!raw) return null;

  if (/(?:^|[?&])(VideoCodec|AudioCodec|TranscodingProtocol)=/i.test(raw)) {
    return null;
  }

  let parsed: URL;
  let belongsToServerLine = false;

  if (/^https?:\/\//i.test(raw)) {
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (
      hasSearchParamCaseInsensitive(parsed.searchParams, [
        'VideoCodec',
        'AudioCodec',
        'TranscodingProtocol',
      ])
    ) {
      return null;
    }
    const knownBases = parseKnownLineBases(
      knownLineUrls && knownLineUrls.length > 0 ? [serverUrl, ...knownLineUrls] : [serverUrl]
    );
    belongsToServerLine = matchKnownLineBase(parsed, knownBases) !== null;
    if (!belongsToServerLine) {
      // 跨域外部直链直接原样返回，避免附加 Emby 令牌或破坏第三方签名参数
      return raw;
    }
  } else if (raw.startsWith('/')) {
    const base = normalizeServerUrl(serverUrl);
    const joined =
      base.toLowerCase().endsWith('/emby') && raw.toLowerCase().startsWith('/emby/')
        ? `${base}${raw.slice(5)}`
        : `${base}${raw}`;
    try {
      parsed = new URL(joined);
    } catch {
      return null;
    }
    belongsToServerLine = true;
  } else {
    return null;
  }

  if (belongsToServerLine) {
    if (!hasSearchParamCaseInsensitive(parsed.searchParams, ['static'])) {
      parsed.searchParams.set('static', 'true');
    }
    if (
      accessToken &&
      !hasSearchParamCaseInsensitive(parsed.searchParams, ['api_key', 'X-Emby-Token'])
    ) {
      parsed.searchParams.set('api_key', accessToken);
    }
  }

  return parsed.toString();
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
  currentUrl?: string | null,
  knownLineUrls?: string[]
): string[] {
  const base = normalizeServerUrl(serverUrl);
  const rawCandidates: Array<string | null | undefined> = [
    resolveEmbyDirectStreamCandidate(serverUrl, mediaSource, accessToken, knownLineUrls),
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

function buildSubtitleTrackTitle(stream: EmbyMediaStream, fallbackTitle: string): string {
  const displayTitle = (stream.DisplayTitle || '').trim();
  const rawTitle = (stream.Title || '').trim();
  const langLabel = (stream.DisplayLanguage || stream.Language || '').trim();

  if (displayTitle) {
    if (rawTitle && !displayTitle.toLowerCase().includes(rawTitle.toLowerCase())) {
      return `${displayTitle} · ${rawTitle}`;
    }
    return displayTitle;
  }
  return rawTitle || langLabel || fallbackTitle;
}

function disambiguateSubtitleTrackTitles(tracks: MappedTrack[]): void {
  const baseCounts = new Map<string, number>();
  for (const t of tracks) {
    const key = t.title.trim().toLowerCase();
    baseCounts.set(key, (baseCounts.get(key) || 0) + 1);
  }

  for (const t of tracks) {
    const key = t.title.trim().toLowerCase();
    if ((baseCounts.get(key) || 0) <= 1) continue;

    const tags: string[] = [];
    const lowerTitle = t.title.toLowerCase();
    const codecLabel = formatSubtitleCodecLabel(t.codec);
    if (codecLabel && !lowerTitle.includes(codecLabel.toLowerCase())) {
      tags.push(codecLabel);
    }
    if (t.isExternal && !t.title.includes('外挂') && !lowerTitle.includes('external')) {
      tags.push('外挂');
    }
    if (tags.length > 0) {
      t.title = `${t.title} (${tags.join(' · ')})`;
    }
  }

  const finalCounts = new Map<string, number>();
  for (const t of tracks) {
    const key = t.title.trim().toLowerCase();
    finalCounts.set(key, (finalCounts.get(key) || 0) + 1);
  }

  const seenOrdinals = new Map<string, number>();
  for (const t of tracks) {
    const key = t.title.trim().toLowerCase();
    if ((finalCounts.get(key) || 0) <= 1) continue;
    const ord = (seenOrdinals.get(key) || 0) + 1;
    seenOrdinals.set(key, ord);
    t.title = `${t.title} #${ord}`;
  }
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
        // 关键避坑：外挂字幕使用独立命名空间 `ext-sub-${Index}`，严禁与 mpv 1-based 内封轨道 `sub-1`/`sub-2` 冲突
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
          id: `ext-sub-${stream.Index}`,
          type: 'subtitle',
          mpvId: subUrl,
          title: buildSubtitleTrackTitle(
            stream,
            `外挂字幕 (${stream.DisplayLanguage || stream.Language || '未知'})`
          ),
          language: stream.Language || stream.DisplayLanguage,
          codec: stream.Codec,
          isExternal: true,
          isDefault: !!stream.IsDefault,
          originalIndex: stream.Index,
          externalUrls: candidateUrls.length > 0 ? candidateUrls : [subUrl],
        });
      } else {
        // 内封字幕：对应 mpv 的 sid
        const sid = internalSubCounter++;
        subtitleTracks.push({
          id: `sub-${stream.Index}`,
          type: 'subtitle',
          mpvId: sid,
          title: buildSubtitleTrackTitle(stream, `内封字幕 ${sid}`),
          language: stream.Language || stream.DisplayLanguage,
          codec: stream.Codec,
          isExternal: false,
          isDefault: !!stream.IsDefault,
          originalIndex: stream.Index,
        });
      }
    }
  }

  disambiguateSubtitleTrackTitles(subtitleTracks);

  return { audioTracks, subtitleTracks };
}

