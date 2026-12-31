export interface SubtitleColorPreset {
  label: string;
  value: string;
}

export const DEFAULT_SUBTITLE_COLOR = '#FFFFFF';
export const DEFAULT_SAFE_MAX_SUB_POS = 86;

export const SUBTITLE_COLOR_PRESETS: readonly SubtitleColorPreset[] = [
  { label: '纯白', value: '#FFFFFF' },
  { label: '柔白', value: '#E5E7EB' },
  { label: '影院暖黄', value: '#FDE047' },
  { label: '琥珀金', value: '#FDBA74' },
  { label: '冰蓝', value: '#93C5FD' },
];

/**
 * 校验并规范化 #RGB / #RRGGBB 十六进制颜色为大写 #RRGGBB 格式。
 */
export function normalizeHexColor(
  raw: unknown,
  fallback: string = DEFAULT_SUBTITLE_COLOR
): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  const shortMatch = trimmed.match(/^#([0-9a-fA-F]{3})$/);
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].toUpperCase().split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const fullMatch = trimmed.match(/^#([0-9a-fA-F]{6})$/);
  if (fullMatch) {
    return `#${fullMatch[1].toUpperCase()}`;
  }
  return fallback;
}

/**
 * 钳制字幕文字不透明度至 [30, 100]。
 */
export function clampSubtitleOpacity(raw: unknown, fallback = 100): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(30, Math.min(100, Math.round(num)));
}

/**
 * 钳制字幕背景底框不透明度至 [0, 85]。
 */
export function clampSubtitleBackOpacity(raw: unknown, fallback = 0): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(85, Math.round(num)));
}

/**
 * 钳制字幕描边粗细至 [0, 5]（保留一位小数）。
 */
export function clampSubtitleBorderSize(raw: unknown, fallback = 2.5): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(0, Math.min(5, num));
  return Math.round(clamped * 10) / 10;
}

/**
 * 将 #RRGGBB 与 0..100 不透明度合成为 libmpv 所需的 #AARRGGBB 十六进制字符串。
 */
export function formatMpvArgbColor(hexRgb: string, opacityPercent: number): string {
  const rgb = normalizeHexColor(hexRgb, DEFAULT_SUBTITLE_COLOR).slice(1);
  const pct = Number.isFinite(opacityPercent)
    ? Math.max(0, Math.min(100, opacityPercent))
    : 100;
  const alphaByte = Math.round((pct / 100) * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
  return `#${alphaByte}${rgb}`;
}

/**
 * 根据底部控制栏实际占用像素高度与视口高度，计算避免遮挡的最大安全 sub-pos 百分比。
 */
export function computeSafeMaxSubPos(
  occupiedBottomPx: number,
  viewportHeight: number,
  gapPx = 14
): number {
  if (
    !Number.isFinite(occupiedBottomPx) ||
    !Number.isFinite(viewportHeight) ||
    viewportHeight <= 0 ||
    occupiedBottomPx <= 0
  ) {
    return DEFAULT_SAFE_MAX_SUB_POS;
  }
  const safeGap = Number.isFinite(gapPx) ? Math.max(0, gapPx) : 14;
  const safe = Math.floor(100 - ((occupiedBottomPx + safeGap) / viewportHeight) * 100);
  return Math.max(60, Math.min(92, safe));
}

export type MpvAssOverrideMode = 'strip' | 'scale';

/**
 * 将「覆盖 ASS 样式」偏好映射为 libmpv `sub-ass-override` / `secondary-sub-ass-override` 取值：
 * - 开启时使用 `'strip'`，彻底剥离 ASS 内联透明/色值标签与 SRT 内联 HTML 标签，确保自定义外观生效；
 * - 关闭时使用 mpv 原生默认 `'scale'`，保留 ASS 特效排版同时允许字体缩放生效。
 */
export function resolveMpvAssOverrideMode(overrideAssStyle?: boolean): MpvAssOverrideMode {
  return overrideAssStyle ? 'strip' : 'scale';
}

export type SubtitleTrackKind = 'ass' | 'bitmap' | 'text' | 'unknown';

const BITMAP_SUBTITLE_CODECS = new Set([
  'pgs',
  'pgssub',
  'hdmv_pgs_subtitle',
  'sup',
  'dvdsub',
  'dvd_subtitle',
  'vobsub',
  'dvbsub',
  'dvb_subtitle',
  'xsub',
]);

const TEXT_SUBTITLE_CODECS = new Set([
  'srt',
  'subrip',
  'webvtt',
  'vtt',
  'mov_text',
  'tx3g',
  'ttml',
  'dfxp',
  'smi',
  'sami',
  'microdvd',
  'subviewer',
  'utf8',
  'plain',
  'text',
]);

/**
 * 根据字幕编码名识别字幕类型（ASS 特效 / 图形字幕 / 文本字幕 / 未知）。
 */
export function classifySubtitleTrackKind(codec?: string | null): SubtitleTrackKind {
  const norm = (codec || '').trim().toLowerCase();
  if (!norm) return 'unknown';
  if (norm === 'ass' || norm === 'ssa') return 'ass';
  if (BITMAP_SUBTITLE_CODECS.has(norm)) return 'bitmap';
  if (TEXT_SUBTITLE_CODECS.has(norm)) return 'text';
  return 'unknown';
}

export interface EffectiveSubPosParams {
  baseSubPos: number;
  avoidOsd: boolean;
  osdVisible: boolean;
  safeMaxSubPos: number;
  previewingBasePos?: boolean;
}

/**
 * 计算最终下发给 libmpv 的 sub-pos：避让生效时取基准位置与安全上限的较小值，不把已调高的字幕往下压。
 */
export function computeEffectiveSubPos(params: EffectiveSubPosParams): number {
  const baseRaw = Number.isFinite(params.baseSubPos) ? params.baseSubPos : 100;
  const base = Math.max(50, Math.min(100, Math.round(baseRaw)));
  if (!params.avoidOsd || !params.osdVisible || params.previewingBasePos) {
    return base;
  }
  const safeRaw = Number.isFinite(params.safeMaxSubPos)
    ? params.safeMaxSubPos
    : DEFAULT_SAFE_MAX_SUB_POS;
  const safe = Math.max(60, Math.min(92, Math.round(safeRaw)));
  return Math.min(base, safe);
}
