import {
  buildCanonicalMediaKey,
  extractCanonicalProviderIds,
  extractYearFromItem,
  normalizeMediaTitle,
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
  Type?: string;
  ProductionYear?: number;
  PremiereDate?: string;
  ProviderIds?: Record<string, string>;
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

export function getSkipStorageKey(item: Pick<SkipSegmentItemLike, 'Id' | 'SeriesId' | 'Type'>): string {
  const sid = item.Type === 'Series' ? item.Id : item.SeriesId;
  if (sid !== undefined && sid !== null && String(sid).trim() !== '') {
    return `series_${String(sid).trim()}`;
  }
  return `item_${String(item.Id)}`;
}

/**
 * 构建跨服务器 / 媒体库重建 / 缺 SeriesId 时的片头片尾兜底规范键：
 * - 剧集/单集按规范化剧名（Episode 的 ProviderIds 是单集 ID 而非整剧 ID，严禁拿单集 ID 做整剧键）；
 * - 电影按外部 ProviderId 优先，其次规范片名 + 年份（防同名翻拍冲突）。
 */
export function buildSkipCanonicalKey(item?: SkipSegmentItemLike | null): string | undefined {
  if (!item) return undefined;
  const isSeriesLike =
    item.Type === 'Episode' ||
    item.Type === 'Series' ||
    (item.SeriesId !== undefined && item.SeriesId !== null && String(item.SeriesId).trim() !== '') ||
    Boolean(item.SeriesName?.trim());

  if (isSeriesLike) {
    const rawTitle = item.Type === 'Series' ? item.Name || item.SeriesName : item.SeriesName;
    const norm = normalizeMediaTitle(rawTitle);
    return norm ? `series:title:${norm}` : undefined;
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
  if (!isSeriesLike) return undefined;
  const rawTitle = item.Type === 'Series' ? item.Name || item.SeriesName : item.SeriesName;
  const norm = normalizeMediaTitle(rawTitle);
  return norm || undefined;
}

export function isValidSkipSeriesYear(year: unknown): year is number {
  return typeof year === 'number' && Number.isInteger(year) && year >= 1888 && year <= 2100;
}

/**
 * 提取剧集级年份用于同名翻拍剧集兜底碰撞防护：
 * CRITICAL：仅在 item.Type === 'Series' 时从 ProductionYear / PremiereDate 提取；
 * 严禁从 Episode 提取（跨季分集播出年份不同，会导致同剧误隔离）。
 */
export function getSkipSeriesYear(item?: SkipSegmentItemLike | null): number | undefined {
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
 * 1. 按主存储键 (`series_<SeriesId>` / `item_<Id>`) 与单集键 (`item_<Id>`) 查找；
 * 2. 同时扫描匹配同一 `canonicalKey` / 规范剧名的跨服或重建库条目；
 * 3. 若命中多条记录，按字段级 LWW 合并返回最新有效值，防止缺 `SeriesId` 或切服后丢片头/片尾。
 */
export function resolveSkipSegmentsForItem<T extends SkipSegmentLike>(
  skipSegments: Record<string, T> | undefined | null,
  item?: SkipSegmentItemLike | null
): ResolvedSkipSegmentsMatch<T> | undefined {
  if (!skipSegments || !item || !item.Id) return undefined;

  const primaryKey = getSkipStorageKey(item);
  const itemKey = `item_${String(item.Id)}`;
  const targetCanonicalKey = buildSkipCanonicalKey(item);
  const targetSeriesName = getNormalizedSkipSeriesName(item);
  const targetSeriesYear = getSkipSeriesYear(item);

  const matchedKeys: string[] = [];
  const pushUnique = (k: string) => {
    if (Object.prototype.hasOwnProperty.call(skipSegments, k) && !matchedKeys.includes(k)) {
      const entry = skipSegments[k];
      if (entry && typeof entry === 'object') {
        matchedKeys.push(k);
      }
    }
  };

  pushUnique(primaryKey);
  if (itemKey !== primaryKey) {
    pushUnique(itemKey);
  }

  if (targetCanonicalKey || targetSeriesName) {
    for (const [k, entry] of Object.entries(skipSegments)) {
      if (!entry || typeof entry !== 'object' || matchedKeys.includes(k)) continue;
      const entrySeriesYear = isValidSkipSeriesYear(entry.seriesYear)
        ? entry.seriesYear
        : undefined;
      const hasConflictingSeriesYear =
        targetSeriesYear !== undefined &&
        entrySeriesYear !== undefined &&
        entrySeriesYear !== targetSeriesYear;

      if (targetCanonicalKey && entry.canonicalKey && entry.canonicalKey === targetCanonicalKey) {
        if (hasConflictingSeriesYear && targetCanonicalKey.startsWith('series:title:')) {
          continue;
        }
        matchedKeys.push(k);
        continue;
      }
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
