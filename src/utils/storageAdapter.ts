import { isOsdOverlayWindow } from '../services/configSyncMeta.ts';

/**
 * 播放器持久化字典容量上限（无墓碑安全裁剪，不触发同步删除）。
 */
export const PLAYER_DICTIONARY_CAPS = {
  danmakuBindings: 2000,
  seriesDanmakuBindings: 1000,
  skipSegments: 2000,
  videoLayouts: 2000,
  itemOffsets: 2000,
  seriesOffsets: 1000,
} as const;

function getSafeStorage(): Storage | null {
  try {
    if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
      return null;
    }
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readStorageRaw(key: string): string | null {
  const storage = getSafeStorage();
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function readStorageJson<T>(key: string, fallback: T): T {
  const raw = readStorageRaw(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 同步写入原始字符串。
 * 在 macOS 全屏独立透明 OSD 浮层 (?osd=1) 窗口内硬拦截一切写盘操作。
 */
export function writeStorageRaw(key: string, value: string): boolean {
  if (isOsdOverlayWindow()) return false;
  const storage = getSafeStorage();
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function writeStorageJson(key: string, value: unknown): boolean {
  if (isOsdOverlayWindow()) return false;
  try {
    return writeStorageRaw(key, JSON.stringify(value));
  } catch {
    return false;
  }
}

export function removeStorageKey(key: string): boolean {
  if (isOsdOverlayWindow()) return false;
  const storage = getSafeStorage();
  if (!storage) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export interface DebouncedStorageWriter<T> {
  schedule: (value: T) => void;
  flush: () => boolean;
  cancel: () => void;
}

export function createDebouncedStorageWriter<T>(
  key: string,
  delayMs: number,
  serialize: (value: T) => string = (value) => JSON.stringify(value),
  options?: { flushOnUnload?: boolean }
): DebouncedStorageWriter<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hasPending = false;
  let pendingValue: T | undefined;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    hasPending = false;
    pendingValue = undefined;
  };

  const flush = (): boolean => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!hasPending) return false;
    const value = pendingValue as T;
    hasPending = false;
    pendingValue = undefined;
    if (isOsdOverlayWindow()) return false;
    try {
      return writeStorageRaw(key, serialize(value));
    } catch {
      return false;
    }
  };

  const schedule = (value: T) => {
    if (isOsdOverlayWindow()) {
      cancel();
      return;
    }
    hasPending = true;
    pendingValue = value;
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      flush();
    }, delayMs);
  };

  if (
    options?.flushOnUnload !== false &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    const handleUnload = () => {
      flush();
    };
    window.addEventListener('beforeunload', handleUnload);
    window.addEventListener('pagehide', handleUnload);
  }

  return { schedule, flush, cancel };
}

/**
 * 纯函数无墓碑容量裁剪：按条目时间戳保留最新的 maxEntries 项。
 * 时间戳相同时优先保留较晚出现的键（贴合插入顺序 LRU 语义）。
 * 严禁调用 touchConfigMapEntry 生成跨端删除墓碑。
 */
export function pruneRecordByTimestamp<T>(
  record: Record<string, T>,
  maxEntries: number,
  getTimestamp: (value: T) => number
): Record<string, T> {
  const keys = Object.keys(record);
  const limit = Math.max(0, Math.floor(maxEntries));
  if (keys.length <= limit) return record;
  if (limit === 0) return {};

  const ranked = keys.map((key, index) => {
    const rawTs = getTimestamp(record[key]);
    const ts = Number.isFinite(rawTs) ? rawTs : 0;
    return { key, ts, index };
  });

  ranked.sort((a, b) => {
    if (b.ts !== a.ts) return b.ts - a.ts;
    return b.index - a.index;
  });

  const keepSet = new Set(ranked.slice(0, limit).map((entry) => entry.key));
  const next: Record<string, T> = {};
  for (const key of keys) {
    if (keepSet.has(key)) {
      next[key] = record[key];
    }
  }
  return next;
}

/**
 * 纯函数无墓碑容量裁剪：按插入顺序保留末尾最新的 maxEntries 项。
 * 严禁调用 touchConfigMapEntry 生成跨端删除墓碑。
 */
export function pruneRecordMaxEntries<T>(
  record: Record<string, T>,
  maxEntries: number
): Record<string, T> {
  const keys = Object.keys(record);
  const limit = Math.max(0, Math.floor(maxEntries));
  if (keys.length <= limit) return record;
  if (limit === 0) return {};

  const next: Record<string, T> = {};
  for (const key of keys.slice(keys.length - limit)) {
    next[key] = record[key];
  }
  return next;
}
