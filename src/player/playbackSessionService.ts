import {
  EmbyItem,
  EmbyMediaSource,
  EmbyMediaStream,
  MappedTrack,
  buildDirectStreamUrl,
  buildNativeDirectStreamUrl,
  formatFileSize,
  getItemDetail,
  getPlaybackInfo,
  mapStreamTracks,
  ticksToSeconds,
} from '../api/embyClient';
import { isTauriEnvironment } from '../api/http';
import { getServerAllLines, type ServerBackupLine } from '../utils/serverLines';

export interface PlaybackServerTarget {
  url: string;
  userId: string;
  accessToken: string;
  primaryUrl?: string;
  backupLines?: ServerBackupLine[];
}

export interface MediaSourceQualityScore {
  resolutionTier: number;
  pixelArea: number;
  dynamicRangeRank: number;
  bitrate: number;
  size: number;
}

export interface MediaSourceMeta {
  resolutionLabel?: string;
  hdrLabel?: string;
  containerLabel: string;
  sizeLabel?: string;
}

export interface PreparedPlaybackSession {
  item: EmbyItem;
  mediaSource: EmbyMediaSource;
  availableMediaSources: EmbyMediaSource[];
  playSessionId: string;
  streamUrl: string;
  audioTracks: MappedTrack[];
  subtitleTracks: MappedTrack[];
  initialTime: number;
}

/**
 * 提取单个媒体源的画质权重，用于在多版本时自动优先挑选高分辨率/高规格片源。
 */
export function getMediaSourceQualityScore(ms: EmbyMediaSource): MediaSourceQualityScore {
  const vStream = ms.MediaStreams?.find((s) => s.Type === 'Video');
  const width = vStream?.Width && vStream.Width > 0 ? vStream.Width : 0;
  const height = vStream?.Height && vStream.Height > 0 ? vStream.Height : 0;

  let resolutionTier = 0;
  if (width > 0 || height > 0) {
    if (width >= 7000 || height >= 4000) {
      resolutionTier = 4320;
    } else if (width >= 3600 || height >= 2000) {
      resolutionTier = 2160;
    } else if (width >= 2000 || height >= 1350) {
      resolutionTier = 1440;
    } else if (width >= 1800 || height >= 950) {
      resolutionTier = 1080;
    } else if (width >= 1200 || height >= 650) {
      resolutionTier = 720;
    } else {
      resolutionTier = Math.max(height, Math.round((width * 9) / 16));
    }
  } else {
    const labelText = `${ms.Name || ''} ${ms.Path || ''}`;
    if (/(?:^|[^a-z0-9])(?:8k|4320p)(?:[^a-z0-9]|$)/i.test(labelText)) {
      resolutionTier = 4320;
    } else if (/(?:^|[^a-z0-9])(?:4k|2160p|uhd)(?:[^a-z0-9]|$)/i.test(labelText)) {
      resolutionTier = 2160;
    } else if (/(?:^|[^a-z0-9])(?:2k|1440p|qhd)(?:[^a-z0-9]|$)/i.test(labelText)) {
      resolutionTier = 1440;
    } else if (/(?:^|[^a-z0-9])(?:1080p|1080i|fhd)(?:[^a-z0-9]|$)/i.test(labelText)) {
      resolutionTier = 1080;
    } else if (/(?:^|[^a-z0-9])(?:720p)(?:[^a-z0-9]|$)/i.test(labelText)) {
      resolutionTier = 720;
    } else if (/(?:^|[^a-z0-9])(?:576p|480p)(?:[^a-z0-9]|$)/i.test(labelText)) {
      resolutionTier = 480;
    }
  }

  const pixelArea = width > 0 && height > 0 ? width * height : 0;

  const rangeText = `${vStream?.VideoRange || ''} ${vStream?.ColorTransfer || ''} ${
    vStream?.DisplayTitle || ''
  } ${ms.Name || ''}`;
  let dynamicRangeRank = 0;
  if (/(?:dolby\s*vision|dovi|\bdv\b)/i.test(rangeText)) {
    dynamicRangeRank = 3;
  } else if (/(?:hdr10\+|hdr10|\bhdr\b|\bhlg\b|smpte2084|arib-std-b67)/i.test(rangeText)) {
    dynamicRangeRank = 2;
  } else if ((vStream?.BitDepth ?? 0) >= 10) {
    dynamicRangeRank = 1;
  }

  const bitrate =
    ms.Bitrate && ms.Bitrate > 0
      ? ms.Bitrate
      : vStream?.BitRate && vStream.BitRate > 0
      ? vStream.BitRate
      : 0;
  const size = ms.Size && ms.Size > 0 ? ms.Size : 0;

  return {
    resolutionTier,
    pixelArea,
    dynamicRangeRank,
    bitrate,
    size,
  };
}

/**
 * 将 Emby 多版本片源按清晰度与综合规格从高到低排序（完全相同时保持原序）。
 */
export function sortMediaSourcesByQuality(sources: EmbyMediaSource[]): EmbyMediaSource[] {
  if (!sources || sources.length <= 1) return sources ? [...sources] : [];

  return sources
    .map((source, index) => ({
      source,
      index,
      score: getMediaSourceQualityScore(source),
    }))
    .sort((a, b) => {
      if (b.score.resolutionTier !== a.score.resolutionTier) {
        return b.score.resolutionTier - a.score.resolutionTier;
      }
      if (b.score.pixelArea !== a.score.pixelArea) {
        return b.score.pixelArea - a.score.pixelArea;
      }
      if (b.score.dynamicRangeRank !== a.score.dynamicRangeRank) {
        return b.score.dynamicRangeRank - a.score.dynamicRangeRank;
      }
      if (b.score.bitrate !== a.score.bitrate) {
        return b.score.bitrate - a.score.bitrate;
      }
      if (b.score.size !== a.score.size) {
        return b.score.size - a.score.size;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.source);
}

function mergeMediaStreams(
  topStreams?: EmbyMediaStream[],
  baseStreams?: EmbyMediaStream[]
): EmbyMediaStream[] | undefined {
  const hasTop = Boolean(topStreams && topStreams.length > 0);
  const hasBase = Boolean(baseStreams && baseStreams.length > 0);
  if (!hasTop && !hasBase) {
    return topStreams ?? baseStreams;
  }
  if (!hasTop) return baseStreams!.map((s) => ({ ...s }));
  if (!hasBase) return topStreams!.map((s) => ({ ...s }));

  const byIndex = new Map<number, EmbyMediaStream>();
  for (const s of baseStreams!) {
    byIndex.set(s.Index, { ...s });
  }
  for (const s of topStreams!) {
    const prev = byIndex.get(s.Index);
    if (!prev) {
      byIndex.set(s.Index, { ...s });
    } else {
      byIndex.set(s.Index, {
        ...prev,
        ...s,
        DeliveryUrl: s.DeliveryUrl || prev.DeliveryUrl,
        DisplayTitle: s.DisplayTitle || prev.DisplayTitle,
        Title: s.Title || prev.Title,
        DisplayLanguage: s.DisplayLanguage || prev.DisplayLanguage,
        Language: s.Language || prev.Language,
        Codec: s.Codec || prev.Codec,
        IsExternal: s.IsExternal !== undefined ? s.IsExternal : prev.IsExternal,
        IsDefault: s.IsDefault !== undefined ? s.IsDefault : prev.IsDefault,
        IsTextSubtitleStream:
          s.IsTextSubtitleStream !== undefined
            ? s.IsTextSubtitleStream
            : prev.IsTextSubtitleStream,
      });
    }
  }
  return Array.from(byIndex.values()).sort((a, b) => a.Index - b.Index);
}

/**
 * 合并来自 PlaybackInfo 与 ItemDetail / 同集多版本条目的 MediaSources（按 Id 去重，优先保留 PlaybackInfo 的直连字段并按 Index 合并 MediaStreams 补齐缺失字幕与元数据）。
 */
export function mergeMediaSources(
  primary?: EmbyMediaSource[],
  secondary?: EmbyMediaSource[]
): EmbyMediaSource[] {
  const map = new Map<string, EmbyMediaSource>();
  const addOrMerge = (ms: EmbyMediaSource, preferIncoming: boolean) => {
    if (!ms?.Id) return;
    const existing = map.get(ms.Id);
    if (!existing) {
      map.set(ms.Id, { ...ms });
      return;
    }
    const base = preferIncoming ? existing : ms;
    const top = preferIncoming ? ms : existing;
    const mergedEntry: EmbyMediaSource = {
      ...base,
      ...top,
      ItemId: top.ItemId || base.ItemId,
      Name: top.Name || base.Name,
      Path: top.Path || base.Path,
      Container: top.Container || base.Container,
      Size: top.Size && top.Size > 0 ? top.Size : base.Size,
      Bitrate: top.Bitrate && top.Bitrate > 0 ? top.Bitrate : base.Bitrate,
      RunTimeTicks: top.RunTimeTicks && top.RunTimeTicks > 0 ? top.RunTimeTicks : base.RunTimeTicks,
      DirectStreamUrl: top.DirectStreamUrl || base.DirectStreamUrl,
      MediaStreams: mergeMediaStreams(top.MediaStreams, base.MediaStreams),
    };
    if (top._isSyntheticPlaceholder && base._isSyntheticPlaceholder) {
      mergedEntry._isSyntheticPlaceholder = true;
    } else {
      delete mergedEntry._isSyntheticPlaceholder;
    }
    map.set(ms.Id, mergedEntry);
  };

  for (const ms of primary || []) {
    addOrMerge(ms, true);
  }
  for (const ms of secondary || []) {
    addOrMerge(ms, false);
  }

  // 若同一 ItemId 已有真实 MediaSource，仅移除此前因缺少 MediaSources 合成的占位条目（严禁误删真实主版本 Id === ItemId）
  const realItemIds = new Set<string>();
  for (const ms of map.values()) {
    if (ms.ItemId && !ms._isSyntheticPlaceholder) {
      realItemIds.add(ms.ItemId);
    }
  }
  const deduped = Array.from(map.values()).filter(
    (ms) => !(ms._isSyntheticPlaceholder === true && ms.ItemId && realItemIds.has(ms.ItemId))
  );
  return sortMediaSourcesByQuality(deduped);
}

/**
 * 从当前季分集列表中收集与当前分集同集号（同一季且同 IndexNumber）的所有版本源，
 * 兼容 Emby 未自动合并多版本（同集多条独立 Episode）与已合并多版本（单条含多个 MediaSources）两种场景。
 */
export function collectSiblingEpisodeMediaSources(
  currentItem: EmbyItem | null,
  episodes: EmbyItem[]
): EmbyMediaSource[] {
  if (!currentItem || episodes.length === 0) return [];
  const isNumberedEpisode =
    currentItem.Type === 'Episode' &&
    typeof currentItem.IndexNumber === 'number' &&
    Number.isFinite(currentItem.IndexNumber) &&
    currentItem.IndexNumber > 0;

  const matchingEpisodes = episodes.filter((ep) => {
    if (ep.Id === currentItem.Id) return true;
    if (!isNumberedEpisode) return false;
    if (currentItem.SeasonId && ep.SeasonId && ep.SeasonId !== currentItem.SeasonId) {
      return false;
    }
    return (
      ep.IndexNumber === currentItem.IndexNumber &&
      (ep.ParentIndexNumber ?? null) === (currentItem.ParentIndexNumber ?? null)
    );
  });

  if (matchingEpisodes.length === 0) return [];

  const collected: EmbyMediaSource[] = [];
  for (const ep of matchingEpisodes) {
    if (ep.MediaSources && ep.MediaSources.length > 0) {
      for (const ms of ep.MediaSources) {
        collected.push({
          ...ms,
          ItemId: ms.ItemId || ep.Id,
        });
      }
    } else if (ep.Id !== currentItem.Id) {
      collected.push({
        Id: ep.Id,
        ItemId: ep.Id,
        Name: ep.Name,
        Path: ep.Path,
        Container: ep.Container,
        Size: ep.Size,
        Bitrate: ep.Bitrate,
        RunTimeTicks: ep.RunTimeTicks,
        MediaStreams: ep.MediaStreams,
        _isSyntheticPlaceholder: true,
      });
    }
  }
  return sortMediaSourcesByQuality(collected);
}

/**
 * 在多版本中选择指定版本；未指定或不存在时自动选中清晰度最高版本。
 */
export function selectBestMediaSource(
  sources: EmbyMediaSource[],
  preferredMediaSourceId?: string
): EmbyMediaSource | undefined {
  const sorted = sortMediaSourcesByQuality(sources);
  if (sorted.length === 0) return undefined;
  if (preferredMediaSourceId) {
    const preferred = sorted.find((s) => s.Id === preferredMediaSourceId);
    if (preferred) return preferred;
  }
  return sorted[0];
}

/**
 * 格式化多版本片源展示标签（分辨率、HDR/DV、封装容器、文件体积）。
 */
export function formatMediaSourceMeta(ms: EmbyMediaSource): MediaSourceMeta {
  const vStream = ms.MediaStreams?.find((s) => s.Type === 'Video');
  const { resolutionTier, dynamicRangeRank } = getMediaSourceQualityScore(ms);

  let resolutionLabel: string | undefined;
  if (resolutionTier >= 4320) {
    resolutionLabel = '8K';
  } else if (resolutionTier >= 2160) {
    resolutionLabel = '4K';
  } else if (resolutionTier >= 1440) {
    resolutionLabel = '2K';
  } else if (resolutionTier >= 1080) {
    resolutionLabel = '1080p';
  } else if (resolutionTier >= 720) {
    resolutionLabel = '720p';
  } else if (resolutionTier >= 480) {
    resolutionLabel = '480p';
  } else if (vStream?.Height && vStream.Height > 0) {
    resolutionLabel = `${vStream.Height}p`;
  }

  const hdrLabel =
    dynamicRangeRank === 3 ? 'DV' : dynamicRangeRank === 2 ? 'HDR' : undefined;

  return {
    resolutionLabel,
    hdrLabel,
    containerLabel: (ms.Container || 'MKV').toUpperCase(),
    sizeLabel: formatFileSize(ms.Size) || undefined,
  };
}

/**
 * 根据当前播放器引擎与运行环境构建零转码原画直连地址。
 */
export function buildStreamUrlForEngine(
  serverUrl: string,
  itemId: string,
  mediaSource: EmbyMediaSource,
  playSessionId: string,
  accessToken: string,
  engineType: 'mpv' | 'html5',
  knownLineUrls?: string[]
): string {
  return engineType === 'mpv' && isTauriEnvironment()
    ? buildNativeDirectStreamUrl(
        serverUrl,
        itemId,
        mediaSource,
        playSessionId,
        accessToken,
        knownLineUrls
      )
    : buildDirectStreamUrl(
        serverUrl,
        itemId,
        mediaSource,
        playSessionId,
        accessToken,
        knownLineUrls
      );
}

/**
 * 统一拉取 Emby 条目详情与 PlaybackInfo，装配直连地址、音字幕轨道及初始播放秒数。
 * 默认按清晰度与画质规格从高到低排序，并自动选中最高画质版本（支持传入 preferredMediaSourceId 覆盖）。
 */
export async function fetchAndPreparePlaybackSession(
  server: PlaybackServerTarget,
  targetItemId: string,
  engineType: 'mpv' | 'html5',
  existingDetail?: EmbyItem,
  preferredMediaSourceId?: string
): Promise<PreparedPlaybackSession> {
  const [detail, pbInfo] = existingDetail
    ? [
        existingDetail,
        await getPlaybackInfo(server.url, server.userId, targetItemId, server.accessToken),
      ]
    : await Promise.all([
        getItemDetail(server.url, server.userId, targetItemId, server.accessToken),
        getPlaybackInfo(server.url, server.userId, targetItemId, server.accessToken),
      ]);

  const pbSources = (pbInfo.MediaSources || []).map((ms) => ({
    ...ms,
    ItemId: ms.ItemId || detail.Id,
  }));
  const detailSources = (detail.MediaSources || []).map((ms) => ({
    ...ms,
    ItemId: ms.ItemId || detail.Id,
  }));
  const sortedSources = mergeMediaSources(pbSources, detailSources);
  const mediaSource = preferredMediaSourceId
    ? sortedSources.find((s) => s.Id === preferredMediaSourceId) ?? sortedSources[0]
    : sortedSources[0];
  if (!mediaSource) {
    throw new Error('未找到可播放的视频资源');
  }

  const knownLineUrls = getServerAllLines(server).map((l) => l.url);
  const streamUrl = buildStreamUrlForEngine(
    server.url,
    detail.Id,
    mediaSource,
    pbInfo.PlaySessionId,
    server.accessToken,
    engineType,
    knownLineUrls
  );

  const { audioTracks, subtitleTracks } = mapStreamTracks(
    server.url,
    detail.Id,
    mediaSource,
    server.accessToken
  );

  const initialTime = ticksToSeconds(detail.UserData?.PlaybackPositionTicks || 0);

  return {
    item: detail,
    mediaSource,
    availableMediaSources: sortedSources,
    playSessionId: pbInfo.PlaySessionId,
    streamUrl,
    audioTracks,
    subtitleTracks,
    initialTime,
  };
}
