import { httpClient } from './http';
import {
  buildCommentQueryPath,
  buildDanmuSearchKeywords,
  buildStructuredMatchPayload,
  DanmuCapabilities,
  DanmuCommentSourceBreakdown,
  DanmuEpisodeType,
  DanmuMatchMediaType,
  DanmuProviderIds,
  DurationMatchGrade,
  evaluateDurationMatch,
  filterAndOrderMatchCandidates,
  isHighConfidenceMatch,
  isLikelyExtraOrPreviewTitle,
  normalizeDanmuPlatform,
  normalizeDanmuProviderIds,
  rankMatchingEpisodes,
  scoreMatchedCandidate,
  shouldTriggerStage2Fallback,
  Stage1FallbackReason,
} from './danmuMatchPolicy';
import {
  isRetryableDanmuTransportError,
  normalizeDanmuServerKey,
  orderDanmuServersForAutoMatch,
  recordServerFailure,
  recordServerSuccess,
} from './danmuServerHealth';
import {
  computeDanmakuHeatmapAndPeaks,
  transformDanmakuCommentsFast,
} from '../player/danmakuWorkerCore';

export type {
  DanmuCapabilities,
  DanmuCommentSourceBreakdown,
  DanmuEpisodeType,
  DanmuProviderIds,
};
export { normalizeDanmuPlatform, normalizeDanmuProviderIds };

export class DanmuHttpError extends Error {
  status?: number;
  isTimeout: boolean;

  constructor(message: string, opts?: { status?: number; isTimeout?: boolean }) {
    super(message);
    this.name = 'DanmuHttpError';
    this.status = opts?.status;
    this.isTimeout = Boolean(opts?.isTimeout);
  }
}

async function fetchDanmuJson<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<{ data: T; latencyMs: number }> {
  const controller = new AbortController();
  const externalSignal = init.signal;
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const startedAt = Date.now();
  try {
    const res = await httpClient(url, {
      ...init,
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      throw new DanmuHttpError(`HTTP ${res.status}`, { status: res.status });
    }
    const data = (await res.json()) as T;
    return { data, latencyMs };
  } catch (err: any) {
    if (timedOut) {
      throw new DanmuHttpError(`Request timeout after ${timeoutMs}ms`, {
        status: 408,
        isTimeout: true,
      });
    }
    if (err instanceof DanmuHttpError) {
      throw err;
    }
    throw new DanmuHttpError(err?.message || 'Network request failed', {
      status: typeof err?.status === 'number' ? err.status : undefined,
    });
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export interface DanmuConfig {
  baseUrl: string; // 例如 "http://127.0.0.1:9321/87654321" 或远程地址（Token 直接写在地址中）
  token?: string; // 兼容历史字段
  preferredPlatform?: string; // "bilibili" | "qq" | "iqiyi" | "youku" | "mgtv" | "bahamut"（同时兼容旧别名）
}

export interface RawDanmuComment {
  cid: number;
  p: string; // 4段 "出现秒数,模式,十进制颜色,[来源]" 或 8段 B站 XML 格式
  m: string; // 弹幕正文
}

export interface DanmuCommentResponse {
  count: number;
  comments: RawDanmuComment[];
  videoDuration?: number; // 当请求带 duration=true 时返回源站视频时长（秒）
  suggestedOffset?: number; // v2.1 波峰互相关偏移建议（秒）
  sources?: DanmuCommentSourceBreakdown[]; // v2.1 多源参与明细与过滤原因
}

export interface FormattedDanmakuItem {
  text: string;
  time: number;
  mode: 'rtl' | 'ltr' | 'top' | 'bottom';
  style: {
    font: string;
    fillStyle: string;
    strokeStyle: string;
    lineWidth: number;
    textBaseline: CanvasTextBaseline;
  };
}

export interface DanmuAnimeMatch {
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
  imageUrl?: string;
  url?: string;
}

export interface DanmuEpisode {
  episodeId: number | string;
  episodeTitle: string;
  episodeNumber?: string | number;
  parsedEpisodeNumber?: number | null;
  episodeType?: DanmuEpisodeType;
  platform?: string;
  videoDuration?: number | null;
  commentCount?: number | null;
  url?: string;
}

export interface DanmuAutoMatchResult extends DanmuAnimeMatch {
  matchedBy: 'match_api' | 'keyword_search';
  animeId?: number | string;
  episodes?: DanmuEpisode[];
}

export interface DanmuAnimeSearchResult {
  animeId: number | string;
  animeTitle: string;
  type?: string;
  episodes?: DanmuEpisode[];
  // v2.1 增量摘要字段
  year?: number | null;
  seasonNumber?: number | null;
  totalEpisodes?: number;
  episodeCount?: number;
  platforms?: string[];
  aliases?: string[];
  source?: string;
}

export interface ParsedDanmuEpisodeInfo {
  platform?: string;
  cleanTitle: string;
  episodeNumber?: number;
  shortLabel: string;
  badgeLabel: string;
  subTitle: string;
  isFallbackIndex: boolean;
  episodeType?: DanmuEpisodeType;
  videoDuration?: number | null;
  commentCount?: number | null;
}

// ============================================================
// Protocol v2.1 节点能力协商缓存（10 分钟 TTL + 并发 Singleflight）
// ============================================================

const CAPABILITIES_CACHE_TTL_MS = 10 * 60 * 1000;
const serverCapabilitiesCache = new Map<
  string,
  { capabilities: DanmuCapabilities; fetchedAt: number }
>();
const inFlightCapabilityProbes = new Map<string, Promise<DanmuCapabilities>>();

function getCapabilityCacheKey(baseUrl: string): string {
  return normalizeDanmuServerKey(baseUrl);
}

export function getCachedServerCapabilities(baseUrl: string): DanmuCapabilities | undefined {
  const key = getCapabilityCacheKey(baseUrl);
  const entry = serverCapabilitiesCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.fetchedAt > CAPABILITIES_CACHE_TTL_MS) {
    serverCapabilitiesCache.delete(key);
    return undefined;
  }
  return entry.capabilities;
}

export function setCachedServerCapabilities(
  baseUrl: string,
  capabilities: DanmuCapabilities
): void {
  const key = getCapabilityCacheKey(baseUrl);
  if (!key) return;
  serverCapabilitiesCache.set(key, {
    capabilities: capabilities && typeof capabilities === 'object' ? { ...capabilities } : {},
    fetchedAt: Date.now(),
  });
}

export function clearServerCapabilitiesCache(baseUrl?: string): void {
  if (!baseUrl) {
    serverCapabilitiesCache.clear();
    return;
  }
  serverCapabilitiesCache.delete(getCapabilityCacheKey(baseUrl));
}

function buildConfigBaseUrl(config: DanmuConfig): string {
  let base = (config.baseUrl || 'http://127.0.0.1:9321/87654321').trim().replace(/\/+$/, '');
  if (config.token && !base.endsWith(`/${config.token}`)) {
    base = `${base}/${config.token.replace(/^\/+|\/+$/g, '')}`;
  }
  return base.replace(/\/api(\/v2)?\/?$/i, '');
}

/**
 * 探测弹幕节点协议能力 (GET /api/config，4s 超时，10 分钟缓存 + Singleflight)
 * - 200 且含 capabilities：缓存并返回 v2.1 能力对象
 * - 404 或不含 capabilities：视作旧版/标准弹弹play 节点，缓存 {}，不惩罚节点健康度
 * - 网络异常/超时：本次返回 {} 且不长期污染缓存
 */
export async function probeServerCapabilities(
  config: DanmuConfig,
  opts?: { force?: boolean; signal?: AbortSignal }
): Promise<DanmuCapabilities> {
  const key = getCapabilityCacheKey(config.baseUrl);
  if (!opts?.force) {
    const cached = getCachedServerCapabilities(config.baseUrl);
    if (cached !== undefined) return cached;
  }

  const existing = inFlightCapabilityProbes.get(key);
  if (existing && !opts?.force) {
    return existing;
  }

  const promise = (async (): Promise<DanmuCapabilities> => {
    const url = `${buildConfigBaseUrl(config)}/api/config`;
    try {
      const { data, latencyMs } = await fetchDanmuJson<{ capabilities?: DanmuCapabilities }>(
        url,
        { method: 'GET', headers: { Accept: 'application/json' }, signal: opts?.signal },
        4000
      );
      recordServerSuccess(config.baseUrl, latencyMs);
      const caps =
        data && typeof data.capabilities === 'object' && data.capabilities !== null
          ? data.capabilities
          : {};
      setCachedServerCapabilities(config.baseUrl, caps);
      return caps;
    } catch (err: any) {
      // 404/405 或 200 返回非 JSON（HTML 回退页）明确表示旧版或非 LogVar 节点，缓存为空能力对象避免重复探测
      if (
        err instanceof DanmuHttpError &&
        (err.status === 404 ||
          err.status === 405 ||
          (!err.isTimeout && err.status === undefined && /json|unexpected token/i.test(err.message)))
      ) {
        setCachedServerCapabilities(config.baseUrl, {});
      }
      return {};
    } finally {
      inFlightCapabilityProbes.delete(key);
    }
  })();

  inFlightCapabilityProbes.set(key, promise);
  return promise;
}

const KNOWN_PLATFORM_TAG_RE =
  /^(?:bilibili\d*|qq|iqiyi|qiyi|youku|mgtv|imgo|bahamut|acfun|renren|hanju|dandan|b站|腾讯(?:视频)?|爱奇艺|优酷|芒果(?:tv)?|巴哈姆特?|人人|韩剧|弹弹|[a-z]{2,15}\d+)$/i;
const SPECIAL_TAG_GUARD_RE = /^(?:SP|OVA|OAD|PV|OP|ED|NCOP|NCED|CM|BD)\d*$/i;

function normalizeSubTitleText(raw: string): string {
  return raw
    .replace(/【\s*】|\[\s*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:：·|｜/]+|[\s\-–—:：·|｜/]+$/g, '')
    .trim();
}

function formatNumericLabel(num: number): string {
  return Number.isInteger(num) ? String(num) : String(num);
}

const EPISODE_TYPE_SHORT_LABEL: Record<DanmuEpisodeType, string> = {
  main: '',
  preview: '预告',
  extra: '花絮',
  sp: 'SP',
  ova: 'OVA',
};

/**
 * 结构化解析弹幕源分集标题：
 * - 优先使用 v2.1 结构化字段（episodeType / parsedEpisodeNumber / platform / videoDuration / commentCount）
 * - 旧版节点自动回退正则剥离【bilibili1】前缀并识别集号/番外
 */
export function parseDanmuEpisodeInfo(
  ep: DanmuEpisode,
  index: number
): ParsedDanmuEpisodeInfo {
  const rawTitle = (ep.episodeTitle || '').trim();
  let cleanTitle = rawTitle;
  let extractedPlatform: string | undefined;
  let strippedAnyPrefix = false;

  // 循环剥离标题开头的平台来源前缀，保留 SP/OVA/OP/ED 等番外标记
  while (cleanTitle) {
    const tagMatch = cleanTitle.match(/^(?:【([^】]+)】|\[([^\]]+)\])\s*/);
    if (!tagMatch) break;
    const tagText = (tagMatch[1] ?? tagMatch[2] ?? '').trim();
    if (!tagText || SPECIAL_TAG_GUARD_RE.test(tagText)) break;
    if (!KNOWN_PLATFORM_TAG_RE.test(tagText)) break;

    if (!extractedPlatform) extractedPlatform = tagText;
    strippedAnyPrefix = true;
    cleanTitle = cleanTitle.slice(tagMatch[0].length).trim();
  }

  if (strippedAnyPrefix) {
    cleanTitle = cleanTitle.replace(/^[\s\-–—:：·|｜/]+/, '').trim();
  }

  const platform = normalizeDanmuPlatform(ep.platform) || normalizeDanmuPlatform(extractedPlatform);
  const v21Meta = {
    episodeType: ep.episodeType,
    videoDuration: ep.videoDuration,
    commentCount: ep.commentCount,
  };

  // v2.1 结构化快路径：服务端已明确给出 episodeType
  if (ep.episodeType) {
    const parsedNum =
      typeof ep.parsedEpisodeNumber === 'number' &&
      Number.isFinite(ep.parsedEpisodeNumber) &&
      ep.parsedEpisodeNumber > 0 &&
      ep.parsedEpisodeNumber < 10000
        ? ep.parsedEpisodeNumber
        : undefined;

    if (ep.episodeType === 'main' && parsedNum !== undefined) {
      const shortLabel = formatNumericLabel(parsedNum);
      const subClean = cleanTitle
        .replace(/^(?:第\s*)?0*\d+(?:\.\d+)?\s*(?:集|话|話|期|回|章|幕)\s*[-–—:：·|｜/]*/, '')
        .replace(/^(?:EP|E)\s*[-._#]*\s*0*\d+(?:\.\d+)?(?![a-zA-Z])\s*[-–—:：·|｜/]*/i, '')
        .replace(/^0*\d+(?:\.\d+)?(?=$|\s|[-–—:：.·|｜/(\[【])\s*[-–—:：·|｜/]*/, '');
      const matchedLeadingNumber = subClean !== cleanTitle;
      const subTitle = matchedLeadingNumber
        ? normalizeSubTitleText(subClean)
        : normalizeSubTitleText(cleanTitle);
      return {
        platform,
        cleanTitle,
        episodeNumber: parsedNum,
        shortLabel,
        badgeLabel: `第${shortLabel}集`,
        subTitle,
        isFallbackIndex: false,
        ...v21Meta,
      };
    }

    if (ep.episodeType !== 'main') {
      const specialMatch = cleanTitle.match(
        /^(?:【|\[)?(SP|OVA|OAD|PV|预告|花絮|番外|特别篇|特典|彩蛋)\s*0*(\d*)(?![a-zA-Z])(?:】|\])?(?:\s*[-–—:：·|｜/]*\s*(.*))?$/i
      );
      let markerLabel = EPISODE_TYPE_SHORT_LABEL[ep.episodeType] || '特典';
      let subTitle = normalizeSubTitleText(cleanTitle);
      if (specialMatch) {
        const rawKind = specialMatch[1];
        const normKind = /^[a-z]+$/i.test(rawKind) ? rawKind.toUpperCase() : rawKind;
        markerLabel = specialMatch[2] ? `${normKind}${specialMatch[2]}` : normKind;
        subTitle = normalizeSubTitleText(specialMatch[3] || '');
      }
      return {
        platform,
        cleanTitle,
        episodeNumber: parsedNum,
        shortLabel: markerLabel,
        badgeLabel: markerLabel,
        subTitle,
        isFallbackIndex: false,
        ...v21Meta,
      };
    }
  }

  // 1. 开头匹配：第188集 / 第 01 话 / 12.5集 (总集篇)
  const leadingChineseEp = cleanTitle.match(
    /^(?:第\s*)?0*(\d+(?:\.\d+)?)\s*(?:集|话|話|期|回|章|幕)(?:\s*[-–—:：·|｜/]*\s*(.*))?$/
  );
  if (leadingChineseEp) {
    const num = Number(leadingChineseEp[1]);
    if (Number.isFinite(num) && num > 0 && num < 10000) {
      const shortLabel = formatNumericLabel(num);
      return {
        platform,
        cleanTitle,
        episodeNumber: num,
        shortLabel,
        badgeLabel: `第${shortLabel}集`,
        subTitle: normalizeSubTitleText(leadingChineseEp[2] || ''),
        isFallbackIndex: false,
        ...v21Meta,
      };
    }
  }

  // 2. 任意位置匹配：第 X 集/话/期/回，保留其余部分为副标题
  const anywhereChineseEp = cleanTitle.match(/第\s*0*(\d+(?:\.\d+)?)\s*(?:集|话|話|期|回)/);
  if (anywhereChineseEp && anywhereChineseEp.index !== undefined) {
    const num = Number(anywhereChineseEp[1]);
    if (Number.isFinite(num) && num > 0 && num < 10000) {
      const shortLabel = formatNumericLabel(num);
      const rest = `${cleanTitle.slice(0, anywhereChineseEp.index)} ${cleanTitle.slice(
        anywhereChineseEp.index + anywhereChineseEp[0].length
      )}`;
      return {
        platform,
        cleanTitle,
        episodeNumber: num,
        shortLabel,
        badgeLabel: `第${shortLabel}集`,
        subTitle: normalizeSubTitleText(rest),
        isFallbackIndex: false,
        ...v21Meta,
      };
    }
  }

  // 3. 开头匹配：EP05 / E05 / EP 12
  const leadingEnglishEp = cleanTitle.match(
    /^(?:EP|E)\s*[-._#]*\s*0*(\d+(?:\.\d+)?)(?![a-zA-Z])(?:\s*[-–—:：·|｜/]*\s*(.*))?$/i
  );
  if (leadingEnglishEp) {
    const num = Number(leadingEnglishEp[1]);
    if (Number.isFinite(num) && num > 0 && num < 10000) {
      const shortLabel = formatNumericLabel(num);
      return {
        platform,
        cleanTitle,
        episodeNumber: num,
        shortLabel,
        badgeLabel: `第${shortLabel}集`,
        subTitle: normalizeSubTitleText(leadingEnglishEp[2] || ''),
        isFallbackIndex: false,
        ...v21Meta,
      };
    }
  }

  // 4. 开头纯数字：01 / 188 (副标题)，排除日期大数及 1080p 等后缀
  const leadingNumberEp = cleanTitle.match(
    /^0*(\d+(?:\.\d+)?)(?=$|\s|[-–—:：.·|｜/(\[【])(?:\s*[-–—:：.·|｜/]*\s*(.*))?$/
  );
  if (leadingNumberEp) {
    const num = Number(leadingNumberEp[1]);
    if (Number.isFinite(num) && num > 0 && num < 10000) {
      const shortLabel = formatNumericLabel(num);
      return {
        platform,
        cleanTitle,
        episodeNumber: num,
        shortLabel,
        badgeLabel: `第${shortLabel}集`,
        subTitle: normalizeSubTitleText(leadingNumberEp[2] || ''),
        isFallbackIndex: false,
        ...v21Meta,
      };
    }
  }

  // 5. 番外/特典开头：SP1 / OVA / PV / 番外 / 特别篇 等
  const specialPrefixEp = cleanTitle.match(
    /^(?:【|\[)?(SP|OVA|OAD|PV|番外|特别篇|特典|彩蛋)\s*0*(\d*)(?![a-zA-Z])(?:】|\])?(?:\s*[-–—:：·|｜/]*\s*(.*))?$/i
  );
  if (specialPrefixEp) {
    const rawKind = specialPrefixEp[1];
    const normKind = /^[a-z]+$/i.test(rawKind) ? rawKind.toUpperCase() : rawKind;
    const rawSpecialNum = specialPrefixEp[2];
    const markerLabel = rawSpecialNum ? `${normKind}${rawSpecialNum}` : normKind;
    return {
      platform,
      cleanTitle,
      episodeNumber: undefined,
      shortLabel: markerLabel,
      badgeLabel: markerLabel,
      subTitle: normalizeSubTitleText(specialPrefixEp[3] || ''),
      isFallbackIndex: false,
      ...v21Meta,
    };
  }

  // 6. 回退读取服务端附带的 parsedEpisodeNumber / episodeNumber 字段
  const fallbackNumRaw = ep.parsedEpisodeNumber ?? ep.episodeNumber;
  if (fallbackNumRaw !== undefined && fallbackNumRaw !== null && String(fallbackNumRaw).trim() !== '') {
    const num = Number(fallbackNumRaw);
    if (Number.isFinite(num) && num > 0 && num < 10000) {
      const shortLabel = formatNumericLabel(num);
      return {
        platform,
        cleanTitle,
        episodeNumber: num,
        shortLabel,
        badgeLabel: `第${shortLabel}集`,
        subTitle: normalizeSubTitleText(cleanTitle),
        isFallbackIndex: false,
        ...v21Meta,
      };
    }
  }

  // 7. 最终序数兜底
  const fallbackShort = String(index + 1);
  return {
    platform,
    cleanTitle,
    episodeNumber: undefined,
    shortLabel: fallbackShort,
    badgeLabel: `#${fallbackShort}`,
    subTitle: normalizeSubTitleText(cleanTitle),
    isFallbackIndex: true,
    ...v21Meta,
  };
}

// 规范化拼接 API 路径（Token 直接包含在 baseUrl 地址中）
function buildEndpoint(config: DanmuConfig, path: string): string {
  const base = buildConfigBaseUrl(config);
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${cleanPath}`;
}

export interface DanmuAutoMatchInput {
  seriesName?: string;
  originalTitle?: string;
  seasonNumber?: number;
  seasonYear?: number;
  seasonName?: string;
  episodeNumber?: number;
  episodeEnd?: number | null;
  episodeCount?: number;
  fileName?: string;
  itemType?: string;
  productionYear?: number;
  videoDurationSec?: number;
  providerIds?: DanmuProviderIds;
  strictPlatform?: boolean;
  maxMatches?: number;
}

function resolveMediaType(itemType?: string, isMovie?: boolean): DanmuMatchMediaType | undefined {
  if (isMovie || itemType === 'Movie') return 'movie';
  if (itemType === 'Episode') return 'episode';
  if (itemType === 'Series') return 'series';
  return undefined;
}

/**
 * 1. 自动匹配剧集弹幕候选列表 (POST /api/v2/match)
 * - 支持 Protocol v2.1 structuredMatch 节点发送结构化元数据（含 providerIds、videoDuration、软平台偏好）
 * - 旧版/标准弹弹play 节点自动降级为仅传 fileName
 */
export async function autoMatchEpisodeCandidates(
  config: DanmuConfig,
  params: DanmuAutoMatchInput,
  capabilities?: DanmuCapabilities
): Promise<DanmuAnimeMatch[]> {
  const isMovie =
    params.itemType === 'Movie' || (!params.seriesName && params.episodeNumber === undefined);
  const resolvedEpisode =
    typeof params.episodeNumber === 'number' && params.episodeNumber > 0
      ? params.episodeNumber
      : undefined;

  let compatFileName = (params.fileName || '').trim();
  if (params.seriesName && resolvedEpisode !== undefined) {
    const s = String(params.seasonNumber ?? 1).padStart(2, '0');
    const e = String(resolvedEpisode).padStart(2, '0');
    compatFileName = `${params.seriesName} S${s}E${e}`;
  } else if (params.seriesName && !compatFileName) {
    compatFileName = params.seriesName.trim();
  }

  const effectiveCaps = capabilities ?? getCachedServerCapabilities(config.baseUrl) ?? {};
  const maxMatches = Math.max(1, Math.min(10, Math.round(params.maxMatches ?? 5)));

  const title = (isMovie ? params.fileName || params.seriesName : params.seriesName || params.fileName)?.trim();
  const body = buildStructuredMatchPayload(
    {
      fileName: compatFileName || title,
      title,
      originalTitle: params.originalTitle,
      mediaType: resolveMediaType(params.itemType, isMovie),
      year: params.productionYear,
      seasonYear: params.seasonYear,
      season: isMovie ? undefined : params.seasonNumber,
      seasonName: isMovie ? undefined : params.seasonName,
      episode: isMovie ? undefined : resolvedEpisode,
      episodeEnd: isMovie ? undefined : params.episodeEnd ?? null,
      episodeCount: isMovie ? undefined : params.episodeCount,
      videoDuration: params.videoDurationSec,
      providerIds: params.providerIds,
      preferredPlatform: config.preferredPlatform,
      strictPlatform: params.strictPlatform ?? false,
      maxMatches,
      timeoutMs: 3500,
    },
    effectiveCaps
  );

  const url = buildEndpoint(config, '/api/v2/match');
  const { data, latencyMs } = await fetchDanmuJson<{
    isMatched?: boolean;
    matches?: Array<DanmuAnimeMatch>;
  }>(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    8000
  );

  recordServerSuccess(config.baseUrl, latencyMs);

  if (data?.isMatched && Array.isArray(data.matches) && data.matches.length > 0) {
    return data.matches.slice(0, maxMatches).map((m) => ({
      episodeId: m.episodeId,
      animeId: m.animeId,
      animeTitle: m.animeTitle,
      episodeTitle: m.episodeTitle,
      platform: normalizeDanmuPlatform(m.platform),
      episodeNumber: m.episodeNumber,
      episodeType: m.episodeType,
      videoDuration: m.videoDuration,
      commentCount: m.commentCount,
      confidence: m.confidence,
      isFavorite: m.isFavorite,
      imageUrl: m.imageUrl,
      url: m.url,
    }));
  }
  return [];
}

/**
 * 1b. 自动匹配剧集弹幕 ID (POST /api/v2/match) - 单结果兼容封装
 */
export async function autoMatchEpisode(
  config: DanmuConfig,
  params: DanmuAutoMatchInput,
  capabilities?: DanmuCapabilities
): Promise<DanmuAnimeMatch | null> {
  try {
    const candidates = await autoMatchEpisodeCandidates(config, params, capabilities);
    return candidates[0] ?? null;
  } catch (err) {
    console.warn('[Danmu Match Failed]', err);
    return null;
  }
}

const SEASON_CHINESE_NUMERALS: Record<number, string> = {
  1: '一',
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

function normalizeCompareText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function extractEpisodeNumberFromTitle(title?: string): number | undefined {
  const raw = (title || '').trim();
  if (!raw) return undefined;

  const patterns = [
    /S\d+E0*(\d+)/i,
    /第\s*0*(\d+)\s*(?:集|话|話|期|回)/,
    /(?:^|[\s._-])(?:EP|E)0*(\d+)(?![a-zA-Z0-9])/i,
  ];

  for (const re of patterns) {
    const match = raw.match(re);
    if (match) {
      const num = Number(match[1]);
      if (Number.isFinite(num) && num > 0 && num < 10000) {
        return num;
      }
    }
  }

  return undefined;
}

export function cleanDanmuSearchKeyword(raw: string): string {
  return raw
    .trim()
    .replace(/[(（\[]\s*(?:19|20)\d{2}\s*[)）\]]/g, ' ')
    .replace(/(?<![a-zA-Z0-9])S\d{1,2}E\d{1,4}(?![a-zA-Z0-9])/gi, ' ')
    .replace(/\s*第\s*\d+\s*(?:集|话|話|期|回)\s*$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function scoreAnimeCandidate(
  anime: DanmuAnimeSearchResult,
  opts: {
    keyword: string;
    cleanedKeyword: string;
    originalTitle?: string;
    seasonNumber?: number;
    year?: number;
    seasonYear?: number;
    isMovie: boolean;
    preferredPlatform?: string;
  }
): number {
  const rawTitle = anime.animeTitle || '';
  const normTitle = normalizeCompareText(rawTitle);
  const normKeyword = normalizeCompareText(opts.keyword);
  const normCleaned = normalizeCompareText(opts.cleanedKeyword);
  const normOriginal = opts.originalTitle ? normalizeCompareText(opts.originalTitle) : '';
  const primaryKey = normCleaned || normKeyword;
  const normAliases = Array.isArray(anime.aliases)
    ? anime.aliases.map((a) => normalizeCompareText(a)).filter(Boolean)
    : [];

  let score = 0;

  if (
    normTitle &&
    ((normKeyword && normTitle === normKeyword) ||
      (normCleaned && normTitle === normCleaned) ||
      (normOriginal && normTitle === normOriginal))
  ) {
    score += 100;
  } else if (
    normAliases.some(
      (alias) =>
        (normKeyword && alias === normKeyword) ||
        (normCleaned && alias === normCleaned) ||
        (normOriginal && alias === normOriginal)
    )
  ) {
    score += 90;
  } else if (primaryKey && normTitle.startsWith(primaryKey)) {
    score += 60;
  } else if (
    (primaryKey && normTitle.includes(primaryKey)) ||
    (normOriginal && (normTitle.includes(normOriginal) || normAliases.some((a) => a.includes(normOriginal)))) ||
    (primaryKey && normAliases.some((a) => a.includes(primaryKey)))
  ) {
    score += 40;
  }

  // 优先使用 v2.1 结构化 seasonNumber，未提供时回退正则
  if (typeof opts.seasonNumber === 'number' && typeof anime.seasonNumber === 'number') {
    if (anime.seasonNumber === opts.seasonNumber) {
      score += 55;
    } else if (opts.seasonNumber >= 1 && anime.seasonNumber >= 1) {
      score -= 40;
    }
  } else if (opts.seasonNumber && opts.seasonNumber > 1) {
    const s = opts.seasonNumber;
    const cnNum = SEASON_CHINESE_NUMERALS[s];
    const seasonPatterns = [
      new RegExp(`第\\s*0*${s}\\s*(?:季|部)`, 'i'),
      new RegExp(`Season\\s*0*${s}(?!\\d)`, 'i'),
      new RegExp(`(?<![a-zA-Z])S0*${s}(?!\\d)`, 'i'),
      new RegExp(`\\s+0*${s}$`),
    ];
    if (cnNum) {
      seasonPatterns.push(new RegExp(`第\\s*${cnNum}\\s*(?:季|部)`));
    }
    if (seasonPatterns.some((re) => re.test(rawTitle))) {
      score += 50;
    }
  } else if (
    opts.seasonNumber === 1 &&
    /(?:第\s*(?:[2-9]|\d{2,})\s*季|第\s*[二三四五六七八九十]+\s*季|Season\s*(?:[2-9]|\d{2,})\b)/i.test(rawTitle)
  ) {
    score -= 35;
  }

  // 年份比对：S2+ 优先用 seasonYear（避免 Emby S01 首播年陷阱），电影/S01 用 year
  const compareYear =
    opts.seasonNumber && opts.seasonNumber > 1 ? opts.seasonYear : opts.year;
  if (compareYear) {
    if (typeof anime.year === 'number' && anime.year > 1800) {
      if (anime.year === compareYear) {
        score += 25;
      } else if (Math.abs(anime.year - compareYear) >= 3) {
        score -= 15;
      }
    } else if (rawTitle.includes(String(compareYear))) {
      score += 20;
    }
  }

  const animeType = anime.type || '';
  if (opts.isMovie) {
    if (/(movie|电影|剧场)/i.test(animeType)) {
      score += 25;
    }
  } else if (/(tv|anime|剧|番|动漫|综艺)/i.test(animeType)) {
    score += 15;
  }

  const pref = normalizeDanmuPlatform(opts.preferredPlatform);
  if (pref) {
    const normalizedPlatforms = Array.isArray(anime.platforms)
      ? anime.platforms.map((p) => normalizeDanmuPlatform(p)).filter(Boolean)
      : [];
    if (
      normalizedPlatforms.includes(pref) ||
      normalizeDanmuPlatform(anime.source) === pref ||
      normTitle.includes(pref) ||
      animeType.toLowerCase().includes(pref)
    ) {
      score += 18;
    }
  }

  score -= Math.min(20, Math.abs(normTitle.length - primaryKey.length)) * 0.5;
  return score;
}

export function pickMatchingEpisode(
  episodes: DanmuEpisode[],
  episodeNumber?: number,
  isMovie?: boolean,
  preferredPlatform?: string,
  videoDurationSec?: number
): DanmuEpisode | null {
  const ranked = rankMatchingEpisodes(episodes, parseDanmuEpisodeInfo, {
    episodeNumber,
    isMovie,
    preferredPlatform,
    videoDurationSec,
    limit: 1,
  });
  return ranked[0] ?? null;
}

/**
 * 两阶段弹幕自动匹配：
 * 1) 优先调用 POST /api/v2/match 快速精准匹配（v2.1 能力感知）
 * 2) 未命中时自动回退关键词检索 (/api/v2/search/anime) + 分集列表 (/api/v2/bangumi/:id) + 智能评分选集
 */
export async function autoSearchAndMatchEpisode(
  config: DanmuConfig,
  params: DanmuAutoMatchInput,
  options?: {
    isCancelled?: () => boolean;
  }
): Promise<DanmuAutoMatchResult | null> {
  const isCancelled = options?.isCancelled;
  const isMovie =
    params.itemType === 'Movie' || (!params.seriesName && params.episodeNumber === undefined);
  const resolvedEpisodeNumber =
    typeof params.episodeNumber === 'number' && params.episodeNumber > 0
      ? params.episodeNumber
      : extractEpisodeNumberFromTitle(params.fileName);

  const capabilities = await probeServerCapabilities(config);
  if (isCancelled?.()) return null;

  // Stage 1: 标准/结构化自动匹配接口
  const directCandidates = await autoMatchEpisodeCandidates(
    config,
    {
      ...params,
      episodeNumber: resolvedEpisodeNumber,
    },
    capabilities
  ).catch(() => []);
  if (isCancelled?.()) return null;

  const filteredDirect = filterAndOrderMatchCandidates(directCandidates, {
    localDurationSec: params.videoDurationSec,
    allowSpecial: params.seasonNumber === 0 || isLikelyExtraOrPreviewTitle(params.fileName),
  });
  if (filteredDirect[0]) {
    return {
      ...filteredDirect[0],
      matchedBy: 'match_api',
    };
  }

  // Stage 2: 关键词搜索与候选集数回退匹配（不向搜索关键词附加 @preferredPlatform）
  const baseRawKeyword = params.seriesName?.trim() || params.fileName?.trim() || '';
  const cleanedKeyword = baseRawKeyword ? cleanDanmuSearchKeyword(baseRawKeyword) : '';
  const candidateKeywords = Array.from(new Set([baseRawKeyword, cleanedKeyword].filter(Boolean)));
  if (candidateKeywords.length === 0) return null;

  let animes: DanmuAnimeSearchResult[] = [];
  let searchKeywordUsed = baseRawKeyword;

  for (const kw of candidateKeywords) {
    if (isCancelled?.()) return null;
    try {
      const searchRes = await searchDanmuAnime(config, kw, {
        season: isMovie ? undefined : params.seasonNumber,
        episode: isMovie ? undefined : resolvedEpisodeNumber,
      });
      if (isCancelled?.()) return null;
      if (searchRes?.animes && searchRes.animes.length > 0) {
        animes = searchRes.animes;
        searchKeywordUsed = kw;
        break;
      }
    } catch (err) {
      console.warn('[Danmu Auto Search Failed]', kw, err);
    }
  }

  if (animes.length === 0) return null;

  const rankedCandidates = [...animes].sort((a, b) => {
    const scoreA = scoreAnimeCandidate(a, {
      keyword: searchKeywordUsed,
      cleanedKeyword: cleanedKeyword || searchKeywordUsed,
      originalTitle: params.originalTitle,
      seasonNumber: params.seasonNumber,
      year: params.productionYear,
      seasonYear: params.seasonYear,
      isMovie,
      preferredPlatform: config.preferredPlatform,
    });
    const scoreB = scoreAnimeCandidate(b, {
      keyword: searchKeywordUsed,
      cleanedKeyword: cleanedKeyword || searchKeywordUsed,
      originalTitle: params.originalTitle,
      seasonNumber: params.seasonNumber,
      year: params.productionYear,
      seasonYear: params.seasonYear,
      isMovie,
      preferredPlatform: config.preferredPlatform,
    });
    return scoreB - scoreA;
  });

  for (const candidate of rankedCandidates.slice(0, 3)) {
    if (isCancelled?.()) return null;

    let episodes = candidate.episodes || [];
    if (episodes.length === 0) {
      try {
        const bangumiRes = await getDanmuBangumiEpisodes(config, candidate.animeId);
        if (isCancelled?.()) return null;
        episodes = bangumiRes?.bangumi?.episodes || [];
      } catch (err) {
        console.warn('[Danmu Bangumi Fetch Failed]', candidate.animeId, err);
        continue;
      }
    }

    const matchedEp = pickMatchingEpisode(
      episodes,
      resolvedEpisodeNumber,
      isMovie,
      config.preferredPlatform,
      params.videoDurationSec
    );
    if (matchedEp) {
      return {
        episodeId: matchedEp.episodeId,
        animeTitle: candidate.animeTitle,
        episodeTitle: matchedEp.episodeTitle,
        platform: normalizeDanmuPlatform(matchedEp.platform),
        episodeType: matchedEp.episodeType,
        videoDuration: matchedEp.videoDuration,
        matchedBy: 'keyword_search',
        animeId: candidate.animeId,
        episodes,
      };
    }
  }

  return null;
}

export interface DanmuAutoMatchFetchResult<TServer extends DanmuConfig & { id: string; name: string }> {
  match: DanmuAutoMatchResult;
  comments: RawDanmuComment[];
  videoDuration?: number;
  suggestedOffset?: number;
  sources?: DanmuCommentSourceBreakdown[];
  server: TServer;
  switchedFromPrimary: boolean;
  fallbackReason?: Stage1FallbackReason;
  durationGrade: DurationMatchGrade;
  score: number;
}

/**
 * 统一自动匹配与弹幕拉取编排（Protocol v2.1 能力感知 + 100% 旧版兼容）：
 * - 节点能力协商：优先读取 10 分钟缓存的 GET /api/config capabilities
 * - Stage 1 结构化匹配 + 摘要预筛选：无需拉全量弹幕即可跳过非正片/异构时长/已知空弹幕候选
 * - 防重影拉取：向支持 durationFilter 的节点传递 targetDuration
 * - 两阶段时长校验纠偏 + 多节点有序故障转移
 */
export async function autoMatchAndFetchDanmu<
  TServer extends DanmuConfig & { id: string; name: string; latency?: number; status?: string },
>(
  servers: TServer[],
  activeServer: TServer,
  params: DanmuAutoMatchInput,
  options?: {
    isCancelled?: () => boolean;
    maxServers?: number;
    maxStage2ProbesPerServer?: number;
  }
): Promise<DanmuAutoMatchFetchResult<TServer> | null> {
  const isCancelled = options?.isCancelled;
  const maxServers = options?.maxServers ?? 3;
  const maxStage2ProbesPerServer = options?.maxStage2ProbesPerServer ?? 4;
  const isMovie =
    params.itemType === 'Movie' || (!params.seriesName && params.episodeNumber === undefined);
  const resolvedEpisodeNumber =
    typeof params.episodeNumber === 'number' && params.episodeNumber > 0
      ? params.episodeNumber
      : extractEpisodeNumberFromTitle(params.fileName);
  const allowSpecial =
    params.seasonNumber === 0 || isLikelyExtraOrPreviewTitle(params.fileName);

  const orderedServers = orderDanmuServersForAutoMatch(servers, activeServer).slice(0, maxServers);
  const primaryKey = normalizeDanmuServerKey(activeServer.baseUrl);
  let bestResult: DanmuAutoMatchFetchResult<TServer> | null = null;

  for (const server of orderedServers) {
    if (isCancelled?.()) return null;

    const switchedFromPrimary = normalizeDanmuServerKey(server.baseUrl) !== primaryKey;
    const probedEpisodeIds = new Set<string>();
    let serverHadTransportFailure = false;
    let stage1FallbackReason: Stage1FallbackReason | undefined;

    // 能力协商（10min 缓存命中时 0ms 开销；旧节点自动返回 {} 退化为 fileName 协议）
    const capabilities = await probeServerCapabilities(server);
    if (isCancelled?.()) return null;

    // Stage 1: POST /api/v2/match 拉取前 5 个候选并用 v2.1 摘要预过滤，消除无效全量弹幕探测
    let stage1Matches: DanmuAnimeMatch[] = [];
    try {
      stage1Matches = await autoMatchEpisodeCandidates(
        server,
        {
          ...params,
          episodeNumber: resolvedEpisodeNumber,
          maxMatches: 5,
        },
        capabilities
      );
    } catch (err: any) {
      if (isCancelled?.()) return null;
      if (isRetryableDanmuTransportError(err)) {
        recordServerFailure(server.baseUrl, err?.message || 'Match API failed');
        continue;
      }
      console.warn('[Danmu Stage1 Match Failed]', server.name, err);
    }
    if (isCancelled?.()) return null;

    const preFilteredStage1 = filterAndOrderMatchCandidates(stage1Matches, {
      localDurationSec: params.videoDurationSec,
      allowSpecial,
    });

    for (const cand of preFilteredStage1.slice(0, 2)) {
      const epKey = String(cand.episodeId);
      if (probedEpisodeIds.has(epKey)) continue;
      probedEpisodeIds.add(epKey);

      try {
        const commentRes = await fetchCommentsById(server, cand.episodeId, {
          targetDuration: params.videoDurationSec,
          capabilities,
        });
        if (isCancelled?.()) return null;

        const comments = commentRes.comments || [];
        const effectiveSourceDuration =
          commentRes.videoDuration ||
          (typeof cand.videoDuration === 'number' && cand.videoDuration > 0
            ? cand.videoDuration
            : undefined);
        const fallbackCheck = shouldTriggerStage2Fallback({
          sourceDuration: effectiveSourceDuration,
          videoDuration: params.videoDurationSec,
          commentCount: comments.length,
        });

        const candidateScore = scoreMatchedCandidate({
          sourceDuration: effectiveSourceDuration,
          videoDuration: params.videoDurationSec,
          commentCount: comments.length,
          episodeTitle: cand.episodeTitle,
          itemFileName: params.fileName,
          animeScore: typeof cand.confidence === 'number' ? Math.round(cand.confidence * 120) : 100,
          isStage1: true,
        });

        const candidateResult: DanmuAutoMatchFetchResult<TServer> = {
          match: {
            ...cand,
            matchedBy: 'match_api',
          },
          comments,
          videoDuration: effectiveSourceDuration,
          suggestedOffset: commentRes.suggestedOffset,
          sources: commentRes.sources,
          server,
          switchedFromPrimary,
          fallbackReason: stage1FallbackReason,
          durationGrade: fallbackCheck.evaluation.grade,
          score: candidateScore,
        };

        if (!bestResult || candidateResult.score > bestResult.score) {
          bestResult = candidateResult;
        }

        if (!fallbackCheck.shouldFallback) {
          return candidateResult;
        }

        if (!stage1FallbackReason && fallbackCheck.reason) {
          stage1FallbackReason = fallbackCheck.reason;
        }
      } catch (err: any) {
        if (isCancelled?.()) return null;
        if (isRetryableDanmuTransportError(err)) {
          recordServerFailure(server.baseUrl, err?.message || 'Fetch comments failed');
          serverHadTransportFailure = true;
          break;
        }
        console.warn('[Danmu Stage1 Probe Failed]', server.name, cand.episodeId, err);
      }
    }

    if (serverHadTransportFailure) {
      continue;
    }

    // Stage 2: 关键词多变体搜索 + 分集候选排序与有界探测
    const keywords = buildDanmuSearchKeywords({
      seriesName: params.seriesName,
      fileName: params.fileName,
      seasonNumber: params.seasonNumber,
      isMovie,
    });

    if (keywords.length > 0) {
      const cleanedBaseKeyword = cleanDanmuSearchKeyword(
        params.seriesName?.trim() || params.fileName?.trim() || ''
      );
      const animeMap = new Map<string, { anime: DanmuAnimeSearchResult; animeScore: number }>();
      let nonEmptySearchHits = 0;

      for (const kw of keywords) {
        if (isCancelled?.()) return null;
        try {
          const searchRes = await searchDanmuAnime(server, kw, {
            season: isMovie ? undefined : params.seasonNumber,
            episode: isMovie ? undefined : resolvedEpisodeNumber,
          });
          if (isCancelled?.()) return null;

          const list = searchRes?.animes || [];
          if (list.length > 0) {
            nonEmptySearchHits += 1;
            let hasStrongHit = false;
            for (const anime of list) {
              const key = String(anime.animeId);
              const animeScore = scoreAnimeCandidate(anime, {
                keyword: kw,
                cleanedKeyword: cleanedBaseKeyword || kw,
                originalTitle: params.originalTitle,
                seasonNumber: params.seasonNumber,
                year: params.productionYear,
                seasonYear: params.seasonYear,
                isMovie,
                preferredPlatform: server.preferredPlatform,
              });
              if (animeScore >= 90) hasStrongHit = true;
              const prev = animeMap.get(key);
              if (!prev || animeScore > prev.animeScore) {
                animeMap.set(key, { anime, animeScore });
              }
            }
            if (hasStrongHit || nonEmptySearchHits >= 2) {
              break;
            }
          }
        } catch (err: any) {
          if (isCancelled?.()) return null;
          if (isRetryableDanmuTransportError(err)) {
            recordServerFailure(server.baseUrl, err?.message || `Search failed: ${kw}`);
            serverHadTransportFailure = true;
            break;
          }
          console.warn('[Danmu Stage2 Search Failed]', server.name, kw, err);
        }
      }

      if (serverHadTransportFailure) {
        continue;
      }

      const rankedAnimes = Array.from(animeMap.values())
        .sort((a, b) => b.animeScore - a.animeScore)
        .slice(0, 3);

      let stage2Probes = 0;
      for (const entry of rankedAnimes) {
        if (isCancelled?.()) return null;
        if (stage2Probes >= maxStage2ProbesPerServer || serverHadTransportFailure) break;

        const candidate = entry.anime;
        let episodes = candidate.episodes || [];
        if (episodes.length === 0) {
          try {
            const bangumiRes = await getDanmuBangumiEpisodes(server, candidate.animeId);
            if (isCancelled?.()) return null;
            episodes = bangumiRes?.bangumi?.episodes || [];
          } catch (err: any) {
            if (isCancelled?.()) return null;
            if (isRetryableDanmuTransportError(err)) {
              recordServerFailure(
                server.baseUrl,
                err?.message || `Bangumi failed: ${candidate.animeId}`
              );
              serverHadTransportFailure = true;
              break;
            }
            console.warn('[Danmu Stage2 Bangumi Failed]', server.name, candidate.animeId, err);
            continue;
          }
        }

        const candidateEpisodes = rankMatchingEpisodes(episodes, parseDanmuEpisodeInfo, {
          episodeNumber: resolvedEpisodeNumber,
          isMovie,
          preferredPlatform: server.preferredPlatform,
          itemFileName: params.fileName,
          videoDurationSec: params.videoDurationSec,
          allowSpecial,
          limit: 3,
        });

        for (const ep of candidateEpisodes) {
          if (isCancelled?.()) return null;
          if (stage2Probes >= maxStage2ProbesPerServer || serverHadTransportFailure) break;

          const epKey = String(ep.episodeId);
          if (probedEpisodeIds.has(epKey)) continue;
          probedEpisodeIds.add(epKey);
          stage2Probes += 1;

          try {
            const commentRes = await fetchCommentsById(server, ep.episodeId, {
              targetDuration: params.videoDurationSec,
              capabilities,
            });
            if (isCancelled?.()) return null;

            const comments = commentRes.comments || [];
            const effectiveSourceDuration =
              commentRes.videoDuration ||
              (typeof ep.videoDuration === 'number' && ep.videoDuration > 0
                ? ep.videoDuration
                : undefined);
            const evaluation = evaluateDurationMatch(
              effectiveSourceDuration,
              params.videoDurationSec
            );
            const candidateScore = scoreMatchedCandidate({
              sourceDuration: effectiveSourceDuration,
              videoDuration: params.videoDurationSec,
              commentCount: comments.length,
              episodeTitle: ep.episodeTitle,
              itemFileName: params.fileName,
              animeScore: entry.animeScore,
              isStage1: false,
            });

            const candidateResult: DanmuAutoMatchFetchResult<TServer> = {
              match: {
                episodeId: ep.episodeId,
                animeTitle: candidate.animeTitle,
                episodeTitle: ep.episodeTitle,
                platform: normalizeDanmuPlatform(ep.platform),
                episodeType: ep.episodeType,
                videoDuration: effectiveSourceDuration,
                matchedBy: 'keyword_search',
                animeId: candidate.animeId,
                episodes,
              },
              comments,
              videoDuration: effectiveSourceDuration,
              suggestedOffset: commentRes.suggestedOffset,
              sources: commentRes.sources,
              server,
              switchedFromPrimary,
              fallbackReason: stage1FallbackReason,
              durationGrade: evaluation.grade,
              score: candidateScore,
            };

            if (!bestResult || candidateResult.score > bestResult.score) {
              bestResult = candidateResult;
            }

            if (
              isHighConfidenceMatch({
                sourceDuration: effectiveSourceDuration,
                videoDuration: params.videoDurationSec,
                commentCount: comments.length,
              })
            ) {
              return candidateResult;
            }
          } catch (err: any) {
            if (isCancelled?.()) return null;
            if (isRetryableDanmuTransportError(err)) {
              recordServerFailure(
                server.baseUrl,
                err?.message || `Fetch comments failed: ${ep.episodeId}`
              );
              serverHadTransportFailure = true;
              break;
            }
            console.warn('[Danmu Stage2 Probe Failed]', server.name, ep.episodeId, err);
          }
        }
      }
    }

    if (
      bestResult &&
      isHighConfidenceMatch({
        sourceDuration: bestResult.videoDuration,
        videoDuration: params.videoDurationSec,
        commentCount: bestResult.comments.length,
      })
    ) {
      break;
    }
  }

  return bestResult;
}

/**
 * 2. 按关键词搜索影视/番剧 (GET /api/v2/search/anime?keyword=...&season=...&episode=...)
 */
export async function searchDanmuAnime(
  config: DanmuConfig,
  keyword: string,
  opts?: {
    season?: number;
    episode?: number;
  }
): Promise<{ animes: DanmuAnimeSearchResult[] }> {
  const params = new URLSearchParams({ keyword: keyword.trim() });
  if (typeof opts?.season === 'number' && Number.isFinite(opts.season) && opts.season >= 0) {
    params.set('season', String(Math.round(opts.season)));
  }
  if (typeof opts?.episode === 'number' && Number.isFinite(opts.episode) && opts.episode > 0) {
    params.set('episode', String(Math.round(opts.episode)));
  }
  const url = buildEndpoint(config, `/api/v2/search/anime?${params.toString()}`);
  const { data, latencyMs } = await fetchDanmuJson<{ animes: DanmuAnimeSearchResult[] }>(
    url,
    { method: 'GET' },
    7000
  );
  recordServerSuccess(config.baseUrl, latencyMs);
  return data;
}

/**
 * 3. 获取指定番剧的分集列表 (GET /api/v2/bangumi/:animeId)
 */
export async function getDanmuBangumiEpisodes(
  config: DanmuConfig,
  animeId: string | number
): Promise<{ bangumi: DanmuAnimeSearchResult }> {
  const url = buildEndpoint(config, `/api/v2/bangumi/${encodeURIComponent(String(animeId))}`);
  const { data, latencyMs } = await fetchDanmuJson<{ bangumi: DanmuAnimeSearchResult }>(
    url,
    { method: 'GET' },
    6000
  );
  recordServerSuccess(config.baseUrl, latencyMs);
  return data;
}

/**
 * 4. 根据 commentId 拉取弹幕列表并附带源站视频时长、防重影 targetDuration、多源明细 sources[] 与偏移建议 suggestedOffset
 */
export async function fetchCommentsById(
  config: DanmuConfig,
  commentId: string | number,
  options?: {
    withRelated?: boolean;
    chConvert?: 0 | 1 | 2;
    targetDuration?: number;
    capabilities?: DanmuCapabilities;
  }
): Promise<DanmuCommentResponse> {
  const caps = options?.capabilities ?? getCachedServerCapabilities(config.baseUrl);
  const path = buildCommentQueryPath(
    commentId,
    {
      localDurationSec: options?.targetDuration,
      withRelated: options?.withRelated ?? true,
      chConvert: options?.chConvert ?? 1,
    },
    caps
  );
  const url = buildEndpoint(config, path);
  const { data, latencyMs } = await fetchDanmuJson<DanmuCommentResponse>(
    url,
    { method: 'GET' },
    10000
  );
  recordServerSuccess(config.baseUrl, latencyMs);
  return data;
}

/**
 * 5. 通过第三方视频网页链接直接获取弹幕 (GET /api/v2/comment?url=...&format=json&duration=true&chConvert=1)
 * 支持多链接合并或尾部附带 @-10 / @%11 时间偏移
 */
export async function fetchCommentsByVideoUrl(
  config: DanmuConfig,
  videoPageUrl: string,
  options?: {
    chConvert?: 0 | 1 | 2;
  }
): Promise<DanmuCommentResponse> {
  const chConvert = options?.chConvert ?? 1;
  const url = buildEndpoint(
    config,
    `/api/v2/comment?url=${encodeURIComponent(videoPageUrl.trim())}&format=json&duration=true&chConvert=${chConvert}`
  );
  const { data, latencyMs } = await fetchDanmuJson<DanmuCommentResponse>(
    url,
    { method: 'GET' },
    12000
  );
  recordServerSuccess(config.baseUrl, latencyMs);
  return data;
}

/**
 * 6. 将 danmu_api 的返回体转换为 wade6716/Danmaku 的 Canvas 渲染格式（享元样式池加速）
 */
export function transformToDanmakuItems(
  rawComments: RawDanmuComment[],
  options: {
    fontSize?: number;
    fontWeight?: 'normal' | 'bold';
    strokeWidth?: number;
    fontFamily?: string;
    blockScroll?: boolean;
    blockTop?: boolean;
    blockBottom?: boolean;
    blockColor?: boolean;
    colorMode?: 'vibrant' | 'monochrome' | 'blocked';
    blockedWords?: (string | RegExp)[];
    disabledSources?: string[];
    mergeDuplicates?: boolean;
  } = {}
): FormattedDanmakuItem[] {
  return transformDanmakuCommentsFast(rawComments, options);
}

/**
 * 7. 计算进度条高能弹幕密度分布曲线 (归一化到 0 ~ 1)
 */
export function computeDanmakuHeatmap(
  rawComments: RawDanmuComment[],
  durationSeconds: number,
  bucketCount = 100
): number[] {
  return computeDanmakuHeatmapAndPeaks(rawComments, durationSeconds, bucketCount).heatmap;
}
