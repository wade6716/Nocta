// src/services/crossServerProgressMatcher.ts
// 纯函数跨 Emby 服务器同集匹配、片长门禁、写入载荷计算与双向冲突裁决引擎（零外部运行时依赖，可直接由 Node 原生测试）

export type CrossServerSyncMode = 'both' | 'source_only' | 'off';
export type CrossServerPullMode = 'prompt' | 'auto' | 'off';

export interface PlaybackSyncSettings {
  /** 是否启用跨 Emby 服务器播放进度同步（默认关闭，由用户按需开启） */
  enabled: boolean;
  /** 按服务器语义键（primaryUrl___username）存储同步权限；未配置时默认 'both' */
  serverModes: Record<string, CrossServerSyncMode>;
  /** 是否同步剧集单集进度 */
  syncEpisodes: boolean;
  /** 是否同步电影进度 */
  syncMovies: boolean;
  /** 停播 / 退出播放页 / 切集时同步 */
  syncOnStop: boolean;
  /** 暂停时防抖同步 */
  syncOnPause: boolean;
  /** 手动拖动进度条后防抖同步 */
  syncOnSeek: boolean;
  /** 播放中保底心跳周期（秒，0 表示关闭，推荐 90） */
  heartbeatIntervalSec: number;
  /** 打开详情页或起播前检测到其他服有更新进度时的处理策略 */
  pullMode: CrossServerPullMode;
  /** 当老版本 Emby 不支持 UserData 写入时，是否允许对未完播进度降级调用单次 Sessions/Playing/Stopped */
  allowLegacyStoppedFallback: boolean;
}

export const DEFAULT_PLAYBACK_SYNC_SETTINGS: PlaybackSyncSettings = {
  enabled: false,
  serverModes: {},
  syncEpisodes: true,
  syncMovies: true,
  syncOnStop: true,
  syncOnPause: true,
  syncOnSeek: true,
  heartbeatIntervalSec: 90,
  pullMode: 'prompt',
  allowLegacyStoppedFallback: false,
};

export function normalizePlaybackSyncSettings(
  raw?: Partial<PlaybackSyncSettings> | null
): PlaybackSyncSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_PLAYBACK_SYNC_SETTINGS,
      serverModes: {},
    };
  }

  const serverModes: Record<string, CrossServerSyncMode> = {};
  if (raw.serverModes && typeof raw.serverModes === 'object') {
    for (const [k, v] of Object.entries(raw.serverModes)) {
      const cleanKey = k.trim().toLowerCase();
      if (!cleanKey) continue;
      if (v === 'both' || v === 'source_only' || v === 'off') {
        serverModes[cleanKey] = v;
      }
    }
  }

  const rawHeartbeat = Number(raw.heartbeatIntervalSec);
  const heartbeatIntervalSec = Number.isFinite(rawHeartbeat)
    ? rawHeartbeat <= 0
      ? 0
      : Math.max(30, Math.min(600, Math.round(rawHeartbeat)))
    : DEFAULT_PLAYBACK_SYNC_SETTINGS.heartbeatIntervalSec;

  const pullMode: CrossServerPullMode =
    raw.pullMode === 'prompt' || raw.pullMode === 'auto' || raw.pullMode === 'off'
      ? raw.pullMode
      : DEFAULT_PLAYBACK_SYNC_SETTINGS.pullMode;

  return {
    enabled: Boolean(raw.enabled),
    serverModes,
    syncEpisodes: raw.syncEpisodes !== false,
    syncMovies: raw.syncMovies !== false,
    syncOnStop: raw.syncOnStop !== false,
    syncOnPause: raw.syncOnPause !== false,
    syncOnSeek: raw.syncOnSeek !== false,
    heartbeatIntervalSec,
    pullMode,
    allowLegacyStoppedFallback: Boolean(raw.allowLegacyStoppedFallback),
  };
}

export type CanonicalProviderKey = 'tmdb' | 'tvdb' | 'imdb' | 'bangumi' | 'anidb';
export type CanonicalProviderIds = Partial<Record<CanonicalProviderKey, string>>;

export const PROVIDER_KEY_PRIORITY: readonly CanonicalProviderKey[] = [
  'tmdb',
  'tvdb',
  'imdb',
  'bangumi',
  'anidb',
];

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

export interface SourceMediaIdentity {
  mediaKind: 'Episode' | 'Movie';
  itemId: string;
  name: string;
  originalTitle?: string;
  productionYear?: number;
  runtimeTicks?: number;
  itemProviderIds: CanonicalProviderIds;
  seriesId?: string;
  seriesName?: string;
  seriesOriginalTitle?: string;
  seriesProductionYear?: number;
  seriesProviderIds: CanonicalProviderIds;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeNumberEnd?: number;
}

export interface DurationCompatibilityResult {
  compatible: boolean;
  ratioDiff: number;
  absDiffSec: number;
  reason?: string;
}

export interface TargetWritePayloadDecision {
  shouldWrite: boolean;
  skipReason?:
    | 'position_too_small'
    | 'duration_mismatch'
    | 'already_played'
    | 'delta_too_small'
    | 'target_recently_played'
    | 'target_newer';
  payload?: {
    playbackPositionTicks: number;
    played: boolean;
    lastPlayedDate: string;
  };
  effectiveSeconds?: number;
  completed?: boolean;
}

export interface PlaybackProgressSnapshot {
  serverKey: string;
  serverId: string;
  serverName: string;
  itemId: string;
  positionSeconds: number;
  played: boolean;
  durationSeconds?: number;
  lastPlayedAtMs?: number;
}

export interface PullResolutionResult {
  hasNewerRemote: boolean;
  winner: PlaybackProgressSnapshot;
  reason: 'newer_timestamp' | 'further_progress' | 'completed_on_remote' | 'local_up_to_date';
}

const TICKS_PER_SECOND = 10_000_000;
const TIMESTAMP_TIE_WINDOW_MS = 5 * 60 * 1000;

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

export function hasAnyProviderId(ids?: CanonicalProviderIds | null): boolean {
  if (!ids) return false;
  return PROVIDER_KEY_PRIORITY.some((k) => Boolean(ids[k]));
}

/**
 * 构建 Emby / Jellyfin 标准的 AnyProviderIdEquals 查询参数值
 * 例：tmdb.1399,tvdb.121361,imdb.tt0944947
 */
export function buildAnyProviderIdQuery(ids?: CanonicalProviderIds | null): string {
  if (!ids) return '';
  const parts: string[] = [];
  for (const key of PROVIDER_KEY_PRIORITY) {
    const val = ids[key];
    if (val) {
      parts.push(`${key}.${val}`);
    }
  }
  return parts.join(',');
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

/**
 * 归一化媒体标题用于跨服兜底比对：
 * 去除全半角差异、季号后缀、尾部年份括号与标点空格
 */
export function normalizeMediaTitle(title?: string | null): string {
  if (!title) return '';
  let text = title.normalize('NFKC').trim().toLowerCase();
  // 去掉末尾年份括号如 " (2024)" / "（2024）"
  text = text.replace(/\s*[(\[（【]\s*(?:19|20)\d{2}\s*[)\]）】]\s*$/g, '');
  // 去掉末尾季数标记如 "第2季" / "Season 2" / "S02"
  text = text.replace(
    /\s*(?:第\s*[0-9一二三四五六七八九十百]+\s*季|season\s*\d+|s\d{1,2})\s*$/gi,
    ''
  );
  // 仅保留字母、数字与中日韩文字
  text = text.replace(/[^\p{L}\p{N}]+/gu, '');
  return text;
}

export function extractYearFromItem(
  item?: Pick<MatchableItemLite, 'ProductionYear' | 'PremiereDate'> | null
): number | undefined {
  if (!item) return undefined;
  if (typeof item.ProductionYear === 'number' && item.ProductionYear >= 1900 && item.ProductionYear <= 2100) {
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

export function buildSourceMediaIdentity(
  item: MatchableItemLite,
  parentSeries?: MatchableItemLite | null
): SourceMediaIdentity | null {
  const type = (item.Type || '').trim();
  if (type !== 'Episode' && type !== 'Movie') return null;

  const itemProviderIds = extractCanonicalProviderIds(item.ProviderIds);
  const seriesProviderIds = extractCanonicalProviderIds(parentSeries?.ProviderIds);

  if (type === 'Movie') {
    return {
      mediaKind: 'Movie',
      itemId: String(item.Id),
      name: (item.Name || '').trim(),
      originalTitle: item.OriginalTitle?.trim() || undefined,
      productionYear: extractYearFromItem(item),
      runtimeTicks: item.RunTimeTicks,
      itemProviderIds,
      seriesProviderIds: {},
    };
  }

  return {
    mediaKind: 'Episode',
    itemId: String(item.Id),
    name: (item.Name || '').trim(),
    originalTitle: item.OriginalTitle?.trim() || undefined,
    productionYear: extractYearFromItem(item),
    runtimeTicks: item.RunTimeTicks,
    itemProviderIds,
    seriesId: item.SeriesId ? String(item.SeriesId) : parentSeries?.Id ? String(parentSeries.Id) : undefined,
    seriesName: (parentSeries?.Name || item.SeriesName || '').trim() || undefined,
    seriesOriginalTitle: parentSeries?.OriginalTitle?.trim() || undefined,
    seriesProductionYear: extractYearFromItem(parentSeries) ?? extractYearFromItem(item),
    seriesProviderIds,
    seasonNumber:
      typeof item.ParentIndexNumber === 'number' && Number.isFinite(item.ParentIndexNumber)
        ? item.ParentIndexNumber
        : undefined,
    episodeNumber:
      typeof item.IndexNumber === 'number' && Number.isFinite(item.IndexNumber)
        ? item.IndexNumber
        : undefined,
    episodeNumberEnd:
      typeof item.IndexNumberEnd === 'number' && Number.isFinite(item.IndexNumberEnd)
        ? item.IndexNumberEnd
        : undefined,
  };
}

/**
 * 对跨服候选 Series 或 Movie 进行综合置信度排序
 */
export function rankSeriesOrMovieCandidates<T extends MatchableItemLite>(
  source: {
    name?: string;
    originalTitle?: string;
    productionYear?: number;
    providerIds?: CanonicalProviderIds;
  },
  candidates: T[],
  maxResults = 3
): Array<{ item: T; score: number; matchedBy: 'provider_id' | 'title_year' }> {
  const srcTitles = new Set<string>();
  const normMain = normalizeMediaTitle(source.name);
  const normOrig = normalizeMediaTitle(source.originalTitle);
  if (normMain) srcTitles.add(normMain);
  if (normOrig) srcTitles.add(normOrig);

  const scored: Array<{ item: T; score: number; matchedBy: 'provider_id' | 'title_year' }> = [];

  for (const cand of candidates) {
    const candProviderIds = extractCanonicalProviderIds(cand.ProviderIds);
    const providerHits = countMatchingProviderIds(source.providerIds, candProviderIds);

    // 若源与候选在相同外部平台（如双方都有 TMDB 或 IMDb）显式记录了不同 ID 且无任何交集，直接排除防同名异作误匹配
    if (providerHits === 0 && source.providerIds) {
      const hasConflict = PROVIDER_KEY_PRIORITY.some(
        (key) =>
          Boolean(source.providerIds?.[key]) &&
          Boolean(candProviderIds[key]) &&
          source.providerIds![key]!.toLowerCase() !== candProviderIds[key]!.toLowerCase()
      );
      if (hasConflict) continue;
    }

    let score = 0;
    if (providerHits > 0) {
      score += 1000 * providerHits;
    }

    const candTitles = new Set<string>();
    const candMain = normalizeMediaTitle(cand.Name);
    const candOrig = normalizeMediaTitle(cand.OriginalTitle);
    if (candMain) candTitles.add(candMain);
    if (candOrig) candTitles.add(candOrig);

    let titleScore = 0;
    for (const st of srcTitles) {
      for (const ct of candTitles) {
        if (st === ct) {
          titleScore = Math.max(titleScore, 120);
        } else if (st.length >= 2 && ct.length >= 2 && (st.includes(ct) || ct.includes(st))) {
          const ratio = Math.min(st.length, ct.length) / Math.max(st.length, ct.length);
          if (ratio >= 0.6) {
            titleScore = Math.max(titleScore, 70);
          }
        }
      }
    }
    score += titleScore;

    const candYear = extractYearFromItem(cand);
    if (source.productionYear && candYear) {
      const yearDiff = Math.abs(source.productionYear - candYear);
      if (yearDiff === 0) {
        score += 40;
      } else if (yearDiff === 1) {
        score += 20;
      } else if (providerHits === 0 && yearDiff >= 3) {
        score -= 80;
      }
    }

    // 门槛：ProviderId 命中，或精确标题命中且年份无严重冲突（score >= 100），或高覆盖子串+同年份（score >= 110）
    if (providerHits > 0 || score >= 100) {
      scored.push({
        item: cand,
        score,
        matchedBy: providerHits > 0 ? 'provider_id' : 'title_year',
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, maxResults));
}

/**
 * 在目标服某部剧的分集列表中定位同一集
 * 优先外部单集 ProviderId，其次精确 SxxExx，兼顾合并集与特别篇 S00
 */
export function matchEpisodeInList<T extends MatchableItemLite>(
  source: Pick<
    SourceMediaIdentity,
    'itemProviderIds' | 'seasonNumber' | 'episodeNumber' | 'episodeNumberEnd'
  >,
  targetEpisodes: T[],
  maxResults = 3
): Array<{ item: T; score: number; matchedBy: 'episode_provider_id' | 'season_episode' }> {
  const scored: Array<{
    item: T;
    score: number;
    matchedBy: 'episode_provider_id' | 'season_episode';
  }> = [];

  const srcSeason = source.seasonNumber ?? 1;
  const srcEp = source.episodeNumber;

  for (const ep of targetEpisodes) {
    const epProviderIds = extractCanonicalProviderIds(ep.ProviderIds);
    const providerHits = countMatchingProviderIds(source.itemProviderIds, epProviderIds);
    if (providerHits > 0) {
      scored.push({
        item: ep,
        score: 1000 * providerHits,
        matchedBy: 'episode_provider_id',
      });
      continue;
    }

    if (srcEp === undefined || !Number.isFinite(srcEp)) continue;
    if (typeof ep.IndexNumber !== 'number' || !Number.isFinite(ep.IndexNumber)) continue;

    const candSeason =
      typeof ep.ParentIndexNumber === 'number' && Number.isFinite(ep.ParentIndexNumber)
        ? ep.ParentIndexNumber
        : undefined;

    const seasonExact =
      candSeason !== undefined
        ? candSeason === srcSeason
        : srcSeason === 1;

    if (!seasonExact) continue;

    if (ep.IndexNumber === srcEp) {
      scored.push({
        item: ep,
        score: candSeason !== undefined ? 120 : 100,
        matchedBy: 'season_episode',
      });
      continue;
    }

    // 兼容合并集（例如源是 E02，目标是 E01-E02）
    if (
      typeof ep.IndexNumberEnd === 'number' &&
      Number.isFinite(ep.IndexNumberEnd) &&
      ep.IndexNumber <= srcEp &&
      ep.IndexNumberEnd >= srcEp
    ) {
      scored.push({
        item: ep,
        score: 85,
        matchedBy: 'season_episode',
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, maxResults));
}

/**
 * 片长置信度门禁：防止因特别篇合并版/拆分版或季号错位导致误写错误集数
 */
export function validateDurationCompatibility(
  sourceRuntimeTicks?: number,
  targetRuntimeTicks?: number
): DurationCompatibilityResult {
  if (
    !sourceRuntimeTicks ||
    sourceRuntimeTicks <= 0 ||
    !targetRuntimeTicks ||
    targetRuntimeTicks <= 0
  ) {
    return { compatible: true, ratioDiff: 0, absDiffSec: 0 };
  }

  const srcSec = sourceRuntimeTicks / TICKS_PER_SECOND;
  const tgtSec = targetRuntimeTicks / TICKS_PER_SECOND;
  const absDiffSec = Math.abs(srcSec - tgtSec);
  const maxSec = Math.max(srcSec, tgtSec);
  const ratioDiff = maxSec > 0 ? absDiffSec / maxSec : 0;

  if (ratioDiff > 0.25 && absDiffSec > 600) {
    return {
      compatible: false,
      ratioDiff,
      absDiffSec,
      reason: `片长差异过大（源 ${Math.round(srcSec / 60)}m vs 目标 ${Math.round(tgtSec / 60)}m）`,
    };
  }

  return { compatible: true, ratioDiff, absDiffSec };
}

/**
 * 按 Nocta 统一标准判定单集/电影是否完播（距片尾 < 15s 或进度 > 98%）
 */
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
 * 计算对目标服写入的最终 UserData 载荷与幂等跳过判定
 */
export function computeTargetWritePayload(params: {
  sourcePositionSeconds: number;
  sourceDurationSeconds?: number;
  sourceCompleted?: boolean;
  sourceTimestampMs?: number;
  targetRuntimeTicks?: number;
  targetExistingUserData?: MatchableItemLite['UserData'];
  forceOverwritePlayed?: boolean;
}): TargetWritePayloadDecision {
  const nowMs = params.sourceTimestampMs ?? Date.now();
  const safePos = Math.max(0, Number.isFinite(params.sourcePositionSeconds) ? params.sourcePositionSeconds : 0);
  const completed = isPlaybackCompleted(safePos, params.sourceDurationSeconds, params.sourceCompleted);

  // 0 秒防误清：未完播且进度 < 5s 不覆写其他服务器进度
  if (!completed && safePos < 5) {
    return { shouldWrite: false, skipReason: 'position_too_small' };
  }

  const sourceRuntimeTicks =
    params.sourceDurationSeconds && params.sourceDurationSeconds > 0
      ? Math.round(params.sourceDurationSeconds * TICKS_PER_SECOND)
      : undefined;
  const durationCheck = validateDurationCompatibility(sourceRuntimeTicks, params.targetRuntimeTicks);
  if (!durationCheck.compatible) {
    return { shouldWrite: false, skipReason: 'duration_mismatch' };
  }

  const targetDurationSec =
    params.targetRuntimeTicks && params.targetRuntimeTicks > 0
      ? params.targetRuntimeTicks / TICKS_PER_SECOND
      : undefined;

  const existingPlayed = Boolean(params.targetExistingUserData?.Played);
  const existingPosSec =
    (params.targetExistingUserData?.PlaybackPositionTicks || 0) / TICKS_PER_SECOND;
  const existingLastPlayedMs = parseEmbyDateMs(params.targetExistingUserData?.LastPlayedDate);

  if (completed) {
    if (existingPlayed && existingPosSec < 5) {
      return { shouldWrite: false, skipReason: 'already_played', completed: true, effectiveSeconds: 0 };
    }
    // 若目标服有更新的重刷进度记录，拒绝用更早的旧完播重试将其抹除
    if (
      !params.forceOverwritePlayed &&
      existingLastPlayedMs !== undefined &&
      nowMs < existingLastPlayedMs - 5_000
    ) {
      return { shouldWrite: false, skipReason: 'target_newer' };
    }
    return {
      shouldWrite: true,
      completed: true,
      effectiveSeconds: 0,
      payload: {
        playbackPositionTicks: 0,
        played: true,
        lastPlayedDate: new Date(nowMs).toISOString(),
      },
    };
  }

  // 若目标服已有更新时间戳的观看记录（如已由后续在线同步推进或在其他端观看），拒绝旧重试倒退覆写
  if (
    !params.forceOverwritePlayed &&
    existingLastPlayedMs !== undefined &&
    nowMs < existingLastPlayedMs - 5_000
  ) {
    return { shouldWrite: false, skipReason: 'target_newer' };
  }

  // 若目标服刚刚在 5 分钟内刚标记完播，则拒绝用较旧的未完播进度将其改回未看
  if (
    existingPlayed &&
    !params.forceOverwritePlayed &&
    existingLastPlayedMs !== undefined &&
    nowMs <= existingLastPlayedMs + TIMESTAMP_TIE_WINDOW_MS
  ) {
    return { shouldWrite: false, skipReason: 'target_recently_played' };
  }

  // 针对不同版本片尾微差做安全钳制，防止目标服因接近尾端被误判已完播
  const clampedSec =
    targetDurationSec && targetDurationSec > 30
      ? Math.min(safePos, Math.max(5, targetDurationSec - 15))
      : safePos;

  if (!existingPlayed && Math.abs(existingPosSec - clampedSec) < 10) {
    return {
      shouldWrite: false,
      skipReason: 'delta_too_small',
      completed: false,
      effectiveSeconds: clampedSec,
    };
  }

  return {
    shouldWrite: true,
    completed: false,
    effectiveSeconds: clampedSec,
    payload: {
      playbackPositionTicks: Math.round(clampedSec * TICKS_PER_SECOND),
      played: false,
      lastPlayedDate: new Date(nowMs).toISOString(),
    },
  };
}

function isMeaningfulRemoteSnapshot(snap: PlaybackProgressSnapshot): boolean {
  return snap.played || snap.positionSeconds >= 10;
}

function compareSnapshots(
  a: PlaybackProgressSnapshot,
  b: PlaybackProgressSnapshot
): { winner: 'a' | 'b'; reason: 'newer_timestamp' | 'further_progress' | 'completed_on_remote' } {
  const aTs = a.lastPlayedAtMs;
  const bTs = b.lastPlayedAtMs;

  if (aTs && bTs && Math.abs(aTs - bTs) > TIMESTAMP_TIE_WINDOW_MS) {
    return {
      winner: aTs > bTs ? 'a' : 'b',
      reason: 'newer_timestamp',
    };
  }

  if (a.played !== b.played) {
    return {
      winner: a.played ? 'a' : 'b',
      reason: 'completed_on_remote',
    };
  }

  return {
    winner: a.positionSeconds >= b.positionSeconds ? 'a' : 'b',
    reason: 'further_progress',
  };
}

/**
 * 双向 Pull 冲突裁决：在当前服与多个远端服快照之间选出最可信的最新进度
 */
export function resolveLatestPlaybackState(
  localState: PlaybackProgressSnapshot,
  remoteStates: PlaybackProgressSnapshot[]
): PullResolutionResult {
  let best = localState;
  let bestReason: PullResolutionResult['reason'] = 'local_up_to_date';

  for (const remote of remoteStates) {
    if (!isMeaningfulRemoteSnapshot(remote)) continue;
    const cmp = compareSnapshots(best, remote);
    if (cmp.winner === 'b') {
      best = remote;
      bestReason = cmp.reason;
    }
  }

  if (best.serverKey === localState.serverKey && best.itemId === localState.itemId) {
    return {
      hasNewerRemote: false,
      winner: localState,
      reason: 'local_up_to_date',
    };
  }

  // 与本地状态几乎一致（同已看，或同未看且进度差 < 15s）时不打扰用户
  if (
    best.played === localState.played &&
    (best.played || Math.abs(best.positionSeconds - localState.positionSeconds) < 15)
  ) {
    return {
      hasNewerRemote: false,
      winner: localState,
      reason: 'local_up_to_date',
    };
  }

  return {
    hasNewerRemote: true,
    winner: best,
    reason: bestReason,
  };
}
