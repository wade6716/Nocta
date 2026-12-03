// src/stores/usePlaybackSyncStore.ts
// 跨 Emby 服务器播放进度同步状态 Store（零循环依赖：不导入 useAuthStore；严格拦截 ?osd=1 浮层写盘）

import { create } from 'zustand';
import {
  DEFAULT_PLAYBACK_SYNC_SETTINGS,
  normalizePlaybackSyncSettings,
  type CrossServerSyncMode,
  type PlaybackSyncSettings,
  type SourceMediaIdentity,
} from '../services/crossServerProgressMatcher';
import {
  isOsdOverlayWindow,
  notifyLocalConfigMutated,
  touchConfigSection,
} from '../services/configSyncMeta';

export type CrossServerMatchMethod =
  | 'cache'
  | 'provider_id'
  | 'series_provider_id'
  | 'title_year';

export interface CachedCrossServerMapping {
  targetItemIds: string[];
  matchedBy: CrossServerMatchMethod;
  updatedAt: number;
}

export interface ServerWriteCapability {
  userDataApiSupported: boolean;
  checkedAt: number;
}

export interface PendingCrossServerSyncTask {
  id: string;
  sourceServerKey: string;
  sourceServerName: string;
  targetServerKey: string;
  targetServerName: string;
  sourceIdentity: SourceMediaIdentity;
  positionSeconds: number;
  durationSeconds?: number;
  completed: boolean;
  timestampMs: number;
  attempts: number;
  lastError?: string;
}

export interface CrossServerSyncLogEntry {
  id: string;
  at: number;
  direction: 'push' | 'pull';
  mediaTitle: string;
  episodeTag?: string;
  sourceServerName: string;
  targetServerName: string;
  positionSeconds: number;
  completed: boolean;
  matchedBy?: CrossServerMatchMethod;
  status: 'success' | 'skipped' | 'queued' | 'failed';
  detail?: string;
}

interface PersistedRuntimeState {
  itemMappings: Record<string, CachedCrossServerMapping>;
  serverCapabilities: Record<string, ServerWriteCapability>;
  pendingTasks: PendingCrossServerSyncTask[];
  recentLogs: CrossServerSyncLogEntry[];
}

interface PlaybackSyncStoreState {
  settings: PlaybackSyncSettings;
  itemMappings: Record<string, CachedCrossServerMapping>;
  serverCapabilities: Record<string, ServerWriteCapability>;
  pendingTasks: PendingCrossServerSyncTask[];
  recentLogs: CrossServerSyncLogEntry[];
  isFlushingQueue: boolean;

  // User-facing settings mutations (trigger config sync meta)
  setEnabled: (enabled: boolean) => void;
  setServerMode: (serverKey: string, mode: CrossServerSyncMode) => void;
  updateSettings: (partial: Partial<PlaybackSyncSettings>) => void;
  replaceSettings: (settings: PlaybackSyncSettings) => void;

  // Runtime cache & telemetry mutations (local only, never trigger cloud config sync)
  getMapping: (cacheKey: string) => CachedCrossServerMapping | null;
  setMapping: (cacheKey: string, mapping: Omit<CachedCrossServerMapping, 'updatedAt'>) => void;
  setMappingsBatch: (
    entries: Array<{ key: string; targetItemIds: string[]; matchedBy: CrossServerMatchMethod }>
  ) => void;
  deleteMapping: (cacheKey: string) => void;
  clearAllMappings: () => void;

  setServerCapability: (serverKey: string, userDataApiSupported: boolean) => void;
  upsertPendingTask: (task: PendingCrossServerSyncTask) => void;
  removePendingTask: (taskId: string) => void;
  removePendingTasksForPair: (
    sourceServerKey: string,
    targetServerKey: string,
    sourceItemId: string,
    upToTimestampMs: number
  ) => void;
  clearPendingTasks: () => void;
  setFlushingQueue: (flushing: boolean) => void;

  appendLog: (entry: Omit<CrossServerSyncLogEntry, 'id' | 'at'> & { at?: number }) => void;
  clearLogs: () => void;
}

const SETTINGS_STORAGE_KEY = 'nocta_playback_sync_settings_v1';
const RUNTIME_STORAGE_KEY = 'nocta_playback_sync_runtime_v1';
const MAPPING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_MAPPINGS = 2000;
const PENDING_TTL_MS = 72 * 60 * 60 * 1000;
const MAX_PENDING_TASKS = 50;
const MAX_LOGS = 50;

function hasLocalStorage(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
  } catch {
    return false;
  }
}

function loadInitialSettings(): PlaybackSyncSettings {
  if (!hasLocalStorage()) {
    return normalizePlaybackSyncSettings(DEFAULT_PLAYBACK_SYNC_SETTINGS);
  }
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return normalizePlaybackSyncSettings(DEFAULT_PLAYBACK_SYNC_SETTINGS);
    return normalizePlaybackSyncSettings(JSON.parse(raw));
  } catch {
    return normalizePlaybackSyncSettings(DEFAULT_PLAYBACK_SYNC_SETTINGS);
  }
}

function loadInitialRuntime(): PersistedRuntimeState {
  const empty: PersistedRuntimeState = {
    itemMappings: {},
    serverCapabilities: {},
    pendingTasks: [],
    recentLogs: [],
  };
  if (!hasLocalStorage()) return empty;
  try {
    const raw = window.localStorage.getItem(RUNTIME_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<PersistedRuntimeState>;
    const now = Date.now();

    const itemMappings: Record<string, CachedCrossServerMapping> = {};
    if (parsed.itemMappings && typeof parsed.itemMappings === 'object') {
      for (const [k, v] of Object.entries(parsed.itemMappings)) {
        if (
          v &&
          Array.isArray(v.targetItemIds) &&
          v.targetItemIds.length > 0 &&
          typeof v.updatedAt === 'number' &&
          now - v.updatedAt < MAPPING_TTL_MS
        ) {
          itemMappings[k] = v;
        }
      }
    }

    const serverCapabilities: Record<string, ServerWriteCapability> = {};
    if (parsed.serverCapabilities && typeof parsed.serverCapabilities === 'object') {
      for (const [k, v] of Object.entries(parsed.serverCapabilities)) {
        if (v && typeof v.userDataApiSupported === 'boolean' && typeof v.checkedAt === 'number') {
          serverCapabilities[k] = v;
        }
      }
    }

    const pendingTasks = Array.isArray(parsed.pendingTasks)
      ? parsed.pendingTasks
          .filter(
            (t) =>
              t &&
              typeof t.id === 'string' &&
              typeof t.timestampMs === 'number' &&
              now - t.timestampMs < PENDING_TTL_MS
          )
          .slice(0, MAX_PENDING_TASKS)
      : [];

    const recentLogs = Array.isArray(parsed.recentLogs)
      ? parsed.recentLogs.slice(0, MAX_LOGS)
      : [];

    return { itemMappings, serverCapabilities, pendingTasks, recentLogs };
  } catch {
    return empty;
  }
}

function persistSettings(settings: PlaybackSyncSettings): void {
  if (!hasLocalStorage() || isOsdOverlayWindow()) return;
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch (e) {
    console.warn('[usePlaybackSyncStore] 写入设置失败:', e);
  }
}

let runtimePersistTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePersistRuntime(getState: () => PlaybackSyncStoreState): void {
  if (!hasLocalStorage() || isOsdOverlayWindow()) return;
  if (runtimePersistTimer) return;
  runtimePersistTimer = setTimeout(() => {
    runtimePersistTimer = null;
    try {
      const s = getState();
      const payload: PersistedRuntimeState = {
        itemMappings: s.itemMappings,
        serverCapabilities: s.serverCapabilities,
        pendingTasks: s.pendingTasks,
        recentLogs: s.recentLogs,
      };
      window.localStorage.setItem(RUNTIME_STORAGE_KEY, JSON.stringify(payload));
    } catch (e) {
      console.warn('[usePlaybackSyncStore] 写入运行态缓存失败:', e);
    }
  }, 400);
}

function pruneMappings(
  map: Record<string, CachedCrossServerMapping>,
  now: number
): Record<string, CachedCrossServerMapping> {
  const entries = Object.entries(map).filter(([, v]) => now - v.updatedAt < MAPPING_TTL_MS);
  if (entries.length <= MAX_MAPPINGS) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, MAX_MAPPINGS));
}

const initialRuntime = loadInitialRuntime();

export const usePlaybackSyncStore = create<PlaybackSyncStoreState>((set, get) => ({
  settings: loadInitialSettings(),
  itemMappings: initialRuntime.itemMappings,
  serverCapabilities: initialRuntime.serverCapabilities,
  pendingTasks: initialRuntime.pendingTasks,
  recentLogs: initialRuntime.recentLogs,
  isFlushingQueue: false,

  setEnabled: (enabled) => {
    const prev = get().settings;
    const next = normalizePlaybackSyncSettings({ ...prev, enabled });
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    set({ settings: next });
    persistSettings(next);
    touchConfigSection('playbackSyncSettings');
    notifyLocalConfigMutated('playback_sync_settings');
  },

  setServerMode: (serverKey, mode) => {
    const cleanKey = serverKey.trim().toLowerCase();
    if (!cleanKey) return;
    const prev = get().settings;
    const next = normalizePlaybackSyncSettings({
      ...prev,
      serverModes: {
        ...prev.serverModes,
        [cleanKey]: mode,
      },
    });
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    set({ settings: next });
    persistSettings(next);
    touchConfigSection('playbackSyncSettings');
    notifyLocalConfigMutated('playback_sync_settings');
  },

  updateSettings: (partial) => {
    const prev = get().settings;
    const next = normalizePlaybackSyncSettings({
      ...prev,
      ...partial,
      serverModes: partial.serverModes
        ? { ...prev.serverModes, ...partial.serverModes }
        : prev.serverModes,
    });
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    set({ settings: next });
    persistSettings(next);
    touchConfigSection('playbackSyncSettings');
    notifyLocalConfigMutated('playback_sync_settings');
  },

  replaceSettings: (settings) => {
    const next = normalizePlaybackSyncSettings(settings);
    set({ settings: next });
    persistSettings(next);
    touchConfigSection('playbackSyncSettings');
    notifyLocalConfigMutated('playback_sync_settings');
  },

  getMapping: (cacheKey) => {
    const entry = get().itemMappings[cacheKey];
    if (!entry) return null;
    if (Date.now() - entry.updatedAt >= MAPPING_TTL_MS) {
      return null;
    }
    return entry;
  },

  setMapping: (cacheKey, mapping) => {
    if (!cacheKey || mapping.targetItemIds.length === 0) return;
    const now = Date.now();
    const next = pruneMappings(
      {
        ...get().itemMappings,
        [cacheKey]: {
          targetItemIds: Array.from(new Set(mapping.targetItemIds)),
          matchedBy: mapping.matchedBy,
          updatedAt: now,
        },
      },
      now
    );
    set({ itemMappings: next });
    schedulePersistRuntime(get);
  },

  setMappingsBatch: (entries) => {
    if (entries.length === 0) return;
    const now = Date.now();
    const merged: Record<string, CachedCrossServerMapping> = { ...get().itemMappings };
    for (const entry of entries) {
      if (!entry.key || entry.targetItemIds.length === 0) continue;
      merged[entry.key] = {
        targetItemIds: Array.from(new Set(entry.targetItemIds)),
        matchedBy: entry.matchedBy,
        updatedAt: now,
      };
    }
    set({ itemMappings: pruneMappings(merged, now) });
    schedulePersistRuntime(get);
  },

  deleteMapping: (cacheKey) => {
    const cur = get().itemMappings;
    if (!(cacheKey in cur)) return;
    const next = { ...cur };
    delete next[cacheKey];
    set({ itemMappings: next });
    schedulePersistRuntime(get);
  },

  clearAllMappings: () => {
    set({ itemMappings: {} });
    schedulePersistRuntime(get);
  },

  setServerCapability: (serverKey, userDataApiSupported) => {
    const cleanKey = serverKey.trim().toLowerCase();
    if (!cleanKey) return;
    set({
      serverCapabilities: {
        ...get().serverCapabilities,
        [cleanKey]: {
          userDataApiSupported,
          checkedAt: Date.now(),
        },
      },
    });
    schedulePersistRuntime(get);
  },

  upsertPendingTask: (task) => {
    const now = Date.now();
    const existing = get().pendingTasks.filter(
      (t) =>
        now - t.timestampMs < PENDING_TTL_MS &&
        !(
          t.targetServerKey === task.targetServerKey &&
          t.sourceServerKey === task.sourceServerKey &&
          t.sourceIdentity.itemId === task.sourceIdentity.itemId
        )
    );
    const next = [task, ...existing].slice(0, MAX_PENDING_TASKS);
    set({ pendingTasks: next });
    schedulePersistRuntime(get);
  },

  removePendingTask: (taskId) => {
    const next = get().pendingTasks.filter((t) => t.id !== taskId);
    set({ pendingTasks: next });
    schedulePersistRuntime(get);
  },

  removePendingTasksForPair: (sourceServerKey, targetServerKey, sourceItemId, upToTimestampMs) => {
    const cur = get().pendingTasks;
    const next = cur.filter(
      (t) =>
        !(
          t.sourceServerKey === sourceServerKey &&
          t.targetServerKey === targetServerKey &&
          t.sourceIdentity.itemId === sourceItemId &&
          t.timestampMs <= upToTimestampMs
        )
    );
    if (next.length === cur.length) return;
    set({ pendingTasks: next });
    schedulePersistRuntime(get);
  },

  clearPendingTasks: () => {
    set({ pendingTasks: [] });
    schedulePersistRuntime(get);
  },

  setFlushingQueue: (flushing) => {
    set({ isFlushingQueue: flushing });
  },

  appendLog: (entry) => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const record: CrossServerSyncLogEntry = {
      ...entry,
      id,
      at: entry.at ?? Date.now(),
    };
    const next = [record, ...get().recentLogs].slice(0, MAX_LOGS);
    set({ recentLogs: next });
    schedulePersistRuntime(get);
  },

  clearLogs: () => {
    set({ recentLogs: [] });
    schedulePersistRuntime(get);
  },
}));
