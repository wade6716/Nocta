// src/api/emby/images.ts

import { isTauriEnvironment } from '../http';
import { normalizeServerUrl } from './headers';
import type { EmbyItem, EmbyPerson } from './types';

let imageProxyRevision = 1;

export function bumpImageProxyRevision(): number {
  imageProxyRevision += 1;
  return imageProxyRevision;
}

export function getImageProxyRevision(): number {
  return imageProxyRevision;
}

export function isWrappedNoctaImageUrl(url?: string | null): boolean {
  if (!url) return false;
  return /^https?:\/\/nocta-img\.localhost\//i.test(url) || /^nocta-img:\/\//i.test(url);
}

export function unwrapEmbyImageUrl(url: string): string {
  if (!isWrappedNoctaImageUrl(url)) return url;
  try {
    const normalized = url.replace(/^nocta-img:\/\//i, 'http://');
    const parsed = new URL(normalized);
    return parsed.searchParams.get('url') || url;
  } catch {
    return url;
  }
}

export function wrapEmbyImageUrl(
  rawUrl: string,
  options?: { isTauri?: boolean; isWindows?: boolean }
): string {
  if (!rawUrl || isWrappedNoctaImageUrl(rawUrl) || !/^https?:\/\//i.test(rawUrl)) {
    return rawUrl;
  }
  const inTauri = options?.isTauri ?? isTauriEnvironment();
  if (!inTauri) return rawUrl;

  const isWin =
    options?.isWindows ??
    (typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent));
  const encoded = encodeURIComponent(rawUrl);
  return isWin
    ? `http://nocta-img.localhost/fetch?url=${encoded}&v=${imageProxyRevision}`
    : `nocta-img://localhost/fetch?url=${encoded}&v=${imageProxyRevision}`;
}

/**
 * 构造海报封面图片 URL (默认自动添加 webp 与尺寸优化；Tauri 下自动走 Rust nocta-img 代理协议)
 */
export function buildItemImageUrl(
  serverUrl: string,
  itemId: string,
  imageTag?: string,
  options: {
    type?: 'Primary' | 'Backdrop' | 'Thumb' | 'Logo';
    maxWidth?: number;
    quality?: number;
    format?: 'webp' | 'jpg' | 'png' | 'original';
  } = {}
): string {
  const base = normalizeServerUrl(serverUrl);
  const type = options.type || 'Primary';
  const maxWidth = options.maxWidth || (type === 'Backdrop' ? 1920 : 400);
  const quality = options.quality || 85;
  const format = options.format ?? 'webp';
  const formatParam = format === 'original' ? '' : `&format=${format}`;
  const tagParam = imageTag ? `&tag=${imageTag}` : '';
  const indexSegment = type === 'Backdrop' ? '/0' : '';

  const rawUrl = `${base}/emby/Items/${itemId}/Images/${type}${indexSegment}?maxWidth=${maxWidth}&quality=${quality}${formatParam}${tagParam}`;
  return wrapEmbyImageUrl(rawUrl);
}

/**
 * 剥离图片 URL 中的 format=webp 参数（保留 tag 与尺寸），用于部分 Emby 服务端 WebP 编码异常时的一次性重试
 */
export function stripImageFormatWebp(url?: string | null): string | null {
  if (!url) return null;
  const wrapped = isWrappedNoctaImageUrl(url);
  const targetUrl = wrapped ? unwrapEmbyImageUrl(url) : url;
  if (!/[?&]format=webp(?:&|$)/i.test(targetUrl)) return null;
  const next = targetUrl
    .replace(/([?&])format=webp(?:&|$)/i, (match, sep: string, offset: number, str: string) => {
      if (sep === '?') {
        return offset + match.length < str.length ? '?' : '';
      }
      return match.endsWith('&') ? '&' : '';
    })
    .replace(/\?&/, '?')
    .replace(/[?&]$/, '');
  if (next === targetUrl) return null;
  return wrapped
    ? wrapEmbyImageUrl(next, {
        isTauri: true,
        isWindows: /^https?:\/\/nocta-img\.localhost\//i.test(url),
      })
    : next;
}

function buildTaggedImageCandidate(
  serverUrl: string,
  targetId: string | undefined,
  type: 'Primary' | 'Backdrop' | 'Thumb',
  tag: string | undefined,
  options: { maxWidth?: number; quality?: number }
): string {
  if (!targetId || !tag) return '';
  return buildItemImageUrl(serverUrl, targetId, tag, {
    type,
    maxWidth: options.maxWidth,
    quality: options.quality,
  });
}

/**
 * 演职员头像安全寻址（严格校验 Id 与 PrimaryImageTag 存在后再发请求，避免无图条目触发 Emby 500）
 */
export function resolvePersonImageUrl(
  serverUrl: string,
  person?: EmbyPerson | null,
  options: { maxWidth?: number; quality?: number } = {}
): string {
  if (!serverUrl || !person?.Id || !person.PrimaryImageTag) return '';
  return buildItemImageUrl(serverUrl, person.Id, person.PrimaryImageTag, {
    type: 'Primary',
    maxWidth: options.maxWidth ?? 240,
    quality: options.quality ?? 85,
  });
}

/**
 * 分集横版剧照/缩略图寻址（严格要求存在对应图片 tag 才发请求，避免无图分集触发 Emby 500 NullReferenceException）
 */
export function resolveEpisodeThumbnailUrl(
  serverUrl: string,
  episode: EmbyItem,
  options: {
    maxWidth?: number;
    quality?: number;
    seriesItem?: EmbyItem | null;
  } = {}
): string {
  if (!serverUrl || !episode?.Id) return '';
  const { seriesItem } = options;
  const imgOpts = { maxWidth: options.maxWidth, quality: options.quality };

  return (
    buildTaggedImageCandidate(serverUrl, episode.Id, 'Primary', episode.ImageTags?.Primary, imgOpts) ||
    buildTaggedImageCandidate(serverUrl, episode.Id, 'Thumb', episode.ImageTags?.Thumb, imgOpts) ||
    buildTaggedImageCandidate(
      serverUrl,
      episode.Id,
      'Backdrop',
      episode.BackdropImageTags?.[0] || episode.ImageTags?.Backdrop,
      imgOpts
    ) ||
    buildTaggedImageCandidate(
      serverUrl,
      episode.ParentBackdropItemId || seriesItem?.Id || episode.SeriesId,
      'Backdrop',
      episode.ParentBackdropImageTags?.[0] ||
        seriesItem?.BackdropImageTags?.[0] ||
        seriesItem?.ImageTags?.Backdrop,
      imgOpts
    ) ||
    buildTaggedImageCandidate(
      serverUrl,
      episode.ParentThumbItemId || episode.SeriesId || seriesItem?.Id,
      'Thumb',
      episode.ParentThumbImageTag || episode.SeriesThumbImageTag || seriesItem?.ImageTags?.Thumb,
      imgOpts
    ) ||
    buildTaggedImageCandidate(
      serverUrl,
      episode.SeriesId || seriesItem?.Id,
      'Primary',
      episode.SeriesPrimaryImageTag || seriesItem?.ImageTags?.Primary,
      imgOpts
    ) ||
    ''
  );
}

/**
 * 竖版海报寻址（严格校验 tag 存在性；Episode 优先映射所属剧集 Primary）
 */
export function resolveItemPosterUrl(
  serverUrl: string,
  item: EmbyItem,
  options: {
    maxWidth?: number;
    quality?: number;
    seriesItem?: EmbyItem | null;
  } = {}
): string {
  if (!serverUrl || !item?.Id) return '';
  const { seriesItem } = options;
  const imgOpts = { maxWidth: options.maxWidth, quality: options.quality };

  if (item.Type === 'Episode' && item.SeriesId) {
    return (
      buildTaggedImageCandidate(
        serverUrl,
        seriesItem?.Id || item.SeriesId,
        'Primary',
        seriesItem?.ImageTags?.Primary || item.SeriesPrimaryImageTag,
        imgOpts
      ) ||
      buildTaggedImageCandidate(serverUrl, item.Id, 'Primary', item.ImageTags?.Primary, imgOpts) ||
      buildTaggedImageCandidate(
        serverUrl,
        seriesItem?.Id || item.ParentThumbItemId || item.SeriesId,
        'Thumb',
        seriesItem?.ImageTags?.Thumb || item.SeriesThumbImageTag || item.ParentThumbImageTag,
        imgOpts
      ) ||
      ''
    );
  }

  return (
    buildTaggedImageCandidate(serverUrl, item.Id, 'Primary', item.ImageTags?.Primary, imgOpts) ||
    buildTaggedImageCandidate(serverUrl, item.Id, 'Thumb', item.ImageTags?.Thumb, imgOpts) ||
    buildTaggedImageCandidate(
      serverUrl,
      item.Id,
      'Backdrop',
      item.BackdropImageTags?.[0] || item.ImageTags?.Backdrop,
      imgOpts
    ) ||
    ''
  );
}

/**
 * 横版背景/剧照寻址（严格校验 tag 存在性，区分详情/Hero 的剧集主体优先模式与卡片的单集画面优先模式）
 */
export function resolveItemBackdropUrl(
  serverUrl: string,
  item: EmbyItem,
  options: {
    maxWidth?: number;
    quality?: number;
    seriesItem?: EmbyItem | null;
    mode?: 'hero' | 'card';
    allowPrimaryFallback?: boolean;
  } = {}
): string {
  if (!serverUrl || !item?.Id) return '';
  const { seriesItem, mode = 'hero', allowPrimaryFallback = false } = options;
  const imgOpts = { maxWidth: options.maxWidth, quality: options.quality };

  if (mode === 'card') {
    const isEpisode = item.Type === 'Episode';
    return (
      buildTaggedImageCandidate(
        serverUrl,
        item.Id,
        'Backdrop',
        item.BackdropImageTags?.[0] || item.ImageTags?.Backdrop,
        imgOpts
      ) ||
      buildTaggedImageCandidate(serverUrl, item.Id, 'Thumb', item.ImageTags?.Thumb, imgOpts) ||
      (isEpisode
        ? buildTaggedImageCandidate(serverUrl, item.Id, 'Primary', item.ImageTags?.Primary, imgOpts)
        : '') ||
      (isEpisode
        ? buildTaggedImageCandidate(
            serverUrl,
            item.ParentBackdropItemId || seriesItem?.Id || item.SeriesId,
            'Backdrop',
            item.ParentBackdropImageTags?.[0] ||
              seriesItem?.BackdropImageTags?.[0] ||
              seriesItem?.ImageTags?.Backdrop,
            imgOpts
          )
        : '') ||
      (isEpisode
        ? buildTaggedImageCandidate(
            serverUrl,
            item.ParentThumbItemId || item.SeriesId || seriesItem?.Id,
            'Thumb',
            item.ParentThumbImageTag || item.SeriesThumbImageTag || seriesItem?.ImageTags?.Thumb,
            imgOpts
          )
        : '') ||
      (!isEpisode
        ? buildTaggedImageCandidate(serverUrl, item.Id, 'Primary', item.ImageTags?.Primary, imgOpts)
        : '') ||
      (isEpisode
        ? buildTaggedImageCandidate(
            serverUrl,
            item.SeriesId || seriesItem?.Id,
            'Primary',
            item.SeriesPrimaryImageTag || seriesItem?.ImageTags?.Primary,
            imgOpts
          )
        : '') ||
      ''
    );
  }

  if (item.Type === 'Episode' && item.SeriesId) {
    return (
      buildTaggedImageCandidate(
        serverUrl,
        seriesItem?.Id || item.ParentBackdropItemId || item.SeriesId,
        'Backdrop',
        seriesItem?.BackdropImageTags?.[0] ||
          seriesItem?.ImageTags?.Backdrop ||
          item.ParentBackdropImageTags?.[0],
        imgOpts
      ) ||
      buildTaggedImageCandidate(
        serverUrl,
        item.Id,
        'Backdrop',
        item.BackdropImageTags?.[0] || item.ImageTags?.Backdrop,
        imgOpts
      ) ||
      buildTaggedImageCandidate(
        serverUrl,
        seriesItem?.Id || item.ParentThumbItemId || item.SeriesId,
        'Thumb',
        seriesItem?.ImageTags?.Thumb || item.SeriesThumbImageTag || item.ParentThumbImageTag,
        imgOpts
      ) ||
      buildTaggedImageCandidate(serverUrl, item.Id, 'Thumb', item.ImageTags?.Thumb, imgOpts) ||
      (allowPrimaryFallback
        ? buildTaggedImageCandidate(
            serverUrl,
            seriesItem?.Id || item.SeriesId,
            'Primary',
            seriesItem?.ImageTags?.Primary || item.SeriesPrimaryImageTag,
            imgOpts
          ) ||
          buildTaggedImageCandidate(serverUrl, item.Id, 'Primary', item.ImageTags?.Primary, imgOpts)
        : '') ||
      ''
    );
  }

  return (
    buildTaggedImageCandidate(
      serverUrl,
      item.Id,
      'Backdrop',
      item.BackdropImageTags?.[0] || item.ImageTags?.Backdrop,
      imgOpts
    ) ||
    buildTaggedImageCandidate(serverUrl, item.Id, 'Thumb', item.ImageTags?.Thumb, imgOpts) ||
    (allowPrimaryFallback
      ? buildTaggedImageCandidate(serverUrl, item.Id, 'Primary', item.ImageTags?.Primary, imgOpts)
      : '') ||
    ''
  );
}

/**
 * 解析透明剧名/片名 Logo URL（无可用 Logo 时返回空字符串，供调用方降级为大字排印）
 */
export function resolveItemLogoUrl(
  serverUrl: string,
  item: EmbyItem,
  options: { maxWidth?: number; quality?: number; format?: 'webp' | 'png' } = {}
): string {
  if (!serverUrl || !item?.Id) return '';
  const maxWidth = options.maxWidth ?? 600;
  const quality = options.quality ?? 90;
  const format = options.format ?? 'webp';

  if (item.ImageTags?.Logo) {
    return buildItemImageUrl(serverUrl, item.Id, item.ImageTags.Logo, {
      type: 'Logo',
      maxWidth,
      quality,
      format,
    });
  }
  if (item.ParentLogoItemId && item.ParentLogoImageTag) {
    return buildItemImageUrl(serverUrl, item.ParentLogoItemId, item.ParentLogoImageTag, {
      type: 'Logo',
      maxWidth,
      quality,
      format,
    });
  }
  if (item.SeriesId && item.ParentLogoImageTag) {
    return buildItemImageUrl(serverUrl, item.SeriesId, item.ParentLogoImageTag, {
      type: 'Logo',
      maxWidth,
      quality,
      format,
    });
  }
  return '';
}

/**
 * 从真实 MediaStreams 中提取核心视频画质徽章（无流数据时返回空数组，绝不硬编码）
 */
