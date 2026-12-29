// src/api/emby/types.ts

export interface EmbyServerInfo {
  ServerName?: string;
  Version?: string;
  Id?: string;
  LocalAddress?: string;
  WanAddress?: string;
}

export interface EmbyUser {
  Id: string;
  Name: string;
  ServerId?: string;
  HasPassword?: boolean;
}

export interface EmbyAuthResponse {
  User: EmbyUser;
  AccessToken: string;
  ServerId: string;
  SessionInfo?: any;
}

export interface EmbyMediaStream {
  Codec?: string;
  CodecTag?: string;
  Language?: string;
  Title?: string;
  DisplayTitle?: string;
  DisplayLanguage?: string;
  Type: 'Audio' | 'Video' | 'Subtitle';
  Index: number;
  IsDefault?: boolean;
  IsForced?: boolean;
  IsExternal?: boolean;
  IsHearingImpaired?: boolean;
  IsTextSubtitleStream?: boolean;
  DeliveryUrl?: string;
  ChannelLayout?: string;
  AudioSpatialFormat?: string;
  BitRate?: number;
  Width?: number;
  Height?: number;
  AspectRatio?: string;
  AverageFrameRate?: number;
  RealFrameRate?: number;
  Profile?: string;
  Level?: number;
  BitDepth?: number;
  ColorSpace?: string;
  ColorRange?: string;
  ColorPrimaries?: string;
  ColorTransfer?: string;
  PixelFormat?: string;
  VideoRange?: string;
  VideoRangeType?: string;
  VideoDoViTitle?: string;
  DvProfile?: number;
  DvLevel?: number;
  DvBlSignalCompatibilityId?: number;
  DvVersionMajor?: number;
  DvVersionMinor?: number;
  RefFrames?: number;
  IsInterlaced?: boolean;
  IsAnamorphic?: boolean;
  NalLengthSize?: string;
  TimeBase?: string;
  CodecTimeBase?: string;
  Channels?: number;
  SampleRate?: number;
}

export interface EmbyMediaSource {
  Id: string;
  ItemId?: string;
  Container?: string;
  Path?: string;
  Name?: string;
  Protocol?: string;
  Size?: number;
  Bitrate?: number;
  RunTimeTicks?: number;
  IsRemote?: boolean;
  SupportsDirectPlay?: boolean;
  SupportsDirectStream?: boolean;
  SupportsTranscoding?: boolean;
  DefaultAudioStreamIndex?: number;
  DefaultSubtitleStreamIndex?: number;
  DirectStreamUrl?: string;
  MediaStreams?: EmbyMediaStream[];
  /** 客户端内部标记：仅用于 collectSiblingEpisodeMediaSources 缺失 MediaSources 时的兜底占位条目去重，绝不持久化或外发 */
  _isSyntheticPlaceholder?: boolean;
}

export interface EmbyChapter {
  StartPositionTicks: number;
  Name?: string;
  MarkerType?: string; // e.g. 'Chapter' | 'IntroStart' | 'IntroEnd' | 'CreditsStart'
  ImageTag?: string;
}

export interface EmbyPerson {
  Id?: string;
  Name: string;
  Role?: string;
  Type?: string; // 'Actor' | 'Director' | 'Writer' | 'Producer' | ...
  PrimaryImageTag?: string;
}

export interface EmbyItem {
  Id: string;
  Name: string;
  Type: string;
  CollectionType?: string;
  Overview?: string;
  SeriesName?: string;
  SeriesId?: string;
  SeasonId?: string;
  SeasonName?: string;
  IndexNumber?: number; // 集数
  IndexNumberEnd?: number; // 合并集结束集数（如 S01E01-E02）
  ParentIndexNumber?: number; // 季数
  PremiereDate?: string;
  ProductionYear?: number;
  RunTimeTicks?: number;
  PrimaryImageAspectRatio?: number;
  ImageTags?: {
    Primary?: string;
    Backdrop?: string;
    Thumb?: string;
    Banner?: string;
    Logo?: string;
  };
  BackdropImageTags?: string[];
  CommunityRating?: number;
  OfficialRating?: string;
  ParentLogoItemId?: string;
  ParentLogoImageTag?: string;
  UserData?: {
    PlaybackPositionTicks?: number;
    PlayCount?: number;
    IsFavorite?: boolean;
    Played?: boolean;
    LastPlayedDate?: string;
    UnplayedItemCount?: number;
    Key?: string;
  };
  /** 客户端聚合标记：来自 Emby Shows/NextUp 的待播下一集 */
  IsNextUp?: boolean;
  /** 客户端聚合排序时间戳（ISO 字符串，结合上次观看时间与新集入库时间） */
  ActivityDate?: string;
  MediaType?: string;
  SeriesPrimaryImageTag?: string;
  SeriesThumbImageTag?: string;
  ParentThumbImageTag?: string;
  ParentThumbItemId?: string;
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
  Size?: number;
  MediaSources?: EmbyMediaSource[];
  LibraryName?: string;
  LibraryId?: string;
  ServerId?: string;
  ServerName?: string;
  ServerUrl?: string;
  ChildCount?: number;
  RecursiveItemCount?: number;
  Status?: string;
  Chapters?: EmbyChapter[];
  // Music-related fields
  Album?: string;
  AlbumId?: string;
  AlbumArtist?: string;
  AlbumArtists?: Array<{ Name: string; Id: string }>;
  Artists?: string[];
  ArtistItems?: Array<{ Name: string; Id: string }>;
  AlbumPrimaryImageTag?: string;
  ParentId?: string;
  DiscNumber?: number;
  Genres?: string[];
  OriginalTitle?: string;
  Taglines?: string[];
  DateCreated?: string;
  Path?: string;
  ProviderIds?: Record<string, string>;
  Studios?: Array<{ Name: string; Id?: string }>;
  ProductionLocations?: string[];
  People?: EmbyPerson[];
  Container?: string;
  Bitrate?: number;
  MediaStreams?: EmbyMediaStream[];
}

/**
 * 校验条目是否属于音乐库分类视图
 */
export function isMusicLibraryView(view?: EmbyItem | null): boolean {
  if (!view) return false;
  return (view.CollectionType || '').toLowerCase() === 'music';
}

/**
 * 校验条目是否属于音乐生态媒体（歌曲、专辑、艺术家、歌单）
 */
export function isMusicMedia(item?: EmbyItem | null): boolean {
  if (!item || !item.Type) return false;
  if (
    item.MediaType === 'Video' ||
    ['Movie', 'Series', 'Episode', 'Season', 'BoxSet', 'Video', 'MusicVideo'].includes(item.Type)
  ) {
    return false;
  }
  if (
    item.Type === 'Audio' ||
    item.Type === 'MusicAlbum' ||
    item.Type === 'MusicArtist' ||
    item.Type === 'Artist' ||
    item.Type === 'Playlist'
  ) {
    return true;
  }
  return item.MediaType === 'Audio';
}

/**
 * 校验条目是否属于视听影视媒体（电影、剧集分集），坚决排除纯音频、音乐、播客、照片
 */
export function isVideoMedia(item: EmbyItem): boolean {
  if (!item || !item.Type) return false;
  const bannedTypes = [
    'Audio',
    'MusicAlbum',
    'MusicArtist',
    'MusicVideo',
    'AudioBook',
    'Photo',
    'PhotoAlbum',
    'Playlist',
    'Book',
  ];
  if (bannedTypes.includes(item.Type)) return false;
  if (item.MediaType === 'Audio' || item.MediaType === 'Photo' || item.MediaType === 'Book') {
    return false;
  }
  return (
    item.Type === 'Movie' ||
    item.Type === 'Episode' ||
    item.Type === 'Series' ||
    item.MediaType === 'Video'
  );
}

/**
 * 格式化剧集总集数 / 媒体文件数角标
 * 规则：
 * 1. 电视剧 (Series)：
 *    - 优先使用 RecursiveItemCount（递归包含的总集数/媒体文件数）
 *    - 连载中 (Status === 'Continuing') -> "更新至 X 集"
 *    - 已完结 (Status === 'Ended') -> "全 X 集"
 *    - 其它状态 -> "共 X 集"
 *    - 若无 RecursiveItemCount 但有 ChildCount 且 > 0 -> "共 X 季"
 * 2. 剧集单集 (Episode)：
 *    - 若有 IndexNumber -> "第 X 集"
 * 3. 其他非剧集内容 (Movie 等) -> null
 */
export function formatSeriesEpisodeBadge(item: EmbyItem): string | null {
  if (!item) return null;

  if (item.Type === 'Series') {
    const episodeCount =
      typeof item.RecursiveItemCount === 'number' && item.RecursiveItemCount > 0
        ? item.RecursiveItemCount
        : undefined;

    if (episodeCount !== undefined) {
      const status = (item.Status || '').toLowerCase();
      if (status === 'continuing') {
        return `更新至 ${episodeCount} 集`;
      }
      if (status === 'ended') {
        return `全 ${episodeCount} 集`;
      }
      return `共 ${episodeCount} 集`;
    }

    if (typeof item.ChildCount === 'number' && item.ChildCount > 0) {
      return `共 ${item.ChildCount} 季`;
    }

    return null;
  }

  if (item.Type === 'Episode') {
    if (typeof item.IndexNumber === 'number') {
      return `第 ${item.IndexNumber} 集`;
    }
  }

  return null;
}

export interface EmbyPlaybackInfoResponse {
  PlaySessionId: string;
  MediaSources: EmbyMediaSource[];
}

export interface MappedTrack {
  id: string; // 唯一标示
  type: 'audio' | 'subtitle';
  mpvId: number | string; // mpv 的 aid 或 sid 或 external url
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

function normalizeSeriesTitleKey(name?: string): string {
  return (name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * 按照相同媒体合并（按 SeriesId 与规范化剧名双键聚合电视剧）：
 * 保证同一部剧集只展示一张卡片，避免同一部剧的多集刷屏。
 * 当 preferSeries=true（如跨库聚合搜索）时，优先保留 Series 剧集主体卡片并丢弃其下属分集。
 */
export function mergeMediaBySeries(
  items: EmbyItem[],
  options?: { preferSeries?: boolean }
): EmbyItem[] {
  const orderedItems = options?.preferSeries
    ? [
        ...items.filter((it) => it.Type !== 'Episode'),
        ...items.filter((it) => it.Type === 'Episode'),
      ]
    : items;

  const seenItemIds = new Set<string>();
  const seenSeriesIds = new Set<string>();
  const seenSeriesNames = new Set<string>();
  const merged: EmbyItem[] = [];

  for (const item of orderedItems) {
    const idKey = item.Id !== undefined && item.Id !== null ? String(item.Id) : '';
    if (idKey && seenItemIds.has(idKey)) continue;

    if (item.Type === 'Series') {
      // 保留不同 Id 的独立 Series 卡片（例如多媒体库 4K 与 1080p 副本或同名翻拍剧），仅在缺失 Id 时按剧名兜底去重
      const nameKey = normalizeSeriesTitleKey(item.Name);
      if (idKey ? seenSeriesIds.has(idKey) : Boolean(nameKey && seenSeriesNames.has(nameKey))) {
        continue;
      }
      if (idKey) seenItemIds.add(idKey);
      if (idKey) seenSeriesIds.add(idKey);
      if (nameKey) seenSeriesNames.add(nameKey);
      merged.push(item);
    } else if (item.Type === 'Episode') {
      const seriesIdKey =
        item.SeriesId !== undefined && item.SeriesId !== null ? String(item.SeriesId) : '';
      const seriesNameKey = normalizeSeriesTitleKey(item.SeriesName);
      if (
        (seriesIdKey && seenSeriesIds.has(seriesIdKey)) ||
        (seriesNameKey && seenSeriesNames.has(seriesNameKey))
      ) {
        continue;
      }
      if (idKey) seenItemIds.add(idKey);
      if (seriesIdKey) seenSeriesIds.add(seriesIdKey);
      if (seriesNameKey) seenSeriesNames.add(seriesNameKey);
      merged.push(item);
    } else {
      if (idKey) seenItemIds.add(idKey);
      merged.push(item);
    }
  }

  return merged;
}

/**
 * 获取某分类最新入库内容 (GET /emby/Users/{UserId}/Items/Latest)
 */

export function extractIntroRange(
  chapters?: EmbyChapter[],
  durationSeconds?: number
): { start: number; end: number } | null {
  if (!chapters || chapters.length === 0) return null;

  const sorted = [...chapters].sort(
    (a, b) => (a.StartPositionTicks || 0) - (b.StartPositionTicks || 0)
  );

  // 1. 优先识别官方 MarkerType
  const introStartIdx = sorted.findIndex((c) => c.MarkerType === 'IntroStart');
  if (introStartIdx >= 0) {
    const start = ticksToSeconds(sorted[introStartIdx].StartPositionTicks || 0);
    const introEnd = sorted.find(
      (c, idx) => idx > introStartIdx && c.MarkerType === 'IntroEnd'
    );
    const nextChapter = sorted[introStartIdx + 1];
    let end = introEnd
      ? ticksToSeconds(introEnd.StartPositionTicks || 0)
      : nextChapter
      ? ticksToSeconds(nextChapter.StartPositionTicks || 0)
      : start + 90;

    if (durationSeconds && durationSeconds > 0) {
      end = Math.min(end, durationSeconds);
    }
    if (end > start + 10) {
      return { start, end };
    }
  }

  // 2. 启发式识别常见 OP / Intro / 片头章节名
  const introRegex = /^(op|opening|intro|片头|主題歌|主题曲)(\b|\s|$|\d)/i;
  const matchIdx = sorted.findIndex((c) => introRegex.test((c.Name || '').trim()));
  if (matchIdx >= 0 && matchIdx + 1 < sorted.length) {
    const start = ticksToSeconds(sorted[matchIdx].StartPositionTicks || 0);
    const end = ticksToSeconds(sorted[matchIdx + 1].StartPositionTicks || 0);
    const span = end - start;
    if (span >= 30 && span <= 180) {
      return { start, end };
    }
  }

  return null;
}

/**
 * 获取剧集的季与分集列表 (GET /emby/Shows/{SeriesId}/Episodes)
 */

export function extractVideoQualityBadges(item?: EmbyItem | null): string[] {
  if (!item) return [];
  const streams = item.MediaSources?.[0]?.MediaStreams || item.MediaStreams || [];
  const videoStream = streams.find((s) => s.Type === 'Video');
  if (!videoStream) return [];

  const badges: string[] = [];
  const width = videoStream.Width || 0;
  const height = videoStream.Height || 0;
  if (width >= 3800 || height >= 2000) {
    badges.push('4K');
  } else if (width >= 1900 || height >= 1000) {
    badges.push('1080P');
  } else if (width >= 1260 || height >= 700) {
    badges.push('720P');
  }

  const rangeText = `${videoStream.VideoRange || ''} ${videoStream.DisplayTitle || ''}`.toUpperCase();
  if (rangeText.includes('DOLBY VISION') || rangeText.includes('DOVI') || /\bDV\b/.test(rangeText)) {
    badges.push('Dolby Vision');
  } else if (rangeText.includes('HDR10+')) {
    badges.push('HDR10+');
  } else if (rangeText.includes('HDR')) {
    badges.push('HDR');
  } else if (videoStream.Codec) {
    const codec = videoStream.Codec.toLowerCase();
    if (codec === 'hevc' || codec === 'h265') badges.push('HEVC');
    else if (codec === 'av1') badges.push('AV1');
    else if (codec === 'h264' || codec === 'avc') badges.push('H.264');
  }

  return badges.slice(0, 2);
}

/**
 * 构造外挂字幕下载/挂载 URL（自动规范化 subrip -> srt / webvtt -> vtt，并优先复用 Emby DeliveryUrl）
 */

export function secondsToTicks(seconds: number): number {
  return Math.round(Math.max(0, seconds) * 10_000_000);
}

export function ticksToSeconds(ticks: number): number {
  return (ticks || 0) / 10_000_000;
}

/**
 * 将字节数格式化为人类可读的文件体积字符串（TB / GB / MB / KB）
 */
export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  const tb = 1024 ** 4;
  const gb = 1024 ** 3;
  const mb = 1024 ** 2;
  if (bytes >= tb) return `${(bytes / tb).toFixed(2)} TB`;
  if (bytes >= gb) return `${(bytes / gb).toFixed(2)} GB`;
  if (bytes >= mb) return `${(bytes / mb).toFixed(1)} MB`;
  return `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

/**
 * 提取媒体条目的主文件体积（字节），优先取首个有效 MediaSource，缺失时回退 item.Size
 */
export function getItemFileSize(item?: EmbyItem | null): number | undefined {
  if (!item) return undefined;
  const sourceSize = item.MediaSources?.find(
    (ms) => typeof ms.Size === 'number' && Number.isFinite(ms.Size) && ms.Size > 0
  )?.Size;
  if (typeof sourceSize === 'number') return sourceSize;
  if (typeof item.Size === 'number' && Number.isFinite(item.Size) && item.Size > 0) {
    return item.Size;
  }
  return undefined;
}

/**
 * 播放开始上报 (POST /emby/Sessions/Playing)
 */

export interface ViewCounts {
  movieCount?: number;
  seriesCount?: number;
  episodeCount?: number;
  albumCount?: number;
  songCount?: number;
}

/**
 * 获取指定媒体库分类下的电影与剧集统计数量 (Limit=0 仅查询 TotalRecordCount，极低开销)
 */

export type SearchFilterType = 'All' | 'Movie' | 'Series';

export interface SearchMediaParams {
  keyword: string;
  filterType?: SearchFilterType;
  parentId?: string; // 可选指定单个媒体库 (ParentId)
  views?: EmbyItem[]; // 可选已缓存的用户媒体库列表
  limit?: number;
  signal?: AbortSignal;
}

export interface FederatedServerTarget {
  id: string;
  name: string;
  url: string;
  userId: string;
  accessToken: string;
  views?: EmbyItem[];
}

export interface FederatedSearchStats {
  serverId: string;
  serverName: string;
  ok: boolean;
  count: number;
  durationMs: number;
  error?: string;
}

export interface FederatedSearchResponse {
  items: EmbyItem[];
  stats: FederatedSearchStats[];
}

/**
 * 跨服搜索结果统一相关度排序：
 * 1. 完全匹配片名优先
 * 2. 前缀匹配优先
 * 3. 非 Episode（剧集主体/电影/合集）优先于单集条目
 * 4. 上映年份较新优先
 */

export interface FederatedHistoryServerStat {
  serverId: string;
  serverName: string;
  ok: boolean;
  count: number;
  durationMs: number;
  error?: string;
}

export interface FederatedPlaybackHistoryResponse {
  items: EmbyItem[];
  stats: FederatedHistoryServerStat[];
}

export interface LibraryItemsQueryOptions {
  startIndex?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'Ascending' | 'Descending';
  genres?: string[];
  years?: number[];
  filters?: string[];
  searchTerm?: string;
  includeItemTypes?: string;
}

/**
 * 分页检索指定媒体库的全部影视条目（支持排序、状态筛选、类型与年份过滤）
 */
