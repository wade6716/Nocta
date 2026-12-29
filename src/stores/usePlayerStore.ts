import {
  PLAYER_DICTIONARY_CAPS,
  pruneRecordByTimestamp,
  pruneRecordMaxEntries,
  readStorageRaw,
  writeStorageRaw,
} from '../utils/storageAdapter';
import { create } from 'zustand';
import { EmbyItem, EmbyMediaSource, MappedTrack } from '../api/embyClient';
import { mergeMediaSources } from '../player/playbackSessionService';
import {
  getSkipStorageKey,
  hasActiveSkipSegments,
  mergeSkipSegmentEntries,
  sanitizeSkipSegmentsRecord,
} from '../player/skipSegmentsUtils';
import { HwdecMode, ToneMappingMode, VideoAspectPreset } from '../player/types';
import {
  clampSubtitleBackOpacity,
  clampSubtitleBorderSize,
  clampSubtitleOpacity,
  DEFAULT_SUBTITLE_COLOR,
  normalizeHexColor,
} from '../player/subtitleStyleUtils';
import {
  languagesMatch,
  reconcileAudioTracks,
  reconcileSubtitleTracks,
} from '../player/subtitleTrackUtils';
import {
  clearConfigMapEntry,
  getMapEntryTimestampsSnapshot,
  isApplyingSyncedConfig,
  isOsdOverlayWindow,
  notifyLocalConfigMutated,
  touchConfigMapEntry,
  touchConfigSection,
} from '../services/configSyncMeta';
import { usePlaybackTimeStore } from './usePlaybackTimeStore';

export type DanmakuColorMode = 'vibrant' | 'monochrome' | 'blocked';

export interface DanmakuSettings {
  visible: boolean;
  opacity: number;
  area: number;
  maxLines: number; // 0 为不限行数，3, 5, 8 等为限制行数
  speed: number;
  fontSize: number;
  fontWeight: 'normal' | 'bold';
  strokeWidth: number;
  bottomMargin: number; // 底部避让字幕距离，默认 48
  colorMode: DanmakuColorMode; // 'vibrant' 彩色原色 | 'monochrome' 统一纯白 | 'blocked' 屏蔽彩色
  blockScroll: boolean;
  blockTop: boolean;
  blockBottom: boolean;
  blockColor: boolean; // 兼容旧字段
  blockedWords: string[];
  mergeDuplicates: boolean; // 3 秒滑动窗口重复弹幕合并防刷屏
  showHeatmap: boolean; // 进度条高能弹幕密度曲线
}

export interface DanmakuBinding {
  itemId: string;
  seriesId?: string;
  animeTitle: string;
  episodeId: number | string;
  episodeTitle: string;
  sourcePlatform?: string;
  commentCount: number;
  sourceDuration?: number;
  danmuServerId?: string;
  danmuServerBaseUrl?: string;
  boundAt: number;
}

export interface SeriesDanmakuBinding {
  seriesId: string;
  animeId: string | number;
  animeTitle: string;
  episodes: Array<{
    episodeId: number | string;
    episodeTitle: string;
    episodeNumber?: string | number;
  }>;
  danmuServerId?: string;
  danmuServerBaseUrl?: string;
  boundAt: number;
}

export interface VideoLayoutConfig {
  bottomAlign: boolean; // 是否开启贴底模式
  verticalOffset: number; // 垂直位置百分比: 50(居中) ~ 100(完全贴底)，默认 100
}

export interface ColorAdjustConfig {
  brightness: number; // -50 ~ 50
  contrast: number; // -50 ~ 50
  saturation: number; // -50 ~ 50
  gamma: number; // -50 ~ 50
}

export type PreloadTriggerMode = 'smart' | 'buffer_ready' | 'remaining_time' | 'progress';

export interface PlayerPreferences {
  hwdecMode: HwdecMode;
  toneMapping: ToneMappingMode;
  deband: boolean;
  videoAspect: VideoAspectPreset;
  colorAdjust: ColorAdjustConfig;
  audioDelay: number; // 秒 (-5 ~ +5)
  nightMode: boolean; // 夜间动态人声均衡
  subDelay: number; // 秒
  subScale: number; // 0.6 ~ 1.8
  subPos: number; // 50 ~ 100
  subOpacity: number; // 30 ~ 100
  subColor: string; // #RRGGBB
  subBorderSize: number; // 0 ~ 5
  subBackOpacity: number; // 0 ~ 85
  subBold: boolean;
  subOverrideAssStyle: boolean;
  subAvoidOsd: boolean;
  autoPlayNext: boolean; // 自动连播下一集
  pauseOnHeadphoneDisconnect: boolean; // 耳机摘下或断开连接时自动暂停
  defaultBottomAlign: boolean; // 宽银幕画面沉浸贴底全局默认开关
  longPressSpeed: 2.0 | 2.5 | 3.0; // 长按右方向键倍速
  seekStepSeconds: number; // 播放器快进/快退按钮步长（秒），默认 10，范围 1 ~ 300
  skipIntroSeconds: number; // 快捷跳过片头秒数
  showRemainingTime: boolean; // 是否显示剩余时间
  preferredAudioLang?: string;
  preferredSubLang?: string;
  bufferDurationSeconds: number; // 当前播放内存缓冲时长（秒），默认 300 (5 分钟)，60 ~ 1800
  preloadNextEnabled: boolean; // 是否开启下一集纯内存预加载，默认 true
  preloadNextDurationSeconds: number; // 下一集预加载时长（秒），默认 300 (5 分钟)，60 ~ 1800
  cacheMemoryCapMB: number; // 单缓存内存安全上限 (MB)，默认 1024，256 ~ 4096
  preloadTriggerMode: PreloadTriggerMode; // 预加载触发时机模式，默认 'smart'
  preloadTriggerBufferSeconds: number; // 当前集缓冲达标触发秒数，默认 30 (10 ~ 300)
  preloadTriggerRemainingSeconds: number; // 距本集结束剩余秒数触发阈值，默认 180 (30 ~ 900)
  preloadTriggerProgressPercent: number; // 播放进度百分比触发阈值，默认 60 (10 ~ 95)
}

export type SkipOutroAction = 'ask' | 'auto';

export interface SkipSegments {
  itemId: string;
  introEnd?: number;
  outroStart?: number;
  /** 距离片尾的秒数，用于跨集不同片长自适应片尾提示点 */
  outroOffsetFromEnd?: number;
  /** 片头字段最后修改/清除时间戳（ms），用于多端字段级 LWW 合并防止丢字段 */
  introUpdatedAt?: number;
  /** 片尾字段最后修改/清除时间戳（ms），用于多端字段级 LWW 合并防止丢字段 */
  outroUpdatedAt?: number;
  /** 跨服务器 / 媒体库重建兜底规范匹配键 */
  canonicalKey?: string;
  /** 规范化剧集名（辅助跨服匹配） */
  seriesName?: string;
  /** 剧集首播/制作年份（仅来自 item.Type === 'Series'，严禁取分集年份；防止同名翻拍剧集误匹配） */
  seriesYear?: number;
  updatedAt: number;
}

export interface SkipSettings {
  skipIntroEnabled: boolean;
  skipOutroEnabled: boolean;
  skipOutroAction: SkipOutroAction;
}

export interface PlayerOverlayStorePatch {
  danmakuSettings?: DanmakuSettings;
  playerPreferences?: PlayerPreferences;
  videoLayouts?: Record<string, VideoLayoutConfig>;
  itemOffsets?: Record<string, number>;
  seriesOffsets?: Record<string, number>;
  danmakuBindings?: Record<string, DanmakuBinding>;
  seriesDanmakuBindings?: Record<string, SeriesDanmakuBinding>;
  skipSegments?: Record<string, SkipSegments>;
  skipSettings?: SkipSettings;
  engineType?: 'mpv' | 'html5';
}

export const DEFAULT_SKIP_SETTINGS: SkipSettings = {
  skipIntroEnabled: true,
  skipOutroEnabled: true,
  skipOutroAction: 'auto',
};

export function getSkipKey(item: { Id: string; SeriesId?: string | number; Type?: string }): string {
  return getSkipStorageKey(item);
}

/**
 * 构造按季隔离的同剧弹幕延续绑定键：`${seriesId}::S${seasonNumber ?? 1}`，
 * 避免第一季绑定误套用到第二季及以上。
 */
export function getSeriesDanmakuBindingKey(
  seriesId: string,
  seasonNumber?: number | null
): string {
  const season =
    typeof seasonNumber === 'number' && Number.isFinite(seasonNumber) && seasonNumber >= 0
      ? Math.floor(seasonNumber)
      : 1;
  return `${seriesId}::S${season}`;
}

/**
 * 读取指定剧集/季的同剧弹幕延续绑定；仅当 `seasonNumber <= 1`（或未指定季号）时兼容回退历史裸 `seriesId` 键。
 */
export function resolveSeriesDanmakuBinding(
  bindings: Record<string, SeriesDanmakuBinding>,
  seriesId?: string | null,
  seasonNumber?: number | null
): { key: string; binding: SeriesDanmakuBinding } | undefined {
  if (!seriesId) return undefined;
  const scopedKey = getSeriesDanmakuBindingKey(seriesId, seasonNumber);
  if (bindings[scopedKey]) {
    return { key: scopedKey, binding: bindings[scopedKey] };
  }
  const effectiveSeason =
    typeof seasonNumber === 'number' && Number.isFinite(seasonNumber)
      ? Math.floor(seasonNumber)
      : 1;
  if (effectiveSeason <= 1 && bindings[seriesId]) {
    return { key: seriesId, binding: bindings[seriesId] };
  }
  return undefined;
}

interface PlayerState {
  // 播放项信息
  item: EmbyItem | null;
  mediaSource: EmbyMediaSource | null;
  availableMediaSources: EmbyMediaSource[];
  playSessionId: string | null;
  streamUrl: string | null;

  // 播放状态
  currentTime: number;
  initialTime: number;
  duration: number;
  paused: boolean;
  buffering: boolean;
  playbackRate: number;
  volume: number;

  // 轨道状态
  audioTracks: MappedTrack[];
  subtitleTracks: MappedTrack[];
  selectedAudioId: string | null;
  selectedSubtitleId: string | null;
  selectedSecondarySubtitleId: string | null;

  // 弹幕设置与偏好
  danmakuSettings: DanmakuSettings;
  itemOffsets: Record<string, number>; // itemId -> offsetSeconds
  seriesOffsets: Record<string, number>; // seriesId -> offsetSeconds
  danmakuBindings: Record<string, DanmakuBinding>; // itemId -> DanmakuBinding
  seriesDanmakuBindings: Record<string, SeriesDanmakuBinding>; // seriesId -> SeriesDanmakuBinding
  videoLayouts: Record<string, VideoLayoutConfig>; // seriesId/itemId -> VideoLayoutConfig
  playerPreferences: PlayerPreferences;
  skipSegments: Record<string, SkipSegments>; // series_key/item_key -> SkipSegments
  skipSettings: SkipSettings;
  engineType: 'mpv' | 'html5';

  // Actions
  setPlaybackContext: (payload: {
    item: EmbyItem;
    mediaSource: EmbyMediaSource;
    availableMediaSources?: EmbyMediaSource[];
    playSessionId: string;
    streamUrl: string;
    audioTracks: MappedTrack[];
    subtitleTracks: MappedTrack[];
    initialTime?: number;
  }) => void;
  updateTracks: (
    audioTracks: MappedTrack[],
    subtitleTracks: MappedTrack[],
    options?: { pendingManualSelectId?: string | null; hasPendingManualSelect?: boolean }
  ) => void;
  mergeEmbyMediaSourceTracks: (audioTracks: MappedTrack[], subtitleTracks: MappedTrack[]) => void;
  mergeAvailableMediaSources: (sources: EmbyMediaSource[]) => void;
  enrichCurrentItem: (detail: EmbyItem) => void;
  updateTime: (currentTime: number, duration?: number) => void;
  setPaused: (paused: boolean) => void;
  setBuffering: (buffering: boolean) => void;
  setPlaybackRate: (rate: number) => void;
  setVolume: (vol: number) => void;
  selectAudioTrack: (id: string | null) => void;
  selectSubtitleTrack: (id: string | null) => void;
  selectSecondarySubtitleTrack: (id: string | null) => void;
  updateDanmakuSettings: (settings: Partial<DanmakuSettings>) => void;
  setItemOffset: (itemId: string, offset: number) => void;
  setSeriesOffset: (seriesId: string, offset: number) => void;
  bindDanmaku: (itemId: string, binding: Omit<DanmakuBinding, 'boundAt'>) => void;
  unbindDanmaku: (itemId: string) => void;
  bindSeriesDanmaku: (seriesKey: string, binding: Omit<SeriesDanmakuBinding, 'boundAt'>) => void;
  unbindSeriesDanmaku: (seriesKey: string) => void;
  setVideoLayout: (key: string, config: Partial<VideoLayoutConfig>) => void;
  resetVideoLayout: (key: string) => void;
  updatePlayerPreferences: (prefs: Partial<PlayerPreferences>) => void;
  resetVideoEnhancements: () => void;
  setSkipSegment: (
    key: string,
    patch: Partial<Omit<SkipSegments, 'updatedAt'>>
  ) => void;
  clearSkipSegment: (key: string, field: 'introEnd' | 'outroStart') => void;
  updateSkipSettings: (settings: Partial<SkipSettings>) => void;
  setEngineType: (type: 'mpv' | 'html5') => void;
  applyRemoteStoreSnapshot: (patch: PlayerOverlayStorePatch, persist?: boolean) => void;
  resetPlayer: () => void;
  importPlayerConfigs: (
    configs: {
      danmakuSettings?: Partial<DanmakuSettings>;
      itemOffsets?: Record<string, number>;
      seriesOffsets?: Record<string, number>;
      danmakuBindings?: Record<string, DanmakuBinding>;
      seriesDanmakuBindings?: Record<string, SeriesDanmakuBinding>;
      videoLayouts?: Record<string, VideoLayoutConfig>;
      skipSegments?: Record<string, SkipSegments>;
      skipSettings?: Partial<SkipSettings>;
      playerPreferences?: Partial<PlayerPreferences>;
      engineType?: 'mpv' | 'html5';
    },
    mode?: 'merge' | 'replace'
  ) => void;
}

const SETTINGS_KEY = 'emby_danmaku_settings';
const OFFSETS_KEY = 'emby_danmaku_offsets';
const SERIES_OFFSETS_KEY = 'nocta_series_danmaku_offsets';
const BINDINGS_KEY = 'emby_danmaku_bindings';
const SERIES_BINDINGS_KEY = 'nocta_series_danmaku_bindings';
const VIDEO_LAYOUTS_KEY = 'emby_video_layout_configs';
const SKIP_SEGMENTS_KEY = 'nocta_skip_segments';
const SKIP_SETTINGS_KEY = 'nocta_skip_settings';
const ENGINE_TYPE_KEY = 'emby_player_engine_type';
const VOLUME_KEY = 'nocta_player_volume';
const PREFERENCES_KEY = 'nocta_player_preferences';

const DEFAULT_COLOR_ADJUST: ColorAdjustConfig = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  gamma: 0,
};

export const DEFAULT_PLAYER_PREFERENCES: PlayerPreferences = {
  hwdecMode: 'auto-safe',
  toneMapping: 'auto',
  deband: false,
  videoAspect: 'auto',
  colorAdjust: { ...DEFAULT_COLOR_ADJUST },
  audioDelay: 0,
  nightMode: false,
  subDelay: 0,
  subScale: 1.0,
  subPos: 100,
  subOpacity: 100,
  subColor: DEFAULT_SUBTITLE_COLOR,
  subBorderSize: 2.5,
  subBackOpacity: 0,
  subBold: false,
  subOverrideAssStyle: false,
  subAvoidOsd: true,
  autoPlayNext: true,
  pauseOnHeadphoneDisconnect: true,
  defaultBottomAlign: false,
  longPressSpeed: 2.5,
  seekStepSeconds: 10,
  skipIntroSeconds: 85,
  showRemainingTime: false,
  bufferDurationSeconds: 300,
  preloadNextEnabled: true,
  preloadNextDurationSeconds: 300,
  cacheMemoryCapMB: 1024,
  preloadTriggerMode: 'smart',
  preloadTriggerBufferSeconds: 30,
  preloadTriggerRemainingSeconds: 180,
  preloadTriggerProgressPercent: 60,
};

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function isValidTriggerMode(mode: unknown): mode is PreloadTriggerMode {
  return (
    mode === 'smart' ||
    mode === 'buffer_ready' ||
    mode === 'remaining_time' ||
    mode === 'progress'
  );
}

/**
 * 规范化播放器偏好设置并钳制数值安全边界。
 */
export function normalizePlayerPreferences(
  raw?: Partial<PlayerPreferences>,
  base: PlayerPreferences = DEFAULT_PLAYER_PREFERENCES
): PlayerPreferences {
  const merged = {
    ...base,
    ...(raw || {}),
  };
  return {
    ...merged,
    colorAdjust: raw?.colorAdjust
      ? { ...base.colorAdjust, ...raw.colorAdjust }
      : { ...base.colorAdjust },
    subScale: Number.isFinite(Number(merged.subScale))
      ? Math.max(0.6, Math.min(1.8, Math.round(Number(merged.subScale) * 100) / 100))
      : base.subScale,
    subPos: clampInt(merged.subPos, 50, 100, base.subPos),
    subOpacity: clampSubtitleOpacity(merged.subOpacity, base.subOpacity),
    subColor: normalizeHexColor(merged.subColor, base.subColor),
    subBorderSize: clampSubtitleBorderSize(merged.subBorderSize, base.subBorderSize),
    subBackOpacity: clampSubtitleBackOpacity(merged.subBackOpacity, base.subBackOpacity),
    subBold: typeof merged.subBold === 'boolean' ? merged.subBold : base.subBold,
    subOverrideAssStyle:
      typeof merged.subOverrideAssStyle === 'boolean'
        ? merged.subOverrideAssStyle
        : base.subOverrideAssStyle,
    subAvoidOsd:
      typeof merged.subAvoidOsd === 'boolean' ? merged.subAvoidOsd : base.subAvoidOsd,
    pauseOnHeadphoneDisconnect:
      typeof merged.pauseOnHeadphoneDisconnect === 'boolean'
        ? merged.pauseOnHeadphoneDisconnect
        : base.pauseOnHeadphoneDisconnect,
    defaultBottomAlign:
      typeof merged.defaultBottomAlign === 'boolean'
        ? merged.defaultBottomAlign
        : base.defaultBottomAlign,
    seekStepSeconds: clampInt(merged.seekStepSeconds, 1, 300, base.seekStepSeconds),
    bufferDurationSeconds: clampInt(merged.bufferDurationSeconds, 60, 1800, base.bufferDurationSeconds),
    preloadNextEnabled:
      typeof merged.preloadNextEnabled === 'boolean'
        ? merged.preloadNextEnabled
        : base.preloadNextEnabled,
    preloadNextDurationSeconds: clampInt(
      merged.preloadNextDurationSeconds,
      60,
      1800,
      base.preloadNextDurationSeconds
    ),
    cacheMemoryCapMB: clampInt(merged.cacheMemoryCapMB, 256, 4096, base.cacheMemoryCapMB),
    preloadTriggerMode: isValidTriggerMode(merged.preloadTriggerMode)
      ? merged.preloadTriggerMode
      : base.preloadTriggerMode,
    preloadTriggerBufferSeconds: clampInt(
      merged.preloadTriggerBufferSeconds,
      10,
      300,
      base.preloadTriggerBufferSeconds
    ),
    preloadTriggerRemainingSeconds: clampInt(
      merged.preloadTriggerRemainingSeconds,
      30,
      900,
      base.preloadTriggerRemainingSeconds
    ),
    preloadTriggerProgressPercent: clampInt(
      merged.preloadTriggerProgressPercent,
      10,
      95,
      base.preloadTriggerProgressPercent
    ),
  };
}

function loadEngineType(): 'mpv' | 'html5' {
  try {
    const raw = readStorageRaw(ENGINE_TYPE_KEY);
    return raw === 'html5' ? 'html5' : 'mpv';
  } catch {
    return 'mpv';
  }
}

function loadVolume(): number {
  try {
    const raw = readStorageRaw(VOLUME_KEY);
    if (raw === null) return 100;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.max(0, Math.min(200, parsed)) : 100;
  } catch {
    return 100;
  }
}

function loadPlayerPreferences(): PlayerPreferences {
  try {
    const raw = readStorageRaw(PREFERENCES_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return normalizePlayerPreferences(parsed, DEFAULT_PLAYER_PREFERENCES);
  } catch {
    return normalizePlayerPreferences(undefined, DEFAULT_PLAYER_PREFERENCES);
  }
}

function loadVideoLayouts(): Record<string, VideoLayoutConfig> {
  try {
    const raw = readStorageRaw(VIDEO_LAYOUTS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function loadSkipSegments(): Record<string, SkipSegments> {
  try {
    const raw = readStorageRaw(SKIP_SEGMENTS_KEY);
    return raw ? sanitizeSkipSegmentsRecord<SkipSegments>(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

function loadSkipSettings(): SkipSettings {
  try {
    const raw = readStorageRaw(SKIP_SETTINGS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      ...DEFAULT_SKIP_SETTINGS,
      ...parsed,
      skipOutroAction: parsed.skipOutroAction === 'ask' ? 'ask' : 'auto',
    };
  } catch {
    return { ...DEFAULT_SKIP_SETTINGS };
  }
}

function loadDanmakuSettings(): DanmakuSettings {
  try {
    const raw = readStorageRaw(SETTINGS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      visible: parsed.visible ?? true,
      opacity: parsed.opacity ?? 0.85,
      area: parsed.area ?? 0.75,
      maxLines: parsed.maxLines ?? 0,
      speed: parsed.speed ?? 144,
      fontSize: parsed.fontSize ?? 24,
      fontWeight: parsed.fontWeight ?? 'bold',
      strokeWidth: parsed.strokeWidth ?? 2.5,
      bottomMargin: parsed.bottomMargin ?? 48,
      colorMode: parsed.colorMode ?? (parsed.blockColor ? 'blocked' : 'vibrant'),
      blockScroll: parsed.blockScroll ?? false,
      blockTop: parsed.blockTop ?? false,
      blockBottom: parsed.blockBottom ?? false,
      blockColor: parsed.blockColor ?? false,
      blockedWords: parsed.blockedWords ?? [],
      mergeDuplicates: parsed.mergeDuplicates ?? true,
      showHeatmap: parsed.showHeatmap ?? true,
    };
  } catch {
    return {
      visible: true,
      opacity: 0.85,
      area: 0.75,
      maxLines: 0,
      speed: 144,
      fontSize: 24,
      fontWeight: 'bold',
      strokeWidth: 2.5,
      bottomMargin: 48,
      colorMode: 'vibrant',
      blockScroll: false,
      blockTop: false,
      blockBottom: false,
      blockColor: false,
      blockedWords: [],
      mergeDuplicates: true,
      showHeatmap: true,
    };
  }
}

function loadOffsets(): Record<string, number> {
  try {
    const raw = readStorageRaw(OFFSETS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function loadSeriesOffsets(): Record<string, number> {
  try {
    const raw = readStorageRaw(SERIES_OFFSETS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function loadBindings(): Record<string, DanmakuBinding> {
  try {
    const raw = readStorageRaw(BINDINGS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function loadSeriesBindings(): Record<string, SeriesDanmakuBinding> {
  try {
    const raw = readStorageRaw(SERIES_BINDINGS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

const pendingStorageWrites = new Map<string, { value: string; timer: number }>();

// writeStorageRaw imported from ../utils/storageAdapter (enforces ?osd=1 zero-disk-write)

function saveStorageDebounced(key: string, value: unknown, delayMs = 200): void {
  if (isOsdOverlayWindow()) return;
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof window === 'undefined') {
    writeStorageRaw(key, serialized);
    return;
  }
  const prev = pendingStorageWrites.get(key);
  if (prev) {
    window.clearTimeout(prev.timer);
  }
  const timer = window.setTimeout(() => {
    pendingStorageWrites.delete(key);
    writeStorageRaw(key, serialized);
  }, delayMs);
  pendingStorageWrites.set(key, { value: serialized, timer });
}

function saveStorageImmediate(key: string, value: unknown): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof window !== 'undefined') {
    const prev = pendingStorageWrites.get(key);
    if (prev) {
      window.clearTimeout(prev.timer);
      pendingStorageWrites.delete(key);
    }
  }
  writeStorageRaw(key, serialized);
}

function flushPendingStorageWrites(): void {
  pendingStorageWrites.forEach(({ value, timer }, key) => {
    if (typeof window !== 'undefined') {
      window.clearTimeout(timer);
    }
    writeStorageRaw(key, value);
  });
  pendingStorageWrites.clear();
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushPendingStorageWrites);
}

export const usePlayerStore = create<PlayerState>((set, get) => ({
  // --- Transient Playback Session (not persisted to disk) ---
  item: null,
  mediaSource: null,
  availableMediaSources: [],
  playSessionId: null,
  streamUrl: null,

  currentTime: 0,
  initialTime: 0,
  duration: 0,
  paused: true,
  buffering: false,
  playbackRate: 1.0,
  volume: loadVolume(),

  audioTracks: [],
  subtitleTracks: [],
  selectedAudioId: null,
  selectedSubtitleId: null,
  selectedSecondarySubtitleId: null,

  // --- Persisted Preferences & Capped Dictionaries ---
  danmakuSettings: loadDanmakuSettings(),
  itemOffsets: loadOffsets(),
  seriesOffsets: loadSeriesOffsets(),
  danmakuBindings: loadBindings(),
  seriesDanmakuBindings: loadSeriesBindings(),
  videoLayouts: loadVideoLayouts(),
  playerPreferences: loadPlayerPreferences(),
  skipSegments: loadSkipSegments(),
  skipSettings: loadSkipSettings(),
  engineType: loadEngineType(),

  setPlaybackContext: (payload) => {
    const prefs = get().playerPreferences;
    // 优先匹配用户偏好语言音轨，其次默认音轨，最后首条音轨
    const preferredAudio = prefs.preferredAudioLang
      ? payload.audioTracks.find((t) => languagesMatch(t.language, prefs.preferredAudioLang))
      : undefined;
    const defaultAudio =
      preferredAudio?.id ||
      payload.audioTracks.find((t) => t.isDefault)?.id ||
      payload.audioTracks[0]?.id ||
      null;

    const preferredSub = prefs.preferredSubLang
      ? payload.subtitleTracks.find((t) => languagesMatch(t.language, prefs.preferredSubLang))
      : undefined;
    const defaultSub =
      preferredSub?.id || payload.subtitleTracks.find((t) => t.isDefault)?.id || null;

    // 完播防回滚：当进度距片尾不足 15 秒或超过 98% 时，视为完播，下次重新起播从 0:00 开始
    const runTimeSec = payload.item.RunTimeTicks ? payload.item.RunTimeTicks / 10000000 : 0;
    let safeInitialTime = payload.initialTime || 0;
    if (runTimeSec > 0 && safeInitialTime > 0) {
      if (runTimeSec - safeInitialTime < 15 || safeInitialTime / runTimeSec > 0.98) {
        safeInitialTime = 0;
      }
    }

    usePlaybackTimeStore.getState().setPlaybackTime(safeInitialTime, 0);
    set({
      item: payload.item,
      mediaSource: payload.mediaSource,
      availableMediaSources:
        payload.availableMediaSources && payload.availableMediaSources.length > 0
          ? payload.availableMediaSources
          : payload.mediaSource
          ? [payload.mediaSource]
          : [],
      playSessionId: payload.playSessionId,
      streamUrl: payload.streamUrl,
      audioTracks: payload.audioTracks,
      subtitleTracks: payload.subtitleTracks,
      selectedAudioId: defaultAudio,
      selectedSubtitleId: defaultSub,
      selectedSecondarySubtitleId: null,
      currentTime: safeInitialTime,
      initialTime: safeInitialTime,
      paused: false,
      buffering: false,
    });
  },

  updateTracks: (audioTracks, subtitleTracks, options) => {
    set((state) => {
      const { audioTracks: finalAudio, selectedAudioId } = reconcileAudioTracks(
        state.audioTracks,
        state.selectedAudioId,
        audioTracks
      );
      const { subtitleTracks: finalSubs, selectedSubtitleId } = reconcileSubtitleTracks(
        state.subtitleTracks,
        state.selectedSubtitleId,
        subtitleTracks,
        options
      );

      return {
        audioTracks: finalAudio,
        subtitleTracks: finalSubs,
        selectedAudioId,
        selectedSubtitleId,
      };
    });
  },

  mergeEmbyMediaSourceTracks: (incomingAudio, incomingSubs) => {
    if (incomingAudio.length === 0 && incomingSubs.length === 0) return;
    const isGenericTitle = (title: string | undefined, prefix: string): boolean => {
      const trimmed = (title || '').trim();
      if (!trimmed || trimmed.startsWith(prefix)) return true;
      return /^[a-z]{2,3}$/i.test(trimmed);
    };

    set((state) => {
      let audioChanged = false;
      let nextAudio = state.audioTracks;
      let nextSelectedAudioId = state.selectedAudioId;

      if (incomingAudio.length > 0) {
        if (state.audioTracks.length === 0) {
          nextAudio = incomingAudio;
          audioChanged = true;
          if (!nextSelectedAudioId) {
            nextSelectedAudioId =
              incomingAudio.find((t) => t.isDefault)?.id || incomingAudio[0]?.id || null;
          }
        } else {
          const incomingAudioByMpvId = new Map<string, MappedTrack>();
          for (const t of incomingAudio) {
            if (t.mpvId !== undefined) {
              incomingAudioByMpvId.set(String(t.mpvId), t);
            }
          }
          nextAudio = state.audioTracks.map((existing) => {
            const match = incomingAudioByMpvId.get(String(existing.mpvId));
            if (!match) return existing;
            const shouldUseMatchTitle =
              isGenericTitle(existing.title, '音频音轨 ') && Boolean(match.title?.trim());
            const nextTitle = shouldUseMatchTitle ? match.title : existing.title;
            const nextLang = existing.language || match.language;
            const nextCodec = existing.codec || match.codec;
            if (
              nextTitle === existing.title &&
              nextLang === existing.language &&
              nextCodec === existing.codec
            ) {
              return existing;
            }
            audioChanged = true;
            return {
              ...existing,
              title: nextTitle,
              language: nextLang,
              codec: nextCodec,
            };
          });
        }
      }

      let subsChanged = false;
      let nextSubs = [...state.subtitleTracks];
      const existingHasInternal = nextSubs.some((s) => !s.isExternal);

      if (incomingSubs.length > 0) {
        const incomingInternal = incomingSubs.filter((s) => !s.isExternal);
        const incomingExternal = incomingSubs.filter((s) => s.isExternal);

        if (incomingInternal.length > 0) {
          if (!existingHasInternal) {
            nextSubs = [...incomingInternal, ...nextSubs];
            subsChanged = true;
          } else {
            const incomingByMpvId = new Map<string, MappedTrack>();
            for (const t of incomingInternal) {
              if (t.mpvId !== undefined) {
                incomingByMpvId.set(String(t.mpvId), t);
              }
            }
            nextSubs = nextSubs.map((existing) => {
              if (existing.isExternal) return existing;
              const match = incomingByMpvId.get(String(existing.mpvId));
              if (!match) return existing;
              const shouldUseMatchTitle =
                isGenericTitle(existing.title, '字幕 ') && Boolean(match.title?.trim());
              const nextTitle = shouldUseMatchTitle ? match.title : existing.title;
              const nextLang = existing.language || match.language;
              const nextCodec = existing.codec || match.codec;
              if (
                nextTitle === existing.title &&
                nextLang === existing.language &&
                nextCodec === existing.codec
              ) {
                return existing;
              }
              subsChanged = true;
              return {
                ...existing,
                title: nextTitle,
                language: nextLang,
                codec: nextCodec,
              };
            });
          }
        }

        for (const ext of incomingExternal) {
          const extUrls = new Set<string>(ext.externalUrls || []);
          if (typeof ext.mpvId === 'string' && /^https?:\/\//i.test(ext.mpvId)) {
            extUrls.add(ext.mpvId);
          }
          const matchIdx = nextSubs.findIndex(
            (s) =>
              s.isExternal &&
              (s.id === ext.id ||
                (!s.externalFilename && s.originalIndex === ext.originalIndex) ||
                (typeof s.mpvId === 'string' && extUrls.has(s.mpvId)) ||
                Boolean(s.externalUrls?.some((u) => extUrls.has(u))))
          );
          if (matchIdx === -1) {
            nextSubs.push(ext);
            subsChanged = true;
          } else {
            const existing = nextSubs[matchIdx];
            const mergedUrls = Array.from(
              new Set([...(existing.externalUrls || []), ...(ext.externalUrls || [])])
            );
            const nextTitle =
              isGenericTitle(existing.title, '字幕 ') && ext.title?.trim()
                ? ext.title
                : existing.title;
            const nextLang = existing.language || ext.language;
            const nextCodec = existing.codec || ext.codec;
            const urlsExpanded = mergedUrls.length > (existing.externalUrls?.length || 0);
            if (
              urlsExpanded ||
              nextTitle !== existing.title ||
              nextLang !== existing.language ||
              nextCodec !== existing.codec
            ) {
              nextSubs[matchIdx] = {
                ...existing,
                title: nextTitle,
                language: nextLang,
                codec: nextCodec,
                externalUrls: mergedUrls.length > 0 ? mergedUrls : existing.externalUrls,
              };
              subsChanged = true;
            }
          }
        }
      }

      if (!audioChanged && !subsChanged) {
        return state;
      }
      return {
        audioTracks: audioChanged ? nextAudio : state.audioTracks,
        selectedAudioId: nextSelectedAudioId,
        subtitleTracks: subsChanged ? nextSubs : state.subtitleTracks,
      };
    });
  },

  mergeAvailableMediaSources: (sources) => {
    if (!sources || sources.length === 0) return;
    set((state) => {
      const merged = mergeMediaSources(state.availableMediaSources, sources);
      const hasMediaSourceChanged = (
        nextMs: EmbyMediaSource | undefined | null,
        prevMs: EmbyMediaSource | undefined | null
      ): boolean => {
        if (!nextMs && !prevMs) return false;
        if (!nextMs || !prevMs) return true;
        const nextVideo = nextMs.MediaStreams?.find((s) => s.Type === 'Video');
        const prevVideo = prevMs.MediaStreams?.find((s) => s.Type === 'Video');
        return (
          nextMs.Id !== prevMs.Id ||
          nextMs.ItemId !== prevMs.ItemId ||
          nextMs.Name !== prevMs.Name ||
          nextMs.Container !== prevMs.Container ||
          nextMs.Size !== prevMs.Size ||
          nextMs.DirectStreamUrl !== prevMs.DirectStreamUrl ||
          (nextMs.MediaStreams?.length ?? 0) !== (prevMs.MediaStreams?.length ?? 0) ||
          nextVideo?.Width !== prevVideo?.Width ||
          nextVideo?.Height !== prevVideo?.Height
        );
      };

      const listUnchanged =
        merged.length === state.availableMediaSources.length &&
        merged.every((ms, i) => !hasMediaSourceChanged(ms, state.availableMediaSources[i]));

      const matchedActive = state.mediaSource
        ? merged.find((ms) => ms.Id === state.mediaSource!.Id)
        : undefined;
      const activeChanged = Boolean(
        matchedActive && hasMediaSourceChanged(matchedActive, state.mediaSource)
      );

      if (listUnchanged && !activeChanged) return state;
      return {
        ...(listUnchanged ? {} : { availableMediaSources: merged }),
        ...(activeChanged && matchedActive ? { mediaSource: matchedActive } : {}),
      };
    });
  },

  enrichCurrentItem: (detail) => {
    if (!detail?.Id) return;
    set((state) => {
      const cur = state.item;
      if (!cur || cur.Id !== detail.Id) return state;

      const nextSeriesId = cur.SeriesId || detail.SeriesId;
      const nextSeriesName = cur.SeriesName || detail.SeriesName;
      const nextSeasonId = cur.SeasonId || detail.SeasonId;
      const nextParentIndex =
        cur.ParentIndexNumber !== undefined ? cur.ParentIndexNumber : detail.ParentIndexNumber;
      const nextIndex = cur.IndexNumber !== undefined ? cur.IndexNumber : detail.IndexNumber;
      const nextProdYear = cur.ProductionYear ?? detail.ProductionYear;
      const nextPremiere = cur.PremiereDate || detail.PremiereDate;
      const nextRunTime = cur.RunTimeTicks || detail.RunTimeTicks;
      const nextProviderIds =
        cur.ProviderIds && Object.keys(cur.ProviderIds).length > 0
          ? cur.ProviderIds
          : detail.ProviderIds;
      const nextChapters =
        cur.Chapters && cur.Chapters.length > 0 ? cur.Chapters : detail.Chapters;

      if (
        nextSeriesId === cur.SeriesId &&
        nextSeriesName === cur.SeriesName &&
        nextSeasonId === cur.SeasonId &&
        nextParentIndex === cur.ParentIndexNumber &&
        nextIndex === cur.IndexNumber &&
        nextProdYear === cur.ProductionYear &&
        nextPremiere === cur.PremiereDate &&
        nextRunTime === cur.RunTimeTicks &&
        nextProviderIds === cur.ProviderIds &&
        nextChapters === cur.Chapters
      ) {
        return state;
      }

      return {
        item: {
          ...cur,
          SeriesId: nextSeriesId,
          SeriesName: nextSeriesName,
          SeasonId: nextSeasonId,
          ParentIndexNumber: nextParentIndex,
          IndexNumber: nextIndex,
          ProductionYear: nextProdYear,
          PremiereDate: nextPremiere,
          RunTimeTicks: nextRunTime,
          ProviderIds: nextProviderIds,
          Chapters: nextChapters,
        },
      };
    });
  },

  updateTime: (currentTime, duration) => {
    usePlaybackTimeStore.getState().setPlaybackTime(currentTime, duration);
    if (duration !== undefined) {
      set((state) => (state.duration === duration ? state : { duration }));
    }
  },

  setPaused: (paused) => set({ paused }),
  setBuffering: (buffering) => set({ buffering }),
  setPlaybackRate: (playbackRate) => set({ playbackRate }),
  setVolume: (volume) => {
    const clamped = Math.max(0, Math.min(200, Math.round(volume)));
    saveStorageDebounced(VOLUME_KEY, String(clamped));
    set({ volume: clamped });
  },

  selectAudioTrack: (id) => set({ selectedAudioId: id }),
  selectSubtitleTrack: (id) => set({ selectedSubtitleId: id }),
  selectSecondarySubtitleTrack: (id) => set({ selectedSecondarySubtitleId: id }),

  updateDanmakuSettings: (newSettings) => {
    set((state) => {
      const updated = { ...state.danmakuSettings, ...newSettings };
      saveStorageDebounced(SETTINGS_KEY, updated);
      return { danmakuSettings: updated };
    });
    touchConfigSection('danmakuSettings');
    notifyLocalConfigMutated('danmaku_settings');
  },

  setItemOffset: (itemId, offset) => {
    set((state) => {
      const nextOffsets = { ...state.itemOffsets };
      delete nextOffsets[itemId];
      nextOffsets[itemId] = offset;
      const updated = pruneRecordMaxEntries(nextOffsets, PLAYER_DICTIONARY_CAPS.itemOffsets);
      saveStorageDebounced(OFFSETS_KEY, updated);
      return { itemOffsets: updated };
    });
    touchConfigMapEntry('itemOffsets', itemId);
    notifyLocalConfigMutated('item_offset');
  },

  setSeriesOffset: (seriesId, offset) => {
    set((state) => {
      const nextSeriesOffsets = { ...state.seriesOffsets };
      delete nextSeriesOffsets[seriesId];
      nextSeriesOffsets[seriesId] = offset;
      const updated = pruneRecordMaxEntries(nextSeriesOffsets, PLAYER_DICTIONARY_CAPS.seriesOffsets);
      saveStorageDebounced(SERIES_OFFSETS_KEY, updated);
      return { seriesOffsets: updated };
    });
    touchConfigMapEntry('seriesOffsets', seriesId);
    notifyLocalConfigMutated('series_offset');
  },

  bindDanmaku: (itemId, binding) => {
    const tombstoneTs = getMapEntryTimestampsSnapshot().danmakuBindings?.[itemId] || 0;
    set((state) => {
      const prevBoundAt = state.danmakuBindings[itemId]?.boundAt || 0;
      const fullBinding: DanmakuBinding = {
        ...binding,
        boundAt: Math.max(Date.now(), prevBoundAt + 1, tombstoneTs + 1),
      };
      const updated = pruneRecordByTimestamp(
        { ...state.danmakuBindings, [itemId]: fullBinding },
        PLAYER_DICTIONARY_CAPS.danmakuBindings,
        (b) => b.boundAt
      );
      saveStorageImmediate(BINDINGS_KEY, updated);
      return { danmakuBindings: updated };
    });
    clearConfigMapEntry('danmakuBindings', itemId);
    notifyLocalConfigMutated('danmaku_binding');
  },

  unbindDanmaku: (itemId) => {
    let prevBoundAt = 0;
    set((state) => {
      prevBoundAt = state.danmakuBindings[itemId]?.boundAt || 0;
      const updated = { ...state.danmakuBindings };
      delete updated[itemId];
      saveStorageImmediate(BINDINGS_KEY, updated);
      return { danmakuBindings: updated };
    });
    touchConfigMapEntry(
      'danmakuBindings',
      itemId,
      Date.now(),
      prevBoundAt > 0 ? prevBoundAt + 1 : undefined
    );
    notifyLocalConfigMutated('danmaku_unbind');
  },

  bindSeriesDanmaku: (seriesKey, binding) => {
    const tombstoneTs = getMapEntryTimestampsSnapshot().seriesDanmakuBindings?.[seriesKey] || 0;
    set((state) => {
      const prevBoundAt = state.seriesDanmakuBindings[seriesKey]?.boundAt || 0;
      const full: SeriesDanmakuBinding = {
        ...binding,
        boundAt: Math.max(Date.now(), prevBoundAt + 1, tombstoneTs + 1),
      };
      const updated = pruneRecordByTimestamp(
        { ...state.seriesDanmakuBindings, [seriesKey]: full },
        PLAYER_DICTIONARY_CAPS.seriesDanmakuBindings,
        (b) => b.boundAt
      );
      saveStorageImmediate(SERIES_BINDINGS_KEY, updated);
      return { seriesDanmakuBindings: updated };
    });
    clearConfigMapEntry('seriesDanmakuBindings', seriesKey);
    notifyLocalConfigMutated('series_danmaku_binding');
  },

  unbindSeriesDanmaku: (seriesKey) => {
    let removed = false;
    let prevBoundAt = 0;
    set((state) => {
      if (!(seriesKey in state.seriesDanmakuBindings)) return state;
      prevBoundAt = state.seriesDanmakuBindings[seriesKey]?.boundAt || 0;
      const updated = { ...state.seriesDanmakuBindings };
      delete updated[seriesKey];
      removed = true;
      saveStorageImmediate(SERIES_BINDINGS_KEY, updated);
      return { seriesDanmakuBindings: updated };
    });
    if (removed) {
      touchConfigMapEntry(
        'seriesDanmakuBindings',
        seriesKey,
        Date.now(),
        prevBoundAt > 0 ? prevBoundAt + 1 : undefined
      );
      notifyLocalConfigMutated('series_danmaku_unbind');
    }
  },

  setVideoLayout: (key, config) => {
    set((state) => {
      const prev = state.videoLayouts[key] || {
        bottomAlign: state.playerPreferences.defaultBottomAlign,
        verticalOffset: 100,
      };
      const nextLayouts = { ...state.videoLayouts };
      delete nextLayouts[key];
      nextLayouts[key] = { ...prev, ...config };
      const updated = pruneRecordMaxEntries(nextLayouts, PLAYER_DICTIONARY_CAPS.videoLayouts);
      saveStorageDebounced(VIDEO_LAYOUTS_KEY, updated);
      return { videoLayouts: updated };
    });
    touchConfigMapEntry('videoLayouts', key);
    notifyLocalConfigMutated('video_layout');
  },

  resetVideoLayout: (key) => {
    set((state) => {
      const updated = { ...state.videoLayouts };
      delete updated[key];
      saveStorageDebounced(VIDEO_LAYOUTS_KEY, updated);
      return { videoLayouts: updated };
    });
    touchConfigMapEntry('videoLayouts', key);
    notifyLocalConfigMutated('video_layout_reset');
  },

  updatePlayerPreferences: (prefs) => {
    set((state) => {
      const updated = normalizePlayerPreferences(prefs, state.playerPreferences);
      saveStorageDebounced(PREFERENCES_KEY, updated);
      return { playerPreferences: updated };
    });
    touchConfigSection('playerPreferences');
    notifyLocalConfigMutated('player_preferences');
  },

  resetVideoEnhancements: () => {
    set((state) => {
      const updated: PlayerPreferences = {
        ...state.playerPreferences,
        toneMapping: 'auto',
        deband: false,
        videoAspect: 'auto',
        colorAdjust: { ...DEFAULT_COLOR_ADJUST },
      };
      saveStorageDebounced(PREFERENCES_KEY, updated);
      return { playerPreferences: updated };
    });
    touchConfigSection('playerPreferences');
    notifyLocalConfigMutated('player_preferences');
  },

  setSkipSegment: (key, patch) => {
    const tombstoneTs = getMapEntryTimestampsSnapshot().skipSegments?.[key] || 0;
    set((state) => {
      const prev = state.skipSegments[key];
      const nextUpdatedAt = Math.max(
        Date.now(),
        (prev?.updatedAt || 0) + 1,
        (prev?.introUpdatedAt || 0) + 1,
        (prev?.outroUpdatedAt || 0) + 1,
        tombstoneTs + 1
      );
      const touchesIntro = patch.introEnd !== undefined;
      const touchesOutro = patch.outroStart !== undefined || patch.outroOffsetFromEnd !== undefined;
      const resolvedIntroUpdatedAt = touchesIntro
        ? patch.introUpdatedAt ?? nextUpdatedAt
        : prev?.introUpdatedAt !== undefined
        ? prev.introUpdatedAt
        : prev?.introEnd !== undefined && prev.updatedAt > 0
        ? prev.updatedAt
        : undefined;
      const resolvedOutroUpdatedAt = touchesOutro
        ? patch.outroUpdatedAt ?? nextUpdatedAt
        : prev?.outroUpdatedAt !== undefined
        ? prev.outroUpdatedAt
        : (prev?.outroStart !== undefined || prev?.outroOffsetFromEnd !== undefined) &&
          prev.updatedAt > 0
        ? prev.updatedAt
        : undefined;
      const next: SkipSegments = {
        ...(prev || { itemId: patch.itemId || '', updatedAt: 0 }),
        ...patch,
        ...(resolvedIntroUpdatedAt !== undefined ? { introUpdatedAt: resolvedIntroUpdatedAt } : {}),
        ...(resolvedOutroUpdatedAt !== undefined ? { outroUpdatedAt: resolvedOutroUpdatedAt } : {}),
        updatedAt: nextUpdatedAt,
      };
      const updated = pruneRecordByTimestamp(
        { ...state.skipSegments, [key]: next },
        PLAYER_DICTIONARY_CAPS.skipSegments,
        (s) => s.updatedAt
      );
      saveStorageImmediate(SKIP_SEGMENTS_KEY, updated);
      return { skipSegments: updated };
    });
    clearConfigMapEntry('skipSegments', key);
    notifyLocalConfigMutated('skip_segment');
  },

  clearSkipSegment: (key, field) => {
    let entryRemoved = false;
    let prevUpdatedAt = 0;
    set((state) => {
      const prev = state.skipSegments[key];
      if (!prev) return state;

      prevUpdatedAt = Math.max(
        prev.updatedAt || 0,
        prev.introUpdatedAt || 0,
        prev.outroUpdatedAt || 0
      );
      const nextUpdatedAt = Math.max(Date.now(), prevUpdatedAt + 1);
      const next: SkipSegments = { ...prev, updatedAt: nextUpdatedAt };
      delete next[field];
      if (field === 'introEnd') {
        next.introUpdatedAt = nextUpdatedAt;
        if (
          next.outroUpdatedAt === undefined &&
          (next.outroStart !== undefined || next.outroOffsetFromEnd !== undefined) &&
          prev.updatedAt > 0
        ) {
          next.outroUpdatedAt = prev.updatedAt;
        }
      }
      if (field === 'outroStart') {
        delete next.outroOffsetFromEnd;
        next.outroUpdatedAt = nextUpdatedAt;
        if (next.introUpdatedAt === undefined && next.introEnd !== undefined && prev.updatedAt > 0) {
          next.introUpdatedAt = prev.updatedAt;
        }
      }

      const updated = { ...state.skipSegments };
      if (
        next.introEnd === undefined &&
        next.outroStart === undefined &&
        next.outroOffsetFromEnd === undefined
      ) {
        delete updated[key];
        entryRemoved = true;
      } else {
        updated[key] = next;
      }

      saveStorageImmediate(SKIP_SEGMENTS_KEY, updated);
      return { skipSegments: updated };
    });
    if (entryRemoved) {
      touchConfigMapEntry(
        'skipSegments',
        key,
        Date.now(),
        prevUpdatedAt > 0 ? prevUpdatedAt + 1 : undefined
      );
    }
    notifyLocalConfigMutated('skip_segment_clear');
  },

  updateSkipSettings: (settings) => {
    set((state) => {
      const updated = { ...state.skipSettings, ...settings };
      saveStorageImmediate(SKIP_SETTINGS_KEY, updated);
      return { skipSettings: updated };
    });
    touchConfigSection('skipSettings');
    notifyLocalConfigMutated('skip_settings');
  },

  setEngineType: (type) => {
    saveStorageImmediate(ENGINE_TYPE_KEY, type);
    set({ engineType: type });
    touchConfigSection('engineType');
    notifyLocalConfigMutated('engine_type');
  },

  resetPlayer: () => {
    usePlaybackTimeStore.getState().resetPlaybackTime();
    set({
      item: null,
      mediaSource: null,
      availableMediaSources: [],
      playSessionId: null,
      streamUrl: null,
      currentTime: 0,
      initialTime: 0,
      duration: 0,
      paused: true,
      buffering: false,
      audioTracks: [],
      subtitleTracks: [],
      selectedAudioId: null,
      selectedSubtitleId: null,
      selectedSecondarySubtitleId: null,
    });
  },

  importPlayerConfigs: (configs, mode = 'merge') => {
    set((state) => {
      let nextSettings = state.danmakuSettings;
      let nextOffsets = state.itemOffsets;
      let nextSeriesOffsets = state.seriesOffsets;
      let nextBindings = state.danmakuBindings;
      let nextSeriesBindings = state.seriesDanmakuBindings;
      let nextLayouts = state.videoLayouts;
      let nextSkipSegments = state.skipSegments;
      let nextSkipSettings = state.skipSettings;
      let nextPreferences = state.playerPreferences;
      let nextEngine = state.engineType;

      if (mode === 'replace') {
        if (configs.danmakuSettings) {
          nextSettings = { ...loadDanmakuSettings(), ...configs.danmakuSettings };
        }
        nextOffsets = configs.itemOffsets ?? {};
        if (configs.seriesOffsets !== undefined) {
          nextSeriesOffsets = configs.seriesOffsets;
        }
        nextBindings = configs.danmakuBindings ?? {};
        if (configs.seriesDanmakuBindings !== undefined) {
          nextSeriesBindings = configs.seriesDanmakuBindings;
        }
        nextLayouts = configs.videoLayouts ?? {};
        nextSkipSegments = configs.skipSegments
          ? sanitizeSkipSegmentsRecord<SkipSegments>(configs.skipSegments)
          : {};
        nextSkipSettings = configs.skipSettings
          ? { ...DEFAULT_SKIP_SETTINGS, ...configs.skipSettings }
          : { ...DEFAULT_SKIP_SETTINGS };
        nextPreferences = configs.playerPreferences
          ? normalizePlayerPreferences(configs.playerPreferences, DEFAULT_PLAYER_PREFERENCES)
          : normalizePlayerPreferences(undefined, DEFAULT_PLAYER_PREFERENCES);
        if (configs.engineType) {
          nextEngine = configs.engineType;
        }
      } else {
        // merge mode
        if (configs.danmakuSettings) {
          const mergedBlockedWords = Array.from(
            new Set([
              ...(state.danmakuSettings.blockedWords || []),
              ...(configs.danmakuSettings.blockedWords || []),
            ])
          );
          nextSettings = {
            ...state.danmakuSettings,
            ...configs.danmakuSettings,
            blockedWords: mergedBlockedWords,
          };
        }

        if (configs.itemOffsets) {
          nextOffsets = { ...state.itemOffsets, ...configs.itemOffsets };
        }

        if (configs.seriesOffsets) {
          nextSeriesOffsets = { ...state.seriesOffsets, ...configs.seriesOffsets };
        }

        if (configs.danmakuBindings) {
          nextBindings = { ...state.danmakuBindings };
          Object.entries(configs.danmakuBindings).forEach(([itemId, binding]) => {
            const existing = nextBindings[itemId];
            if (!existing || (binding.boundAt || 0) >= (existing.boundAt || 0)) {
              nextBindings[itemId] = binding;
            }
          });
        }

        if (configs.seriesDanmakuBindings) {
          nextSeriesBindings = { ...state.seriesDanmakuBindings };
          Object.entries(configs.seriesDanmakuBindings).forEach(([seriesKey, binding]) => {
            const existing = nextSeriesBindings[seriesKey];
            if (!existing || (binding.boundAt || 0) >= (existing.boundAt || 0)) {
              nextSeriesBindings[seriesKey] = binding;
            }
          });
        }

        if (configs.videoLayouts) {
          nextLayouts = { ...state.videoLayouts, ...configs.videoLayouts };
        }

        if (configs.skipSegments) {
          nextSkipSegments = { ...state.skipSegments };
          Object.entries(configs.skipSegments).forEach(([key, segments]) => {
            const existing = nextSkipSegments[key];
            const merged = existing ? mergeSkipSegmentEntries(existing, segments) : segments;
            if (hasActiveSkipSegments(merged)) {
              nextSkipSegments[key] = merged;
            } else {
              delete nextSkipSegments[key];
            }
          });
        }

        if (configs.skipSettings) {
          nextSkipSettings = { ...state.skipSettings, ...configs.skipSettings };
        }

        if (configs.playerPreferences) {
          nextPreferences = normalizePlayerPreferences(
            configs.playerPreferences,
            state.playerPreferences
          );
        }

        if (configs.engineType) {
          nextEngine = configs.engineType;
        }
      }

      nextOffsets = pruneRecordMaxEntries(nextOffsets, PLAYER_DICTIONARY_CAPS.itemOffsets);
      nextSeriesOffsets = pruneRecordMaxEntries(
        nextSeriesOffsets,
        PLAYER_DICTIONARY_CAPS.seriesOffsets
      );
      nextBindings = pruneRecordByTimestamp(
        nextBindings,
        PLAYER_DICTIONARY_CAPS.danmakuBindings,
        (b) => b.boundAt
      );
      nextSeriesBindings = pruneRecordByTimestamp(
        nextSeriesBindings,
        PLAYER_DICTIONARY_CAPS.seriesDanmakuBindings,
        (b) => b.boundAt
      );
      nextLayouts = pruneRecordMaxEntries(nextLayouts, PLAYER_DICTIONARY_CAPS.videoLayouts);
      nextSkipSegments = pruneRecordByTimestamp(
        nextSkipSegments,
        PLAYER_DICTIONARY_CAPS.skipSegments,
        (s) => s.updatedAt
      );

      saveStorageImmediate(SETTINGS_KEY, nextSettings);
      saveStorageImmediate(OFFSETS_KEY, nextOffsets);
      saveStorageImmediate(SERIES_OFFSETS_KEY, nextSeriesOffsets);
      saveStorageImmediate(BINDINGS_KEY, nextBindings);
      saveStorageImmediate(SERIES_BINDINGS_KEY, nextSeriesBindings);
      saveStorageImmediate(VIDEO_LAYOUTS_KEY, nextLayouts);
      saveStorageImmediate(SKIP_SEGMENTS_KEY, nextSkipSegments);
      saveStorageImmediate(SKIP_SETTINGS_KEY, nextSkipSettings);
      saveStorageImmediate(PREFERENCES_KEY, nextPreferences);
      saveStorageImmediate(ENGINE_TYPE_KEY, nextEngine);

      return {
        danmakuSettings: nextSettings,
        itemOffsets: nextOffsets,
        seriesOffsets: nextSeriesOffsets,
        danmakuBindings: nextBindings,
        seriesDanmakuBindings: nextSeriesBindings,
        videoLayouts: nextLayouts,
        skipSegments: nextSkipSegments,
        skipSettings: nextSkipSettings,
        playerPreferences: nextPreferences,
        engineType: nextEngine,
      };
    });
  },

  applyRemoteStoreSnapshot: (patch, shouldPersist = false) => {
    const prevState = get();
    let persistedSyncRelevant = false;
    let appliedVideoLayouts: Record<string, VideoLayoutConfig> | undefined;
    let appliedItemOffsets: Record<string, number> | undefined;
    let appliedSeriesOffsets: Record<string, number> | undefined;
    let appliedDanmakuBindings: Record<string, DanmakuBinding> | undefined;
    let appliedSeriesDanmakuBindings: Record<string, SeriesDanmakuBinding> | undefined;
    let appliedSkipSegments: Record<string, SkipSegments> | undefined;
    set((state) => {
      const next: Partial<PlayerState> = {};

      if (patch.danmakuSettings !== undefined) {
        next.danmakuSettings = patch.danmakuSettings;
        if (shouldPersist) saveStorageDebounced(SETTINGS_KEY, patch.danmakuSettings);
      }
      if (patch.playerPreferences !== undefined) {
        const normalized = normalizePlayerPreferences(patch.playerPreferences, state.playerPreferences);
        next.playerPreferences = normalized;
        if (shouldPersist) saveStorageDebounced(PREFERENCES_KEY, normalized);
      }
      if (patch.videoLayouts !== undefined) {
        const capped = pruneRecordMaxEntries(patch.videoLayouts, PLAYER_DICTIONARY_CAPS.videoLayouts);
        appliedVideoLayouts = capped;
        next.videoLayouts = capped;
        if (shouldPersist) saveStorageDebounced(VIDEO_LAYOUTS_KEY, capped);
      }
      if (patch.itemOffsets !== undefined) {
        const capped = pruneRecordMaxEntries(patch.itemOffsets, PLAYER_DICTIONARY_CAPS.itemOffsets);
        appliedItemOffsets = capped;
        next.itemOffsets = capped;
        if (shouldPersist) saveStorageDebounced(OFFSETS_KEY, capped);
      }
      if (patch.seriesOffsets !== undefined) {
        const capped = pruneRecordMaxEntries(patch.seriesOffsets, PLAYER_DICTIONARY_CAPS.seriesOffsets);
        appliedSeriesOffsets = capped;
        next.seriesOffsets = capped;
        if (shouldPersist) saveStorageDebounced(SERIES_OFFSETS_KEY, capped);
      }
      if (patch.danmakuBindings !== undefined) {
        const capped = pruneRecordByTimestamp(patch.danmakuBindings, PLAYER_DICTIONARY_CAPS.danmakuBindings, (b) => b.boundAt);
        appliedDanmakuBindings = capped;
        next.danmakuBindings = capped;
        if (shouldPersist) saveStorageImmediate(BINDINGS_KEY, capped);
      }
      if (patch.seriesDanmakuBindings !== undefined) {
        const capped = pruneRecordByTimestamp(patch.seriesDanmakuBindings, PLAYER_DICTIONARY_CAPS.seriesDanmakuBindings, (b) => b.boundAt);
        appliedSeriesDanmakuBindings = capped;
        next.seriesDanmakuBindings = capped;
        if (shouldPersist) saveStorageImmediate(SERIES_BINDINGS_KEY, capped);
      }
      if (patch.skipSegments !== undefined) {
        const capped = pruneRecordByTimestamp(patch.skipSegments, PLAYER_DICTIONARY_CAPS.skipSegments, (s) => s.updatedAt);
        appliedSkipSegments = capped;
        next.skipSegments = capped;
        if (shouldPersist) saveStorageImmediate(SKIP_SEGMENTS_KEY, capped);
      }
      if (patch.skipSettings !== undefined) {
        next.skipSettings = patch.skipSettings;
        if (shouldPersist) saveStorageDebounced(SKIP_SETTINGS_KEY, patch.skipSettings);
      }
      if (patch.engineType !== undefined) {
        next.engineType = patch.engineType;
        if (shouldPersist) saveStorageImmediate(ENGINE_TYPE_KEY, patch.engineType);
      }

      return Object.keys(next).length > 0 ? next : state;
    });

    // 主窗口持久化来自 macOS 全屏 OSD 浮层的修改时，补全对应的同步时间戳并触发自动同步。
    // 严格对比裁剪后的实际落盘快照 (applied*)，并在容量淘汰 (prev >= cap && next >= cap) 时
    // 抑制缺失键的删除墓碑，防止浮层达上限淘汰旧键误发 90 天跨端删除墓碑。
    if (shouldPersist && !isApplyingSyncedConfig()) {
      if (patch.danmakuSettings !== undefined) {
        touchConfigSection('danmakuSettings');
        persistedSyncRelevant = true;
      }
      if (patch.playerPreferences !== undefined) {
        touchConfigSection('playerPreferences');
        persistedSyncRelevant = true;
      }
      if (patch.skipSettings !== undefined) {
        touchConfigSection('skipSettings');
        persistedSyncRelevant = true;
      }
      if (patch.engineType !== undefined) {
        touchConfigSection('engineType');
        persistedSyncRelevant = true;
      }
      if (appliedVideoLayouts !== undefined) {
        const prevKeys = Object.keys(prevState.videoLayouts);
        const nextKeys = Object.keys(appliedVideoLayouts);
        const likelyEviction =
          prevKeys.length >= PLAYER_DICTIONARY_CAPS.videoLayouts &&
          nextKeys.length >= PLAYER_DICTIONARY_CAPS.videoLayouts;
        const allKeys = new Set([...prevKeys, ...nextKeys]);
        for (const k of allKeys) {
          const hadPrev = k in prevState.videoLayouts;
          const hasNext = k in appliedVideoLayouts;
          if (hadPrev && !hasNext) {
            if (!likelyEviction) {
              touchConfigMapEntry('videoLayouts', k);
              persistedSyncRelevant = true;
            }
          } else if (
            hasNext &&
            JSON.stringify(prevState.videoLayouts[k]) !== JSON.stringify(appliedVideoLayouts[k])
          ) {
            touchConfigMapEntry('videoLayouts', k);
            persistedSyncRelevant = true;
          }
        }
      }
      if (appliedItemOffsets !== undefined) {
        const prevKeys = Object.keys(prevState.itemOffsets);
        const nextKeys = Object.keys(appliedItemOffsets);
        const likelyEviction =
          prevKeys.length >= PLAYER_DICTIONARY_CAPS.itemOffsets &&
          nextKeys.length >= PLAYER_DICTIONARY_CAPS.itemOffsets;
        const allKeys = new Set([...prevKeys, ...nextKeys]);
        for (const k of allKeys) {
          const hadPrev = k in prevState.itemOffsets;
          const hasNext = k in appliedItemOffsets;
          if (hadPrev && !hasNext) {
            if (!likelyEviction) {
              touchConfigMapEntry('itemOffsets', k);
              persistedSyncRelevant = true;
            }
          } else if (hasNext && prevState.itemOffsets[k] !== appliedItemOffsets[k]) {
            touchConfigMapEntry('itemOffsets', k);
            persistedSyncRelevant = true;
          }
        }
      }
      if (appliedSeriesOffsets !== undefined) {
        const prevKeys = Object.keys(prevState.seriesOffsets);
        const nextKeys = Object.keys(appliedSeriesOffsets);
        const likelyEviction =
          prevKeys.length >= PLAYER_DICTIONARY_CAPS.seriesOffsets &&
          nextKeys.length >= PLAYER_DICTIONARY_CAPS.seriesOffsets;
        const allKeys = new Set([...prevKeys, ...nextKeys]);
        for (const k of allKeys) {
          const hadPrev = k in prevState.seriesOffsets;
          const hasNext = k in appliedSeriesOffsets;
          if (hadPrev && !hasNext) {
            if (!likelyEviction) {
              touchConfigMapEntry('seriesOffsets', k);
              persistedSyncRelevant = true;
            }
          } else if (hasNext && prevState.seriesOffsets[k] !== appliedSeriesOffsets[k]) {
            touchConfigMapEntry('seriesOffsets', k);
            persistedSyncRelevant = true;
          }
        }
      }
      if (appliedDanmakuBindings !== undefined) {
        const prevKeys = Object.keys(prevState.danmakuBindings);
        const nextKeys = Object.keys(appliedDanmakuBindings);
        const likelyEviction =
          prevKeys.length >= PLAYER_DICTIONARY_CAPS.danmakuBindings &&
          nextKeys.length >= PLAYER_DICTIONARY_CAPS.danmakuBindings;
        const allKeys = new Set([...prevKeys, ...nextKeys]);
        for (const k of allKeys) {
          const hadPrev = k in prevState.danmakuBindings;
          const hasNext = k in appliedDanmakuBindings;
          if (hadPrev && !hasNext) {
            if (!likelyEviction) {
              const prevBoundAt = prevState.danmakuBindings[k]?.boundAt || 0;
              touchConfigMapEntry(
                'danmakuBindings',
                k,
                Date.now(),
                prevBoundAt > 0 ? prevBoundAt + 1 : undefined
              );
              persistedSyncRelevant = true;
            }
          } else if (
            hasNext &&
            JSON.stringify(prevState.danmakuBindings[k]) !== JSON.stringify(appliedDanmakuBindings[k])
          ) {
            clearConfigMapEntry('danmakuBindings', k);
            persistedSyncRelevant = true;
          }
        }
      }
      if (appliedSeriesDanmakuBindings !== undefined) {
        const prevKeys = Object.keys(prevState.seriesDanmakuBindings);
        const nextKeys = Object.keys(appliedSeriesDanmakuBindings);
        const likelyEviction =
          prevKeys.length >= PLAYER_DICTIONARY_CAPS.seriesDanmakuBindings &&
          nextKeys.length >= PLAYER_DICTIONARY_CAPS.seriesDanmakuBindings;
        const allKeys = new Set([...prevKeys, ...nextKeys]);
        for (const k of allKeys) {
          const hadPrev = k in prevState.seriesDanmakuBindings;
          const hasNext = k in appliedSeriesDanmakuBindings;
          if (hadPrev && !hasNext) {
            if (!likelyEviction) {
              const prevBoundAt = prevState.seriesDanmakuBindings[k]?.boundAt || 0;
              touchConfigMapEntry(
                'seriesDanmakuBindings',
                k,
                Date.now(),
                prevBoundAt > 0 ? prevBoundAt + 1 : undefined
              );
              persistedSyncRelevant = true;
            }
          } else if (
            hasNext &&
            JSON.stringify(prevState.seriesDanmakuBindings[k]) !==
              JSON.stringify(appliedSeriesDanmakuBindings[k])
          ) {
            clearConfigMapEntry('seriesDanmakuBindings', k);
            persistedSyncRelevant = true;
          }
        }
      }
      if (appliedSkipSegments !== undefined) {
        const prevKeys = Object.keys(prevState.skipSegments);
        const nextKeys = Object.keys(appliedSkipSegments);
        const likelyEviction =
          prevKeys.length >= PLAYER_DICTIONARY_CAPS.skipSegments &&
          nextKeys.length >= PLAYER_DICTIONARY_CAPS.skipSegments;
        const allKeys = new Set([...prevKeys, ...nextKeys]);
        for (const k of allKeys) {
          const hadPrev = k in prevState.skipSegments;
          const hasNext = k in appliedSkipSegments;
          if (hadPrev && !hasNext) {
            if (!likelyEviction) {
              const prevUpdatedAt = prevState.skipSegments[k]?.updatedAt || 0;
              touchConfigMapEntry(
                'skipSegments',
                k,
                Date.now(),
                prevUpdatedAt > 0 ? prevUpdatedAt + 1 : undefined
              );
              persistedSyncRelevant = true;
            }
          } else if (
            hasNext &&
            JSON.stringify(prevState.skipSegments[k]) !== JSON.stringify(appliedSkipSegments[k])
          ) {
            clearConfigMapEntry('skipSegments', k);
            persistedSyncRelevant = true;
          }
        }
      }
      if (persistedSyncRelevant) {
        notifyLocalConfigMutated('osd_overlay_player_sync');
      }
    }
  },
}));
