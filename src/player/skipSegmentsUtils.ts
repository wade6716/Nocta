import {
  buildCanonicalMediaKey,
  countMatchingProviderIds,
  extractCanonicalProviderIds,
  extractSeasonNumberFromTitle,
  extractYearFromItem,
  hasConflictingProviderIds,
  mergeProviderIds,
  normalizeMediaTitle,
  PROVIDER_KEY_PRIORITY,
  type CanonicalProviderIds,
} from '../services/watchHistoryLedger.ts';

export interface SkipSegmentLike {
  itemId?: string;
  introEnd?: number;
  outroStart?: number;
  outroOffsetFromEnd?: number;
  introUpdatedAt?: number;
  outroUpdatedAt?: number;
  canonicalKey?: string;
  seriesName?: string;
  /** 剧集季号（0 为特别篇/OVA，1+ 为正片季；用于同剧多季与独立分季番剧严格隔离） */
  seasonNumber?: number;
  /** 剧集级外部刮削平台 ID（仅来自父级 Series，严禁取单集 Episode ProviderIds） */
  seriesProviderIds?: CanonicalProviderIds;
  /** 剧集级首播/制作年份（仅来自 item.Type === 'Series'，严禁取 Episode 年份） */
  seriesYear?: number;
  updatedAt?: number;
}

export interface SkipSegmentItemLike {
  Id: string;
  Name?: string;
  OriginalTitle?: string;
  SeriesId?: string | number;
  SeriesName?: string;
  SeasonId?: string | number;
  SeasonName?: string;
  ParentId?: string | number;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  Type?: string;
  ProductionYear?: number;
  PremiereDate?: string;
  ProviderIds?: Record<string, string>;
}

export interface SkipSeriesMetadataContext {
  seriesYear?: number;
  seriesProviderIds?: CanonicalProviderIds;
}

export interface ResolvedSkipSegmentsMatch<T extends SkipSegmentLike = SkipSegmentLike> {
  segments: T;
  matchedKey: string;
  allMatchedKeys: string[];
}

export function hasActiveSkipSegments(entry?: SkipSegmentLike | null): boolean {
  return Boolean(
    entry &&
      (entry.introEnd !== undefined ||
        entry.outroStart !== undefined ||
        entry.outroOffsetFromEnd !== undefined)
  );
}

export function isSkipSeriesLikeItem(item?: SkipSegmentItemLike | null): boolean {
  if (!item) return false;
  if (
    item.Type === 'Series' ||
    item.Type === 'Episode' ||
    (item.SeriesId !== undefined && item.SeriesId !== null && String(item.SeriesId).trim() !== '') ||
    Boolean(item.SeriesName?.trim())
  ) {
    return true;
  }
  return Boolean(extractEpisodicVideoInfo(item));
}

export function isValidSkipSeasonNumber(season: unknown): season is number {
  return typeof season === 'number' && Number.isInteger(season) && season >= 0 && season <= 99;
}

function parseSpecialsSeasonLabel(label?: string | null): boolean {
  if (!label) return false;
  const clean = label.normalize('NFKC').trim().toLowerCase();
  return (
    /^(?:specials?|sp|ova|oad|特典|特别篇|特別篇|番外|剧场|劇場)$/i.test(clean) ||
    /(?:^|\s)season\s*0+(?:\s|$)/i.test(clean) ||
    /第\s*(?:0|零)\s*季/i.test(clean)
  );
}

/**
 * 从未刮削单文件视频标题（Type === 'Video' 且无 SeriesId）中提取剧集公共前缀与季集信息：
 * 仅在标题明确命中剧集集号特征（S01E02 / EP03 / 第04集 / " - 05 " 等）时才归并为剧集，
 * 彻底杜绝将同一文件夹下的多部独立电影误归并为同一剧集。
 */
export function extractEpisodicVideoInfo(
  item?: Pick<SkipSegmentItemLike, 'Name' | 'Type' | 'SeriesId' | 'SeriesName'> | null
): { seriesPrefix: string; seasonNumber?: number } | undefined {
  if (!item || item.Type === 'Movie' || item.Type === 'Series') return undefined;
  const hasSeriesId =
    item.SeriesId !== undefined && item.SeriesId !== null && String(item.SeriesId).trim() !== '';
  if (hasSeriesId || Boolean(item.SeriesName?.trim())) return undefined;
  if (item.Type && item.Type !== 'Video' && item.Type !== 'Episode') return undefined;

  const rawName = (item.Name || '').normalize('NFKC').trim();
  if (!rawName) return undefined;

  // 去掉文件扩展名与首尾字幕组方括号标签（保留主体剧名）
  let working = rawName.replace(/\.(?:mkv|mp4|avi|ts|m2ts|mov|webm|flv|rmvb|strm)$/i, '').trim();
  working = working.replace(/^(?:\[[^\]]{1,24}\]\s*)+/, '').trim();
  if (!working) return undefined;

  let detectedSeason: number | undefined;
  let prefix = '';

  const seMatch = working.match(/^(.+?)(?:[\s._\-–—[\]()【】]+|\b)s(\d{1,2})\s*e\d{1,4}\b/i);
  if (seMatch) {
    prefix = seMatch[1];
    const sNum = Number(seMatch[2]);
    if (isValidSkipSeasonNumber(sNum)) {
      detectedSeason = sNum;
    }
  }

  if (!prefix) {
    const zhEpMatch = working.match(/^(.+?)[\s._\-–—]*第\s*\d{1,4}\s*[集话話期回](?:\b|$|\s)/i);
    if (zhEpMatch) {
      prefix = zhEpMatch[1];
    }
  }

  if (!prefix) {
    const epMatch = working.match(/^(.+?)(?:[\s._\-–—[\]()【】]+)ep?\s*\d{1,4}(?:\b|[\s._\-–—[\]()【】]|$)/i);
    if (epMatch) {
      prefix = epMatch[1];
    }
  }

  if (!prefix) {
    const dashNumMatch = working.match(/^(.+?)\s+-\s+\d{1,3}(?:\s*(?:v\d|\[|\(|end\b)|\s*$)/i);
    if (dashNumMatch) {
      prefix = dashNumMatch[1];
    }
  }

  if (!prefix) return undefined;
  const titleSeason = extractSeasonNumberFromTitle(prefix);
  if (detectedSeason === undefined && isValidSkipSeasonNumber(titleSeason)) {
    detectedSeason = titleSeason;
  }
  const normalizedPrefix = normalizeMediaTitle(prefix);
  if (!normalizedPrefix) return undefined;
  return {
    seriesPrefix: normalizedPrefix,
    ...(detectedSeason !== undefined ? { seasonNumber: detectedSeason } : {}),
  };
}

/**
 * 解析当前条目所属剧集季号：
 * - ParentIndexNumber === 0 或 SeasonName 为 Specials/特别篇 -> 0（严格独立，不套用正片季）
 * - ParentIndexNumber >= 2 -> 直接采用该季号
 * - ParentIndexNumber === 1 -> 若剧名本身带显式分季后缀（如独立刮削的「某某 第二季」），优先取显式季号 2，以便与多季合集服的 S2 跨服对齐且不冲撞第一季
 * - 无 ParentIndexNumber 时依次从 SeasonName / SeriesName / 未刮削视频文件名提取显式季号
 */
export function resolveSkipSeasonNumber(item?: SkipSegmentItemLike | null): number | undefined {
  if (!item) return undefined;

  if (item.Type === 'Series') {
    const seriesTitleSeason = extractSeasonNumberFromTitle(item.Name || item.SeriesName);
    return isValidSkipSeasonNumber(seriesTitleSeason) ? seriesTitleSeason : undefined;
  }

  const isSeriesLike =
    item.Type === 'Episode' ||
    (item.SeriesId !== undefined && item.SeriesId !== null && String(item.SeriesId).trim() !== '') ||
    Boolean(item.SeriesName?.trim());

  if (isSeriesLike) {
    if (
      typeof item.ParentIndexNumber === 'number' &&
      Number.isFinite(item.ParentIndexNumber) &&
      item.ParentIndexNumber >= 0
    ) {
      const pIdx = Math.floor(item.ParentIndexNumber);
      if (pIdx === 0) return 0;
      if (pIdx >= 2 && pIdx <= 99) return pIdx;
      if (pIdx === 1) {
        if (parseSpecialsSeasonLabel(item.SeasonName)) return 0;
        const explicitTitleSeason =
          extractSeasonNumberFromTitle(item.SeriesName) ??
          extractSeasonNumberFromTitle(item.SeasonName);
        if (isValidSkipSeasonNumber(explicitTitleSeason) && explicitTitleSeason >= 2) {
          return explicitTitleSeason;
        }
        return 1;
      }
    }

    if (parseSpecialsSeasonLabel(item.SeasonName)) return 0;
    const fallbackSeason =
      extractSeasonNumberFromTitle(item.SeasonName) ??
      extractSeasonNumberFromTitle(item.SeriesName);
    return isValidSkipSeasonNumber(fallbackSeason) ? fallbackSeason : undefined;
  }

  const videoEpisodic = extractEpisodicVideoInfo(item);
  return videoEpisodic?.seasonNumber;
}

export function getSkipStorageKey(item: SkipSegmentItemLike): string {
  const sid = item.Type === 'Series' ? item.Id : item.SeriesId;
  const seasonNum = resolveSkipSeasonNumber(item);
  if (sid !== undefined && sid !== null && String(sid).trim() !== '') {
    const cleanSid = String(sid).trim();
    if (seasonNum !== undefined) {
      return `series_${cleanSid}::S${seasonNum}`;
    }
    const cleanSeasonId =
      item.Type !== 'Series' && item.SeasonId !== undefined && item.SeasonId !== null
        ? String(item.SeasonId).trim()
        : '';
    if (cleanSeasonId && cleanSeasonId !== cleanSid) {
      return `series_${cleanSid}::season_${cleanSeasonId}`;
    }
    return `series_${cleanSid}`;
  }

  // 未刮削文件夹剧集兜底：仅当确认是分集视频（Episode 或带集号特征的 Video）时按父目录/剧名前缀共享
  const episodicVideo = extractEpisodicVideoInfo(item);
  const cleanParentId =
    item.ParentId !== undefined && item.ParentId !== null ? String(item.ParentId).trim() : '';
  if (item.Type === 'Episode' && cleanParentId) {
    return seasonNum !== undefined
      ? `folder_${cleanParentId}::S${seasonNum}`
      : `folder_${cleanParentId}`;
  }
  if (episodicVideo) {
    const sSuffix =
      episodicVideo.seasonNumber !== undefined ? `::S${episodicVideo.seasonNumber}` : '';
    if (cleanParentId) {
      return `folder_${cleanParentId}::${episodicVideo.seriesPrefix}${sSuffix}`;
    }
    return `vseries_${episodicVideo.seriesPrefix}${sSuffix}`;
  }

  return `item_${String(item.Id)}`;
}

function stripSkipCanonicalSeasonSuffix(canonicalKey: string): {
  baseKey: string;
  seasonNumber?: number;
} {
  const match = canonicalKey.match(/^(.*)::s(\d{1,2})$/i);
  if (!match) return { baseKey: canonicalKey };
  const sNum = Number(match[2]);
  return {
    baseKey: match[1],
    seasonNumber: isValidSkipSeasonNumber(sNum) ? sNum : undefined,
  };
}

function extractSeasonFromStorageKey(storageKey: string): number | undefined {
  const match = storageKey.match(/::S(\d{1,2})$/);
  if (!match) return undefined;
  const sNum = Number(match[1]);
  return isValidSkipSeasonNumber(sNum) ? sNum : undefined;
}

function resolveEntrySeasonNumber(storageKey: string, entry: SkipSegmentLike): number | undefined {
  if (isValidSkipSeasonNumber(entry.seasonNumber)) {
    return entry.seasonNumber;
  }
  const fromStorageKey = extractSeasonFromStorageKey(storageKey);
  if (fromStorageKey !== undefined) {
    return fromStorageKey;
  }
  if (entry.canonicalKey) {
    return stripSkipCanonicalSeasonSuffix(entry.canonicalKey).seasonNumber;
  }
  return undefined;
}

/**
 * 判断目标季号与候选记录季号是否兼容：
 * - 双方均有明确季号时，必须严格相等（S1 绝不串入 S2 或 S0 特别篇）；
 * - 目标为 S0（特别篇/OVA）时，绝不回退套用无季号的历史正片记录；
 * - 目标为 S1 或未知季号时，允许向后兼容回退无季号的历史 v1/v2 记录（series_<id>）。
 */
export function isSkipSeasonCompatible(
  targetSeason: number | undefined,
  entrySeason: number | undefined
): boolean {
  if (targetSeason !== undefined && entrySeason !== undefined) {
    return targetSeason === entrySeason;
  }
  if (targetSeason === 0) {
    return entrySeason === 0;
  }
  if (targetSeason !== undefined && targetSeason >= 2) {
    return false;
  }
  // targetSeason 为 1 或 undefined：仅兼容 entrySeason 为 1 或 undefined（绝不误吸纳 S0 / S2+）
  return entrySeason === undefined || entrySeason === 1;
}

/**
 * 提取清空整条片头片尾记录时应写入的跨服同季规范墓碑键（带 `canon::` 前缀），
 * 使离线其他服务器上的旧同剧同季记录在合并时也能被精准按时间折叠，不借尸还魂。
 */
export function collectSkipTombstoneWriteKeys(
  storageKey: string,
  entry?: SkipSegmentLike | null
): string[] {
  if (!entry) return [];
  const keys = new Set<string>();
  const seasonNum = resolveEntrySeasonNumber(storageKey, entry);
  const seasonSuffix = seasonNum !== undefined ? `::s${seasonNum}` : '';
  const hasProviderId = Boolean(
    entry.seriesProviderIds &&
      PROVIDER_KEY_PRIORITY.some((pKey) => Boolean(entry.seriesProviderIds?.[pKey]))
  );
  const validYear = isValidSkipSeriesYear(entry.seriesYear) ? entry.seriesYear : undefined;

  if (entry.canonicalKey?.trim()) {
    const rawCk = entry.canonicalKey.trim().toLowerCase();
    const { baseKey, seasonNumber: ckSeason } = stripSkipCanonicalSeasonSuffix(rawCk);
    const effSeason = seasonNum ?? ckSeason;
    const effSeasonSuffix = effSeason !== undefined ? `::s${effSeason}` : '';
    if (baseKey.startsWith('movie:')) {
      if (!baseKey.startsWith('movie:title:') || validYear !== undefined || !hasProviderId) {
        keys.add(`canon::${baseKey}`);
      }
    } else if (baseKey.startsWith('series:title:')) {
      if (validYear !== undefined) {
        const yearSuffix = `:${validYear}`;
        const qualifiedBase = baseKey.endsWith(yearSuffix)
          ? baseKey
          : `${baseKey}${yearSuffix}`;
        keys.add(`canon::${qualifiedBase}${effSeasonSuffix}`);
      } else if (!hasProviderId) {
        keys.add(`canon::${baseKey}${effSeasonSuffix}`);
      }
    } else if (baseKey.startsWith('series:')) {
      keys.add(`canon::${baseKey}${effSeasonSuffix}`);
    }
  }

  if (entry.seriesProviderIds) {
    for (const pKey of PROVIDER_KEY_PRIORITY) {
      const val = entry.seriesProviderIds[pKey];
      if (val) {
        keys.add(`canon::series:${pKey}:${val.toLowerCase()}${seasonSuffix}`);
      }
    }
  }

  if (entry.seriesName?.trim()) {
    const norm = normalizeMediaTitle(entry.seriesName);
    if (norm) {
      if (validYear !== undefined) {
        keys.add(`canon::series:title:${norm}:${validYear}${seasonSuffix}`);
      } else if (!hasProviderId) {
        keys.add(`canon::series:title:${norm}${seasonSuffix}`);
      }
    }
  }

  return Array.from(keys);
}

/**
 * 提取校验/清理片头片尾跨服规范墓碑时适用的键列表：
 * - 若条目具备父级 Series 外部 ProviderIds，仅校验外部 ID 规范键，绝不用 `:title:` 墓碑误杀同名翻拍剧；
 * - 若无外部 ProviderIds，带显式 `seriesYear` 时仅匹配同年份 `:title:<norm>:<year>` 墓碑，无年份时匹配无年份 `:title:<norm>` 墓碑。
 */
export function collectSkipTombstoneCheckKeys(
  storageKey: string,
  entry?: SkipSegmentLike | null
): string[] {
  if (!entry) return [];
  const seasonNum = resolveEntrySeasonNumber(storageKey, entry);
  const seasonSuffix = seasonNum !== undefined ? `::s${seasonNum}` : '';
  const providerKeys: string[] = [];

  if (entry.seriesProviderIds) {
    for (const pKey of PROVIDER_KEY_PRIORITY) {
      const val = entry.seriesProviderIds[pKey];
      if (val) {
        providerKeys.push(`canon::series:${pKey}:${val.toLowerCase()}${seasonSuffix}`);
      }
    }
  }

  if (providerKeys.length > 0) {
    const keys = new Set<string>(providerKeys);
    if (entry.canonicalKey?.trim()) {
      const { baseKey, seasonNumber: ckSeason } = stripSkipCanonicalSeasonSuffix(
        entry.canonicalKey.trim().toLowerCase()
      );
      if (!baseKey.startsWith('series:title:') && !baseKey.startsWith('movie:title:')) {
        const effSeason = seasonNum ?? ckSeason;
        keys.add(
          baseKey.startsWith('movie:')
            ? `canon::${baseKey}`
            : `canon::${baseKey}${effSeason !== undefined ? `::s${effSeason}` : ''}`
        );
      }
    }
    return Array.from(keys);
  }

  return collectSkipTombstoneWriteKeys(storageKey, entry);
}

/**
 * 构建跨服务器 / 媒体库重建 / 缺 SeriesId 时的片头片尾兜底规范键：
 * - 剧集/单集优先使用父级 Series 的外部 ProviderId（TMDB/TVDB/IMDb/Bangumi），其次规范化剧名，并附带显式季号后缀 `::s<N>` 防跨季冲撞；
 *   （注意：Episode 自身的 ProviderIds 是单集 ID 而非整剧 ID，严禁拿 Episode.ProviderIds 做整剧键）；
 * - 未刮削分集视频（Video）提取剧名前缀构建规范键；
 * - 电影按外部 ProviderId 优先，其次规范片名 + 年份（防同名翻拍冲突）。
 */
export function buildSkipCanonicalKey(
  item?: SkipSegmentItemLike | null,
  seriesContext?: SkipSeriesMetadataContext | null
): string | undefined {
  if (!item) return undefined;
  const isSeriesLike =
    item.Type === 'Episode' ||
    item.Type === 'Series' ||
    (item.SeriesId !== undefined && item.SeriesId !== null && String(item.SeriesId).trim() !== '') ||
    Boolean(item.SeriesName?.trim());

  const seasonNum = resolveSkipSeasonNumber(item);
  const seasonSuffix = seasonNum !== undefined ? `::s${seasonNum}` : '';

  if (isSeriesLike) {
    const seriesProviders =
      item.Type === 'Series'
        ? extractCanonicalProviderIds(item.ProviderIds)
        : seriesContext?.seriesProviderIds;
    if (seriesProviders) {
      for (const pKey of PROVIDER_KEY_PRIORITY) {
        const val = seriesProviders[pKey];
        if (val) {
          return `series:${pKey}:${val.toLowerCase()}${seasonSuffix}`;
        }
      }
    }
    const rawTitle = item.Type === 'Series' ? item.Name || item.SeriesName : item.SeriesName;
    const norm = normalizeMediaTitle(rawTitle);
    return norm ? `series:title:${norm}${seasonSuffix}` : undefined;
  }

  const episodicVideo = extractEpisodicVideoInfo(item);
  if (episodicVideo) {
    return `series:title:${episodicVideo.seriesPrefix}${seasonSuffix}`;
  }

  const key = buildCanonicalMediaKey({
    mediaKind: 'Movie',
    providerIds: extractCanonicalProviderIds(item.ProviderIds),
    title: item.Name,
    originalTitle: item.OriginalTitle,
    productionYear: extractYearFromItem(item),
  });
  return key || undefined;
}

export function getNormalizedSkipSeriesName(item?: SkipSegmentItemLike | null): string | undefined {
  if (!item) return undefined;
  const isSeriesLike =
    item.Type === 'Episode' ||
    item.Type === 'Series' ||
    (item.SeriesId !== undefined && item.SeriesId !== null && String(item.SeriesId).trim() !== '') ||
    Boolean(item.SeriesName?.trim());
  if (isSeriesLike) {
    const rawTitle = item.Type === 'Series' ? item.Name || item.SeriesName : item.SeriesName;
    const norm = normalizeMediaTitle(rawTitle);
    return norm || undefined;
  }
  return extractEpisodicVideoInfo(item)?.seriesPrefix;
}

export function getSkipSeriesProviderIds(
  item?: SkipSegmentItemLike | null,
  seriesContext?: SkipSeriesMetadataContext | null
): CanonicalProviderIds | undefined {
  const ids =
    item?.Type === 'Series'
      ? extractCanonicalProviderIds(item.ProviderIds)
      : seriesContext?.seriesProviderIds
      ? extractCanonicalProviderIds(seriesContext.seriesProviderIds as Record<string, string>)
      : undefined;
  return ids && Object.keys(ids).length > 0 ? ids : undefined;
}

export function isValidSkipSeriesYear(year: unknown): year is number {
  return typeof year === 'number' && Number.isInteger(year) && year >= 1888 && year <= 2100;
}

/**
 * 提取剧集级年份用于同名翻拍剧集兜底碰撞防护：
 * CRITICAL：仅在 item.Type === 'Series' 时从 ProductionYear / PremiereDate 提取；
 * 严禁从 Episode 提取（跨季分集播出年份不同，会导致同剧误隔离）。
 */
export function getSkipSeriesYear(
  item?: SkipSegmentItemLike | null,
  seriesContext?: SkipSeriesMetadataContext | null
): number | undefined {
  if (isValidSkipSeriesYear(seriesContext?.seriesYear)) {
    return seriesContext.seriesYear;
  }
  if (!item || item.Type !== 'Series') return undefined;
  const year = extractYearFromItem(item);
  return isValidSkipSeriesYear(year) ? year : undefined;
}

/**
 * 逐字段 LWW 合并两条片头片尾记录：
 * - 一端仅标记片头、另一端仅标记片尾时合并保留双方字段，不整条覆盖丢弃；
 * - 显式清除某字段时写入该字段的 `introUpdatedAt` / `outroUpdatedAt`，保证清除优先于旧值且不复活。
 */
export function mergeSkipSegmentEntries<T extends SkipSegmentLike>(local: T, remote: T): T {
  const localBaseTs = Number.isFinite(local.updatedAt) ? Number(local.updatedAt) : 0;
  const remoteBaseTs = Number.isFinite(remote.updatedAt) ? Number(remote.updatedAt) : 0;
  const localIntroTs =
    typeof local.introUpdatedAt === 'number' && Number.isFinite(local.introUpdatedAt)
      ? local.introUpdatedAt
      : local.introEnd !== undefined
      ? localBaseTs
      : 0;
  const remoteIntroTs =
    typeof remote.introUpdatedAt === 'number' && Number.isFinite(remote.introUpdatedAt)
      ? remote.introUpdatedAt
      : remote.introEnd !== undefined
      ? remoteBaseTs
      : 0;
  const localOutroTs =
    typeof local.outroUpdatedAt === 'number' && Number.isFinite(local.outroUpdatedAt)
      ? local.outroUpdatedAt
      : local.outroStart !== undefined || local.outroOffsetFromEnd !== undefined
      ? localBaseTs
      : 0;
  const remoteOutroTs =
    typeof remote.outroUpdatedAt === 'number' && Number.isFinite(remote.outroUpdatedAt)
      ? remote.outroUpdatedAt
      : remote.outroStart !== undefined || remote.outroOffsetFromEnd !== undefined
      ? remoteBaseTs
      : 0;

  const useRemoteIntro =
    remoteIntroTs > localIntroTs ||
    (remoteIntroTs === localIntroTs &&
      remote.introEnd !== undefined &&
      local.introEnd === undefined);
  const useRemoteOutro =
    remoteOutroTs > localOutroTs ||
    (remoteOutroTs === localOutroTs &&
      (remote.outroStart !== undefined || remote.outroOffsetFromEnd !== undefined) &&
      local.outroStart === undefined &&
      local.outroOffsetFromEnd === undefined);

  const useRemoteMeta = remoteBaseTs >= localBaseTs;
  const introWinner = useRemoteIntro ? remote : local;
  const outroWinner = useRemoteOutro ? remote : local;
  const metaWinner = useRemoteMeta ? remote : local;
  const metaFallback = useRemoteMeta ? local : remote;

  const mergedUpdatedAt = Math.max(localBaseTs, remoteBaseTs, localIntroTs, remoteIntroTs, localOutroTs, remoteOutroTs);
  const mergedIntroUpdatedAt = Math.max(localIntroTs, remoteIntroTs);
  const mergedOutroUpdatedAt = Math.max(localOutroTs, remoteOutroTs);

  const out: SkipSegmentLike = {
    itemId: metaWinner.itemId || metaFallback.itemId || '',
    updatedAt: mergedUpdatedAt,
  };

  if (introWinner.introEnd !== undefined) {
    out.introEnd = introWinner.introEnd;
  }
  if (outroWinner.outroStart !== undefined) {
    out.outroStart = outroWinner.outroStart;
  }
  if (outroWinner.outroOffsetFromEnd !== undefined) {
    out.outroOffsetFromEnd = outroWinner.outroOffsetFromEnd;
  }
  if (
    mergedIntroUpdatedAt > 0 &&
    (local.introUpdatedAt !== undefined ||
      remote.introUpdatedAt !== undefined ||
      out.introEnd === undefined ||
      mergedIntroUpdatedAt < mergedUpdatedAt)
  ) {
    out.introUpdatedAt = mergedIntroUpdatedAt;
  }
  if (
    mergedOutroUpdatedAt > 0 &&
    (local.outroUpdatedAt !== undefined ||
      remote.outroUpdatedAt !== undefined ||
      (out.outroStart === undefined && out.outroOffsetFromEnd === undefined) ||
      mergedOutroUpdatedAt < mergedUpdatedAt)
  ) {
    out.outroUpdatedAt = mergedOutroUpdatedAt;
  }

  const canonicalKey = metaWinner.canonicalKey || metaFallback.canonicalKey;
  if (canonicalKey) {
    out.canonicalKey = canonicalKey;
  }
  const seriesName = metaWinner.seriesName || metaFallback.seriesName;
  if (seriesName) {
    out.seriesName = seriesName;
  }
  const seasonNumber = isValidSkipSeasonNumber(metaWinner.seasonNumber)
    ? metaWinner.seasonNumber
    : isValidSkipSeasonNumber(metaFallback.seasonNumber)
    ? metaFallback.seasonNumber
    : undefined;
  if (seasonNumber !== undefined) {
    out.seasonNumber = seasonNumber;
  }
  const mergedProviderIds = mergeProviderIds(
    metaWinner.seriesProviderIds,
    metaFallback.seriesProviderIds
  );
  if (Object.keys(mergedProviderIds).length > 0) {
    out.seriesProviderIds = mergedProviderIds;
  }
  const seriesYear = isValidSkipSeriesYear(metaWinner.seriesYear)
    ? metaWinner.seriesYear
    : isValidSkipSeriesYear(metaFallback.seriesYear)
    ? metaFallback.seriesYear
    : undefined;
  if (seriesYear !== undefined) {
    out.seriesYear = seriesYear;
  }

  return out as T;
}

/**
 * 统一解析当前条目命中的片头片尾标记：
 * 1. 按按季隔离主存储键 (`series_<SeriesId>::S<Season>` / `series_<SeriesId>` / `item_<Id>`) 与单集键查找；
 * 2. 当目标为第 1 季或未指定季号时，向后兼容回退旧版裸 `series_<SeriesId>`（第 0 季特别篇与第 2 季+ 严格隔离不串季）；
 * 3. 同时扫描季号兼容且匹配同一父剧集 `ProviderIds` / `canonicalKey` / 规范剧名的跨服或重建库条目；
 * 4. 若同季命中多条记录，按字段级 LWW 合并返回最新有效值，防止缺 `SeriesId` 或切服后丢片头/片尾。
 */
export function resolveSkipSegmentsForItem<T extends SkipSegmentLike>(
  skipSegments: Record<string, T> | undefined | null,
  item?: SkipSegmentItemLike | null,
  seriesContext?: SkipSeriesMetadataContext | null
): ResolvedSkipSegmentsMatch<T> | undefined {
  if (!skipSegments || !item || !item.Id) return undefined;

  const primaryKey = getSkipStorageKey(item);
  const itemKey = `item_${String(item.Id)}`;
  const targetSeason = resolveSkipSeasonNumber(item);
  const rawSid = item.Type === 'Series' ? item.Id : item.SeriesId;
  const cleanSid =
    rawSid !== undefined && rawSid !== null && String(rawSid).trim() !== ''
      ? String(rawSid).trim()
      : '';
  const legacySeriesKey = cleanSid ? `series_${cleanSid}` : '';

  const targetCanonicalKey = buildSkipCanonicalKey(item, seriesContext);
  const targetBaseCanonical = targetCanonicalKey
    ? stripSkipCanonicalSeasonSuffix(targetCanonicalKey).baseKey
    : undefined;
  const targetSeriesName = getNormalizedSkipSeriesName(item);
  const targetSeriesYear = getSkipSeriesYear(item, seriesContext);
  const targetSeriesProviders = getSkipSeriesProviderIds(item, seriesContext);

  const matchedKeys: string[] = [];
  const pushUnique = (k: string) => {
    if (k && Object.prototype.hasOwnProperty.call(skipSegments, k) && !matchedKeys.includes(k)) {
      const entry = skipSegments[k];
      if (entry && typeof entry === 'object') {
        matchedKeys.push(k);
      }
    }
  };

  pushUnique(primaryKey);
  // 第 1 季或无季号条目向后兼容回退旧版未分季裸 `series_<SeriesId>` 键
  if (
    legacySeriesKey &&
    legacySeriesKey !== primaryKey &&
    (targetSeason === undefined || targetSeason === 1)
  ) {
    const legacyEntry = skipSegments[legacySeriesKey];
    if (
      legacyEntry &&
      isSkipSeasonCompatible(targetSeason, resolveEntrySeasonNumber(legacySeriesKey, legacyEntry))
    ) {
      pushUnique(legacySeriesKey);
    }
  }
  if (itemKey !== primaryKey) {
    pushUnique(itemKey);
  }

  if (targetBaseCanonical || targetSeriesName || targetSeriesProviders) {
    for (const [k, entry] of Object.entries(skipSegments)) {
      if (!entry || typeof entry !== 'object' || matchedKeys.includes(k)) continue;

      const entrySeason = resolveEntrySeasonNumber(k, entry);
      if (!isSkipSeasonCompatible(targetSeason, entrySeason)) {
        continue;
      }

      if (hasConflictingProviderIds(targetSeriesProviders, entry.seriesProviderIds)) {
        continue;
      }

      // 1. 父级 Series 外部刮削平台 ID 精确命中（无视跨服繁简/双语/别名差异）
      if (
        targetSeriesProviders &&
        entry.seriesProviderIds &&
        countMatchingProviderIds(targetSeriesProviders, entry.seriesProviderIds) > 0
      ) {
        matchedKeys.push(k);
        continue;
      }

      const entrySeriesYear = isValidSkipSeriesYear(entry.seriesYear)
        ? entry.seriesYear
        : undefined;
      const hasConflictingSeriesYear =
        targetSeriesYear !== undefined &&
        entrySeriesYear !== undefined &&
        entrySeriesYear !== targetSeriesYear;

      // 2. 规范键命中（剥离季号后缀后比对主体，季号兼容性已由上方 isSkipSeasonCompatible 严格门控）
      if (targetBaseCanonical && entry.canonicalKey) {
        const entryBaseCanonical = stripSkipCanonicalSeasonSuffix(entry.canonicalKey).baseKey;
        if (entryBaseCanonical === targetBaseCanonical) {
          if (hasConflictingSeriesYear && targetBaseCanonical.startsWith('series:title:')) {
            continue;
          }
          matchedKeys.push(k);
          continue;
        }
      }

      // 3. 规范化剧名命中
      if (targetSeriesName && entry.seriesName) {
        if (hasConflictingSeriesYear) {
          continue;
        }
        const entryNorm = normalizeMediaTitle(entry.seriesName);
        if (entryNorm && entryNorm === targetSeriesName) {
          matchedKeys.push(k);
        }
      }
    }
  }

  if (matchedKeys.length === 0) return undefined;

  // 按时间戳升序归并，让最新字段胜出
  const ordered = [...matchedKeys].sort((a, b) => {
    const ta = Number(skipSegments[a]?.updatedAt) || 0;
    const tb = Number(skipSegments[b]?.updatedAt) || 0;
    return ta - tb;
  });

  let merged = skipSegments[ordered[0]];
  for (let i = 1; i < ordered.length; i++) {
    merged = mergeSkipSegmentEntries(merged, skipSegments[ordered[i]]);
  }

  if (
    merged.introEnd === undefined &&
    merged.outroStart === undefined &&
    merged.outroOffsetFromEnd === undefined
  ) {
    return undefined;
  }

  const matchedKey = matchedKeys.includes(primaryKey) ? primaryKey : ordered[ordered.length - 1];
  return {
    segments: merged,
    matchedKey,
    allMatchedKeys: matchedKeys,
  };
}

/**
 * 加载/入站同步时清洗片头片尾字典：丢弃损坏项并为缺失 `updatedAt` 的历史数据补全安全基线时间戳（>= 1）。
 * `preserveClearOnlyEntries` 为 true 时保留仅带字段清除时间戳（introUpdatedAt/outroUpdatedAt）的 v2 记录供合并转墓碑。
 */
export function sanitizeSkipSegmentsRecord<T extends SkipSegmentLike>(
  raw: unknown,
  options?: { preserveClearOnlyEntries?: boolean }
): Record<string, T> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const preserveClearOnlyEntries = options?.preserveClearOnlyEntries === true;
  const result: Record<string, T> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !val || typeof val !== 'object' || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const introEnd =
      typeof rec.introEnd === 'number' && Number.isFinite(rec.introEnd) && rec.introEnd > 0
        ? rec.introEnd
        : undefined;
    const outroStart =
      typeof rec.outroStart === 'number' && Number.isFinite(rec.outroStart) && rec.outroStart > 0
        ? rec.outroStart
        : undefined;
    const outroOffsetFromEnd =
      typeof rec.outroOffsetFromEnd === 'number' &&
      Number.isFinite(rec.outroOffsetFromEnd) &&
      rec.outroOffsetFromEnd > 0
        ? rec.outroOffsetFromEnd
        : undefined;
    const introUpdatedAt =
      typeof rec.introUpdatedAt === 'number' &&
      Number.isFinite(rec.introUpdatedAt) &&
      rec.introUpdatedAt > 0
        ? rec.introUpdatedAt
        : undefined;
    const outroUpdatedAt =
      typeof rec.outroUpdatedAt === 'number' &&
      Number.isFinite(rec.outroUpdatedAt) &&
      rec.outroUpdatedAt > 0
        ? rec.outroUpdatedAt
        : undefined;
    const hasActive =
      introEnd !== undefined || outroStart !== undefined || outroOffsetFromEnd !== undefined;
    const hasFieldClearTs = introUpdatedAt !== undefined || outroUpdatedAt !== undefined;
    if (!hasActive && !(preserveClearOnlyEntries && hasFieldClearTs)) {
      continue;
    }
    const rawUpdatedAt =
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
        ? rec.updatedAt
        : 0;
    const updatedAt =
      rawUpdatedAt > 0
        ? rawUpdatedAt
        : Math.max(1, introUpdatedAt || 0, outroUpdatedAt || 0);
    const entry: SkipSegmentLike = {
      itemId: typeof rec.itemId === 'string' ? rec.itemId : '',
      updatedAt,
    };
    if (introEnd !== undefined) entry.introEnd = introEnd;
    if (outroStart !== undefined) entry.outroStart = outroStart;
    if (outroOffsetFromEnd !== undefined) entry.outroOffsetFromEnd = outroOffsetFromEnd;
    if (introUpdatedAt !== undefined) {
      entry.introUpdatedAt = introUpdatedAt;
    }
    if (outroUpdatedAt !== undefined) {
      entry.outroUpdatedAt = outroUpdatedAt;
    }
    if (typeof rec.canonicalKey === 'string' && rec.canonicalKey.trim()) {
      entry.canonicalKey = rec.canonicalKey.trim();
    }
    if (typeof rec.seriesName === 'string' && rec.seriesName.trim()) {
      entry.seriesName = rec.seriesName.trim();
    }
    if (isValidSkipSeasonNumber(rec.seasonNumber)) {
      entry.seasonNumber = rec.seasonNumber;
    }
    if (rec.seriesProviderIds && typeof rec.seriesProviderIds === 'object') {
      const cleanProviders = extractCanonicalProviderIds(
        rec.seriesProviderIds as Record<string, string>
      );
      if (Object.keys(cleanProviders).length > 0) {
        entry.seriesProviderIds = cleanProviders;
      }
    }
    if (isValidSkipSeriesYear(rec.seriesYear)) {
      entry.seriesYear = rec.seriesYear;
    }
    result[key] = entry as T;
  }
  return result;
}

/**
 * 计算片尾开始标记写入补丁：
 * 对剧集除记录当前集绝对秒数 outroStart 外，同时计算并保存距片尾秒数 outroOffsetFromEnd，
 * 以便在不同集片长存在差异时仍能按“距片尾倒数秒数”精准复用片尾跳过点。
 */
export function computeOutroSegmentPatch(
  currentSec: number,
  totalDurationSec: number,
  itemId: string,
  isSeries: boolean
): {
  itemId: string;
  outroStart: number;
  outroOffsetFromEnd?: number;
} {
  const rounded = Math.round(currentSec);
  if (isSeries && Number.isFinite(totalDurationSec) && totalDurationSec > rounded + 1) {
    const outroOffsetFromEnd = Math.max(2, Math.round(totalDurationSec - rounded));
    return {
      itemId,
      outroStart: rounded,
      outroOffsetFromEnd,
    };
  }
  return {
    itemId,
    outroStart: rounded,
  };
}

/**
 * 解析当前播放视频的有效片尾触发秒数：
 * 剧集优先使用“当前片长 - outroOffsetFromEnd”动态适配，不可用时回退绝对秒数 outroStart。
 */
export function resolveEffectiveOutroStart(
  segments: SkipSegmentLike | null | undefined,
  currentDurationSec: number,
  isSeries: boolean
): number | undefined {
  if (!segments) return undefined;

  if (
    isSeries &&
    typeof segments.outroOffsetFromEnd === 'number' &&
    Number.isFinite(segments.outroOffsetFromEnd) &&
    segments.outroOffsetFromEnd >= 2 &&
    Number.isFinite(currentDurationSec) &&
    currentDurationSec > 0
  ) {
    const computed = Math.round(currentDurationSec - segments.outroOffsetFromEnd);
    if (computed >= 5 && computed < currentDurationSec - 1) {
      return computed;
    }
  }

  if (
    typeof segments.outroStart === 'number' &&
    Number.isFinite(segments.outroStart) &&
    segments.outroStart >= 5
  ) {
    if (
      !Number.isFinite(currentDurationSec) ||
      currentDurationSec <= 0 ||
      segments.outroStart < currentDurationSec - 1
    ) {
      return segments.outroStart;
    }
  }

  return undefined;
}

export const OUTRO_AUTO_LEAD_SECONDS = 5;
export const OUTRO_AUTO_COUNTDOWN_MS = 5000;
export const OUTRO_ASK_TOAST_MS = 8000;

export interface OutroTriggerSpec {
  triggerAtSec: number;
  countdownMs: number;
}

/**
 * 解析片尾弹窗触发时间与倒计时时长：
 * - `'auto'` 模式：在有效片尾起点前 5 秒弹出 5 秒倒计时，倒计时结束自动跳过
 * - `'ask'` 模式：在到达有效片尾起点时弹出 8 秒提示
 */
export function resolveOutroTriggerSpec(
  outroStartSec: number | undefined,
  totalDurationSec: number,
  action: 'ask' | 'auto'
): OutroTriggerSpec | null {
  if (
    typeof outroStartSec !== 'number' ||
    !Number.isFinite(outroStartSec) ||
    outroStartSec < 5
  ) {
    return null;
  }
  if (
    Number.isFinite(totalDurationSec) &&
    totalDurationSec > 0 &&
    outroStartSec >= totalDurationSec - 1
  ) {
    return null;
  }
  if (action === 'auto') {
    return {
      triggerAtSec: Math.max(0, outroStartSec - OUTRO_AUTO_LEAD_SECONDS),
      countdownMs: OUTRO_AUTO_COUNTDOWN_MS,
    };
  }
  return {
    triggerAtSec: outroStartSec,
    countdownMs: OUTRO_ASK_TOAST_MS,
  };
}

/**
 * 判断播放进度是否已抵达自动连播阈值（避免因 Math.ceil(0.25) === 1 永远无法归零）。
 */
export function shouldTriggerAutoNext(
  remainingSec: number,
  currentTimeSec: number
): boolean {
  return (
    Number.isFinite(remainingSec) &&
    Number.isFinite(currentTimeSec) &&
    currentTimeSec > 10 &&
    remainingSec <= 0.5
  );
}
