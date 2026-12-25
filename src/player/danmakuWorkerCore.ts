import type { FormattedDanmakuItem, RawDanmuComment } from '../api/danmuClient';
import {
  normalizeDanmuPlatform,
  parseDanmuCommentAttr,
} from '../api/danmuMatchPolicy.ts';

export interface DanmakuTransformOptions {
  fontSize?: number;
  fontWeight?: 'normal' | 'bold';
  strokeWidth?: number;
  fontFamily?: string;
  blockScroll?: boolean;
  blockTop?: boolean;
  blockBottom?: boolean;
  blockColor?: boolean;
  colorMode?: 'vibrant' | 'monochrome' | 'blocked';
  blockedWords?: Array<string | RegExp>;
  disabledSources?: string[];
  mergeDuplicates?: boolean;
}

export interface DanmakuPeakPhrase {
  text: string;
  count: number;
  isPeak: boolean;
}

export interface DanmakuAlignmentSuggestion {
  recommendedOffsetSec: number;
  diffSec: number;
  reason: string;
  confidence: 'high' | 'medium' | 'low';
  likelyTailOnly: boolean;
}

/**
 * 将字符串屏蔽词列表（支持 /regex/ 语法）编译为字符串或 RegExp 数组
 */
export function compileBlockedWords(words?: Array<string | RegExp>): Array<string | RegExp> {
  if (!words || words.length === 0) return [];
  const out: Array<string | RegExp> = [];
  for (const w of words) {
    if (w instanceof RegExp) {
      out.push(w);
      continue;
    }
    const trimmed = typeof w === 'string' ? w.trim() : '';
    if (!trimmed) continue;
    if (trimmed.startsWith('/') && trimmed.endsWith('/') && trimmed.length > 2) {
      try {
        out.push(new RegExp(trimmed.slice(1, -1), 'i'));
        continue;
      } catch {
        // invalid regex falls back to plain string
      }
    }
    out.push(trimmed);
  }
  return out;
}

/**
 * 高性能弹幕转换器（带 Style 享元池共享引用，大幅降低万级弹幕内存占用与 GC 暂停）
 */
export function transformDanmakuCommentsFast(
  rawComments: RawDanmuComment[],
  options: DanmakuTransformOptions = {}
): FormattedDanmakuItem[] {
  const {
    fontSize = 24,
    fontWeight = 'bold',
    strokeWidth = 2.5,
    fontFamily = '"PingFang SC", "Microsoft YaHei", sans-serif',
    blockScroll = false,
    blockTop = false,
    blockBottom = false,
    blockColor = false,
    colorMode,
    blockedWords = [],
    disabledSources = [],
    mergeDuplicates = true,
  } = options;

  if (!rawComments || rawComments.length === 0) return [];

  // 预构建禁用来源集合（规范平台名）
  let disabledSourceSet: Set<string> | null = null;
  if (disabledSources.length > 0) {
    disabledSourceSet = new Set<string>();
    for (const s of disabledSources) {
      const norm = normalizeDanmuPlatform(s);
      if (norm) disabledSourceSet.add(norm);
    }
    if (disabledSourceSet.size === 0) disabledSourceSet = null;
  }

  // 预拆分字符串屏蔽词与正则屏蔽词
  const blockedStrings: string[] = [];
  const blockedRegexes: RegExp[] = [];
  for (const rule of blockedWords) {
    if (typeof rule === 'string') {
      if (rule.length > 0) blockedStrings.push(rule);
    } else if (rule instanceof RegExp) {
      blockedRegexes.push(rule);
    }
  }
  const hasBlockedRules = blockedStrings.length > 0 || blockedRegexes.length > 0;

  interface ParsedCandidate {
    text: string;
    normText: string;
    time: number;
    mode: FormattedDanmakuItem['mode'];
    hexColor: string;
  }

  const candidates: ParsedCandidate[] = [];
  const effectiveColorMode = colorMode ?? (blockColor ? 'blocked' : 'vibrant');

  for (let i = 0; i < rawComments.length; i++) {
    const item = rawComments[i];
    const msg = item.m;
    const p = item.p;
    if (!msg || !p) continue;

    if (hasBlockedRules) {
      let blocked = false;
      for (let j = 0; j < blockedStrings.length; j++) {
        if (msg.includes(blockedStrings[j])) {
          blocked = true;
          break;
        }
      }
      if (!blocked && blockedRegexes.length > 0) {
        for (let j = 0; j < blockedRegexes.length; j++) {
          if (blockedRegexes[j].test(msg)) {
            blocked = true;
            break;
          }
        }
      }
      if (blocked) continue;
    }

    const { time, rawType, decimalColor, sourceTag } = parseDanmuCommentAttr(p);
    if (disabledSourceSet && sourceTag && disabledSourceSet.has(sourceTag)) {
      continue;
    }

    const mode: FormattedDanmakuItem['mode'] =
      rawType === 4 ? 'bottom' : rawType === 5 ? 'top' : 'rtl';

    if (mode === 'rtl' && blockScroll) continue;
    if (mode === 'top' && blockTop) continue;
    if (mode === 'bottom' && blockBottom) continue;

    if (effectiveColorMode === 'blocked' && decimalColor !== 16777215) {
      continue;
    }

    const hexColor =
      effectiveColorMode === 'monochrome'
        ? '#FFFFFF'
        : decimalColor === 16777215
        ? '#ffffff'
        : `#${decimalColor.toString(16).padStart(6, '0')}`;

    candidates.push({
      text: msg,
      normText: msg.trim().toLowerCase(),
      time,
      mode,
      hexColor,
    });
  }

  candidates.sort((a, b) => a.time - b.time);

  const fontPrefix = fontWeight === 'bold' ? 'bold ' : '';
  const fontCss = `${fontPrefix}${fontSize}px ${fontFamily}`;

  // Style 享元池：相同颜色与描边宽度共享同一个只读 style 对象
  const stylePool = new Map<string, FormattedDanmakuItem['style']>();
  const getSharedStyle = (hexColor: string, lw: number): FormattedDanmakuItem['style'] => {
    const key = `${hexColor}|${lw}`;
    let existing = stylePool.get(key);
    if (!existing) {
      existing = {
        font: fontCss,
        fillStyle: hexColor,
        strokeStyle: 'rgba(0, 0, 0, 0.9)',
        lineWidth: lw,
        textBaseline: 'bottom',
      };
      stylePool.set(key, existing);
    }
    return existing;
  };

  const result: FormattedDanmakuItem[] = [];

  if (!mergeDuplicates) {
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      result.push({
        text: c.text,
        time: c.time,
        mode: c.mode,
        style: getSharedStyle(c.hexColor, strokeWidth),
      });
    }
    return result;
  }

  // 3 秒滑动窗口重复弹幕智能合并防刷屏（合并高亮时切到高描边共享 style，不原地修改共享对象）
  const boostedLineWidth = Math.max(strokeWidth, 3);
  const windowMap = new Map<
    string,
    { resultIdx: number; firstTime: number; baseText: string; count: number; hexColor: string }
  >();

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const existing = windowMap.get(c.normText);
    if (existing && c.time - existing.firstTime <= 3) {
      existing.count += 1;
      if (existing.count >= 3) {
        const target = result[existing.resultIdx];
        target.text = `${existing.baseText} ×${existing.count}`;
        target.style = getSharedStyle(existing.hexColor, boostedLineWidth);
      }
      continue;
    }

    const resultIdx = result.length;
    result.push({
      text: c.text,
      time: c.time,
      mode: c.mode,
      style: getSharedStyle(c.hexColor, strokeWidth),
    });
    windowMap.set(c.normText, {
      resultIdx,
      firstTime: c.time,
      baseText: c.text,
      count: 1,
      hexColor: c.hexColor,
    });
  }

  return result;
}

function normalizePhraseForPeak(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^[！!？?。.,，~～·\s]+|[！!？?。.,，~～·\s]+$/g, '')
    .toLowerCase();
}

function truncatePeakText(raw: string, maxChars = 18): string {
  const clean = raw.trim().replace(/\s+/g, ' ');
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}

/**
 * 一次遍历计算：
 * 1. 归一化 0~1 高能弹幕密度曲线（3 点移动平均平滑）
 * 2. 每个分桶的 Top 1 高频弹幕热词（供进度条悬停显示「🔥 高能 · "弹幕热词" ×N」）
 * 支持传入与渲染一致的屏蔽词与禁用来筛选条件，杜绝已屏蔽剧透词/已关来源平台渗入热词气泡。
 */
export function computeDanmakuHeatmapAndPeaks(
  rawComments: RawDanmuComment[],
  durationSeconds: number,
  bucketCount = 100,
  filterOptions?: Pick<
    DanmakuTransformOptions,
    'blockedWords' | 'disabledSources' | 'blockScroll' | 'blockTop' | 'blockBottom' | 'blockColor' | 'colorMode'
  >
): { heatmap: number[]; peakPhrases: Array<DanmakuPeakPhrase | null> } {
  if (!durationSeconds || durationSeconds <= 0 || rawComments.length === 0 || bucketCount <= 0) {
    return { heatmap: [], peakPhrases: [] };
  }

  let disabledSourceSet: Set<string> | null = null;
  if (filterOptions?.disabledSources && filterOptions.disabledSources.length > 0) {
    disabledSourceSet = new Set<string>();
    for (const s of filterOptions.disabledSources) {
      const norm = normalizeDanmuPlatform(s);
      if (norm) disabledSourceSet.add(norm);
    }
    if (disabledSourceSet.size === 0) disabledSourceSet = null;
  }

  const blockedStrings: string[] = [];
  const blockedRegexes: RegExp[] = [];
  if (filterOptions?.blockedWords && filterOptions.blockedWords.length > 0) {
    for (const rule of filterOptions.blockedWords) {
      if (typeof rule === 'string') {
        if (rule.length > 0) blockedStrings.push(rule);
      } else if (rule instanceof RegExp) {
        blockedRegexes.push(rule);
      }
    }
  }
  const hasBlockedRules = blockedStrings.length > 0 || blockedRegexes.length > 0;
  const effectiveColorMode =
    filterOptions?.colorMode ?? (filterOptions?.blockColor ? 'blocked' : 'vibrant');
  const needsAttrParse = Boolean(
    disabledSourceSet ||
      filterOptions?.blockScroll ||
      filterOptions?.blockTop ||
      filterOptions?.blockBottom ||
      effectiveColorMode === 'blocked'
  );

  const buckets = new Array<number>(bucketCount).fill(0);
  const bucketPhraseCounts: Array<Map<string, { display: string; count: number }>> = Array.from(
    { length: bucketCount },
    () => new Map()
  );

  for (let i = 0; i < rawComments.length; i++) {
    const item = rawComments[i];
    if (!item.p) continue;
    const msg = item.m || '';

    if (hasBlockedRules && msg) {
      let blocked = false;
      for (let j = 0; j < blockedStrings.length; j++) {
        if (msg.includes(blockedStrings[j])) {
          blocked = true;
          break;
        }
      }
      if (!blocked && blockedRegexes.length > 0) {
        for (let j = 0; j < blockedRegexes.length; j++) {
          if (blockedRegexes[j].test(msg)) {
            blocked = true;
            break;
          }
        }
      }
      if (blocked) continue;
    }

    let t: number;
    if (needsAttrParse) {
      const { time, rawType, decimalColor, sourceTag } = parseDanmuCommentAttr(item.p);
      if (disabledSourceSet && sourceTag && disabledSourceSet.has(sourceTag)) {
        continue;
      }
      const mode: FormattedDanmakuItem['mode'] =
        rawType === 4 ? 'bottom' : rawType === 5 ? 'top' : 'rtl';
      if (mode === 'rtl' && filterOptions?.blockScroll) continue;
      if (mode === 'top' && filterOptions?.blockTop) continue;
      if (mode === 'bottom' && filterOptions?.blockBottom) continue;
      if (effectiveColorMode === 'blocked' && decimalColor !== 16777215) continue;
      t = time;
    } else {
      const c1 = item.p.indexOf(',');
      t = parseFloat(c1 < 0 ? item.p : item.p.slice(0, c1));
    }

    if (!Number.isFinite(t) || t < 0) continue;
    const idx = Math.min(
      bucketCount - 1,
      Math.max(0, Math.floor((t / durationSeconds) * bucketCount))
    );
    buckets[idx] += 1;

    if (msg) {
      const norm = normalizePhraseForPeak(msg);
      if (norm.length >= 2 && norm.length <= 36) {
        const map = bucketPhraseCounts[idx];
        const prev = map.get(norm);
        if (prev) {
          prev.count += 1;
        } else if (map.size < 120) {
          map.set(norm, { display: msg.trim(), count: 1 });
        }
      }
    }
  }

  const smoothed = new Array<number>(bucketCount).fill(0);
  let maxVal = 0;
  for (let i = 0; i < bucketCount; i++) {
    const prev = i > 0 ? buckets[i - 1] : buckets[i];
    const curr = buckets[i];
    const next = i < bucketCount - 1 ? buckets[i + 1] : buckets[i];
    const val = (prev + curr * 2 + next) / 4;
    smoothed[i] = val;
    if (val > maxVal) maxVal = val;
  }

  if (maxVal <= 0) {
    return { heatmap: [], peakPhrases: [] };
  }

  const heatmap = smoothed.map((v) => v / maxVal);
  const peakPhrases: Array<DanmakuPeakPhrase | null> = new Array(bucketCount).fill(null);

  for (let i = 0; i < bucketCount; i++) {
    const map = bucketPhraseCounts[i];
    if (map.size === 0) continue;
    let bestDisplay = '';
    let bestCount = 0;
    for (const entry of map.values()) {
      if (entry.count > bestCount) {
        bestCount = entry.count;
        bestDisplay = entry.display;
      }
    }
    const heat = heatmap[i];
    const leftHeat = i > 0 ? heatmap[i - 1] : 0;
    const rightHeat = i < bucketCount - 1 ? heatmap[i + 1] : 0;
    const isLocalPeak = heat >= 0.48 && heat >= leftHeat && heat >= rightHeat;
    const isHighHeat = heat >= 0.62;

    if (bestCount >= 2 && (isLocalPeak || isHighHeat || bestCount >= 3)) {
      peakPhrases[i] = {
        text: truncatePeakText(bestDisplay),
        count: bestCount,
        isPeak: isLocalPeak || isHighHeat,
      };
    }
  }

  return { heatmap, peakPhrases };
}

const OP_KEYWORD_RE = /(?:跳过片头|片头|op来|op起|神op|空降|正片开始)/i;

/**
 * 弹幕时长偏差一键智能对齐推荐：
 * 结合源站视频时长、当前影片时长、以及可选 Emby 片头起始点与弹幕 OP 关键词分布，
 * 判断是否属于片头贴片广告差异，给出推荐偏移秒数（0.5s 精度）。
 */
export function suggestDanmakuOffsetAlignment(params: {
  rawComments: RawDanmuComment[];
  sourceDuration?: number;
  embyDuration?: number;
  introStartSec?: number | null;
  serverSuggestedOffset?: number;
}): DanmakuAlignmentSuggestion | null {
  const { rawComments, sourceDuration, embyDuration, introStartSec, serverSuggestedOffset } = params;

  // 若服务端 v2.1 通过波峰互相关检测到显著偏移，直接提供高置信度对齐建议
  if (
    typeof serverSuggestedOffset === 'number' &&
    Number.isFinite(serverSuggestedOffset) &&
    Math.abs(serverSuggestedOffset) >= 1 &&
    Math.abs(serverSuggestedOffset) <= 180
  ) {
    const quantized = Math.round(serverSuggestedOffset * 2) / 2;
    const sign = quantized > 0 ? '+' : '';
    return {
      recommendedOffsetSec: quantized,
      diffSec: Math.round(quantized),
      reason: `弹幕服务检测到波峰时间轴偏移建议 ${sign}${quantized}s`,
      confidence: 'high',
      likelyTailOnly: false,
    };
  }

  if (
    !sourceDuration ||
    !embyDuration ||
    !Number.isFinite(sourceDuration) ||
    !Number.isFinite(embyDuration) ||
    sourceDuration <= 0 ||
    embyDuration <= 0
  ) {
    return null;
  }

  // MpvDanmakuBridge 约定：bridge.currentTime = videoTime + offset
  // 当源站比当前影片多 15s（常见前贴片广告）时，本地 t=0 对应源站 t=15，故 offset = +15s（弹幕提前出现）
  const rawDiff = sourceDuration - embyDuration;
  const absDiff = Math.abs(rawDiff);
  if (absDiff <= 15) return null;

  // 量化至 0.5 秒步长
  const durationOffset = Math.round(rawDiff * 2) / 2;

  // 检测前 240 秒内弹幕中出现 OP / 片头关键词的中位时间，用来验证差异在片头还是片尾
  const opTimes: number[] = [];
  for (let i = 0; i < rawComments.length; i++) {
    const item = rawComments[i];
    if (!item.m || !item.p) continue;
    const c1 = item.p.indexOf(',');
    const t = parseFloat(c1 < 0 ? item.p : item.p.slice(0, c1));
    if (!Number.isFinite(t) || t < 0 || t > 240) continue;
    if (OP_KEYWORD_RE.test(item.m)) {
      opTimes.push(t);
    }
  }

  if (typeof introStartSec === 'number' && Number.isFinite(introStartSec) && opTimes.length >= 3) {
    opTimes.sort((a, b) => a - b);
    const medianOp = opTimes[Math.floor(opTimes.length / 2)];
    const opDelta = medianOp - introStartSec;
    // 若弹幕 OP 出现时间与 Emby 片头标记基本一致（±6s 内），说明时长差大概率来自片尾花絮/鸣谢
    if (Math.abs(opDelta) <= 6) {
      return {
        recommendedOffsetSec: 0,
        diffSec: Math.round(rawDiff),
        reason: `片头弹幕已基本对齐（时长差 ${Math.round(absDiff)}s 大概率位于片尾彩蛋/鸣谢）`,
        confidence: 'high',
        likelyTailOnly: true,
      };
    }
    // 否则直接用真实片头锚点差值作为高精度对齐偏移
    const anchorOffset = Math.round(opDelta * 2) / 2;
    if (Math.abs(anchorOffset) >= 3 && Math.abs(anchorOffset) <= 180) {
      const sign = anchorOffset > 0 ? '+' : '';
      return {
        recommendedOffsetSec: anchorOffset,
        diffSec: Math.round(rawDiff),
        reason: `结合片头章节与弹幕关键词，建议校准 ${sign}${anchorOffset}s`,
        confidence: 'high',
        likelyTailOnly: false,
      };
    }
  }

  // 常规时长差兜底（常见前贴片广告 15s ~ 180s）
  if (absDiff <= 180) {
    const sign = durationOffset > 0 ? '+' : '';
    const desc =
      durationOffset > 0
        ? `源站比当前影片多 ${Math.round(absDiff)}s（常见于片头贴片广告），建议对齐 +${durationOffset}s`
        : `当前影片比源站多 ${Math.round(absDiff)}s，建议对齐 ${sign}${durationOffset}s`;
    return {
      recommendedOffsetSec: durationOffset,
      diffSec: Math.round(rawDiff),
      reason: desc,
      confidence: absDiff <= 90 ? 'medium' : 'low',
      likelyTailOnly: false,
    };
  }

  return null;
}
