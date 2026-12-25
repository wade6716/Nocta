import { readStorageRaw, writeStorageRaw } from '../utils/storageAdapter';
import { create } from 'zustand';
import { httpClient } from '../api/http';
import {
  clearServerCapabilitiesCache,
  setCachedServerCapabilities,
  type DanmuCapabilities,
} from '../api/danmuClient';
import { recordServerFailure, recordServerSuccess } from '../api/danmuServerHealth';
import {
  clearDeletedTombstone,
  isApplyingSyncedConfig,
  notifyLocalConfigMutated,
  recordDeletedTombstone,
} from '../services/configSyncMeta';

export interface DanmuServerEntry {
  id: string;
  name: string;
  baseUrl: string; // e.g. "http://127.0.0.1:9321"
  token?: string; // e.g. "87654321"
  preferredPlatform?: string; // "bilibili1" | "qiyi" | "qq" | "youku" | "bahamut"
  latency?: number; // ms
  status?: 'ok' | 'error' | 'idle' | 'testing';
  errorMessage?: string;
  /** 节点配置（名称 / 地址 / 偏好平台 / 令牌）最后修改时间戳（ms） */
  updatedAt?: number;
}

interface DanmuState {
  servers: DanmuServerEntry[];
  activeServerId: string;

  // Actions
  addServer: (server: Omit<DanmuServerEntry, 'id' | 'status' | 'latency'>) => string;
  updateServer: (id: string, updates: Partial<DanmuServerEntry>) => void;
  removeServer: (id: string) => void;
  setActiveServer: (id: string) => void;
  getActiveServer: () => DanmuServerEntry;
  testServerConnection: (id: string) => Promise<{ ok: boolean; latency: number; error?: string }>;
  importServers: (servers: DanmuServerEntry[], activeId?: string, mode?: 'merge' | 'replace') => void;
  syncServersFromRemote: (
    servers: DanmuServerEntry[],
    activeServerId: string,
    shouldPersist?: boolean
  ) => void;
}

const SERVERS_KEY = 'emby_danmu_servers_v2';
const ACTIVE_SERVER_KEY = 'emby_active_danmu_server_id';
const LEGACY_KEY = 'emby_danmu_config';

const DEFAULT_SERVER: DanmuServerEntry = {
  id: 'default-local',
  name: '本地 Danmu API',
  baseUrl: 'http://127.0.0.1:9321/87654321',
  preferredPlatform: '',
  status: 'idle',
};

function normalizeDanmuKey(baseUrl: string): string {
  return (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

function loadInitialServers(): DanmuServerEntry[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return [DEFAULT_SERVER];
    }
    const raw = readStorageRaw(SERVERS_KEY);
    if (raw) {
      const parsed: DanmuServerEntry[] = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // 自动合并历史数据中分离的 token 到 baseUrl 中
        return parsed.map((s) => {
          let cleanBase = (s.baseUrl || '').replace(/\/+$/, '');
          if (s.token && !cleanBase.endsWith(`/${s.token}`)) {
            cleanBase = `${cleanBase}/${s.token.replace(/^\/+|\/+$/g, '')}`;
          }
          return {
            ...s,
            baseUrl: cleanBase || DEFAULT_SERVER.baseUrl,
          };
        });
      }
    }

    // Try migrating legacy single danmuConfig
    const legacyRaw = readStorageRaw(LEGACY_KEY);
    if (legacyRaw) {
      const leg = JSON.parse(legacyRaw);
      if (leg?.baseUrl) {
        let base = leg.baseUrl.replace(/\/+$/, '');
        if (leg.token && !base.endsWith(`/${leg.token}`)) {
          base = `${base}/${leg.token.replace(/^\/+|\/+$/g, '')}`;
        }
        return [
          {
            id: 'legacy-migrated',
            name: '默认配置节点',
            baseUrl: base,
            preferredPlatform: leg.preferredPlatform || '',
            status: 'idle',
          },
        ];
      }
    }
  } catch (err) {
    console.warn('Failed to load danmu servers:', err);
  }
  return [DEFAULT_SERVER];
}

function loadInitialActiveId(servers: DanmuServerEntry[]): string {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return servers[0]?.id || DEFAULT_SERVER.id;
    }
    const saved = readStorageRaw(ACTIVE_SERVER_KEY);
    if (saved && servers.some((s) => s.id === saved)) {
      return saved;
    }
  } catch {}
  return servers[0]?.id || DEFAULT_SERVER.id;
}

export const useDanmuStore = create<DanmuState>((set, get) => {
  const initialServers = loadInitialServers();
  const initialActiveId = loadInitialActiveId(initialServers);

  const persist = (servers: DanmuServerEntry[], activeId?: string) => {
    try {
      writeStorageRaw(SERVERS_KEY, JSON.stringify(servers));
      if (activeId) {
        writeStorageRaw(ACTIVE_SERVER_KEY, activeId);
      }
    } catch (e) {
      console.error('Failed to persist danmu store:', e);
    }
  };

  return {
    servers: initialServers,
    activeServerId: initialActiveId,

    addServer: (data) => {
      const now = Date.now();
      const newId = `danmu-${now}-${Math.random().toString(36).substring(2, 7)}`;
      const newEntry: DanmuServerEntry = {
        ...data,
        id: newId,
        status: 'idle',
        updatedAt: isApplyingSyncedConfig() ? data.updatedAt : data.updatedAt ?? now,
      };
      set((state) => {
        const next = [...state.servers, newEntry];
        persist(next, state.activeServerId);
        return { servers: next };
      });
      clearDeletedTombstone('danmuServers', {
        id: newId,
        key: normalizeDanmuKey(newEntry.baseUrl),
      });
      notifyLocalConfigMutated('danmu_server_add');
      return newId;
    },

    updateServer: (id, updates) => {
      let configChanged = false;
      let updatedBaseUrl = '';
      let previousBaseUrl = '';
      const now = Date.now();
      set((state) => {
        const next = state.servers.map((s) => {
          if (s.id !== id) return s;
          const isConfigMutation =
            !isApplyingSyncedConfig() &&
            ((updates.name !== undefined && updates.name !== s.name) ||
              (updates.baseUrl !== undefined && updates.baseUrl !== s.baseUrl) ||
              (updates.token !== undefined && updates.token !== s.token) ||
              (updates.preferredPlatform !== undefined &&
                updates.preferredPlatform !== s.preferredPlatform));
          if (isConfigMutation) {
            configChanged = true;
            previousBaseUrl = s.baseUrl;
            updatedBaseUrl = updates.baseUrl ?? s.baseUrl;
          }
          return {
            ...s,
            ...updates,
            updatedAt: isConfigMutation
              ? Math.max(now, (s.updatedAt || 0) + 1)
              : updates.updatedAt ?? s.updatedAt,
          };
        });
        persist(next);
        return { servers: next };
      });
      if (configChanged) {
        if (previousBaseUrl) clearServerCapabilitiesCache(previousBaseUrl);
        if (updatedBaseUrl) clearServerCapabilitiesCache(updatedBaseUrl);
        clearDeletedTombstone('danmuServers', {
          id,
          key: normalizeDanmuKey(updatedBaseUrl),
        });
        notifyLocalConfigMutated('danmu_server_update');
      }
    },

    removeServer: (id) => {
      let removedTarget: DanmuServerEntry | undefined;
      let fellBackToDefault = false;
      set((state) => {
        removedTarget = state.servers.find((s) => s.id === id);
        const next = state.servers.filter((s) => s.id !== id);
        fellBackToDefault = next.length === 0;
        const resolvedList = next.length > 0 ? next : [DEFAULT_SERVER];
        let nextActive = state.activeServerId;
        if (nextActive === id || !resolvedList.some((s) => s.id === nextActive)) {
          nextActive = resolvedList[0].id;
        }
        persist(resolvedList, nextActive);
        return { servers: resolvedList, activeServerId: nextActive };
      });
      if (removedTarget) {
        clearServerCapabilitiesCache(removedTarget.baseUrl);
        // 若删完后立刻回填 DEFAULT_SERVER：
        // - 当被删项自身就是 DEFAULT_SERVER 时，不写入自相矛盾的墓碑；
        // - 当被删项是其他自定义节点时，清理 DEFAULT_SERVER 历史墓碑以免下次同步将其再次删除。
        const deletingSelfFallback = fellBackToDefault && removedTarget.id === DEFAULT_SERVER.id;
        if (!deletingSelfFallback) {
          recordDeletedTombstone('danmuServers', {
            id: removedTarget.id,
            key: normalizeDanmuKey(removedTarget.baseUrl),
            minTimestamp:
              removedTarget.updatedAt && removedTarget.updatedAt > 0
                ? removedTarget.updatedAt + 1
                : undefined,
          });
        }
        if (fellBackToDefault && removedTarget.id !== DEFAULT_SERVER.id) {
          clearDeletedTombstone('danmuServers', {
            id: DEFAULT_SERVER.id,
            key: normalizeDanmuKey(DEFAULT_SERVER.baseUrl),
          });
        }
        notifyLocalConfigMutated('danmu_server_remove');
      }
    },

    setActiveServer: (id) => {
      set((state) => {
        if (state.servers.some((s) => s.id === id)) {
          persist(state.servers, id);
          return { activeServerId: id };
        }
        return state;
      });
    },

    getActiveServer: () => {
      const { servers, activeServerId } = get();
      return servers.find((s) => s.id === activeServerId) || servers[0] || DEFAULT_SERVER;
    },

    testServerConnection: async (id) => {
      const server = get().servers.find((s) => s.id === id);
      if (!server) return { ok: false, latency: 0, error: '未找到指定节点' };

      get().updateServer(id, { status: 'testing', errorMessage: undefined });

      const startTime = performance.now();
      let base = server.baseUrl.trim().replace(/\/+$/, '');
      if (server.token && !base.endsWith(`/${server.token}`)) {
        base = `${base}/${server.token.replace(/^\/+|\/+$/g, '')}`;
      }

      // 提取去除末尾 /api 或 /api/v2 的基础路径，用于探测 /api/config
      const baseWithoutApi = base.replace(/\/api(\/v2)?\/?$/i, '');
      const testUrl = `${baseWithoutApi}/api/config`;

      const fetchWithTimeout = async (url: string, init: RequestInit, timeoutMs = 4000) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          return await httpClient(url, { ...init, signal: controller.signal });
        } finally {
          clearTimeout(timer);
        }
      };

      try {
        const res = await fetchWithTimeout(
          testUrl,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
          },
          4000
        );

        const latency = Math.round(performance.now() - startTime);

        if (res.ok) {
          let detectedCaps: DanmuCapabilities = {};
          let hasV21Capabilities = false;
          try {
            const payload = (await res.json()) as { capabilities?: DanmuCapabilities };
            if (payload && typeof payload.capabilities === 'object' && payload.capabilities !== null) {
              detectedCaps = payload.capabilities;
              hasV21Capabilities = true;
            }
          } catch {
            // 非 JSON 或空体，按兼容旧节点处理
          }
          setCachedServerCapabilities(server.baseUrl, detectedCaps);

          // v2.1 服务端在开启自定义 TOKEN 时，GET /api/config 仍会返回 200（脱敏只读）；
          // 补充一次轻量普通消费端接口探测（/api/v2/bangumi/0）校验用户 Token（仅 401/403 判鉴权失败，404/400/200 均说明鉴权通过）
          if (hasV21Capabilities) {
            try {
              const authRes = await fetchWithTimeout(
                `${baseWithoutApi}/api/v2/bangumi/0`,
                { method: 'GET', headers: { Accept: 'application/json' } },
                4000
              );
              if (authRes.status === 401 || authRes.status === 403) {
                const errText = `Token 错误或未授权 (HTTP ${authRes.status})`;
                recordServerFailure(server.baseUrl, errText);
                get().updateServer(id, { status: 'error', latency, errorMessage: errText });
                return { ok: false, latency, error: errText };
              }
            } catch {
              // 非关键校验异常不覆盖 /api/config 在线结果
            }
          }

          recordServerSuccess(server.baseUrl, latency);
          get().updateServer(id, { status: 'ok', latency, errorMessage: undefined });
          return { ok: true, latency };
        } else if (res.status === 401 || res.status === 403) {
          const errText = `Token 错误或未授权 (HTTP ${res.status})`;
          recordServerFailure(server.baseUrl, errText);
          get().updateServer(id, { status: 'error', latency, errorMessage: errText });
          return { ok: false, latency, error: errText };
        } else {
          // 如果 /api/config 返回 404 等（可能是官方或自建标准弹弹play节点），尝试 POST /api/v2/match
          const fallbackMatchUrl = `${baseWithoutApi}/api/v2/match`;
          try {
            const fbRes = await fetchWithTimeout(
              fallbackMatchUrl,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fileName: 'ping' }),
              },
              5000
            );
            const fbLatency = Math.round(performance.now() - startTime);
            if (fbRes.ok) {
              setCachedServerCapabilities(server.baseUrl, {});
              recordServerSuccess(server.baseUrl, fbLatency);
              get().updateServer(id, { status: 'ok', latency: fbLatency, errorMessage: undefined });
              return { ok: true, latency: fbLatency };
            } else if (fbRes.status === 401 || fbRes.status === 403) {
              const errText = `Token 错误或未授权 (HTTP ${fbRes.status})`;
              recordServerFailure(server.baseUrl, errText);
              get().updateServer(id, { status: 'error', latency: fbLatency, errorMessage: errText });
              return { ok: false, latency: fbLatency, error: errText };
            }
          } catch {
            // 继续尝试根路径
          }

          // 尝试 GET / 兜底
          try {
            const rootRes = await fetchWithTimeout(`${baseWithoutApi}/`, { method: 'GET' }, 4000);
            const rootLatency = Math.round(performance.now() - startTime);
            if (rootRes.ok) {
              setCachedServerCapabilities(server.baseUrl, {});
              recordServerSuccess(server.baseUrl, rootLatency);
              get().updateServer(id, { status: 'ok', latency: rootLatency, errorMessage: undefined });
              return { ok: true, latency: rootLatency };
            }
          } catch {
            // ignore
          }

          const errText = `接口返回 HTTP ${res.status}`;
          recordServerFailure(server.baseUrl, errText);
          get().updateServer(id, { status: 'error', latency, errorMessage: errText });
          return { ok: false, latency, error: errText };
        }
      } catch (err: any) {
        const latency = Math.round(performance.now() - startTime);
        const errText = err?.message || '无法连接到服务器 (请确认服务已启动或地址可达)';
        recordServerFailure(server.baseUrl, errText);
        get().updateServer(id, { status: 'error', latency, errorMessage: errText });
        return { ok: false, latency, error: errText };
      }
    },

    importServers: (imported, activeId, mode = 'merge') => {
      set((state) => {
        let next: DanmuServerEntry[];
        if (mode === 'replace') {
          next = imported.length > 0 ? imported : [DEFAULT_SERVER];
        } else {
          const map = new Map<string, DanmuServerEntry>();
          state.servers.forEach((s) => map.set(s.baseUrl.trim().toLowerCase(), s));
          imported.forEach((s) => {
            const key = s.baseUrl.trim().toLowerCase();
            if (map.has(key)) {
              const old = map.get(key)!;
              map.set(key, { ...old, ...s, token: s.token || old.token });
            } else {
              map.set(key, s);
            }
          });
          next = Array.from(map.values());
        }

        let nextActive = activeId || state.activeServerId;
        if (!next.some((s) => s.id === nextActive)) {
          nextActive = next[0]?.id || DEFAULT_SERVER.id;
        }

        persist(next, nextActive);
        return { servers: next, activeServerId: nextActive };
      });
    },

    syncServersFromRemote: (nextServers, nextActiveId, shouldPersist = false) => {
      const prevState = get();
      const prevServers = prevState.servers;
      const prevActiveId = prevState.activeServerId;
      let resolvedList = nextServers.length > 0 ? nextServers : [DEFAULT_SERVER];
      const resolvedActive = resolvedList.some((s) => s.id === nextActiveId)
        ? nextActiveId
        : resolvedList[0].id;

      let configMutated = false;
      if (shouldPersist && !isApplyingSyncedConfig()) {
        const now = Date.now();
        const prevById = new Map(prevServers.map((s) => [s.id, s]));
        const nextIds = new Set(resolvedList.map((s) => s.id));

        // 为从 OSD 浮层传回主窗口落盘的新增/编辑节点补齐 updatedAt 并清理墓碑
        resolvedList = resolvedList.map((s) => {
          const prev = prevById.get(s.id);
          const changed =
            !prev ||
            prev.name !== s.name ||
            prev.baseUrl !== s.baseUrl ||
            prev.token !== s.token ||
            prev.preferredPlatform !== s.preferredPlatform;
          if (!changed) return s;
          configMutated = true;
          if (prev?.baseUrl) clearServerCapabilitiesCache(prev.baseUrl);
          if (s.baseUrl) clearServerCapabilitiesCache(s.baseUrl);
          clearDeletedTombstone('danmuServers', {
            id: s.id,
            key: normalizeDanmuKey(s.baseUrl),
          });
          return {
            ...s,
            updatedAt: Math.max(now, (prev?.updatedAt || 0) + 1),
          };
        });

        // 为从 OSD 浮层删除的节点在主窗口记录墓碑
        for (const prev of prevServers) {
          if (!nextIds.has(prev.id)) {
            configMutated = true;
            if (prev.baseUrl) clearServerCapabilitiesCache(prev.baseUrl);
            recordDeletedTombstone('danmuServers', {
              id: prev.id,
              key: normalizeDanmuKey(prev.baseUrl),
              minTimestamp:
                prev.updatedAt && prev.updatedAt > 0 ? prev.updatedAt + 1 : undefined,
            });
          }
        }
      }

      const activeChanged = prevActiveId !== resolvedActive;
      if (shouldPersist && (configMutated || activeChanged)) {
        persist(resolvedList, resolvedActive);
      }
      set({ servers: resolvedList, activeServerId: resolvedActive });
      if (shouldPersist && configMutated) {
        notifyLocalConfigMutated('osd_overlay_danmu_sync');
      }
    },
  };
});
