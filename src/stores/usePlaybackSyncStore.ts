import { readStorageRaw, writeStorageRaw } from '../utils/storageAdapter';
// src/stores/usePlaybackSyncStore.ts
// 本地通用观影进度账本与同步配置 Store（零循环依赖：不导入 useAuthStore；严格拦截 ?osd=1 浮层写盘）

import { create } from 'zustand';
import {
  DEFAULT_PLAYBACK_SYNC_SETTINGS,
  MAX_WATCH_LEDGER_RECORDS,
  collectCanonicalRecordKeys,
  collectCanonicalTombstoneCheckKeys,
  mergeWatchHistoryLedgers,
  normalizePlaybackSyncSettings,
  pruneWatchLedger,
  sanitizeWatchRecord,
  upsertWatchRecordInLedger,
  type CanonicalWatchRecord,
  type PlaybackSyncSettings,
} from '../services/watchHistoryLedger';
import {
  clearConfigMapEntry,
  getMapEntryTimestampsSnapshot,
  isOsdOverlayWindow,
  notifyLocalConfigMutated,
  touchConfigFields,
  touchConfigMapEntry,
} from '../services/configSyncMeta';

interface PlaybackSyncStoreState {
  settings: PlaybackSyncSettings;
  /** 按规范媒体键索引的本地观影进度账本（单剧/单片一条最新记录，最多 500 条） */
  records: Record<string, CanonicalWatchRecord>;

  // 配置变更（触发配置同步元数据）
  setEnabled: (enabled: boolean) => void;
  updateSettings: (partial: Partial<PlaybackSyncSettings>) => void;
  replaceSettings: (settings: PlaybackSyncSettings) => void;

  // 观影进度账本变更
  upsertRecord: (
    record: CanonicalWatchRecord,
    options?: { triggerCloudSync?: boolean }
  ) => void;
  removeRecord: (key: string) => void;
  clearAllRecords: () => void;
  importRecords: (
    records: Record<string, CanonicalWatchRecord>,
    mode?: 'replace' | 'merge'
  ) => void;
}

const SETTINGS_STORAGE_KEY = 'nocta_playback_sync_settings_v2';
const LEGACY_SETTINGS_KEY = 'nocta_playback_sync_settings_v1';
const LEDGER_STORAGE_KEY = 'nocta_watch_history_ledger_v1';

function hasLocalStorage(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
  } catch {
    return false;
  }
}

function loadInitialSettings(): PlaybackSyncSettings {
  if (!hasLocalStorage()) {
    return { ...DEFAULT_PLAYBACK_SYNC_SETTINGS };
  }
  try {
    const raw =
      readStorageRaw(SETTINGS_STORAGE_KEY) ??
      readStorageRaw(LEGACY_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_PLAYBACK_SYNC_SETTINGS };
    return normalizePlaybackSyncSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PLAYBACK_SYNC_SETTINGS };
  }
}

function loadInitialRecords(): Record<string, CanonicalWatchRecord> {
  if (!hasLocalStorage()) return {};
  try {
    const raw = readStorageRaw(LEDGER_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const clean: Record<string, CanonicalWatchRecord> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const rec = sanitizeWatchRecord(v, k, 0);
      if (rec) {
        clean[rec.key] = rec;
      }
    }
    return pruneWatchLedger(clean, MAX_WATCH_LEDGER_RECORDS);
  } catch {
    return {};
  }
}

function persistSettings(settings: PlaybackSyncSettings): void {
  if (!hasLocalStorage() || isOsdOverlayWindow()) return;
  try {
    writeStorageRaw(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch (e) {
    console.warn('[usePlaybackSyncStore] 写入设置失败:', e);
  }
}

function persistRecordsImmediate(records: Record<string, CanonicalWatchRecord>): void {
  if (!hasLocalStorage() || isOsdOverlayWindow()) return;
  try {
    writeStorageRaw(LEDGER_STORAGE_KEY, JSON.stringify(records));
  } catch (e) {
    console.warn('[usePlaybackSyncStore] 写入观影进度账本失败:', e);
  }
}

export const usePlaybackSyncStore = create<PlaybackSyncStoreState>((set, get) => ({
  settings: loadInitialSettings(),
  records: loadInitialRecords(),

  setEnabled: (enabled) => {
    const prev = get().settings;
    const next = normalizePlaybackSyncSettings({ ...prev, enabled });
    if (prev.enabled === next.enabled) return;
    set({ settings: next });
    persistSettings(next);
    touchConfigFields('playbackSyncSettings', ['enabled']);
    notifyLocalConfigMutated('playback_sync_settings');
  },

  updateSettings: (partial) => {
    const prev = get().settings;
    const next = normalizePlaybackSyncSettings({ ...prev, ...partial });
    const changedKeys: string[] = [];
    if (prev.enabled !== next.enabled) changedKeys.push('enabled');
    if (prev.syncViaCloud !== next.syncViaCloud) changedKeys.push('syncViaCloud');
    if (prev.promptMode !== next.promptMode) changedKeys.push('promptMode');
    if (prev.syncEpisodes !== next.syncEpisodes) changedKeys.push('syncEpisodes');
    if (prev.syncMovies !== next.syncMovies) changedKeys.push('syncMovies');
    if (changedKeys.length === 0) return;

    set({ settings: next });
    persistSettings(next);
    touchConfigFields('playbackSyncSettings', changedKeys);
    notifyLocalConfigMutated('playback_sync_settings');
  },

  replaceSettings: (settings) => {
    const prev = get().settings;
    const next = normalizePlaybackSyncSettings(settings);
    const changedKeys: string[] = [];
    if (prev.enabled !== next.enabled) changedKeys.push('enabled');
    if (prev.syncViaCloud !== next.syncViaCloud) changedKeys.push('syncViaCloud');
    if (prev.promptMode !== next.promptMode) changedKeys.push('promptMode');
    if (prev.syncEpisodes !== next.syncEpisodes) changedKeys.push('syncEpisodes');
    if (prev.syncMovies !== next.syncMovies) changedKeys.push('syncMovies');

    set({ settings: next });
    persistSettings(next);
    if (changedKeys.length > 0) {
      touchConfigFields('playbackSyncSettings', changedKeys);
    }
    notifyLocalConfigMutated('playback_sync_settings');
  },

  upsertRecord: (record, options) => {
    if (isOsdOverlayWindow()) return;
    const state = get();
    const watchTombs = getMapEntryTimestampsSnapshot().watchHistory || {};
    let maxTombTs = watchTombs[(record.key || '').trim().toLowerCase()] || 0;
    for (const ck of collectCanonicalTombstoneCheckKeys(record)) {
      if ((watchTombs[ck] || 0) > maxTombTs) {
        maxTombTs = watchTombs[ck];
      }
    }
    const causalRecord: CanonicalWatchRecord =
      maxTombTs > 0 && record.updatedAt <= maxTombTs
        ? { ...record, updatedAt: maxTombTs + 1 }
        : record;
    const { next, finalKey, replacedKey } = upsertWatchRecordInLedger(
      state.records,
      causalRecord,
      MAX_WATCH_LEDGER_RECORDS
    );
    set({ records: next });
    persistRecordsImmediate(next);

    const savedRec = next[finalKey];
    const keysToClear = savedRec ? collectCanonicalTombstoneCheckKeys(savedRec) : [finalKey];
    if (replacedKey) keysToClear.push(replacedKey);
    for (const k of keysToClear) {
      clearConfigMapEntry('watchHistory', k);
    }

    if (options?.triggerCloudSync && state.settings.syncViaCloud) {
      notifyLocalConfigMutated('watch_history_ledger');
    }
  },

  removeRecord: (key) => {
    if (isOsdOverlayWindow()) return;
    const state = get();
    const removed = state.records[key];
    if (!removed) return;
    const next = { ...state.records };
    delete next[key];
    set({ records: next });
    persistRecordsImmediate(next);

    // 仅开启云同步时才写删除墓碑并触发云同步，防止本地关闭云同步时的清理操作误删远端记录
    if (state.settings.syncViaCloud) {
      const now = Date.now();
      const minTs = removed.updatedAt > 0 ? removed.updatedAt + 1 : undefined;
      for (const derivedKey of collectCanonicalRecordKeys(removed)) {
        touchConfigMapEntry('watchHistory', derivedKey, now, minTs);
      }
      notifyLocalConfigMutated('watch_history_ledger');
    }
  },

  clearAllRecords: () => {
    if (isOsdOverlayWindow()) return;
    const state = get();
    const allRecs = Object.values(state.records);
    if (allRecs.length === 0) return;

    set({ records: {} });
    persistRecordsImmediate({});

    if (state.settings.syncViaCloud) {
      const now = Date.now();
      for (const rec of allRecs) {
        const minTs = rec.updatedAt > 0 ? rec.updatedAt + 1 : undefined;
        for (const derivedKey of collectCanonicalRecordKeys(rec)) {
          touchConfigMapEntry('watchHistory', derivedKey, now, minTs);
        }
      }
      notifyLocalConfigMutated('watch_history_ledger');
    }
  },

  importRecords: (incoming, mode = 'replace') => {
    if (isOsdOverlayWindow()) return;
    let next: Record<string, CanonicalWatchRecord>;
    if (mode === 'merge') {
      next = mergeWatchHistoryLedgers({
        localRecords: get().records,
        remoteRecords: incoming,
        maxRecords: MAX_WATCH_LEDGER_RECORDS,
      }).merged;
    } else {
      next = mergeWatchHistoryLedgers({
        localRecords: undefined,
        remoteRecords: incoming,
        maxRecords: MAX_WATCH_LEDGER_RECORDS,
      }).merged;
    }
    set({ records: next });
    persistRecordsImmediate(next);
  },
}));
