// src/services/configSyncMeta.ts
// 零 Store 依赖的配置同步元数据模块：管理各配置分节的修改时间戳、删除墓碑、同步应用抑制锁与变更订阅。

export type ConfigSectionKey =
  | 'danmakuSettings'
  | 'globalProxyConfig'
  | 'streamSpeedTestConfig'
  | 'engineType'
  | 'skipSettings'
  | 'playerPreferences'
  | 'embyHostCollectorSettings'
  | 'playbackSyncSettings';

export type ConfigSectionTimestamps = Partial<Record<ConfigSectionKey, number>>;

/**
 * 各全局复合配置分节内部的字段级最后修改时间戳（ms）：
 * - 键为字段路径（如 `'subScale'`、`'colorAdjust.brightness'`、`'skipOutroAction'`）；
 * - 特殊键 `'__base'` 记录从旧版整节时间戳（v2 `sectionUpdatedAt`）平滑升级时的未改动字段基线水位，
 *   确保仅修改单个字段时绝不虚高同分节其余未修改字段的时间戳。
 */
export type ConfigFieldTimestamps = Partial<Record<ConfigSectionKey, Record<string, number>>>;

export interface BlockedWordSyncEntry {
  state: 'added' | 'removed';
  updatedAt: number;
}

/** 弹幕屏蔽词逐词因果状态表（支持多端并发增删词取并集且删词不复活，removed 项遵循 90 天 TTL） */
export type BlockedWordTimestamps = Record<string, BlockedWordSyncEntry>;

export type ConfigMapName =
  | 'videoLayouts'
  | 'itemOffsets'
  | 'seriesOffsets'
  | 'danmakuBindings'
  | 'seriesDanmakuBindings'
  | 'skipSegments'
  | 'watchHistory';

export interface ConfigMapEntryTimestamps {
  videoLayouts?: Record<string, number>;
  itemOffsets?: Record<string, number>;
  seriesOffsets?: Record<string, number>;
  /** 解绑弹幕（unbindDanmaku）的删除时间戳，防止多端合并复活 */
  danmakuBindings?: Record<string, number>;
  /** 剧集级弹幕绑定的删除时间戳，防止多端合并复活 */
  seriesDanmakuBindings?: Record<string, number>;
  /** 清空片头片尾（clearSkipSegment）的删除时间戳，防止多端合并复活 */
  skipSegments?: Record<string, number>;
  /** 删除本地观影账本记录的删除时间戳，防止多端 WebDAV 合并复活 */
  watchHistory?: Record<string, number>;
}

export interface DeletedItemTombstone {
  /** 被删除条目的 ID */
  id: string;
  /** 规范化语义匹配键（Emby 服务器为 primaryUrl___username，弹幕节点为 baseUrl） */
  key: string;
  /** 删除时间戳（ms） */
  deletedAt: number;
}

export interface ConfigTombstones {
  servers?: DeletedItemTombstone[];
  danmuServers?: DeletedItemTombstone[];
}

export type TombstoneKind = keyof ConfigTombstones;

const SECTION_TS_STORAGE_KEY = 'nocta_config_section_timestamps_v1';
const FIELD_TS_STORAGE_KEY = 'nocta_config_field_timestamps_v1';
const BLOCKED_WORDS_META_STORAGE_KEY = 'nocta_config_blocked_words_meta_v1';
const MAP_ENTRY_TS_STORAGE_KEY = 'nocta_config_map_entry_timestamps_v1';
const TOMBSTONES_STORAGE_KEY = 'nocta_config_tombstones_v1';

/** 删除墓碑保留时长（90 天），防止同步文件无限膨胀 */
export const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export const ALL_CONFIG_SECTION_KEYS: ConfigSectionKey[] = [
  'danmakuSettings',
  'globalProxyConfig',
  'streamSpeedTestConfig',
  'engineType',
  'skipSettings',
  'playerPreferences',
  'embyHostCollectorSettings',
  'playbackSyncSettings',
];

const ALL_MAP_NAMES: ConfigMapName[] = [
  'videoLayouts',
  'itemOffsets',
  'seriesOffsets',
  'danmakuBindings',
  'seriesDanmakuBindings',
  'skipSegments',
  'watchHistory',
];

type MutationListener = (reason: string) => void;

const mutationListeners = new Set<MutationListener>();
let syncApplySuppressionDepth = 0;
let localConfigMutationSeq = 0;

/**
 * 判断当前是否处于 macOS 原生全屏 OSD 独立浮层窗口（?osd=1）。
 * 浮层窗口严禁直接写盘或发起配置同步请求，所有持久化均由主窗口统一处理。
 */
export function isOsdOverlayWindow(): boolean {
  try {
    if (typeof window === 'undefined' || !window.location) return false;
    return new URLSearchParams(window.location.search).get('osd') === '1';
  } catch {
    return false;
  }
}

function hasLocalStorage(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
  } catch {
    return false;
  }
}

function readJsonStorage<T>(key: string, fallback: T): T {
  if (!hasLocalStorage()) return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key: string, value: unknown): void {
  if (!hasLocalStorage() || isOsdOverlayWindow()) return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    console.warn(`[configSyncMeta] 写入 ${key} 失败:`, e);
  }
}

function sanitizeTimestamp(val: unknown): number | undefined {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.floor(num);
}

export function sanitizeSectionTimestamps(
  raw?: ConfigSectionTimestamps | null
): ConfigSectionTimestamps {
  if (!raw || typeof raw !== 'object') return {};
  const result: ConfigSectionTimestamps = {};
  for (const k of ALL_CONFIG_SECTION_KEYS) {
    const ts = sanitizeTimestamp(raw[k]);
    if (ts !== undefined) {
      result[k] = ts;
    }
  }
  return result;
}

export function sanitizeFieldTimestamps(
  raw?: ConfigFieldTimestamps | null
): ConfigFieldTimestamps {
  if (!raw || typeof raw !== 'object') return {};
  const result: ConfigFieldTimestamps = {};
  for (const section of ALL_CONFIG_SECTION_KEYS) {
    const secMap = raw[section];
    if (!secMap || typeof secMap !== 'object' || Array.isArray(secMap)) continue;
    const cleanSec: Record<string, number> = {};
    for (const [rawKey, rawTs] of Object.entries(secMap)) {
      const fieldKey = rawKey.trim();
      if (!fieldKey) continue;
      if (fieldKey === '__base') {
        const num = Number(rawTs);
        if (Number.isFinite(num) && num > 0) {
          cleanSec.__base = Math.floor(num);
        }
        continue;
      }
      const ts = sanitizeTimestamp(rawTs);
      if (ts !== undefined) {
        cleanSec[fieldKey] = ts;
      }
    }
    if (Object.keys(cleanSec).length > 0) {
      result[section] = cleanSec;
    }
  }
  return result;
}

export function sanitizeBlockedWordTimestamps(
  raw?: BlockedWordTimestamps | null,
  now: number = Date.now()
): BlockedWordTimestamps {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const cutoff = now - TOMBSTONE_TTL_MS;
  const result: BlockedWordTimestamps = {};
  for (const [rawWord, rawEntry] of Object.entries(raw)) {
    const word = rawWord.trim();
    if (!word || !rawEntry || typeof rawEntry !== 'object') continue;
    const state = rawEntry.state;
    if (state !== 'added' && state !== 'removed') continue;
    const updatedAt = sanitizeTimestamp(rawEntry.updatedAt);
    if (updatedAt === undefined) continue;
    if (state === 'removed' && updatedAt < cutoff) continue;
    const existing = result[word];
    if (!existing || updatedAt > existing.updatedAt) {
      result[word] = { state, updatedAt };
    }
  }
  return result;
}

export function sanitizeMapEntryTimestamps(
  raw?: ConfigMapEntryTimestamps | null,
  now: number = Date.now()
): ConfigMapEntryTimestamps {
  if (!raw || typeof raw !== 'object') return {};
  const cutoff = now - TOMBSTONE_TTL_MS;
  const result: ConfigMapEntryTimestamps = {};
  for (const mapName of ALL_MAP_NAMES) {
    const source = raw[mapName];
    if (!source || typeof source !== 'object') continue;
    const isDeleteOnlyMap =
      mapName === 'danmakuBindings' ||
      mapName === 'seriesDanmakuBindings' ||
      mapName === 'skipSegments' ||
      mapName === 'watchHistory';
    const cleanMap: Record<string, number> = {};
    for (const [entryKey, tsRaw] of Object.entries(source)) {
      const ts = sanitizeTimestamp(tsRaw);
      if (!entryKey || ts === undefined) continue;
      if (isDeleteOnlyMap && ts < cutoff) continue;
      cleanMap[entryKey] = ts;
    }
    if (Object.keys(cleanMap).length > 0) {
      result[mapName] = cleanMap;
    }
  }
  return result;
}

export function sanitizeTombstoneList(
  list?: DeletedItemTombstone[] | null,
  now: number = Date.now()
): DeletedItemTombstone[] {
  if (!Array.isArray(list) || list.length === 0) return [];
  const cutoff = now - TOMBSTONE_TTL_MS;
  const dedup = new Map<string, DeletedItemTombstone>();

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const key = typeof item.key === 'string' ? item.key.trim().toLowerCase() : '';
    const deletedAt = sanitizeTimestamp(item.deletedAt);
    if ((!id && !key) || !deletedAt || deletedAt < cutoff) continue;

    const dedupKey = id ? `id:${id}` : `key:${key}`;
    const existing = dedup.get(dedupKey);
    if (!existing || deletedAt > existing.deletedAt) {
      dedup.set(dedupKey, {
        id,
        key: key || existing?.key || '',
        deletedAt,
      });
    } else if (existing && !existing.key && key) {
      dedup.set(dedupKey, { ...existing, key });
    }
  }

  return Array.from(dedup.values()).sort((a, b) => b.deletedAt - a.deletedAt);
}

export function sanitizeTombstones(
  raw?: ConfigTombstones | null,
  now: number = Date.now()
): ConfigTombstones {
  if (!raw || typeof raw !== 'object') return {};
  const servers = sanitizeTombstoneList(raw.servers, now);
  const danmuServers = sanitizeTombstoneList(raw.danmuServers, now);
  const result: ConfigTombstones = {};
  if (servers.length > 0) result.servers = servers;
  if (danmuServers.length > 0) result.danmuServers = danmuServers;
  return result;
}

let cachedSectionTs: ConfigSectionTimestamps = sanitizeSectionTimestamps(
  readJsonStorage<ConfigSectionTimestamps>(SECTION_TS_STORAGE_KEY, {})
);
let cachedFieldTs: ConfigFieldTimestamps = sanitizeFieldTimestamps(
  readJsonStorage<ConfigFieldTimestamps>(FIELD_TS_STORAGE_KEY, {})
);
let cachedBlockedWordTs: BlockedWordTimestamps = sanitizeBlockedWordTimestamps(
  readJsonStorage<BlockedWordTimestamps>(BLOCKED_WORDS_META_STORAGE_KEY, {})
);
let cachedMapEntryTs: ConfigMapEntryTimestamps = sanitizeMapEntryTimestamps(
  readJsonStorage<ConfigMapEntryTimestamps>(MAP_ENTRY_TS_STORAGE_KEY, {})
);
let cachedTombstones: ConfigTombstones = sanitizeTombstones(
  readJsonStorage<ConfigTombstones>(TOMBSTONES_STORAGE_KEY, {})
);

/**
 * 在同步/导入回写本地 Stores 期间抑制时间戳自增与自动同步重入
 */
export function runWithSyncApplySuppression<T>(fn: () => T): T {
  syncApplySuppressionDepth += 1;
  try {
    return fn();
  } finally {
    syncApplySuppressionDepth = Math.max(0, syncApplySuppressionDepth - 1);
  }
}

export function isApplyingSyncedConfig(): boolean {
  return syncApplySuppressionDepth > 0;
}

export function registerLocalConfigMutationListener(listener: MutationListener): () => void {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
}

export function getLocalConfigMutationSeq(): number {
  return localConfigMutationSeq;
}

export function notifyLocalConfigMutated(reason: string): void {
  if (isApplyingSyncedConfig() || isOsdOverlayWindow()) return;
  localConfigMutationSeq += 1;
  mutationListeners.forEach((listener) => {
    try {
      listener(reason);
    } catch (err) {
      console.warn('[configSyncMeta] mutation listener error:', err);
    }
  });
}

export function touchConfigSection(section: ConfigSectionKey, ts: number = Date.now()): number {
  if (isApplyingSyncedConfig() || isOsdOverlayWindow()) {
    return cachedSectionTs[section] || 0;
  }
  const nextTs = Math.max(ts, (cachedSectionTs[section] || 0) + 1);
  cachedSectionTs = {
    ...cachedSectionTs,
    [section]: nextTs,
  };
  writeJsonStorage(SECTION_TS_STORAGE_KEY, cachedSectionTs);

  if (cachedFieldTs[section]) {
    const nextSecFields: Record<string, number> = { __base: nextTs };
    for (const [k, v] of Object.entries(cachedFieldTs[section]!)) {
      if (k !== '__base' && v > nextTs) {
        nextSecFields[k] = v;
      }
    }
    cachedFieldTs = {
      ...cachedFieldTs,
      [section]: nextSecFields,
    };
    writeJsonStorage(FIELD_TS_STORAGE_KEY, cachedFieldTs);
  }
  return nextTs;
}

/**
 * 精确推进复合配置分节内指定字段路径的修改时间戳：
 * - 若该分节此前仅有旧版整节时间戳（v2 `sectionUpdatedAt`），自动将旧时间戳冻结到 `__base`，
 *   保证未修改字段保持旧水位、不因单字段改动而虚高并覆盖他端并发修改；
 * - 同步推进 `sectionUpdatedAt[section]` 以向后兼容 v1/v2 客户端。
 */
export function touchConfigFields(
  section: ConfigSectionKey,
  fieldPaths: string[],
  ts: number = Date.now()
): number {
  if (isApplyingSyncedConfig() || isOsdOverlayWindow()) {
    return cachedSectionTs[section] || 0;
  }
  const cleanPaths = Array.from(
    new Set(fieldPaths.map((p) => p.trim()).filter((p) => p.length > 0 && p !== '__base'))
  );
  if (cleanPaths.length === 0) {
    return cachedSectionTs[section] || 0;
  }

  const prevSecTs = cachedSectionTs[section] || 0;
  const prevFields = cachedFieldTs[section];
  let maxPrevFieldTs = prevSecTs;
  if (prevFields) {
    for (const p of cleanPaths) {
      if ((prevFields[p] || 0) > maxPrevFieldTs) {
        maxPrevFieldTs = prevFields[p];
      }
    }
  }
  const nextTs = Math.max(Math.floor(ts), maxPrevFieldTs + 1);

  const nextSecFields: Record<string, number> = prevFields ? { ...prevFields } : {};
  if (!prevFields && prevSecTs > 0) {
    nextSecFields.__base = prevSecTs;
  }
  for (const p of cleanPaths) {
    nextSecFields[p] = nextTs;
  }

  cachedFieldTs = {
    ...cachedFieldTs,
    [section]: nextSecFields,
  };
  writeJsonStorage(FIELD_TS_STORAGE_KEY, cachedFieldTs);

  const nextSecOverall = Math.max(prevSecTs, nextTs);
  cachedSectionTs = {
    ...cachedSectionTs,
    [section]: nextSecOverall,
  };
  writeJsonStorage(SECTION_TS_STORAGE_KEY, cachedSectionTs);

  return nextTs;
}

/**
 * 记录弹幕屏蔽词集合的增量添加与删除时间戳（支持多端 OR-Set 并集合并与删词防复活）。
 */
export function recordBlockedWordsDiff(
  prevWords: readonly string[] | undefined,
  nextWords: readonly string[] | undefined,
  ts: number = Date.now()
): void {
  if (isApplyingSyncedConfig() || isOsdOverlayWindow()) return;

  const prevSet = new Set((prevWords || []).map((w) => w.trim()).filter(Boolean));
  const nextSet = new Set((nextWords || []).map((w) => w.trim()).filter(Boolean));

  const added: string[] = [];
  const removed: string[] = [];
  for (const w of nextSet) {
    if (!prevSet.has(w)) added.push(w);
  }
  for (const w of prevSet) {
    if (!nextSet.has(w)) removed.push(w);
  }
  if (added.length === 0 && removed.length === 0) return;

  const baseNow = Math.floor(ts);
  const secBaseline = cachedSectionTs.danmakuSettings || 0;
  const nextMap: BlockedWordTimestamps = sanitizeBlockedWordTimestamps(cachedBlockedWordTs, baseNow);

  for (const w of added) {
    const prevAt = nextMap[w]?.updatedAt || 0;
    nextMap[w] = {
      state: 'added',
      updatedAt: Math.max(baseNow, prevAt + 1, secBaseline + 1),
    };
  }
  for (const w of removed) {
    const prevAt = nextMap[w]?.updatedAt || 0;
    nextMap[w] = {
      state: 'removed',
      updatedAt: Math.max(baseNow, prevAt + 1, secBaseline + 1),
    };
  }

  cachedBlockedWordTs = nextMap;
  writeJsonStorage(BLOCKED_WORDS_META_STORAGE_KEY, cachedBlockedWordTs);
}

export function touchConfigMapEntry(
  mapName: ConfigMapName,
  entryKey: string,
  ts: number = Date.now(),
  minTimestamp?: number
): number {
  if (!entryKey || isApplyingSyncedConfig() || isOsdOverlayWindow()) {
    return cachedMapEntryTs[mapName]?.[entryKey] || 0;
  }
  const prevMap = cachedMapEntryTs[mapName] || {};
  const floor =
    typeof minTimestamp === 'number' && Number.isFinite(minTimestamp) && minTimestamp > 0
      ? Math.floor(minTimestamp)
      : 0;
  const nextTs = Math.max(ts, (prevMap[entryKey] || 0) + 1, floor);
  cachedMapEntryTs = {
    ...cachedMapEntryTs,
    [mapName]: {
      ...prevMap,
      [entryKey]: nextTs,
    },
  };
  writeJsonStorage(MAP_ENTRY_TS_STORAGE_KEY, cachedMapEntryTs);
  return nextTs;
}

export function clearConfigMapEntry(mapName: ConfigMapName, entryKey: string): void {
  if (!entryKey || isApplyingSyncedConfig() || isOsdOverlayWindow()) return;
  const prevMap = cachedMapEntryTs[mapName];
  if (!prevMap || !(entryKey in prevMap)) return;
  const nextMap = { ...prevMap };
  delete nextMap[entryKey];
  cachedMapEntryTs = { ...cachedMapEntryTs };
  if (Object.keys(nextMap).length > 0) {
    cachedMapEntryTs[mapName] = nextMap;
  } else {
    delete cachedMapEntryTs[mapName];
  }
  writeJsonStorage(MAP_ENTRY_TS_STORAGE_KEY, cachedMapEntryTs);
}

export function recordDeletedTombstone(
  kind: TombstoneKind,
  entry: { id?: string; key?: string; deletedAt?: number; minTimestamp?: number }
): void {
  if (isApplyingSyncedConfig() || isOsdOverlayWindow()) return;
  const id = (entry.id || '').trim();
  const key = (entry.key || '').trim().toLowerCase();
  if (!id && !key) return;

  const prevList = cachedTombstones[kind] || [];
  let prevMax = 0;
  for (const item of prevList) {
    if ((id && item.id === id) || (key && item.key === key)) {
      if (item.deletedAt > prevMax) prevMax = item.deletedAt;
    }
  }
  const floor =
    typeof entry.minTimestamp === 'number' &&
    Number.isFinite(entry.minTimestamp) &&
    entry.minTimestamp > 0
      ? Math.floor(entry.minTimestamp)
      : 0;
  const baseNow = entry.deletedAt || Date.now();
  const deletedAt = Math.max(baseNow, prevMax + 1, floor);
  const nextList = sanitizeTombstoneList(
    [...prevList, { id, key, deletedAt }],
    Date.now()
  );

  cachedTombstones = {
    ...cachedTombstones,
    [kind]: nextList,
  };
  if (nextList.length === 0) {
    delete cachedTombstones[kind];
  }
  writeJsonStorage(TOMBSTONES_STORAGE_KEY, cachedTombstones);
}

export function getMaxMatchingTombstoneTimestamp(
  kind: TombstoneKind,
  match: { id?: string; key?: string }
): number {
  const prevList = cachedTombstones[kind];
  if (!prevList || prevList.length === 0) return 0;
  const id = (match.id || '').trim();
  const key = (match.key || '').trim().toLowerCase();
  if (!id && !key) return 0;

  let maxTs = 0;
  for (const item of prevList) {
    if ((id && item.id && item.id === id) || (key && item.key && item.key === key)) {
      if (item.deletedAt > maxTs) {
        maxTs = item.deletedAt;
      }
    }
  }
  return maxTs;
}

export function clearDeletedTombstone(
  kind: TombstoneKind,
  match: { id?: string; key?: string }
): void {
  if (isApplyingSyncedConfig() || isOsdOverlayWindow()) return;
  const prevList = cachedTombstones[kind];
  if (!prevList || prevList.length === 0) return;

  const id = (match.id || '').trim();
  const key = (match.key || '').trim().toLowerCase();
  if (!id && !key) return;

  const nextList = prevList.filter((item) => {
    if (id && item.id && item.id === id) return false;
    if (key && item.key && item.key === key) return false;
    return true;
  });

  if (nextList.length === prevList.length) return;
  cachedTombstones = { ...cachedTombstones };
  if (nextList.length > 0) {
    cachedTombstones[kind] = nextList;
  } else {
    delete cachedTombstones[kind];
  }
  writeJsonStorage(TOMBSTONES_STORAGE_KEY, cachedTombstones);
}

export function getSectionTimestampsSnapshot(): ConfigSectionTimestamps {
  return { ...cachedSectionTs };
}

export function getFieldTimestampsSnapshot(): ConfigFieldTimestamps {
  const clean = sanitizeFieldTimestamps(cachedFieldTs);
  const result: ConfigFieldTimestamps = {};
  for (const sec of ALL_CONFIG_SECTION_KEYS) {
    if (clean[sec]) {
      result[sec] = { ...clean[sec]! };
    }
  }
  return result;
}

export function getBlockedWordTimestampsSnapshot(now: number = Date.now()): BlockedWordTimestamps {
  const clean = sanitizeBlockedWordTimestamps(cachedBlockedWordTs, now);
  const result: BlockedWordTimestamps = {};
  for (const [w, entry] of Object.entries(clean)) {
    result[w] = { ...entry };
  }
  return result;
}

export function getMapEntryTimestampsSnapshot(now: number = Date.now()): ConfigMapEntryTimestamps {
  const clean = sanitizeMapEntryTimestamps(cachedMapEntryTs, now);
  const result: ConfigMapEntryTimestamps = {};
  for (const mapName of ALL_MAP_NAMES) {
    if (clean[mapName]) {
      result[mapName] = { ...clean[mapName] };
    }
  }
  return result;
}

export function getTombstonesSnapshot(now: number = Date.now()): ConfigTombstones {
  return sanitizeTombstones(cachedTombstones, now);
}

export function replaceSyncMetaSnapshots(meta: {
  sectionUpdatedAt?: ConfigSectionTimestamps;
  fieldUpdatedAt?: ConfigFieldTimestamps;
  blockedWordUpdatedAt?: BlockedWordTimestamps;
  mapEntryUpdatedAt?: ConfigMapEntryTimestamps;
  tombstones?: ConfigTombstones;
}): void {
  if (isOsdOverlayWindow()) return;
  if (meta.sectionUpdatedAt !== undefined) {
    cachedSectionTs = sanitizeSectionTimestamps(meta.sectionUpdatedAt);
    writeJsonStorage(SECTION_TS_STORAGE_KEY, cachedSectionTs);
  }
  if (meta.fieldUpdatedAt !== undefined) {
    cachedFieldTs = sanitizeFieldTimestamps(meta.fieldUpdatedAt);
    writeJsonStorage(FIELD_TS_STORAGE_KEY, cachedFieldTs);
  }
  if (meta.blockedWordUpdatedAt !== undefined) {
    cachedBlockedWordTs = sanitizeBlockedWordTimestamps(meta.blockedWordUpdatedAt);
    writeJsonStorage(BLOCKED_WORDS_META_STORAGE_KEY, cachedBlockedWordTs);
  }
  if (meta.mapEntryUpdatedAt !== undefined) {
    cachedMapEntryTs = sanitizeMapEntryTimestamps(meta.mapEntryUpdatedAt);
    writeJsonStorage(MAP_ENTRY_TS_STORAGE_KEY, cachedMapEntryTs);
  }
  if (meta.tombstones !== undefined) {
    cachedTombstones = sanitizeTombstones(meta.tombstones);
    writeJsonStorage(TOMBSTONES_STORAGE_KEY, cachedTombstones);
  }
}
