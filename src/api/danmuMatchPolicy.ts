export type DurationMatchGrade = 'exact' | 'acceptable' | 'mismatch' | 'unknown';
export type Stage1FallbackReason = 'empty_comments' | 'duration_mismatch';
export type DanmuEpisodeType = 'main' | 'preview' | 'extra' | 'sp' | 'ova';
export type DanmuProviderIdKey = 'tmdb' | 'imdb' | 'tvdb' | 'douban' | 'bangumi';
export type DanmuProviderIds = Partial<Record<DanmuProviderIdKey, string>>;
export type DanmuMatchMediaType =
  | 'episode'
  | 'movie'
  | 'tv'
  | 'series'
  | 'anime'
  | 'variety'
  | 'short_drama';

export interface DanmuCapabilities {
  protocolVersion?: string;
  structuredMatch?: boolean;
  providerIdMatch?: boolean;
  softPlatformWeighting?: boolean;
  episodeMeta?: boolean;
  durationFilter?: boolean;
  timelineAlign?: boolean;
  sourceBreakdown?: boolean;
  chConvert?: boolean;
}

export interface DanmuMatchRequestV21 {
  fileName?: string;
  title?: string;
  originalTitle?: string;
  mediaType?: DanmuMatchMediaType;
  year?: number;
  seasonYear?: number;
  season?: number;
  seasonName?: string;
  episode?: number;
  episodeEnd?: number | null;
  episodeCount?: number;
  videoDuration?: number;
  providerIds?: DanmuProviderIds;
  preferredPlatform?: string;
  strictPlatform?: boolean;
  maxMatches?: number;
  timeoutMs?: number;
}

export interface DanmuMatchCandidateMeta {
  episodeId: number | string;
  animeId?: number | string;
  animeTitle?: string;
  episodeTitle?: string;
  platform?: string;
  episodeNumber?: number | null;
  episodeType?: DanmuEpisodeType;
  videoDuration?: number | null;
  commentCount?: number | null;
  confidence?: number;
  isFavorite?: boolean;
}

export interface DanmuCommentSourceBreakdown {
  platform: string;
  videoDuration: number | null;
  count: number;
  offsetSec: number;
  included: boolean;
  filterReason?: string;
  suggestedOffset?: number;
}

export interface DurationEvaluation {
  grade: DurationMatchGrade;
  diffSec?: number;
  thresholdSec?: number;
}

export interface DanmuPolicyEpisode {
  episodeId: number | string;
  episodeTitle: string;
  episodeNumber?: string | number;
  parsedEpisodeNumber?: number | null;
  episodeType?: DanmuEpisodeType;
  platform?: string;
  videoDuration?: number | null;
  commentCount?: number | null;
}

export interface ParsedEpisodeMeta {
  platform?: string;
  cleanTitle: string;
  episodeNumber?: number;
  subTitle: string;
  episodeType?: DanmuEpisodeType;
  videoDuration?: number | null;
  commentCount?: number | null;
}

export interface ParsedDanmuCommentAttr {
  time: number;
  rawType: number;
  decimalColor: number;
  sourceTag?: string;
}

const SEASON_CHINESE_NUMERALS: Record<number, string> = {
  2: '二',
  3: '三',
  4: '四',
  5: '五',
  6: '六',
  7: '七',
  8: '八',
  9: '九',
  10: '十',
};

const PLATFORM_ALIAS_MAP: Record<string, string> = {
  bilibili: 'bilibili',
  bilibili1: 'bilibili',
  bili: 'bilibili',
  'b站': 'bilibili',
  qq: 'qq',
  tencent: 'qq',
  tx: 'qq',
  '腾讯': 'qq',
  iqiyi: 'iqiyi',
  qiyi: 'iqiyi',
  '爱奇艺': 'iqiyi',
  youku: 'youku',
  '优酷': 'youku',
  mgtv: 'mgtv',
  imgo: 'mgtv',
  mango: 'mgtv',
  '芒果': 'mgtv',
  bahamut: 'bahamut',
  baha: 'bahamut',
  gamer: 'bahamut',
  '巴哈姆特': 'bahamut',
};

const PROVIDER_KEY_ALIAS_MAP: Record<string, DanmuProviderIdKey> = {
  tmdb: 'tmdb',
  themoviedb: 'tmdb',
  imdb: 'imdb',
  tvdb: 'tvdb',
  thetvdb: 'tvdb',
  douban: 'douban',
  bangumi: 'bangumi',
  bgm: 'bangumi',
};

const EXTRA_OR_PREVIEW_RE =
  /(?:预告|花絮|彩蛋|加更|特辑|番外|抢先看|纯享|先导|幕后|采访|剧透|片花|(?<![a-zA-Z])(?:PV|SP|OVA|OAD|CM|OP|ED|NCOP|NCED)\d*(?![a-zA-Z]))/i;

const TECH_TAG_RE =
  /(?:^|[\s._\-[【(])(?:2160p|1080p|720p|480p|4k|8k|web-?dl|webrip|bluray|bdrip|remux|hdr10?\+?|dv|dolby\.?vision|hevc|h\.?265|h\.?264|x265|x264|av1|aac|flac|ddp[\d.]*)(?=$|[\s._\-\]】)])/gi;

const PART_MARKERS = ['上', '下', '中', '加更', '纯享', '先导', '特辑', '特别篇', '番外', '彩蛋', '回顾'];

/**
 * 规范化弹幕源平台名（兼容 v2.1 规范名、旧别名及 & 拼接聚合源）
 */
export function normalizeDanmuPlatform(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/^[\[【(]+|[\]】)]+$/g, '').trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('&')) {
    const parts = trimmed
      .split('&')
      .map((seg) => normalizeDanmuPlatform(seg))
      .filter((seg): seg is string => Boolean(seg));
    return parts.length > 0 ? Array.from(new Set(parts)).join('&') : undefined;
  }
  const lower = trimmed.toLowerCase();
  return PLATFORM_ALIAS_MAP[lower] || lower;
}

/**
 * 从 Emby ProviderIds 中提取并规范化 v2.1 支持的外部媒体库 ID 集合
 */
export function normalizeDanmuProviderIds(
  raw?: Record<string, string | number | null | undefined> | null
): DanmuProviderIds | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: DanmuProviderIds = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw)) {
    const mapped = PROVIDER_KEY_ALIAS_MAP[k.trim().toLowerCase()];
    if (!mapped) continue;
    if (v === null || v === undefined) continue;
    const strVal = String(v).trim();
    if (!strVal) continue;
    if (!out[mapped]) {
      out[mapped] = strVal;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

/**
 * 能力感知地构造 POST /api/v2/match 请求体：
 * - 支持 Protocol v2.1 structuredMatch：发送完整结构化元数据（保留 fileName 兼容日志与代理）
 * - 旧版/标准弹弹play 节点：自动降级为仅传 fileName（附带 @preferredPlatform）
 */
export function buildStructuredMatchPayload(
  meta: DanmuMatchRequestV21,
  capabilities?: DanmuCapabilities | null
): Record<string, unknown> {
  const rawPreferred = (meta.preferredPlatform || '').trim();
  const normalizedPreferred = normalizeDanmuPlatform(rawPreferred);

  if (!capabilities?.structuredMatch) {
    const fallbackName =
      (meta.fileName || '').trim() ||
      [
        (meta.title || '').trim(),
        meta.season !== undefined && meta.episode !== undefined
          ? `S${String(meta.season).padStart(2, '0')}E${String(meta.episode).padStart(2, '0')}`
          : '',
      ]
        .filter(Boolean)
        .join(' ');
    const withPlat =
      rawPreferred && fallbackName && !fallbackName.includes('@')
        ? `${fallbackName} @${rawPreferred}`
        : fallbackName;
    return { fileName: withPlat };
  }

  const payload: Record<string, unknown> = {};
  if (meta.fileName?.trim()) payload.fileName = meta.fileName.trim();
  if (meta.title?.trim()) payload.title = meta.title.trim();
  if (meta.originalTitle?.trim()) payload.originalTitle = meta.originalTitle.trim();
  if (meta.mediaType) payload.mediaType = meta.mediaType;
  if (typeof meta.year === 'number' && Number.isFinite(meta.year) && meta.year > 1800) {
    payload.year = Math.round(meta.year);
  }
  if (typeof meta.seasonYear === 'number' && Number.isFinite(meta.seasonYear) && meta.seasonYear > 1800) {
    payload.seasonYear = Math.round(meta.seasonYear);
  }
  if (typeof meta.season === 'number' && Number.isFinite(meta.season) && meta.season >= 0) {
    payload.season = Math.round(meta.season);
  }
  if (meta.seasonName?.trim()) payload.seasonName = meta.seasonName.trim();
  if (typeof meta.episode === 'number' && Number.isFinite(meta.episode) && meta.episode > 0) {
    payload.episode = Math.round(meta.episode);
  }
  if (typeof meta.episodeEnd === 'number' && Number.isFinite(meta.episodeEnd) && meta.episodeEnd > 0) {
    payload.episodeEnd = Math.round(meta.episodeEnd);
  }
  if (typeof meta.episodeCount === 'number' && Number.isFinite(meta.episodeCount) && meta.episodeCount > 0) {
    payload.episodeCount = Math.round(meta.episodeCount);
  }
  if (
    typeof meta.videoDuration === 'number' &&
    Number.isFinite(meta.videoDuration) &&
    meta.videoDuration > 0
  ) {
    payload.videoDuration = Math.round(meta.videoDuration);
  }
  if (capabilities.providerIdMatch && meta.providerIds && Object.keys(meta.providerIds).length > 0) {
    payload.providerIds = meta.providerIds;
  }
  if (normalizedPreferred) {
    payload.preferredPlatform = normalizedPreferred;
  }
  payload.strictPlatform = Boolean(meta.strictPlatform ?? false);
  payload.maxMatches = Math.max(1, Math.min(10, Math.round(meta.maxMatches ?? 5)));
  if (typeof meta.timeoutMs === 'number' && Number.isFinite(meta.timeoutMs) && meta.timeoutMs > 0) {
    payload.timeoutMs = Math.round(meta.timeoutMs);
  }
  return payload;
}

/**
 * 基于 v2.1 matches[] 摘要元数据在拉取全量弹幕前做零网络预筛选与排序：
 * - 剔除非正片候选（除非 allowSpecial）
 * - 剔除已知 videoDuration 与本地片长严重偏差的候选
 * - 将已知 commentCount === 0 的候选降权至队尾（保留保底机会）
 */
export function filterAndOrderMatchCandidates<T extends DanmuMatchCandidateMeta>(
  matches: T[],
  opts: {
    localDurationSec?: number;
    allowSpecial?: boolean;
  } = {}
): T[] {
  if (!matches || matches.length === 0) return [];
  const { localDurationSec, allowSpecial = false } = opts;
  const maxDiff =
    typeof localDurationSec === 'number' && Number.isFinite(localDurationSec) && localDurationSec > 0
      ? getMaxAcceptableDurationDiff(localDurationSec)
      : Infinity;

  const filtered = matches.filter((item) => {
    if (!allowSpecial && item.episodeType && item.episodeType !== 'main') {
      return false;
    }
    if (
      Number.isFinite(maxDiff) &&
      typeof item.videoDuration === 'number' &&
      Number.isFinite(item.videoDuration) &&
      item.videoDuration > 0 &&
      typeof localDurationSec === 'number' &&
      localDurationSec > 0
    ) {
      if (Math.abs(item.videoDuration - localDurationSec) > maxDiff) {
        return false;
      }
    }
    return true;
  });

  // 保持服务端置信度相对顺序，仅将已知 0 弹幕候选降权至队尾
  return filtered
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const aEmpty = a.item.commentCount === 0 ? 1 : 0;
      const bEmpty = b.item.commentCount === 0 ? 1 : 0;
      return aEmpty - bEmpty || a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

/**
 * 能力感知地构造弹幕拉取路径（含 targetDuration 防重影、withRelated、chConvert）
 */
export function buildCommentQueryPath(
  commentId: number | string,
  options: {
    localDurationSec?: number;
    withRelated?: boolean;
    chConvert?: 0 | 1 | 2;
  } = {},
  capabilities?: DanmuCapabilities | null
): string {
  const params = new URLSearchParams({
    format: 'json',
    duration: 'true',
    withRelated: String(options.withRelated ?? true),
  });

  if (
    capabilities?.durationFilter &&
    typeof options.localDurationSec === 'number' &&
    Number.isFinite(options.localDurationSec) &&
    options.localDurationSec > 0
  ) {
    params.set('targetDuration', String(Math.round(options.localDurationSec)));
  }

  if (options.chConvert !== undefined) {
    params.set('chConvert', String(options.chConvert));
  }

  return `/api/v2/comment/${encodeURIComponent(String(commentId))}?${params.toString()}`;
}

/**
 * 解析弹幕 p 属性，同时兼容：
 * - LogVar danmu_api / 弹弹play 4 段格式：time,mode,decimalColor,[source]
 * - B 站 8 段 XML 格式：time,mode,fontSize,decimalColor,ts,pool,hash,id
 * - 旧式 4 段截断格式：time,mode,fontSize(10..64),decimalColor
 */
export function parseDanmuCommentAttr(p: string): ParsedDanmuCommentAttr {
  const c1 = p.indexOf(',');
  if (c1 < 0) {
    return { time: parseFloat(p) || 0, rawType: 1, decimalColor: 16777215 };
  }
  const time = parseFloat(p.slice(0, c1)) || 0;
  const c2 = p.indexOf(',', c1 + 1);
  if (c2 < 0) {
    return { time, rawType: parseInt(p.slice(c1 + 1), 10) || 1, decimalColor: 16777215 };
  }
  const rawType = parseInt(p.slice(c1 + 1, c2), 10) || 1;
  const c3 = p.indexOf(',', c2 + 1);
  if (c3 < 0) {
    const parsedColor = parseInt(p.slice(c2 + 1), 10);
    return {
      time,
      rawType,
      decimalColor:
        Number.isFinite(parsedColor) && parsedColor >= 0 && parsedColor <= 16777215
          ? parsedColor
          : 16777215,
    };
  }

  const c4 = p.indexOf(',', c3 + 1);
  const part2 = p.slice(c2 + 1, c3).trim();
  const part3 = (c4 < 0 ? p.slice(c3 + 1) : p.slice(c3 + 1, c4)).trim();

  // 5 段及以上：标准 B 站 8 段格式（part2 = fontSize, part3 = decimalColor）
  if (c4 >= 0) {
    const parsedColor = parseInt(part3, 10);
    return {
      time,
      rawType,
      decimalColor:
        Number.isFinite(parsedColor) && parsedColor >= 0 && parsedColor <= 16777215
          ? parsedColor
          : 16777215,
    };
  }

  // 4 段格式：优先识别 [platform] 来源标签或非纯数字的第 4 段
  const part2IsInt = /^\d+$/.test(part2);
  const part3IsInt = /^\d+$/.test(part3);
  const p2Num = part2IsInt ? parseInt(part2, 10) : NaN;
  const p3Num = part3IsInt ? parseInt(part3, 10) : NaN;

  // 旧式截断 B 站 4 段：part2 为字号 (10..64) 且 part3 为合法 RGB 颜色 (0..16777215, 且 > 255 或 0)
  if (
    part2IsInt &&
    part3IsInt &&
    p2Num >= 10 &&
    p2Num <= 64 &&
    p3Num >= 0 &&
    p3Num <= 16777215 &&
    (p3Num > 255 || p3Num === 0)
  ) {
    return { time, rawType, decimalColor: p3Num };
  }

  // 标准 4 段（danmu_api / 弹弹play）：part2 为 decimalColor，part3 为来源标签（如 [bilibili]）或用户标识
  const decimalColor =
    part2IsInt && p2Num >= 0 && p2Num <= 16777215 ? p2Num : 16777215;

  let sourceTag: string | undefined;
  const bracketMatch = part3.match(/^\[([^\]]+)\]/);
  if (bracketMatch && bracketMatch[1]) {
    sourceTag = normalizeDanmuPlatform(bracketMatch[1]);
  }

  return { time, rawType, decimalColor, sourceTag };
}

/**
 * 基于片源总时长计算可接受的最大弹幕时长偏差（秒）：
 * 短片至少放宽至 90s，电影/长剧集上限 300s，中间档按 12% 线性缩放。
 */
export function getMaxAcceptableDurationDiff(videoDurationSec: number): number {
  if (!Number.isFinite(videoDurationSec) || videoDurationSec <= 0) {
    return 180;
  }
  return Math.min(300, Math.max(90, Math.round(videoDurationSec * 0.12)));
}

/**
 * 评估弹幕源时长与当前播放片源时长的契合度等级
 */
export function evaluateDurationMatch(
  sourceDuration?: number,
  videoDuration?: number
): DurationEvaluation {
  if (
    typeof sourceDuration !== 'number' ||
    typeof videoDuration !== 'number' ||
    !Number.isFinite(sourceDuration) ||
    !Number.isFinite(videoDuration) ||
    sourceDuration <= 0 ||
    videoDuration <= 0
  ) {
    return { grade: 'unknown' };
  }

  const diffSec = Math.round(Math.abs(sourceDuration - videoDuration));
  const thresholdSec = getMaxAcceptableDurationDiff(videoDuration);

  if (diffSec <= 15) {
    return { grade: 'exact', diffSec, thresholdSec };
  }
  if (diffSec <= thresholdSec) {
    return { grade: 'acceptable', diffSec, thresholdSec };
  }
  return { grade: 'mismatch', diffSec, thresholdSec };
}

/**
 * 判断一阶段结果是否应自动触发二阶段关键词匹配
 */
export function shouldTriggerStage2Fallback(params: {
  sourceDuration?: number;
  videoDuration?: number;
  commentCount: number;
}): {
  shouldFallback: boolean;
  reason?: Stage1FallbackReason;
  evaluation: DurationEvaluation;
} {
  const evaluation = evaluateDurationMatch(params.sourceDuration, params.videoDuration);
  if (params.commentCount <= 0) {
    return {
      shouldFallback: true,
      reason: 'empty_comments',
      evaluation,
    };
  }
  if (evaluation.grade === 'mismatch') {
    return {
      shouldFallback: true,
      reason: 'duration_mismatch',
      evaluation,
    };
  }
  return {
    shouldFallback: false,
    evaluation,
  };
}

/**
 * 是否达到高置信度短路标准（有弹幕且无严重时长错配）
 */
export function isHighConfidenceMatch(params: {
  sourceDuration?: number;
  videoDuration?: number;
  commentCount: number;
}): boolean {
  if (params.commentCount <= 0) return false;
  return evaluateDurationMatch(params.sourceDuration, params.videoDuration).grade !== 'mismatch';
}

export function isLikelyExtraOrPreviewTitle(title?: string): boolean {
  if (!title) return false;
  return EXTRA_OR_PREVIEW_RE.test(title);
}

/**
 * 对完整探测过弹幕数与源时长的候选结果进行综合打分，确保二阶段或备用节点只在严格更优时替换保底结果
 */
export function scoreMatchedCandidate(params: {
  sourceDuration?: number;
  videoDuration?: number;
  commentCount: number;
  episodeTitle?: string;
  itemFileName?: string;
  animeScore?: number;
  isStage1?: boolean;
}): number {
  const evaluation = evaluateDurationMatch(params.sourceDuration, params.videoDuration);

  let durationScore = 20;
  if (evaluation.grade === 'exact') {
    durationScore = 120;
  } else if (evaluation.grade === 'acceptable') {
    durationScore = (evaluation.diffSec ?? 999) <= 60 ? 95 : 65;
  } else if (evaluation.grade === 'mismatch') {
    const threshold = evaluation.thresholdSec ?? 180;
    durationScore = (evaluation.diffSec ?? 0) <= threshold * 2 ? -20 : -80;
  }

  const commentScore =
    params.commentCount > 0
      ? 40 + Math.min(20, Math.log10(params.commentCount) * 6)
      : -30;

  let extraPenalty = 0;
  if (
    isLikelyExtraOrPreviewTitle(params.episodeTitle) &&
    !isLikelyExtraOrPreviewTitle(params.itemFileName)
  ) {
    extraPenalty = -35;
  }

  const boundedAnimeTieBreaker = Math.max(
    -10,
    Math.min(25, Math.round((params.animeScore ?? 0) * 0.15))
  );
  const stageTieBreaker = params.isStage1 ? 5 : 0;

  return durationScore + commentScore + extraPenalty + boundedAnimeTieBreaker + stageTieBreaker;
}

function cleanKeywordCore(raw: string): string {
  return raw
    .trim()
    .replace(/\.[^.]{2,4}$/, '') // 去除常见视频扩展名
    .replace(/[(（\[]\s*(?:19|20)\d{2}\s*[)）\]]/g, ' ')
    .replace(/(?<![a-zA-Z0-9])S\d{1,2}E\d{1,4}(?![a-zA-Z0-9])/gi, ' ')
    .replace(/\s*第\s*\d+\s*(?:集|话|話|期|回)\s*$/g, ' ')
    .replace(TECH_TAG_RE, ' ')
    .replace(/[(（\[]\s*[)）\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 为二阶段搜索生成有序去重的多变体关键词列表（最多 4 个）
 */
export function buildDanmuSearchKeywords(params: {
  seriesName?: string;
  fileName?: string;
  seasonNumber?: number;
  isMovie?: boolean;
}): string[] {
  const rawPrimary = params.seriesName?.trim() || params.fileName?.trim() || '';
  if (!rawPrimary) return [];

  const primaryClean = cleanKeywordCore(rawPrimary);
  const candidates: string[] = [];
  const pushUnique = (kw?: string) => {
    const trimmed = (kw || '').trim();
    if (!trimmed) return;
    if (!candidates.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
      candidates.push(trimmed);
    }
  };

  pushUnique(primaryClean);

  if (params.seasonNumber && params.seasonNumber > 1 && primaryClean) {
    const hasSeasonMarker = /(?:第\s*(?:\d+|[一二三四五六七八九十]+)\s*(?:季|部)|Season\s*\d+|(?<![a-zA-Z])S0*\d+(?!\d))/i.test(
      primaryClean
    );
    if (!hasSeasonMarker) {
      const cnNum = SEASON_CHINESE_NUMERALS[params.seasonNumber] || String(params.seasonNumber);
      pushUnique(`${primaryClean} 第${cnNum}季`);
    }
  }

  // 剥离冒号/破折号副标题（如 "鬼灭之刃：柱训练篇" -> "鬼灭之刃"）
  const subtitleParts = primaryClean.split(/\s*(?:：|:|——|—|\s-\s)\s*/);
  if (subtitleParts.length > 1) {
    const head = subtitleParts[0].trim();
    if (head.length >= 2) {
      pushUnique(head);
    }
  }

  // 提取中英混排标题中的中文前缀主标题（如 "三体 Three-Body" -> "三体"）
  const cjkLatinMatch = primaryClean.match(/^([\u4e00-\u9fff0-9·\s]{2,}?)\s+[A-Za-z][A-Za-z0-9\s:'\-!.,]+$/);
  if (cjkLatinMatch?.[1]) {
    const cjkHead = cjkLatinMatch[1].trim();
    if (cjkHead.length >= 2) {
      pushUnique(cjkHead);
    }
  }

  pushUnique(rawPrimary);
  if (params.fileName && params.fileName.trim() !== rawPrimary) {
    pushUnique(cleanKeywordCore(params.fileName));
  }

  return candidates.slice(0, 4);
}

function computeSubTitleOverlapScore(
  epTitle: string,
  subTitle: string,
  itemFileName?: string
): number {
  const itemText = (itemFileName || '').trim().toLowerCase();
  if (!itemText) return 0;

  const epCombined = `${subTitle} ${epTitle}`.trim().toLowerCase();
  let score = 0;

  for (const marker of PART_MARKERS) {
    const itemHas = itemText.includes(marker);
    const epHas = epCombined.includes(marker);
    if (itemHas && epHas) {
      score += 25;
      break;
    }
  }

  // 提取 Emby 单集名中的 2+ 连续中文词/英文词片段校验交集
  const tokens = itemText.match(/[\u4e00-\u9fff]{2,}|[a-z0-9]{3,}/gi) || [];
  let matchedTokens = 0;
  for (const tok of tokens) {
    if (/^(?:mp4|mkv|avi|ts|1080p|2160p|720p|第\d+集)$/i.test(tok)) continue;
    if (epCombined.includes(tok.toLowerCase())) {
      matchedTokens += 1;
      if (matchedTokens >= 2) break;
    }
  }
  score += matchedTokens * 12;

  return score;
}

/**
 * 对同一部番剧/剧集下的分集进行多维排序（结构化 episodeType/videoDuration/commentCount + 偏好平台 + 正片优先 + 副标题重合度），返回 Top N 候选
 */
export function rankMatchingEpisodes<T extends DanmuPolicyEpisode>(
  episodes: T[],
  parseFn: (ep: T, idx: number) => ParsedEpisodeMeta,
  opts: {
    episodeNumber?: number;
    isMovie?: boolean;
    preferredPlatform?: string;
    itemFileName?: string;
    videoDurationSec?: number;
    allowSpecial?: boolean;
    limit?: number;
  }
): T[] {
  if (!episodes || episodes.length === 0) return [];
  const limit = opts.limit ?? 3;
  const pref = normalizeDanmuPlatform(opts.preferredPlatform);
  const itemIsExtra = Boolean(opts.allowSpecial) || isLikelyExtraOrPreviewTitle(opts.itemFileName);

  const scoreEntry = (ep: T, meta: ParsedEpisodeMeta, index: number) => {
    let score = 0;
    const epPlatform = normalizeDanmuPlatform(meta.platform ?? ep.platform);
    if (pref && epPlatform === pref) {
      score += 30;
    }

    const epType = meta.episodeType ?? ep.episodeType;
    if (epType) {
      if (epType === 'main') {
        score += itemIsExtra ? 0 : 15;
      } else if (epType === 'preview' || epType === 'extra') {
        if (!itemIsExtra) score -= 50;
      } else if (epType === 'sp' || epType === 'ova') {
        if (!itemIsExtra) score -= 35;
        else score += 15;
      }
    } else {
      const epIsExtra = isLikelyExtraOrPreviewTitle(ep.episodeTitle);
      if (epIsExtra && !itemIsExtra) {
        score -= 40;
      } else if (!epIsExtra && !itemIsExtra) {
        score += 10;
      }
    }

    // v2.1 预检时长打分（无需拉全量弹幕即可区分删减版/预告片）
    const epDur = meta.videoDuration ?? ep.videoDuration;
    if (
      typeof opts.videoDurationSec === 'number' &&
      opts.videoDurationSec > 0 &&
      typeof epDur === 'number' &&
      epDur > 0
    ) {
      const evalRes = evaluateDurationMatch(epDur, opts.videoDurationSec);
      if (evalRes.grade === 'exact') score += 45;
      else if (evalRes.grade === 'acceptable') score += 20;
      else if (evalRes.grade === 'mismatch') score -= 45;
    }

    // v2.1 已知弹幕数加权
    const epCommentCount = meta.commentCount ?? ep.commentCount;
    if (typeof epCommentCount === 'number') {
      if (epCommentCount === 0) score -= 25;
      else if (epCommentCount > 0) score += 10;
    }

    score += computeSubTitleOverlapScore(ep.episodeTitle, meta.subTitle, opts.itemFileName);
    return { ep, score, index };
  };

  if (opts.isMovie && opts.episodeNumber === undefined) {
    return episodes
      .map((ep, idx) => scoreEntry(ep, parseFn(ep, idx), idx))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, limit)
      .map((item) => item.ep);
  }

  if (opts.episodeNumber !== undefined && opts.episodeNumber > 0) {
    const matched = episodes
      .map((ep, idx) => ({ ep, meta: parseFn(ep, idx), idx }))
      .filter((entry) => entry.meta.episodeNumber === opts.episodeNumber);

    if (matched.length > 0) {
      return matched
        .map((entry) => scoreEntry(entry.ep, entry.meta, entry.idx))
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, limit)
        .map((item) => item.ep);
    }

    // 若服务端返回结构化 episodeType，避免按数组下标误选中预告/花絮；
    // 且仅对无明确集号或连续分割放送偏移（如 Cour-2 13..24）允许按位回退，防止缺集时错位命中下一集
    const mainOnly = !itemIsExtra
      ? episodes.filter((ep) => !ep.episodeType || ep.episodeType === 'main')
      : episodes;
    const pool = mainOnly.length > 0 ? mainOnly : episodes;
    const parsedPool = pool.map((ep, idx) => ({ ep, meta: parseFn(ep, idx) }));
    const byIndexEntry = parsedPool[opts.episodeNumber - 1];
    if (!byIndexEntry) return [];
    const candidateNum = byIndexEntry.meta.episodeNumber;
    if (candidateNum === undefined) {
      return [byIndexEntry.ep];
    }
    const firstNum = parsedPool[0]?.meta.episodeNumber;
    if (
      typeof firstNum === 'number' &&
      firstNum > 1 &&
      candidateNum === firstNum + opts.episodeNumber - 1
    ) {
      return [byIndexEntry.ep];
    }
    return [];
  }

  return episodes.slice(0, limit);
}
