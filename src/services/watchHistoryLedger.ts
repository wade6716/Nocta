// src/services/watchHistoryLedger.ts
// 纯函数本地通用观影进度账本引擎：规范化媒体标识、0ms 本地跨服匹配、剧集/电影续播裁决与多端 LWW 合并（零外部运行时依赖）

export type WatchProgressPromptMode = 'prompt' | 'auto' | 'off';

export interface PlaybackSyncSettings {
  /** 是否启用跨服务器本地观影进度同步与续播提示（纯本地零跨服请求，默认开启） */
  enabled: boolean;
  /** 是否随配置同步（WebDAV / S3 / SMB）在多台设备间同步观影进度账本 */
  syncViaCloud: boolean;
  /** 打开其他服务器详情页/播放页发现更新进度时的提示方式 */
  promptMode: WatchProgressPromptMode;
  /** 是否记录并提示剧集进度 */
  syncEpisodes: boolean;
  /** 是否记录并提示电影进度 */
  syncMovies: boolean;
}

export const DEFAULT_PLAYBACK_SYNC_SETTINGS: PlaybackSyncSettings = {
  enabled: true,
  syncViaCloud: true,
  promptMode: 'prompt',
  syncEpisodes: true,
  syncMovies: true,
};

export const MAX_WATCH_LEDGER_RECORDS = 500;
const TICKS_PER_SECOND = 10_000_000;
const TIMESTAMP_TIE_WINDOW_MS = 5 * 60 * 1000;
const DELETE_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export type CanonicalProviderKey = 'tmdb' | 'tvdb' | 'imdb' | 'bangumi' | 'anidb';
export type CanonicalProviderIds = Partial<Record<CanonicalProviderKey, string>>;

export const PROVIDER_KEY_PRIORITY: readonly CanonicalProviderKey[] = [
  'tmdb',
  'tvdb',
  'imdb',
  'bangumi',
  'anidb',
];

export interface CanonicalWatchRecord {
  /** 规范主匹配键（如 series:tmdb:1399 或 movie:title:dune:2021） */
  key: string;
  mediaKind: 'Episode' | 'Movie';
  /** 剧集名（Episode）或片名（Movie） */
  title: string;
  originalTitle?: string;
  productionYear?: number;
  /** 全部可用外部 ID（用于不同服务器刮削源不一致时的跨 ID 关联） */
  providerIds: CanonicalProviderIds;
  /** 剧集季号（电影为空） */
  seasonNumber?: number;
  /** 剧集集号（电影为空） */
  episodeNumber?: number;
  /** 剧集单集标题（便于展示） */
  episodeName?: string;
  /** 观看位置（秒；完播时为 0） */
  positionSeconds: number;
  /** 片长（秒；用于片长校验与越界钳制） */
  durationSeconds?: number;
  /** 该集或该片是否已完播 */
  played: boolean;
  /** 来源服务器显示名 */
  sourceServerName: string;
  /** 来源服务器语义键（primaryUrl___username） */
  sourceServerKey: string;
  /** 来源条目 ID */
  sourceItemId?: string;
  /** 最后更新时间戳（ms） */
  updatedAt: number;
}

export interface MatchableItemLite {
  Id: string;
  Name?: string;
  OriginalTitle?: string;
  Type?: string;
  ProductionYear?: number;
  PremiereDate?: string;
  RunTimeTicks?: number;
  SeriesId?: string;
  SeriesName?: string;
  SeasonId?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  IndexNumberEnd?: number;
  ProviderIds?: Record<string, string>;
  UserData?: {
    PlaybackPositionTicks?: number;
    Played?: boolean;
    LastPlayedDate?: string;
  };
}

export interface DetailResumeSuggestion {
  action: 'resume_movie' | 'resume_episode' | 'play_next_episode' | 'already_watched';
  record: CanonicalWatchRecord;
  resumeSeconds: number;
  targetSeasonNumber?: number;
  targetEpisodeNumber?: number;
  /** 若已在当前已加载分集列表中找到精确目标集，直接返回其对象 */
  matchedEpisode?: MatchableItemLite;
  /** 若目标集在另一季，返回目标季 ID 供点击时按需加载 */
  targetSeasonId?: string;
  /** 如 S01E03 */
  recordEpisodeTag?: string;
  /** 如 S01E04（仅 play_next_episode 时提供） */
  nextEpisodeTag?: string;
}

export interface PlayerResumeSuggestion {
  record: CanonicalWatchRecord;
  resumeSeconds: number;
  episodeTag?: string;
}

export function normalizePlaybackSyncSettings(
  raw?: (Partial<PlaybackSyncSettings> & { pullMode?: string }) | null
): PlaybackSyncSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_PLAYBACK_SYNC_SETTINGS };
  }

  // 兼容旧版 pullMode 字段名迁移至 promptMode
  const rawMode = raw.promptMode ?? raw.pullMode;
  const promptMode: WatchProgressPromptMode =
    rawMode === 'prompt' || rawMode === 'auto' || rawMode === 'off'
      ? rawMode
      : DEFAULT_PLAYBACK_SYNC_SETTINGS.promptMode;

  return {
    enabled: raw.enabled !== false,
    syncViaCloud: raw.syncViaCloud !== false,
    promptMode,
    syncEpisodes: raw.syncEpisodes !== false,
    syncMovies: raw.syncMovies !== false,
  };
}

export function extractCanonicalProviderIds(
  raw?: Record<string, string> | null
): CanonicalProviderIds {
  if (!raw || typeof raw !== 'object') return {};
  const result: CanonicalProviderIds = {};

  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (typeof rawVal !== 'string' && typeof rawVal !== 'number') continue;
    const val = String(rawVal).trim();
    if (!val) continue;

    const k = rawKey.trim().toLowerCase();
    if (k === 'tmdb' || k === 'themoviedb') {
      result.tmdb = val;
    } else if (k === 'tvdb' || k === 'thetvdb') {
      result.tvdb = val;
    } else if (k === 'imdb') {
      result.imdb = val.toLowerCase();
    } else if (k === 'bangumi' || k === 'bgm') {
      result.bangumi = val;
    } else if (k === 'anidb') {
      result.anidb = val;
    }
  }

  return result;
}

export function mergeProviderIds(
  a?: CanonicalProviderIds | null,
  b?: CanonicalProviderIds | null
): CanonicalProviderIds {
  const merged: CanonicalProviderIds = {};
  for (const key of PROVIDER_KEY_PRIORITY) {
    const val = a?.[key] || b?.[key];
    if (val) merged[key] = val;
  }
  return merged;
}

export function countMatchingProviderIds(
  a?: CanonicalProviderIds | null,
  b?: CanonicalProviderIds | null
): number {
  if (!a || !b) return 0;
  let count = 0;
  for (const key of PROVIDER_KEY_PRIORITY) {
    if (a[key] && b[key] && a[key]!.toLowerCase() === b[key]!.toLowerCase()) {
      count += 1;
    }
  }
  return count;
}

export function hasConflictingProviderIds(
  a?: CanonicalProviderIds | null,
  b?: CanonicalProviderIds | null
): boolean {
  if (!a || !b) return false;
  if (countMatchingProviderIds(a, b) > 0) return false;
  return PROVIDER_KEY_PRIORITY.some(
    (key) => Boolean(a[key]) && Boolean(b[key]) && a[key]!.toLowerCase() !== b[key]!.toLowerCase()
  );
}

function parseChineseSeasonNumeral(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isInteger(n) && n > 0 && n <= 99 ? n : undefined;
  }
  const digitMap: Record<string, number> = {
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  if (trimmed === '十') return 10;
  if (trimmed.length === 1 && digitMap[trimmed] !== undefined) {
    return digitMap[trimmed];
  }
  const tenMatch = trimmed.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/);
  if (tenMatch) {
    const tens = tenMatch[1] ? digitMap[tenMatch[1]] : 1;
    const ones = tenMatch[2] ? digitMap[tenMatch[2]] : 0;
    const val = tens * 10 + ones;
    return val > 0 && val <= 99 ? val : undefined;
  }
  return undefined;
}

/**
 * 从剧集标题尾部提取显式季号（如 "第2季" / "第二季" / "Season 2" / "S02"），
 * 用于独立刮削分季动画（ParentIndexNumber === 1）避免第二季与第一季互相覆盖。
 */
export function extractSeasonNumberFromTitle(title?: string | null): number | undefined {
  if (!title) return undefined;
  const clean = title
    .normalize('NFKC')
    .trim()
    .replace(/\s*[(\[（【]\s*(?:19|20)\d{2}\s*[)\]）】]\s*$/g, '')
    .trim();
  const zhMatch = clean.match(/第\s*([0-9一二两三四五六七八九十]+)\s*季\s*$/i);
  if (zhMatch) {
    return parseChineseSeasonNumeral(zhMatch[1]);
  }
  const enMatch = clean.match(/(?:\s+season\s*(\d{1,2})|\s+s0*(\d{1,2}))\s*$/i);
  if (enMatch) {
    const num = Number(enMatch[1] || enMatch[2]);
    return Number.isInteger(num) && num > 0 && num <= 99 ? num : undefined;
  }
  return undefined;
}

/**
 * 归一化媒体标题用于无 ProviderIds 时的本地跨服匹配
 */
export function normalizeMediaTitle(title?: string | null): string {
  if (!title) return '';
  let text = title.normalize('NFKC').trim().toLowerCase();
  text = text.replace(/\s*[(\[（【]\s*(?:19|20)\d{2}\s*[)\]）】]\s*$/g, '');
  text = text.replace(
    /(?:\s*第\s*[0-9一二三四五六七八九十百]+\s*季|\s+season\s*\d+|\s+s\d{1,2})\s*$/gi,
    ''
  );
  text = text.replace(/[^\p{L}\p{N}]+/gu, '');
  return text;
}

export function extractYearFromItem(
  item?: Pick<MatchableItemLite, 'ProductionYear' | 'PremiereDate'> | null
): number | undefined {
  if (!item) return undefined;
  if (
    typeof item.ProductionYear === 'number' &&
    item.ProductionYear >= 1900 &&
    item.ProductionYear <= 2100
  ) {
    return item.ProductionYear;
  }
  if (typeof item.PremiereDate === 'string') {
    const match = item.PremiereDate.match(/^(\d{4})/);
    if (match) {
      const y = Number(match[1]);
      if (y >= 1900 && y <= 2100) return y;
    }
  }
  return undefined;
}

export function formatEpisodeTag(seasonNumber?: number, episodeNumber?: number): string | undefined {
  if (episodeNumber === undefined || !Number.isFinite(episodeNumber)) return undefined;
  const s = seasonNumber !== undefined && Number.isFinite(seasonNumber) ? seasonNumber : 1;
  return `S${String(s).padStart(2, '0')}E${String(episodeNumber).padStart(2, '0')}`;
}

export function isPlaybackCompleted(
  positionSeconds: number,
  durationSeconds?: number,
  explicitCompleted?: boolean
): boolean {
  if (explicitCompleted) return true;
  if (!durationSeconds || !Number.isFinite(durationSeconds) || durationSeconds <= 30) {
    return false;
  }
  const safePos = Math.max(0, positionSeconds);
  return durationSeconds - safePos < 15 || safePos / durationSeconds > 0.98;
}

export function parseEmbyDateMs(iso?: string | null): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * 构建跨服务器通用规范匹配键
 */
export function buildCanonicalMediaKey(params: {
  mediaKind: 'Episode' | 'Movie';
  providerIds?: CanonicalProviderIds | null;
  title?: string;
  originalTitle?: string;
  productionYear?: number;
}): string | null {
  const prefix = params.mediaKind === 'Episode' ? 'series' : 'movie';
  for (const key of PROVIDER_KEY_PRIORITY) {
    const val = params.providerIds?.[key];
    if (val) {
      return `${prefix}:${key}:${val.toLowerCase()}`;
    }
  }
  const norm = normalizeMediaTitle(params.title) || normalizeMediaTitle(params.originalTitle);
  if (!norm) return null;
  return params.productionYear
    ? `${prefix}:title:${norm}:${params.productionYear}`
    : `${prefix}:title:${norm}`;
}

/**
 * 提取一条观影记录对应的全部可派生规范键（主 key + 各外部平台 ID 键 + 标题年份键），
 * 用于多端删除墓碑写入覆盖，防止同剧在不同客户端以不同键（如 imdb vs tmdb 或未刮削标题键）复活。
 * 注意：存在 productionYear 时仅派生带年份的标题键，与 buildCanonicalMediaKey 保持一致，避免跨年代翻拍片冲突。
 */
export function collectCanonicalRecordKeys(
  rec: Pick<
    CanonicalWatchRecord,
    'key' | 'mediaKind' | 'providerIds' | 'title' | 'originalTitle' | 'productionYear'
  >
): string[] {
  const prefix = rec.mediaKind === 'Episode' ? 'series' : 'movie';
  const keys = new Set<string>();
  if (rec.key?.trim()) {
    keys.add(rec.key.trim().toLowerCase());
  }
  for (const pKey of PROVIDER_KEY_PRIORITY) {
    const val = rec.providerIds?.[pKey];
    if (val) {
      keys.add(`${prefix}:${pKey}:${val.toLowerCase()}`);
    }
  }
  const normTitle = normalizeMediaTitle(rec.title);
  const normOrig = normalizeMediaTitle(rec.originalTitle);
  for (const t of [normTitle, normOrig]) {
    if (!t) continue;
    if (rec.productionYear) {
      keys.add(`${prefix}:title:${t}:${rec.productionYear}`);
    } else {
      keys.add(`${prefix}:title:${t}`);
    }
  }
  return Array.from(keys);
}

/**
 * 提取用于在合并/复活时校验或清理删除墓碑的规范键：
 * - 若记录包含外部 ProviderId，则仅校验其主 key 与各外部平台 ID 键，绝不用 `:title:` 墓碑误杀不同 ProviderId 的同名/翻拍影视；
 * - 若记录为无外部 ID 的纯标题兜底记录，则校验其完整派生键（含标题/年份键）。
 */
export function collectCanonicalTombstoneCheckKeys(
  rec: Pick<
    CanonicalWatchRecord,
    'key' | 'mediaKind' | 'providerIds' | 'title' | 'originalTitle' | 'productionYear'
  >
): string[] {
  const prefix = rec.mediaKind === 'Episode' ? 'series' : 'movie';
  const providerKeys: string[] = [];
  for (const pKey of PROVIDER_KEY_PRIORITY) {
    const val = rec.providerIds?.[pKey];
    if (val) {
      providerKeys.push(`${prefix}:${pKey}:${val.toLowerCase()}`);
    }
  }
  if (providerKeys.length === 0) {
    return collectCanonicalRecordKeys(rec);
  }
  const keys = new Set<string>(providerKeys);
  if (rec.key?.trim()) {
    keys.add(rec.key.trim().toLowerCase());
  }
  return Array.from(keys);
}

function getKeyPriorityRank(key: string): number {
  const parts = key.split(':');
  const provider = parts[1] as CanonicalProviderKey | 'title' | undefined;
  if (!provider || provider === 'title') return 0;
  const idx = PROVIDER_KEY_PRIORITY.indexOf(provider);
  return idx >= 0 ? PROVIDER_KEY_PRIORITY.length - idx : 0;
}

function pickPreferredCanonicalKey(a: string, b: string): string {
  const rankA = getKeyPriorityRank(a);
  const rankB = getKeyPriorityRank(b);
  if (rankA !== rankB) return rankA > rankB ? a : b;
  return a <= b ? a : b;
}

export function sanitizeWatchRecord(
  raw: unknown,
  fallbackKey?: string,
  fallbackUpdatedAt = 0
): CanonicalWatchRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<CanonicalWatchRecord>;
  const mediaKind = obj.mediaKind === 'Episode' || obj.mediaKind === 'Movie' ? obj.mediaKind : null;
  if (!mediaKind) return null;

  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  const originalTitle =
    typeof obj.originalTitle === 'string' && obj.originalTitle.trim()
      ? obj.originalTitle.trim()
      : undefined;
  const productionYear =
    typeof obj.productionYear === 'number' && obj.productionYear >= 1900 && obj.productionYear <= 2100
      ? Math.floor(obj.productionYear)
      : undefined;
  const providerIds = extractCanonicalProviderIds(obj.providerIds as Record<string, string>);
  const key =
    (typeof obj.key === 'string' && obj.key.trim().toLowerCase()) ||
    buildCanonicalMediaKey({ mediaKind, providerIds, title, originalTitle, productionYear }) ||
    (fallbackKey ? fallbackKey.trim().toLowerCase() : '');
  if (!key) return null;

  const played = Boolean(obj.played);
  const rawPos = Number(obj.positionSeconds);
  const positionSeconds = played
    ? 0
    : Number.isFinite(rawPos) && rawPos > 0
    ? Math.floor(rawPos)
    : 0;
  const rawDur = Number(obj.durationSeconds);
  const durationSeconds = Number.isFinite(rawDur) && rawDur > 0 ? Math.floor(rawDur) : undefined;
  const rawUpdated = Number(obj.updatedAt);
  const updatedAt =
    Number.isFinite(rawUpdated) && rawUpdated > 0 ? Math.floor(rawUpdated) : fallbackUpdatedAt;

  const seasonNumber =
    mediaKind === 'Episode' &&
    typeof obj.seasonNumber === 'number' &&
    Number.isFinite(obj.seasonNumber)
      ? Math.floor(obj.seasonNumber)
      : undefined;
  const episodeNumber =
    mediaKind === 'Episode' &&
    typeof obj.episodeNumber === 'number' &&
    Number.isFinite(obj.episodeNumber)
      ? Math.floor(obj.episodeNumber)
      : undefined;

  return {
    key,
    mediaKind,
    title: title || '未命名',
    ...(originalTitle ? { originalTitle } : {}),
    ...(productionYear ? { productionYear } : {}),
    providerIds,
    ...(seasonNumber !== undefined ? { seasonNumber } : {}),
    ...(episodeNumber !== undefined ? { episodeNumber } : {}),
    ...(typeof obj.episodeName === 'string' && obj.episodeName.trim()
      ? { episodeName: obj.episodeName.trim() }
      : {}),
    positionSeconds,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    played,
    sourceServerName:
      typeof obj.sourceServerName === 'string' && obj.sourceServerName.trim()
        ? obj.sourceServerName.trim()
        : '其他服务器',
    sourceServerKey:
      typeof obj.sourceServerKey === 'string' ? obj.sourceServerKey.trim().toLowerCase() : '',
    ...(typeof obj.sourceItemId === 'string' && obj.sourceItemId.trim()
      ? { sourceItemId: obj.sourceItemId.trim() }
      : {}),
    updatedAt,
  };
}

/**
 * 从当前播放/详情条目构建标准观影账本记录
 */
export function buildWatchRecordFromItem(params: {
  item: MatchableItemLite;
  parentSeries?: MatchableItemLite | null;
  positionSeconds: number;
  durationSeconds?: number;
  completed?: boolean;
  sourceServerName: string;
  sourceServerKey: string;
  now?: number;
}): CanonicalWatchRecord | null {
  const type = (params.item.Type || '').trim();
  if (type !== 'Episode' && type !== 'Movie') return null;

  const mediaKind: 'Episode' | 'Movie' = type;
  const durSec =
    params.durationSeconds && params.durationSeconds > 0
      ? Math.floor(params.durationSeconds)
      : params.item.RunTimeTicks && params.item.RunTimeTicks > 0
      ? Math.floor(params.item.RunTimeTicks / TICKS_PER_SECOND)
      : undefined;

  const safePos = Math.max(0, Math.floor(Number.isFinite(params.positionSeconds) ? params.positionSeconds : 0));
  const played = isPlaybackCompleted(safePos, durSec, params.completed);

  // 未完播且进度 < 5s 不记入账本，防止误点开即退出冲刷有效进度
  if (!played && safePos < 5) {
    return null;
  }

  const title =
    mediaKind === 'Episode'
      ? (params.parentSeries?.Name || params.item.SeriesName || params.item.Name || '').trim()
      : (params.item.Name || '').trim();
  const originalTitle =
    mediaKind === 'Episode'
      ? params.parentSeries?.OriginalTitle?.trim() || undefined
      : params.item.OriginalTitle?.trim() || undefined;
  const productionYear =
    mediaKind === 'Episode'
      ? extractYearFromItem(params.parentSeries) ?? extractYearFromItem(params.item)
      : extractYearFromItem(params.item);

  // 剧集仅提取父级 Series 的外部 ID（避免单集级 ProviderId 污染 series:* 主键）
  const providerIds =
    mediaKind === 'Episode'
      ? extractCanonicalProviderIds(params.parentSeries?.ProviderIds)
      : extractCanonicalProviderIds(params.item.ProviderIds);

  const key = buildCanonicalMediaKey({
    mediaKind,
    providerIds,
    title,
    originalTitle,
    productionYear,
  });
  if (!key) return null;

  const rawSeasonNumber =
    mediaKind === 'Episode'
      ? typeof params.item.ParentIndexNumber === 'number' && Number.isFinite(params.item.ParentIndexNumber)
        ? Math.floor(params.item.ParentIndexNumber)
        : 1
      : undefined;
  const titleSeasonNumber =
    mediaKind === 'Episode'
      ? extractSeasonNumberFromTitle(title) ??
        extractSeasonNumberFromTitle(originalTitle) ??
        extractSeasonNumberFromTitle(params.item.SeriesName)
      : undefined;
  // 若 Emby 将第二季及以上拆分为独立 Series（ParentIndexNumber === 1），优先保留标题中的显式季号
  const seasonNumber =
    mediaKind === 'Episode'
      ? rawSeasonNumber === 1 && titleSeasonNumber && titleSeasonNumber > 1
        ? titleSeasonNumber
        : rawSeasonNumber
      : undefined;
  const episodeNumber =
    mediaKind === 'Episode' &&
    typeof params.item.IndexNumber === 'number' &&
    Number.isFinite(params.item.IndexNumber)
      ? Math.floor(params.item.IndexNumber)
      : undefined;

  // 剧集必须知道具体集号才有跨服定位意义
  if (mediaKind === 'Episode' && episodeNumber === undefined) {
    return null;
  }

  return {
    key,
    mediaKind,
    title: title || '未命名',
    ...(originalTitle ? { originalTitle } : {}),
    ...(productionYear ? { productionYear } : {}),
    providerIds,
    ...(seasonNumber !== undefined ? { seasonNumber } : {}),
    ...(episodeNumber !== undefined ? { episodeNumber } : {}),
    ...(mediaKind === 'Episode' && params.item.Name?.trim()
      ? { episodeName: params.item.Name.trim() }
      : {}),
    positionSeconds: played ? 0 : safePos,
    ...(durSec !== undefined ? { durationSeconds: durSec } : {}),
    played,
    sourceServerName: params.sourceServerName.trim() || '其他服务器',
    sourceServerKey: params.sourceServerKey.trim().toLowerCase(),
    sourceItemId: String(params.item.Id),
    updatedAt: params.now ?? Date.now(),
  };
}

function isSameMediaEntity(
  a: {
    mediaKind: 'Episode' | 'Movie';
    providerIds?: CanonicalProviderIds | null;
    title?: string;
    originalTitle?: string;
    productionYear?: number;
  },
  b: {
    mediaKind: 'Episode' | 'Movie';
    providerIds?: CanonicalProviderIds | null;
    title?: string;
    originalTitle?: string;
    productionYear?: number;
  }
): { matched: boolean; score: number } {
  if (a.mediaKind !== b.mediaKind) return { matched: false, score: 0 };

  const providerHits = countMatchingProviderIds(a.providerIds, b.providerIds);
  if (providerHits > 0) {
    return { matched: true, score: 1000 * providerHits };
  }

  // 相同外部平台 ID 互斥时严禁标题兜底误匹配
  if (hasConflictingProviderIds(a.providerIds, b.providerIds)) {
    return { matched: false, score: 0 };
  }

  const aTitles = new Set<string>();
  const bTitles = new Set<string>();
  const a1 = normalizeMediaTitle(a.title);
  const a2 = normalizeMediaTitle(a.originalTitle);
  const b1 = normalizeMediaTitle(b.title);
  const b2 = normalizeMediaTitle(b.originalTitle);
  if (a1) aTitles.add(a1);
  if (a2) aTitles.add(a2);
  if (b1) bTitles.add(b1);
  if (b2) bTitles.add(b2);

  let exactTitle = false;
  for (const t of aTitles) {
    if (bTitles.has(t)) {
      exactTitle = true;
      break;
    }
  }
  if (!exactTitle) return { matched: false, score: 0 };

  if (a.productionYear && b.productionYear) {
    const diff = Math.abs(a.productionYear - b.productionYear);
    if (diff > 1) return { matched: false, score: 0 };
    return { matched: true, score: diff === 0 ? 160 : 140 };
  }

  return { matched: true, score: 120 };
}

/**
 * 0ms 本地账本查找：在当前服务器打开任意电影/剧集时，瞬间定位本地账本中对应的观看记录
 */
export function findMatchingWatchRecord(
  records: Record<string, CanonicalWatchRecord>,
  target: {
    mediaKind: 'Episode' | 'Movie';
    providerIds?: CanonicalProviderIds | null;
    title?: string;
    originalTitle?: string;
    productionYear?: number;
  }
): CanonicalWatchRecord | null {
  const directKey = buildCanonicalMediaKey(target);
  if (directKey && records[directKey]) {
    const hit = records[directKey];
    if (hit.mediaKind === target.mediaKind) {
      return hit;
    }
  }

  let best: CanonicalWatchRecord | null = null;
  let bestScore = -1;

  for (const rec of Object.values(records)) {
    const cmp = isSameMediaEntity(target, rec);
    if (!cmp.matched) continue;
    if (
      cmp.score > bestScore ||
      (cmp.score === bestScore && best && rec.updatedAt > best.updatedAt)
    ) {
      best = rec;
      bestScore = cmp.score;
    }
  }

  return best;
}

export function pruneWatchLedger(
  records: Record<string, CanonicalWatchRecord>,
  maxRecords = MAX_WATCH_LEDGER_RECORDS
): Record<string, CanonicalWatchRecord> {
  const entries = Object.entries(records);
  if (entries.length <= maxRecords) return records;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, maxRecords));
}

/**
 * 将最新观看进度写入本地账本：自动跨键收敛（如标题键升级为 TMDB 键）、合并 ProviderIds 并控制上限
 */
export function upsertWatchRecordInLedger(
  records: Record<string, CanonicalWatchRecord>,
  incoming: CanonicalWatchRecord,
  maxRecords = MAX_WATCH_LEDGER_RECORDS
): { next: Record<string, CanonicalWatchRecord>; finalKey: string; replacedKey?: string } {
  const existing = findMatchingWatchRecord(records, incoming);
  const next: Record<string, CanonicalWatchRecord> = { ...records };

  if (!existing) {
    next[incoming.key] = incoming;
    return {
      next: pruneWatchLedger(next, maxRecords),
      finalKey: incoming.key,
    };
  }

  const finalKey = pickPreferredCanonicalKey(existing.key, incoming.key);
  const mergedProviderIds = mergeProviderIds(existing.providerIds, incoming.providerIds);
  const replacedKey = existing.key !== finalKey ? existing.key : undefined;
  if (replacedKey) {
    delete next[replacedKey];
  }

  // 若入参时间戳早于已有记录，保留较新进度仅融合外部 ID 与规范键
  if (incoming.updatedAt < existing.updatedAt) {
    next[finalKey] = {
      ...existing,
      key: finalKey,
      providerIds: mergedProviderIds,
      title: existing.title || incoming.title,
      originalTitle: existing.originalTitle || incoming.originalTitle,
      productionYear: existing.productionYear || incoming.productionYear,
    };
    return { next: pruneWatchLedger(next, maxRecords), finalKey, replacedKey };
  }

  const sameEpisodeOrMovie =
    existing.mediaKind === 'Movie' ||
    ((existing.seasonNumber ?? 1) === (incoming.seasonNumber ?? 1) &&
      existing.episodeNumber === incoming.episodeNumber);

  // 若刚在 5 分钟内标记该集完播，拒绝旧的未完播事件倒退覆盖
  if (
    sameEpisodeOrMovie &&
    existing.played &&
    !incoming.played &&
    incoming.updatedAt <= existing.updatedAt + TIMESTAMP_TIE_WINDOW_MS
  ) {
    next[finalKey] = {
      ...existing,
      key: finalKey,
      providerIds: mergedProviderIds,
    };
    return { next: pruneWatchLedger(next, maxRecords), finalKey, replacedKey };
  }

  next[finalKey] = {
    ...incoming,
    key: finalKey,
    providerIds: mergedProviderIds,
    title: incoming.title || existing.title,
    originalTitle: incoming.originalTitle || existing.originalTitle,
    productionYear: incoming.productionYear || existing.productionYear,
  };

  return {
    next: pruneWatchLedger(next, maxRecords),
    finalKey,
    replacedKey,
  };
}

export function validateDurationCompatibilitySeconds(
  sourceDurationSec?: number,
  targetDurationSec?: number
): boolean {
  if (!sourceDurationSec || sourceDurationSec <= 0 || !targetDurationSec || targetDurationSec <= 0) {
    return true;
  }
  const absDiff = Math.abs(sourceDurationSec - targetDurationSec);
  const maxSec = Math.max(sourceDurationSec, targetDurationSec);
  const ratioDiff = maxSec > 0 ? absDiff / maxSec : 0;
  return !(ratioDiff > 0.25 && absDiff > 600);
}

export function clampResumeSeconds(positionSeconds: number, targetDurationSec?: number): number {
  const safePos = Math.max(0, Math.floor(positionSeconds));
  if (targetDurationSec && targetDurationSec > 30) {
    return Math.min(safePos, Math.max(5, Math.floor(targetDurationSec - 15)));
  }
  return safePos;
}

function findEpisodeBySeasonAndNumber(
  episodes: MatchableItemLite[],
  seasonNumber: number,
  episodeNumber: number
): MatchableItemLite | undefined {
  // 精确匹配
  const exact = episodes.find((ep) => {
    const epSeason =
      typeof ep.ParentIndexNumber === 'number' && Number.isFinite(ep.ParentIndexNumber)
        ? ep.ParentIndexNumber
        : 1;
    return epSeason === seasonNumber && ep.IndexNumber === episodeNumber;
  });
  if (exact) return exact;

  // 合并集兼容（例如 E02 命中 E01-E02）
  return episodes.find((ep) => {
    const epSeason =
      typeof ep.ParentIndexNumber === 'number' && Number.isFinite(ep.ParentIndexNumber)
        ? ep.ParentIndexNumber
        : 1;
    return (
      epSeason === seasonNumber &&
      typeof ep.IndexNumber === 'number' &&
      typeof ep.IndexNumberEnd === 'number' &&
      ep.IndexNumber <= episodeNumber &&
      ep.IndexNumberEnd >= episodeNumber
    );
  });
}

function findNextEpisodeAfter(
  episodes: MatchableItemLite[],
  seasonNumber: number,
  episodeNumber: number
): MatchableItemLite | undefined {
  const sameSeasonSorted = episodes
    .filter((ep) => {
      const epSeason =
        typeof ep.ParentIndexNumber === 'number' && Number.isFinite(ep.ParentIndexNumber)
          ? ep.ParentIndexNumber
          : 1;
      return epSeason === seasonNumber && typeof ep.IndexNumber === 'number';
    })
    .sort((a, b) => (a.IndexNumber || 0) - (b.IndexNumber || 0));

  return sameSeasonSorted.find((ep) => (ep.IndexNumber || 0) > episodeNumber);
}

/**
 * 详情页 0ms 跨服续播裁决：判断本地账本是否比当前 Emby 服务器更新，并定位具体目标集/下一集
 */
export function evaluateDetailResumeSuggestion(params: {
  record: CanonicalWatchRecord;
  currentServerKey: string;
  mediaKind: 'Episode' | 'Movie';
  currentItem?: MatchableItemLite | null;
  currentEpisodes?: MatchableItemLite[];
  currentSeasons?: MatchableItemLite[];
}): DetailResumeSuggestion | null {
  const { record, mediaKind, currentItem } = params;
  if (record.mediaKind !== mediaKind) return null;

  // 1. 电影详情页裁决
  if (mediaKind === 'Movie') {
    if (!currentItem) return null;
    const localPos = (currentItem.UserData?.PlaybackPositionTicks || 0) / TICKS_PER_SECOND;
    const localPlayed = Boolean(currentItem.UserData?.Played);
    const localLastPlayedMs = parseEmbyDateMs(currentItem.UserData?.LastPlayedDate);
    const targetDurSec =
      currentItem.RunTimeTicks && currentItem.RunTimeTicks > 0
        ? currentItem.RunTimeTicks / TICKS_PER_SECOND
        : undefined;

    if (!validateDurationCompatibilitySeconds(record.durationSeconds, targetDurSec)) {
      return null;
    }

    // 若当前服务器有明显更新的播放时间（> 5 分钟），信任当前服务器
    if (localLastPlayedMs && localLastPlayedMs > record.updatedAt + TIMESTAMP_TIE_WINDOW_MS) {
      return null;
    }

    if (record.played) {
      if (localPlayed) return null;
      return {
        action: 'already_watched',
        record,
        resumeSeconds: 0,
      };
    }

    const clamped = clampResumeSeconds(record.positionSeconds, targetDurSec);
    if (clamped < 10) return null;
    // 若当前服本身已经一致（差值 < 15s）或已播得更靠后（在同时间窗口内），不打扰
    if (!localPlayed && Math.abs(localPos - clamped) < 15) return null;
    if (
      !localPlayed &&
      localPos > clamped + 15 &&
      (!localLastPlayedMs || Math.abs(localLastPlayedMs - record.updatedAt) <= TIMESTAMP_TIE_WINDOW_MS)
    ) {
      return null;
    }

    return {
      action: 'resume_movie',
      record,
      resumeSeconds: clamped,
    };
  }

  // 2. 剧集 / 分集详情页裁决（支持跨集与跨季直接定位）
  const targetSeason = record.seasonNumber ?? 1;
  const targetEpisode = record.episodeNumber;
  if (targetEpisode === undefined) return null;

  const episodes = params.currentEpisodes || [];
  const seasons = params.currentSeasons || [];
  const recordEpisodeTag = formatEpisodeTag(targetSeason, targetEpisode);

  // 检查当前服务器上该剧是否已有比账本更新（> 5 分钟）的观看记录
  const allKnownEps: MatchableItemLite[] = [...episodes];
  if (
    currentItem?.Type === 'Episode' &&
    !allKnownEps.some((e) => e.Id === currentItem.Id)
  ) {
    allKnownEps.push(currentItem);
  }
  for (const ep of allKnownEps) {
    const epLastMs = parseEmbyDateMs(ep.UserData?.LastPlayedDate);
    if (epLastMs && epLastMs > record.updatedAt + TIMESTAMP_TIE_WINDOW_MS) {
      return null;
    }
  }

  const matchedEp = findEpisodeBySeasonAndNumber(allKnownEps, targetSeason, targetEpisode);
  const matchedSeason = seasons.find((s) => s.IndexNumber === targetSeason);

  // 确认目标服至少拥有这一季或这一集（否则目标服根本没有这集，不误弹）
  if (!matchedEp && !matchedSeason) {
    return null;
  }

  if (matchedEp) {
    const epPos = (matchedEp.UserData?.PlaybackPositionTicks || 0) / TICKS_PER_SECOND;
    const epPlayed = Boolean(matchedEp.UserData?.Played);
    const epDurSec =
      matchedEp.RunTimeTicks && matchedEp.RunTimeTicks > 0
        ? matchedEp.RunTimeTicks / TICKS_PER_SECOND
        : undefined;

    if (!validateDurationCompatibilitySeconds(record.durationSeconds, epDurSec)) {
      return null;
    }

    if (record.played) {
      // 若当前服这集也已经看过，或者下一集已经在播了，就不必重复提示
      if (epPlayed) return null;
      const nextEp = findNextEpisodeAfter(allKnownEps, targetSeason, targetEpisode);
      if (nextEp) {
        const nextPos = (nextEp.UserData?.PlaybackPositionTicks || 0) / TICKS_PER_SECOND;
        if (nextEp.UserData?.Played || nextPos >= 15) return null;
        return {
          action: 'play_next_episode',
          record,
          resumeSeconds: 0,
          targetSeasonNumber: targetSeason,
          targetEpisodeNumber: nextEp.IndexNumber,
          matchedEpisode: nextEp,
          targetSeasonId: matchedSeason?.Id ? String(matchedSeason.Id) : undefined,
          recordEpisodeTag,
          nextEpisodeTag: formatEpisodeTag(targetSeason, nextEp.IndexNumber),
        };
      }
      // 本季最后一集已完播时，若目标服存在下一季，则引导续播下一季第 1 集
      const nextSeason = seasons.find((s) => s.IndexNumber === targetSeason + 1);
      if (nextSeason?.Id) {
        return {
          action: 'play_next_episode',
          record,
          resumeSeconds: 0,
          targetSeasonNumber: targetSeason + 1,
          targetEpisodeNumber: 1,
          targetSeasonId: String(nextSeason.Id),
          recordEpisodeTag,
          nextEpisodeTag: formatEpisodeTag(targetSeason + 1, 1),
        };
      }
      return {
        action: 'already_watched',
        record,
        resumeSeconds: 0,
        targetSeasonNumber: targetSeason,
        targetEpisodeNumber: targetEpisode,
        matchedEpisode: matchedEp,
        targetSeasonId: matchedSeason?.Id ? String(matchedSeason.Id) : undefined,
        recordEpisodeTag,
      };
    }

    const clamped = clampResumeSeconds(record.positionSeconds, epDurSec);
    if (clamped < 10) return null;
    if (!epPlayed && Math.abs(epPos - clamped) < 15) return null;
    if (!epPlayed && epPos > clamped + 15) return null;

    return {
      action: 'resume_episode',
      record,
      resumeSeconds: clamped,
      targetSeasonNumber: targetSeason,
      targetEpisodeNumber: targetEpisode,
      matchedEpisode: matchedEp,
      targetSeasonId: matchedSeason?.Id ? String(matchedSeason.Id) : undefined,
      recordEpisodeTag,
    };
  }

  // 目标集在另一季（尚未拉取该季分集列表）：
  // 若当前就在来源服务器本身，用户主动切换季标签时不误弹跨服提示
  const normalizedCurrentServerKey = params.currentServerKey.trim().toLowerCase();
  if (
    record.sourceServerKey &&
    normalizedCurrentServerKey &&
    record.sourceServerKey === normalizedCurrentServerKey
  ) {
    return null;
  }

  if (record.played) {
    return {
      action: 'play_next_episode',
      record,
      resumeSeconds: 0,
      targetSeasonNumber: targetSeason,
      targetEpisodeNumber: targetEpisode + 1,
      targetSeasonId: matchedSeason ? String(matchedSeason.Id) : undefined,
      recordEpisodeTag,
      nextEpisodeTag: formatEpisodeTag(targetSeason, targetEpisode + 1),
    };
  }

  if (record.positionSeconds < 10) return null;
  return {
    action: 'resume_episode',
    record,
    resumeSeconds: record.positionSeconds,
    targetSeasonNumber: targetSeason,
    targetEpisodeNumber: targetEpisode,
    targetSeasonId: matchedSeason ? String(matchedSeason.Id) : undefined,
    recordEpisodeTag,
  };
}

/**
 * 播放页 0ms 续播裁决：仅当当前正在播放的正好是账本中的同一电影/同一集且进度明显落后时触发
 */
export function evaluatePlayerResumeSuggestion(params: {
  record: CanonicalWatchRecord;
  currentItem: MatchableItemLite;
  liveSeconds: number;
  liveDurationSeconds?: number;
}): PlayerResumeSuggestion | null {
  const { record, currentItem, liveSeconds, liveDurationSeconds } = params;
  const type = (currentItem.Type || '').trim();
  if (type !== record.mediaKind) return null;
  if (record.played) return null;

  if (type === 'Episode') {
    const rawCurSeason =
      typeof currentItem.ParentIndexNumber === 'number' &&
      Number.isFinite(currentItem.ParentIndexNumber)
        ? currentItem.ParentIndexNumber
        : 1;
    const titleSeason = extractSeasonNumberFromTitle(currentItem.SeriesName);
    const curSeason =
      rawCurSeason === 1 && titleSeason && titleSeason > 1 ? titleSeason : rawCurSeason;
    const recSeason = record.seasonNumber ?? 1;
    const recEp = record.episodeNumber;
    if (recEp === undefined || curSeason !== recSeason) return null;
    const matchesExact = currentItem.IndexNumber === recEp;
    const matchesMerged =
      typeof currentItem.IndexNumber === 'number' &&
      typeof currentItem.IndexNumberEnd === 'number' &&
      currentItem.IndexNumber <= recEp &&
      currentItem.IndexNumberEnd >= recEp;
    if (!matchesExact && !matchesMerged) return null;
  }

  const localLastPlayedMs = parseEmbyDateMs(currentItem.UserData?.LastPlayedDate);
  if (localLastPlayedMs && localLastPlayedMs > record.updatedAt + TIMESTAMP_TIE_WINDOW_MS) {
    return null;
  }

  const targetDurSec =
    liveDurationSeconds && liveDurationSeconds > 0
      ? liveDurationSeconds
      : currentItem.RunTimeTicks && currentItem.RunTimeTicks > 0
      ? currentItem.RunTimeTicks / TICKS_PER_SECOND
      : undefined;
  if (!validateDurationCompatibilitySeconds(record.durationSeconds, targetDurSec)) {
    return null;
  }

  const clamped = clampResumeSeconds(record.positionSeconds, targetDurSec);
  if (clamped < 10) return null;
  // 仅当账本进度明显领先当前播放位置（≥ 15s）时才提示/跳转，避免倒退打扰
  if (clamped <= liveSeconds + 15) return null;

  return {
    record,
    resumeSeconds: clamped,
    episodeTag:
      type === 'Episode' ? formatEpisodeTag(record.seasonNumber, record.episodeNumber) : undefined,
  };
}

/**
 * 多端配置同步（WebDAV / S3 / SMB）双向合并观影账本：
 * - 按 updatedAt 执行公平 LWW
 * - 支持全派生键删除墓碑（90 天 TTL）彻底防跨键复活
 * - 自动将同剧的不同键（如标题键 vs TMDB 键）收敛至最高优先级规范键
 */
export function mergeWatchHistoryLedgers(params: {
  localRecords?: Record<string, CanonicalWatchRecord> | null;
  remoteRecords?: Record<string, CanonicalWatchRecord> | null;
  localDeleteTimestamps?: Record<string, number> | null;
  remoteDeleteTimestamps?: Record<string, number> | null;
  now?: number;
  maxRecords?: number;
}): {
  merged: Record<string, CanonicalWatchRecord>;
  deleteTimestamps: Record<string, number>;
} {
  const now = params.now ?? Date.now();
  const maxRecords = params.maxRecords ?? MAX_WATCH_LEDGER_RECORDS;
  const cutoff = now - DELETE_TOMBSTONE_TTL_MS;

  // 1. 合并有效删除时间戳（90 天 TTL）
  const deleteTimestamps: Record<string, number> = {};
  for (const src of [params.localDeleteTimestamps, params.remoteDeleteTimestamps]) {
    if (!src || typeof src !== 'object') continue;
    for (const [rawKey, rawTs] of Object.entries(src)) {
      const k = rawKey.trim().toLowerCase();
      const ts = Number(rawTs);
      if (!k || !Number.isFinite(ts) || ts <= 0 || ts < cutoff) continue;
      deleteTimestamps[k] = Math.max(deleteTimestamps[k] || 0, Math.floor(ts));
    }
  }

  // 2. 收集全部合法条目，按适用墓碑键校验是否已被更新的删除墓碑覆盖
  // （带外部 ProviderId 的条目仅校验其主 key 与 ProviderId 键，绝不用 `:title:` 墓碑误杀翻拍/同名片）
  const candidates: CanonicalWatchRecord[] = [];
  for (const map of [params.localRecords, params.remoteRecords]) {
    if (!map || typeof map !== 'object') continue;
    for (const [k, rawRec] of Object.entries(map)) {
      const rec = sanitizeWatchRecord(rawRec, k, 0);
      if (!rec) continue;
      const checkKeys = collectCanonicalTombstoneCheckKeys(rec);
      let maxDelTs = deleteTimestamps[k.trim().toLowerCase()] || 0;
      for (const derivedKey of checkKeys) {
        const ts = deleteTimestamps[derivedKey] || 0;
        if (ts > maxDelTs) maxDelTs = ts;
      }
      if (maxDelTs > 0 && maxDelTs >= rec.updatedAt) {
        continue;
      }
      candidates.push(rec);
    }
  }

  // 按 updatedAt 升序处理，确保较新的条目覆盖较旧条目，同时保留跨键收敛与 ProviderIds 并集
  candidates.sort((a, b) => a.updatedAt - b.updatedAt);

  let merged: Record<string, CanonicalWatchRecord> = {};
  for (const rec of candidates) {
    const existing = findMatchingWatchRecord(merged, rec);
    if (!existing) {
      merged[rec.key] = rec;
      continue;
    }

    const finalKey = pickPreferredCanonicalKey(existing.key, rec.key);
    const mergedProviderIds = mergeProviderIds(existing.providerIds, rec.providerIds);
    if (existing.key !== finalKey) {
      delete merged[existing.key];
    }

    const winner = rec.updatedAt >= existing.updatedAt ? rec : existing;
    const loser = winner === rec ? existing : rec;

    merged[finalKey] = {
      ...winner,
      key: finalKey,
      providerIds: mergedProviderIds,
      title: winner.title || loser.title,
      originalTitle: winner.originalTitle || loser.originalTitle,
      productionYear: winner.productionYear || loser.productionYear,
    };
  }

  merged = pruneWatchLedger(merged, maxRecords);

  // 清理已被更新复活记录超越的适用删除时间戳
  for (const rec of Object.values(merged)) {
    for (const derivedKey of collectCanonicalTombstoneCheckKeys(rec)) {
      if (deleteTimestamps[derivedKey] && rec.updatedAt > deleteTimestamps[derivedKey]) {
        delete deleteTimestamps[derivedKey];
      }
    }
  }

  return { merged, deleteTimestamps };
}
