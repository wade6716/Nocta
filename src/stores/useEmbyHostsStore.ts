import { readStorageRaw, writeStorageRaw } from '../utils/storageAdapter';
import { create } from 'zustand';
import {
  type CollectedHostEntry,
  DEFAULT_EMBY_HOST_COLLECTOR_SETTINGS,
  type EmbyHostCategory,
  type EmbyHostCollectorSettings,
  extractHostFromUrl,
  extractRootDomain,
  mergeCollectedHostLists,
  normalizeEmbyServerSyncKey,
  upsertCollectedHost,
} from '../services/embyHostCollector';
import { notifyLocalConfigMutated, touchConfigFields } from '../services/configSyncMeta';

const STORAGE_KEY = 'emby_collected_hosts_v1';

interface PersistedEmbyHostsPayload {
  settings: EmbyHostCollectorSettings;
  hostsByServerId: Record<string, CollectedHostEntry[]>;
}

export interface ServerIdentityLike {
  id: string;
  url: string;
  primaryUrl?: string;
  username: string;
}

interface EmbyHostsState {
  settings: EmbyHostCollectorSettings;
  hostsByServerId: Record<string, CollectedHostEntry[]>;
  recordUrl: (serverId: string | null | undefined, rawUrl: string, category: EmbyHostCategory) => void;
  recordUrls: (
    serverId: string | null | undefined,
    entries: Array<{ url: string; category: EmbyHostCategory }>
  ) => void;
  removeHost: (serverId: string, host: string) => void;
  clearServerHosts: (serverId: string) => void;
  removeServer: (serverId: string) => void;
  setEnabled: (enabled: boolean) => void;
  setProbePlaybackRedirects: (enabled: boolean) => void;
  setSettings: (partial: Partial<EmbyHostCollectorSettings>) => void;
  exportHostsByServerKey: (servers: ServerIdentityLike[]) => Record<string, CollectedHostEntry[]>;
  importHostsByServerKey: (
    remoteMap: Record<string, CollectedHostEntry[]>,
    servers: ServerIdentityLike[],
    mode: 'merge' | 'replace'
  ) => void;
}

function loadPersistedState(): PersistedEmbyHostsPayload {
  try {
    const raw = readStorageRaw(STORAGE_KEY);
    if (!raw) {
      return {
        settings: { ...DEFAULT_EMBY_HOST_COLLECTOR_SETTINGS },
        hostsByServerId: {},
      };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedEmbyHostsPayload>;
    const normalizedMap: Record<string, CollectedHostEntry[]> = {};
    if (parsed.hostsByServerId && typeof parsed.hostsByServerId === 'object') {
      for (const [serverId, list] of Object.entries(parsed.hostsByServerId)) {
        if (!Array.isArray(list)) continue;
        normalizedMap[serverId] = list.map((entry) => ({
          ...entry,
          rootDomain: entry?.host ? extractRootDomain(entry.host) : entry?.rootDomain || '',
        }));
      }
    }
    return {
      settings: {
        ...DEFAULT_EMBY_HOST_COLLECTOR_SETTINGS,
        ...(parsed.settings || {}),
      },
      hostsByServerId: normalizedMap,
    };
  } catch {
    return {
      settings: { ...DEFAULT_EMBY_HOST_COLLECTOR_SETTINGS },
      hostsByServerId: {},
    };
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingIdleHandle: number | null = null;
let pendingPayload: PersistedEmbyHostsPayload | null = null;

const RECORD_THROTTLE_MS = 30_000;
const RECORD_THROTTLE_MAX_ENTRIES = 512;
const recentRecordTimestamps = new Map<string, number>();

function flushPendingPersist() {
  if (pendingPayload) {
    writeNow(pendingPayload);
    pendingPayload = null;
  }
}

function writeNow(payload: PersistedEmbyHostsPayload) {
  try {
    writeStorageRaw(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // 忽略存储配额异常，避免影响主播放流程
  }
}

function schedulePersist(payload: PersistedEmbyHostsPayload) {
  pendingPayload = payload;
  if (persistTimer) clearTimeout(persistTimer);
  if (
    pendingIdleHandle !== null &&
    typeof window !== 'undefined' &&
    typeof (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback ===
      'function'
  ) {
    (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(
      pendingIdleHandle
    );
    pendingIdleHandle = null;
  }

  persistTimer = setTimeout(() => {
    persistTimer = null;
    const win =
      typeof window !== 'undefined'
        ? (window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
          })
        : null;
    if (win && typeof win.requestIdleCallback === 'function') {
      pendingIdleHandle = win.requestIdleCallback(
        () => {
          pendingIdleHandle = null;
          flushPendingPersist();
        },
        { timeout: 2000 }
      );
    } else {
      flushPendingPersist();
    }
  }, 1500);
}

function persistImmediate(payload: PersistedEmbyHostsPayload) {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (
    pendingIdleHandle !== null &&
    typeof window !== 'undefined' &&
    typeof (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback ===
      'function'
  ) {
    (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(
      pendingIdleHandle
    );
    pendingIdleHandle = null;
  }
  pendingPayload = null;
  writeNow(payload);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeunload', () => {
    if (pendingPayload) {
      persistImmediate(pendingPayload);
    }
  });
}

const initial = loadPersistedState();

export const useEmbyHostsStore = create<EmbyHostsState>((set, get) => ({
  settings: initial.settings,
  hostsByServerId: initial.hostsByServerId,

  recordUrl: (serverId, rawUrl, category) => {
    if (!serverId || !rawUrl) return;
    const state = get();
    if (!state.settings.enabled) return;

    const current = state.hostsByServerId[serverId] || [];
    const info = extractHostFromUrl(rawUrl);
    if (!info) return;

    const throttleKey = `${serverId}::${info.host}::${info.port}::${category}`;
    const now = Date.now();
    const lastRecorded = recentRecordTimestamps.get(throttleKey);
    if (lastRecorded !== undefined && now - lastRecorded < RECORD_THROTTLE_MS) {
      const existing = current.find((item) => item.host === info.host);
      if (
        existing &&
        existing.categories.includes(category) &&
        existing.ports.includes(info.port)
      ) {
        return;
      }
    }

    if (recentRecordTimestamps.size >= RECORD_THROTTLE_MAX_ENTRIES) {
      recentRecordTimestamps.clear();
    }
    recentRecordTimestamps.set(throttleKey, now);

    const updated = upsertCollectedHost(current, rawUrl, category, now);
    if (updated === current) return;

    const nextHosts = { ...state.hostsByServerId, [serverId]: updated };
    set({ hostsByServerId: nextHosts });
    schedulePersist({ settings: state.settings, hostsByServerId: nextHosts });
  },

  recordUrls: (serverId, entries) => {
    if (!serverId || !entries || entries.length === 0) return;
    const state = get();
    if (!state.settings.enabled) return;

    const current = state.hostsByServerId[serverId] || [];
    let updated = current;
    const now = Date.now();
    for (const item of entries) {
      if (item?.url) {
        updated = upsertCollectedHost(updated, item.url, item.category, now);
      }
    }
    if (updated === current) return;

    const nextHosts = { ...state.hostsByServerId, [serverId]: updated };
    set({ hostsByServerId: nextHosts });
    schedulePersist({ settings: state.settings, hostsByServerId: nextHosts });
  },

  removeHost: (serverId, host) => {
    const state = get();
    const current = state.hostsByServerId[serverId];
    if (!current) return;

    const normalized = host.trim().toLowerCase();
    const filtered = current.filter((item) => item.host !== normalized);
    if (filtered.length === current.length) return;

    const nextHosts = { ...state.hostsByServerId, [serverId]: filtered };
    set({ hostsByServerId: nextHosts });
    persistImmediate({ settings: state.settings, hostsByServerId: nextHosts });
  },

  clearServerHosts: (serverId) => {
    const state = get();
    if (!(serverId in state.hostsByServerId)) return;
    const nextHosts = { ...state.hostsByServerId };
    delete nextHosts[serverId];
    set({ hostsByServerId: nextHosts });
    persistImmediate({ settings: state.settings, hostsByServerId: nextHosts });
  },

  removeServer: (serverId) => {
    const state = get();
    if (!(serverId in state.hostsByServerId)) return;
    const nextHosts = { ...state.hostsByServerId };
    delete nextHosts[serverId];
    set({ hostsByServerId: nextHosts });
    persistImmediate({ settings: state.settings, hostsByServerId: nextHosts });
  },

  setEnabled: (enabled) => {
    const state = get();
    if (state.settings.enabled === enabled) return;
    const nextSettings = { ...state.settings, enabled };
    set({ settings: nextSettings });
    persistImmediate({ settings: nextSettings, hostsByServerId: state.hostsByServerId });
    touchConfigFields('embyHostCollectorSettings', ['enabled']);
    notifyLocalConfigMutated('emby_host_collector_settings');
  },

  setProbePlaybackRedirects: (probePlaybackRedirects) => {
    const state = get();
    if (state.settings.probePlaybackRedirects === probePlaybackRedirects) return;
    const nextSettings = { ...state.settings, probePlaybackRedirects };
    set({ settings: nextSettings });
    persistImmediate({ settings: nextSettings, hostsByServerId: state.hostsByServerId });
    touchConfigFields('embyHostCollectorSettings', ['probePlaybackRedirects']);
    notifyLocalConfigMutated('emby_host_collector_settings');
  },

  setSettings: (partial) => {
    const state = get();
    const prev = state.settings;
    const nextSettings = { ...prev, ...partial };
    const changedKeys: string[] = [];
    if (prev.enabled !== nextSettings.enabled) changedKeys.push('enabled');
    if (prev.probePlaybackRedirects !== nextSettings.probePlaybackRedirects) {
      changedKeys.push('probePlaybackRedirects');
    }
    if (changedKeys.length === 0) return;

    set({ settings: nextSettings });
    persistImmediate({ settings: nextSettings, hostsByServerId: state.hostsByServerId });
    touchConfigFields('embyHostCollectorSettings', changedKeys);
    notifyLocalConfigMutated('emby_host_collector_settings');
  },

  exportHostsByServerKey: (servers) => {
    const state = get();
    const result: Record<string, CollectedHostEntry[]> = {};
    for (const srv of servers) {
      const entries = state.hostsByServerId[srv.id];
      if (!entries || entries.length === 0) continue;
      const syncKey = normalizeEmbyServerSyncKey(srv.primaryUrl || srv.url, srv.username);
      result[syncKey] = mergeCollectedHostLists(result[syncKey] || [], entries);
    }
    return result;
  },

  importHostsByServerKey: (remoteMap, servers, mode) => {
    if (!remoteMap || typeof remoteMap !== 'object') return;
    const state = get();
    const nextHosts: Record<string, CollectedHostEntry[]> =
      mode === 'replace' ? {} : { ...state.hostsByServerId };

    for (const srv of servers) {
      const primaryKey = normalizeEmbyServerSyncKey(srv.primaryUrl || srv.url, srv.username);
      const fallbackActiveKey =
        srv.primaryUrl && srv.url !== srv.primaryUrl
          ? normalizeEmbyServerSyncKey(srv.url, srv.username)
          : '';
      const remoteEntries =
        remoteMap[primaryKey] || (fallbackActiveKey ? remoteMap[fallbackActiveKey] : undefined);
      if (!remoteEntries || remoteEntries.length === 0) continue;

      if (mode === 'replace') {
        nextHosts[srv.id] = mergeCollectedHostLists([], remoteEntries);
      } else {
        nextHosts[srv.id] = mergeCollectedHostLists(nextHosts[srv.id] || [], remoteEntries);
      }
    }

    set({ hostsByServerId: nextHosts });
    persistImmediate({ settings: state.settings, hostsByServerId: nextHosts });
  },
}));
