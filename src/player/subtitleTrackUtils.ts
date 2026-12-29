// src/player/subtitleTrackUtils.ts
// 纯函数字幕格式映射、Emby 外挂字幕候选 URL 构建、语言匹配与轨道列表合并工具。

export interface SubtitleTrackLike {
  id: string;
  type: 'audio' | 'subtitle';
  mpvId: number | string;
  title: string;
  language?: string;
  codec?: string;
  isExternal: boolean;
  isDefault: boolean;
  isSelected?: boolean;
  originalIndex: number;
  externalUrls?: string[];
  externalFilename?: string;
}

export interface EmbySubtitleStreamLike {
  Index: number;
  Codec?: string;
  DeliveryUrl?: string;
  IsExternal?: boolean;
  IsTextSubtitleStream?: boolean;
}

const IMAGE_SUBTITLE_CODECS = new Set([
  'pgssub',
  'hdmv_pgs_subtitle',
  'pgs',
  'sup',
  'dvdsub',
  'dvd_subtitle',
  'vobsub',
  'dvbsub',
  'dvb_subtitle',
  'xsub',
]);

/**
 * 将 Emby / FFmpeg 字幕编码名映射为 Emby /Subtitles/{index}/Stream.{format} 可识别的标准扩展名。
 * 关键避坑：Emby 的 MediaStream.Codec 常为 "subrip" / "webvtt"，直接请求 Stream.subrip 会返回 400/404。
 */
export function normalizeSubtitleFormatExtension(codec?: string): string {
  const raw = (codec || '').trim().toLowerCase();
  if (!raw) return 'srt';
  switch (raw) {
    case 'subrip':
    case 'srt':
    case 'mov_text':
    case 'tx3g':
    case 'text':
    case 'utf8':
    case 'plain':
      return 'srt';
    case 'webvtt':
    case 'vtt':
      return 'vtt';
    case 'ass':
      return 'ass';
    case 'ssa':
      return 'ssa';
    case 'sub':
    case 'microdvd':
    case 'subviewer':
      return 'sub';
    case 'smi':
    case 'sami':
      return 'smi';
    case 'pgssub':
    case 'hdmv_pgs_subtitle':
    case 'pgs':
    case 'sup':
      return 'sup';
    case 'dvdsub':
    case 'dvd_subtitle':
    case 'vobsub':
      return 'sub';
    case 'ttml':
    case 'dfxp':
      return 'ttml';
    case 'lrc':
      return 'lrc';
    default: {
      const clean = raw.replace(/[^a-z0-9]/g, '');
      return clean.length >= 2 && clean.length <= 5 ? clean : 'srt';
    }
  }
}

export function isImageSubtitleCodec(codec?: string): boolean {
  const raw = (codec || '').trim().toLowerCase();
  return raw ? IMAGE_SUBTITLE_CODECS.has(raw) : false;
}

/**
 * 将字幕编码名格式化为紧凑可读徽标（如 subrip -> SRT、pgssub -> PGS、ass -> ASS）。
 */
export function formatSubtitleCodecLabel(codec?: string): string {
  const raw = (codec || '').trim().toLowerCase();
  if (!raw) return '';
  switch (raw) {
    case 'subrip':
    case 'srt':
    case 'mov_text':
    case 'tx3g':
      return 'SRT';
    case 'webvtt':
    case 'vtt':
      return 'VTT';
    case 'pgssub':
    case 'hdmv_pgs_subtitle':
    case 'pgs':
    case 'sup':
      return 'PGS';
    case 'dvdsub':
    case 'dvd_subtitle':
    case 'vobsub':
      return 'DVD';
    case 'dvbsub':
    case 'dvb_subtitle':
      return 'DVB';
    default:
      return raw.toUpperCase();
  }
}

/**
 * 仅从 URL 的 pathname 段提取字幕扩展名，避免查询参数中的点号（如 `?MediaSourceId=abc.123`）
 * 污染临时字幕文件后缀。
 */
export function extractSubtitleExtFromUrl(url: string, fallbackExt: string): string {
  const safeFallback = normalizeSubtitleFormatExtension(fallbackExt);
  const trimmed = (url || '').trim();
  if (!trimmed) return safeFallback;

  let pathname = '';
  try {
    pathname = new URL(trimmed).pathname;
  } catch {
    pathname = trimmed.split(/[?#]/)[0];
  }

  const lastSegment = pathname.split('/').pop() || '';
  const match = lastSegment.match(/\.([a-z0-9]{2,6})$/i);
  if (!match) return safeFallback;
  return normalizeSubtitleFormatExtension(match[1]);
}

function normalizeBaseUrl(serverUrl: string): string {
  const trimmed = (serverUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

function splitBaseUrl(base: string): { origin: string; basePath: string } {
  try {
    const parsed = new URL(base);
    const origin = parsed.origin;
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return { origin, basePath };
  } catch {
    return { origin: base, basePath: '' };
  }
}

function resolveEmbyApiBase(base: string): string {
  const { basePath } = splitBaseUrl(base);
  if (basePath.toLowerCase().endsWith('/emby')) {
    return base;
  }
  return `${base}/emby`;
}

function appendApiKeyIfMissing(url: string, accessToken: string): string {
  if (!url || !accessToken || /[?&]api_key=/i.test(url)) {
    return url;
  }
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}api_key=${encodeURIComponent(accessToken)}`;
}

/**
 * 判断 HTTP Content-Type 是否明确为 HTML / JSON 错误响应（而非字幕正文）。
 */
export function isRejectedSubtitleContentType(contentType?: string | null): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';')[0].trim().toLowerCase();
  return (
    mime === 'text/html' ||
    mime === 'application/xhtml+xml' ||
    mime === 'application/json' ||
    mime === 'text/json'
  );
}

/**
 * 嗅探响应体前部是否为 HTML 错误页（兼容反代/Emby 某些路由返回 HTTP 200 HTML）。
 * 注意不误杀 MicroDVD (`{1}{2}`) 或 TTML (`<?xml`) 等合法字幕格式。
 */
export function looksLikeHtmlErrorPayload(payload: Uint8Array | string): boolean {
  let head: string;
  if (typeof payload === 'string') {
    head = payload.slice(0, 512);
  } else {
    const slice = payload.subarray(0, Math.min(payload.byteLength, 512));
    head = new TextDecoder('utf-8', { fatal: false }).decode(slice);
  }
  const trimmed = head.replace(/^\uFEFF/, '').trimStart();
  return /^(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>])/i.test(trimmed);
}

/**
 * 校验文本内容是否为合法 WebVTT（HTML5 `<track>` 仅接受 WEBVTT 头）。
 */
export function isValidWebVttContent(text: string): boolean {
  const trimmed = (text || '').replace(/^\uFEFF/, '').trimStart();
  return /^WEBVTT(?:[\t \r\n]|$)/.test(trimmed);
}

/**
 * 脱敏字幕 URL 中的 `api_key` / `token` 查询参数，防止日志泄露凭据。
 */
export function redactSubtitleUrlForLog(url: string): string {
  if (!url) return url;
  return url.replace(/([?&](?:api_key|token|x-emby-token)=)[^&#]*/gi, '$1***');
}

/**
 * 规范化字幕路径缓存键，消除 Windows 反斜杠/盘符大小写及 macOS `/private/var`、`/private/tmp` 别名差异。
 */
export function normalizeSubtitlePathKey(pathOrUrl: string): string {
  const trimmed = (pathOrUrl || '').trim();
  if (!trimmed) return '';
  if (/^(https?|blob|data):/i.test(trimmed)) {
    return trimmed;
  }
  let normalized = trimmed.replace(/\\/g, '/');
  if (normalized.startsWith('/private/var/')) {
    normalized = normalized.slice('/private'.length);
  } else if (normalized.startsWith('/private/tmp/')) {
    normalized = normalized.slice('/private'.length);
  }
  if (/^[A-Z]:\//.test(normalized)) {
    normalized = normalized[0].toLowerCase() + normalized.slice(1);
  }
  return normalized;
}

/**
 * 构造 Emby 外挂字幕候选下载 URL 列表（按优先级去重）：
 * 1. 优先使用 Emby 返回的 stream.DeliveryUrl（兼容各版本路由、/emby 前缀与反代子路径去重）；
 * 2. 标准 /emby/Videos/{itemId}/{mediaSourceId}/Subtitles/{index}/Stream.{ext}；
 * 3. 带 startPositionTicks=0 的 /Subtitles/{index}/0/Stream.{ext} 路由；
 * 4. 兼容无 /emby 前缀（如 Jellyfin）的根路由；
 * 5. 文本字幕兜底 Stream.srt / Stream.vtt。
 */
export function buildExternalSubtitleCandidateUrls(
  serverUrl: string,
  itemId: string,
  mediaSourceId: string,
  stream: EmbySubtitleStreamLike,
  accessToken: string
): string[] {
  const base = normalizeBaseUrl(serverUrl);
  if (!base || !itemId || !mediaSourceId) return [];

  const { origin, basePath } = splitBaseUrl(base);
  const embyBase = resolveEmbyApiBase(base);
  const baseEndsWithEmby = basePath.toLowerCase().endsWith('/emby');
  const encodedItemId = encodeURIComponent(itemId);
  const encodedMediaSourceId = encodeURIComponent(mediaSourceId);
  const ext = normalizeSubtitleFormatExtension(stream.Codec);
  const candidates: string[] = [];
  const pushUnique = (u?: string) => {
    if (!u) return;
    if (!candidates.includes(u)) {
      candidates.push(u);
    }
  };

  const delivery = (stream.DeliveryUrl || '').trim();
  if (delivery) {
    if (/^https?:\/\//i.test(delivery)) {
      pushUnique(appendApiKeyIfMissing(delivery, accessToken));
    } else {
      const normalizedPath = delivery.startsWith('/') ? delivery : `/${delivery}`;
      const lowerPath = normalizedPath.toLowerCase();
      const lowerBasePath = basePath.toLowerCase();
      if (lowerBasePath && (lowerPath === lowerBasePath || lowerPath.startsWith(`${lowerBasePath}/`))) {
        // DeliveryUrl 已包含服务器基础子路径（如 /emby/... 或反代 /media/...），直接拼接 origin 避免重复
        pushUnique(appendApiKeyIfMissing(`${origin}${normalizedPath}`, accessToken));
      } else {
        pushUnique(appendApiKeyIfMissing(`${base}${normalizedPath}`, accessToken));
        if (!baseEndsWithEmby && !lowerPath.startsWith('/emby/')) {
          pushUnique(appendApiKeyIfMissing(`${base}/emby${normalizedPath}`, accessToken));
        }
      }
    }
  }

  const encodedToken = encodeURIComponent(accessToken || '');
  const query = encodedToken ? `?api_key=${encodedToken}` : '';
  const subPath = `/Videos/${encodedItemId}/${encodedMediaSourceId}/Subtitles/${stream.Index}`;

  pushUnique(`${embyBase}${subPath}/Stream.${ext}${query}`);
  pushUnique(`${embyBase}${subPath}/0/Stream.${ext}${query}`);
  if (embyBase !== base) {
    pushUnique(`${base}${subPath}/Stream.${ext}${query}`);
    pushUnique(`${base}${subPath}/0/Stream.${ext}${query}`);
  }

  const isImage = stream.IsTextSubtitleStream === false || isImageSubtitleCodec(stream.Codec);
  if (!isImage) {
    if (ext !== 'srt') {
      pushUnique(`${embyBase}${subPath}/Stream.srt${query}`);
      if (embyBase !== base) {
        pushUnique(`${base}${subPath}/Stream.srt${query}`);
      }
    }
    if (ext !== 'vtt') {
      pushUnique(`${embyBase}${subPath}/Stream.vtt${query}`);
      if (embyBase !== base) {
        pushUnique(`${base}${subPath}/Stream.vtt${query}`);
      }
    }
  }

  return candidates;
}

/**
 * 构造 HTML5 <track> 所需的 WebVTT 候选 URL 列表（同时支持 Emby/Jellyfin 外挂与内封文本字幕服务端转 VTT）。
 */
export function buildHtml5VttCandidateUrls(
  serverUrl: string,
  itemId: string,
  mediaSourceId: string,
  streamIndex: number,
  accessToken: string,
  existingExternalUrls?: string[]
): string[] {
  const base = normalizeBaseUrl(serverUrl);
  const encodedToken = encodeURIComponent(accessToken || '');
  const query = encodedToken ? `?api_key=${encodedToken}` : '';
  const candidates: string[] = [];
  const pushUnique = (u?: string) => {
    if (u && !candidates.includes(u)) {
      candidates.push(u);
    }
  };

  if (base && itemId && mediaSourceId) {
    const embyBase = resolveEmbyApiBase(base);
    const encodedItemId = encodeURIComponent(itemId);
    const encodedMediaSourceId = encodeURIComponent(mediaSourceId);
    const subPath = `/Videos/${encodedItemId}/${encodedMediaSourceId}/Subtitles/${streamIndex}`;

    pushUnique(`${embyBase}${subPath}/Stream.vtt${query}`);
    pushUnique(`${embyBase}${subPath}/0/Stream.vtt${query}`);
    if (embyBase !== base) {
      pushUnique(`${base}${subPath}/Stream.vtt${query}`);
      pushUnique(`${base}${subPath}/0/Stream.vtt${query}`);
    }
  }
  for (const url of existingExternalUrls || []) {
    if (/\.vtt(\?|$)/i.test(url)) {
      pushUnique(url);
    }
  }
  return candidates;
}

/**
 * 将轨道 ID（如 1 / "1" / "sub-1" / "audio-2" / "no" / "auto"）规范化为 libmpv 字符串属性值。
 * 关键避坑：上游 `libmpv-wrapper` 会对所有 JSON 数字优先调用 `as_f64()` 并以 `MPV_FORMAT_DOUBLE`
 * 下发给 libmpv，而 `sid` / `secondary-sid` / `aid` / `osd-level` 等 Choices 整型属性会拒绝 double
 * 并返回 `-11 (error accessing property)`；传字符串可走 `mpv_set_property_string` 稳定生效。
 */
export function formatMpvTrackIdPropertyValue(trackId: string | number): string {
  const raw = String(trackId ?? '').trim();
  if (!raw) return 'no';
  if (/^(no|auto)$/i.test(raw)) {
    return raw.toLowerCase();
  }
  const numericMatch = raw.match(/(\d+)/);
  return numericMatch ? numericMatch[1] : raw;
}

/**
 * 判断传入的 trackId 是否为外挂字幕路径或 URL（而非内封数字 sid）。
 */
export function isExternalSubtitleSource(trackId: string): boolean {
  const trimmed = (trackId || '').trim();
  if (!trimmed) return false;
  if (/^(https?|file|blob|data):\/\//i.test(trimmed) || /^(blob|data):/i.test(trimmed)) {
    return true;
  }
  // Unix 绝对路径、Windows 盘符路径或 UNC 路径
  if (trimmed.startsWith('/') || trimmed.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * 判断 mpv 上报的 external-filename 是否为 Nocta 托管下载的临时字幕文件。
 */
export function isManagedTempSubtitlePath(filename?: string): boolean {
  if (!filename) return false;
  const normalized = filename.replace(/\\/g, '/').toLowerCase();
  return normalized.includes('/nocta-subtitles/');
}

const LANG_CANONICAL_GROUPS: Record<string, string> = {
  zh: 'zh',
  chi: 'zh',
  zho: 'zh',
  chs: 'zh',
  cht: 'zh',
  sc: 'zh',
  tc: 'zh',
  'zh-cn': 'zh',
  'zh-sg': 'zh',
  'zh-hans': 'zh',
  'zh-tw': 'zh',
  'zh-hk': 'zh',
  'zh-hant': 'zh',
  cmn: 'zh',
  en: 'en',
  eng: 'en',
  'en-us': 'en',
  'en-gb': 'en',
  ja: 'ja',
  jpn: 'ja',
  ko: 'ko',
  kor: 'ko',
  fr: 'fr',
  fre: 'fr',
  fra: 'fr',
  de: 'de',
  ger: 'de',
  deu: 'de',
  es: 'es',
  spa: 'es',
  ru: 'ru',
  rus: 'ru',
};

function canonicalizeLangCode(lang?: string): string {
  const clean = (lang || '').trim().toLowerCase().replace(/_/g, '-');
  if (!clean) return '';
  return LANG_CANONICAL_GROUPS[clean] || clean.split('-')[0];
}

export function languagesMatch(a?: string, b?: string): boolean {
  const rawA = (a || '').trim().toLowerCase();
  const rawB = (b || '').trim().toLowerCase();
  if (!rawA || !rawB) return false;
  if (rawA === rawB) return true;
  return canonicalizeLangCode(rawA) === canonicalizeLangCode(rawB);
}

function isGenericMpvTrackTitle(title: string, fallbackPrefix: string): boolean {
  const trimmed = (title || '').trim();
  if (!trimmed) return true;
  if (trimmed.startsWith(fallbackPrefix)) return true;
  // mpv 无 title 时常直接回退为 2-3 位 ISO 语言码（如 "chi", "eng", "und"）
  return /^[a-z]{2,3}$/i.test(trimmed);
}

export interface ReconcileSubtitleTracksOptions {
  pendingManualSelectId?: string | null;
  hasPendingManualSelect?: boolean;
}

/**
 * 合并 Emby 初始字幕元数据与 mpv 实时上报的 track-list：
 * - 保留 Emby 的可读轨道标题与外挂字幕 URL 列表；
 * - 确保 Emby 外挂字幕 ID 不与 mpv 内封轨道 `sub-1`/`sub-2` 冲突（必要时自动消歧为 `ext-sub-${originalIndex}`）；
 * - 过滤掉 mpv 回显的 Nocta 托管临时字幕，避免 UI 出现重复乱码项；
 * - 精准对齐 selectedSubtitleId，并在用户手动切换/关闭字幕的防抖窗口内防止过期 track-list 回弹。
 */
export function reconcileSubtitleTracks<T extends SubtitleTrackLike>(
  prevTracks: T[],
  prevSelectedId: string | null,
  incomingTracks: T[],
  options?: ReconcileSubtitleTracksOptions
): { subtitleTracks: T[]; selectedSubtitleId: string | null } {
  const prevEmbyExternal = prevTracks.filter(
    (t) => t.isExternal && !isManagedTempSubtitlePath(t.externalFilename)
  );
  const prevEmbyExternalUrlSet = new Set<string>();
  for (const ext of prevEmbyExternal) {
    if (typeof ext.mpvId === 'string' && /^https?:\/\//i.test(ext.mpvId)) {
      prevEmbyExternalUrlSet.add(ext.mpvId);
    }
    for (const u of ext.externalUrls || []) {
      if (u) prevEmbyExternalUrlSet.add(u);
    }
  }

  const prevInternalByMpvId = new Map<string, T>();
  for (const t of prevTracks) {
    if (!t.isExternal && t.mpvId !== undefined) {
      prevInternalByMpvId.set(String(t.mpvId), t);
    }
  }

  // 过滤掉由 Nocta 临时落盘或直链兜底加载的 Emby 外挂字幕回显（已由 prevEmbyExternal 承载可读标题）
  const filteredIncoming = incomingTracks.filter(
    (t) =>
      !(
        t.isExternal &&
        (isManagedTempSubtitlePath(t.externalFilename) ||
          Boolean(t.externalFilename && prevEmbyExternalUrlSet.has(t.externalFilename)))
      )
  );

  // 用 Emby 元数据补全 mpv 内封轨道的可读标题与语言
  const enrichedIncoming: T[] = filteredIncoming.map((t) => {
    if (t.isExternal) return t;
    const prevMatch = prevInternalByMpvId.get(String(t.mpvId));
    if (!prevMatch) return t;
    const usePrevTitle =
      isGenericMpvTrackTitle(t.title, '字幕 ') && Boolean(prevMatch.title?.trim());
    return {
      ...t,
      title: usePrevTitle ? prevMatch.title : t.title,
      language: t.language || prevMatch.language,
      codec: t.codec || prevMatch.codec,
      originalIndex: prevMatch.originalIndex ?? t.originalIndex,
    };
  });

  const mergedSubs: T[] = [...enrichedIncoming];
  const usedIds = new Set<string>(mergedSubs.map((s) => s.id));
  const remappedExternalIds = new Map<string, string>();

  for (const ext of prevEmbyExternal) {
    const duplicate = mergedSubs.some(
      (s) =>
        s.isExternal &&
        (s.id === ext.id ||
          (ext.mpvId !== undefined && ext.mpvId !== '' && s.mpvId === ext.mpvId) ||
          (ext.externalFilename && s.externalFilename === ext.externalFilename))
    );
    if (duplicate) continue;

    let resolvedExt: T = ext;
    if (ext.isExternal && !ext.externalFilename && usedIds.has(ext.id)) {
      let candidateId = `ext-sub-${ext.originalIndex}`;
      let suffix = 2;
      while (usedIds.has(candidateId)) {
        candidateId = `ext-sub-${ext.originalIndex}-${suffix++}`;
      }
      remappedExternalIds.set(ext.id, candidateId);
      resolvedExt = { ...ext, id: candidateId };
    }
    usedIds.add(resolvedExt.id);
    mergedSubs.push(resolvedExt);
  }

  const finalSubs = mergedSubs.length > 0 ? mergedSubs : prevTracks;
  const resolveTrackIdInFinal = (targetId: string | null | undefined): string | null => {
    if (!targetId) return null;
    const remapped = remappedExternalIds.get(targetId);
    if (remapped && finalSubs.some((t) => t.id === remapped)) {
      return remapped;
    }
    const prevMatch = prevTracks.find((t) => t.id === targetId) || null;
    if (prevMatch && !prevMatch.isExternal) {
      const byMpvId = finalSubs.find(
        (t) => !t.isExternal && String(t.mpvId) === String(prevMatch.mpvId)
      );
      if (byMpvId) return byMpvId.id;
    }
    const direct = finalSubs.find((t) => t.id === targetId);
    return direct ? direct.id : null;
  };

  const prevSelectedTrack = prevSelectedId
    ? prevTracks.find((t) => t.id === prevSelectedId) || null
    : null;

  let nextSelectedId: string | null = null;
  const mpvSelectedUserExternal = enrichedIncoming.find((t) => t.isExternal && t.isSelected);
  const mpvSelectedInternal = enrichedIncoming.find((t) => !t.isExternal && t.isSelected);
  const isNewlyAddedUserExternal =
    Boolean(mpvSelectedUserExternal) &&
    !prevTracks.some(
      (t) =>
        t.isExternal &&
        (t.id === mpvSelectedUserExternal!.id ||
          (mpvSelectedUserExternal!.externalFilename &&
            t.externalFilename === mpvSelectedUserExternal!.externalFilename))
    );
  const isEmbyExternalSelected = Boolean(
    prevSelectedTrack?.isExternal && !prevSelectedTrack.externalFilename
  );

  if (options?.hasPendingManualSelect) {
    if (isNewlyAddedUserExternal && mpvSelectedUserExternal) {
      nextSelectedId = mpvSelectedUserExternal.id;
    } else if (options.pendingManualSelectId === null) {
      nextSelectedId = null;
    } else {
      const resolvedPending = resolveTrackIdInFinal(options.pendingManualSelectId);
      if (resolvedPending) {
        nextSelectedId = resolvedPending;
      } else if (mpvSelectedUserExternal) {
        nextSelectedId = mpvSelectedUserExternal.id;
      } else if (mpvSelectedInternal) {
        nextSelectedId = mpvSelectedInternal.id;
      }
    }
  } else if (mpvSelectedUserExternal && (isNewlyAddedUserExternal || !isEmbyExternalSelected)) {
    // 用户主动拖入（新增）或主动切回的本机外挂字幕已在 mpv 激活
    nextSelectedId = mpvSelectedUserExternal.id;
  } else if (isEmbyExternalSelected && prevSelectedTrack) {
    // 用户当前选中的是 Emby 外挂字幕（由托管临时文件加载或正在下载中）-> 保持该可读条目选中
    const targetExtId = remappedExternalIds.get(prevSelectedTrack.id) || prevSelectedTrack.id;
    const kept = finalSubs.find((t) => t.id === targetExtId);
    nextSelectedId = kept ? kept.id : null;
  } else if (mpvSelectedInternal) {
    nextSelectedId = mpvSelectedInternal.id;
  } else if (prevSelectedId === null) {
    nextSelectedId = null;
  } else if (prevSelectedTrack && !prevSelectedTrack.isExternal) {
    // 首次从 Emby 全局 Index (如 sub-5, mpvId: 1) 收敛到 mpv ID (sub-1, mpvId: 1)
    const byMpvId = finalSubs.find(
      (t) => !t.isExternal && String(t.mpvId) === String(prevSelectedTrack.mpvId)
    );
    nextSelectedId = byMpvId ? byMpvId.id : null;
  } else if (prevSelectedId) {
    const targetId = remappedExternalIds.get(prevSelectedId) || prevSelectedId;
    if (finalSubs.some((t) => t.id === targetId)) {
      nextSelectedId = targetId;
    }
  }

  return {
    subtitleTracks: finalSubs,
    selectedSubtitleId: nextSelectedId,
  };
}

/**
 * 合并音轨列表：保留 Emby 初始音轨的可读标题，并以 mpv 实际选中状态对齐 selectedAudioId。
 */
export function reconcileAudioTracks<T extends SubtitleTrackLike>(
  prevTracks: T[],
  prevSelectedId: string | null,
  incomingTracks: T[]
): { audioTracks: T[]; selectedAudioId: string | null } {
  if (incomingTracks.length === 0) {
    const fallbackId =
      prevSelectedId && prevTracks.some((t) => t.id === prevSelectedId)
        ? prevSelectedId
        : prevTracks.find((t) => t.isDefault)?.id || prevTracks[0]?.id || null;
    return { audioTracks: prevTracks, selectedAudioId: fallbackId };
  }

  const prevByMpvId = new Map<string, T>();
  for (const t of prevTracks) {
    if (t.mpvId !== undefined) {
      prevByMpvId.set(String(t.mpvId), t);
    }
  }

  const finalAudio: T[] = incomingTracks.map((t) => {
    const prevMatch = prevByMpvId.get(String(t.mpvId));
    if (!prevMatch) return t;
    const usePrevTitle =
      isGenericMpvTrackTitle(t.title, '音频音轨 ') && Boolean(prevMatch.title?.trim());
    return {
      ...t,
      title: usePrevTitle ? prevMatch.title : t.title,
      language: t.language || prevMatch.language,
      codec: t.codec || prevMatch.codec,
      originalIndex: prevMatch.originalIndex ?? t.originalIndex,
    };
  });

  const mpvSelected = finalAudio.find((t) => t.isSelected);
  const selectedAudioId =
    mpvSelected?.id ||
    (prevSelectedId && finalAudio.some((t) => t.id === prevSelectedId)
      ? prevSelectedId
      : finalAudio.find((t) => t.isDefault)?.id || finalAudio[0]?.id || null);

  return { audioTracks: finalAudio, selectedAudioId };
}
