import { create } from 'zustand';
import { DanmuConfig } from '../api/danmuClient';
import { useEmbyHostsStore } from './useEmbyHostsStore';
import {
  DEFAULT_EMBY_USER_AGENT,
  bumpImageProxyRevision,
  normalizeServerUrl,
  registerEmbyUserAgentGetter,
} from '../api/embyClient';
import {
  ProxyConfig,
  RuntimeServerProxyEntry,
  fetchSystemProxy,
  formatProxyUrl,
  httpClient,
  registerGlobalProxyGetter,
  registerPlaybackProxyGetter,
  registerProxyGetter,
  syncRuntimeProxyToRust,
} from '../api/http';

import {
  DEFAULT_STREAM_SPEED_TEST_CONFIG,
  PRIMARY_LINE_ID,
  RouteProxyMode,
  ServerBackupLine,
  ResolvedServerLine,
  StreamSpeedTestConfig,
  getActiveServerLine,
  getServerAllLines,
  getServerPrimaryUrl,
  mergeBackupLines,
  normalizeStreamSpeedTestConfig,
  reconcileServerLines,
  resolveLineProxyPolicy,
  resolveMergedActiveLineId,
  resolveServerPlaybackProxyOptions,
} from '../utils/serverLines';

export type {
  RouteProxyMode,
  ServerBackupLine,
  ResolvedServerLine,
  StreamSpeedTestConfig,
};
export {
  DEFAULT_STREAM_SPEED_TEST_CONFIG,
  PRIMARY_LINE_ID,
  getActiveServerLine,
  getServerAllLines,
  getServerPrimaryUrl,
  hasBackupLines,
  normalizeStreamSpeedTestConfig,
} from '../utils/serverLines';

export interface SavedServer {
  id: string;
  name: string;
  /** 当前生效线路的完整地址（与 activeLineId 同步，全站读取 server.url 自动生效） */
  url: string;
  /** 主线路原始地址（未设置时等同于 url） */
  primaryUrl?: string;
  /** 主线路显示名称（可选，默认显示「主线路」） */
  primaryLineName?: string;
  /** 主线路连接策略（默认 'follow' 跟随全局，可选 'direct' 直连 / 'proxy' 代理） */
  primaryProxyMode?: RouteProxyMode;
  /** 主线路最近一次连接测试结果 */
  primaryLastTestOk?: boolean;
  primaryLastLatencyMs?: number;
  primaryLastTestError?: string;
  primaryLastTestAt?: number;
  /** 主线路最近一次流媒体下载测速结果 */
  primaryLastMaxSpeedBps?: number;
  primaryLastAvgSpeedBps?: number;
  primaryLastSpeedTestAt?: number;
  primaryLastSpeedSampleTitle?: string;
  primaryLastSpeedTestError?: string;
  /** 备用线路列表 */
  backupLines?: ServerBackupLine[];
  /** 当前激活线路 ID（'primary' 或 backupLines[].id） */
  activeLineId?: string;
  userId: string;
  username: string;
  accessToken: string;
  /** 明文记住的登录密码（仅保存在本机 localStorage，用于查看与自动重新登录） */
  password?: string;
  /** 自定义 User-Agent（可选，留空使用 Nocta 默认客户端 UA） */
  userAgent?: string;
  /** 服务器代理配置（若未设置则跟随全局代理） */
  proxyConfig?: ProxyConfig;
  /** 媒体库强制直连（不走代理，作用于媒体库浏览、搜索、封面图片与连接测试） */
  directLibrary?: boolean;
  /** 视频播放强制直连（不走代理，作用于视频播放、中转、预加载与线路诊断） */
  directPlayback?: boolean;
  /** 最近一次连接测试是否通过；undefined 表示尚未验证过 */
  lastTestOk?: boolean;
  /** 最近一次连接测试的延迟（ms） */
  lastLatencyMs?: number;
  /** 最近一次连接测试的失败原因 */
  lastTestError?: string;
  /** 最近一次连接测试的时间戳（ms） */
  lastTestAt?: number;
  /** 最近一次流媒体下载峰值最大网速（字节/秒） */
  lastMaxSpeedBps?: number;
  /** 最近一次流媒体下载平均网速（字节/秒） */
  lastAvgSpeedBps?: number;
  /** 最近一次流媒体下载测速时间戳（ms） */
  lastSpeedTestAt?: number;
  /** 最近一次流媒体下载测速抽样影片名 */
  lastSpeedSampleTitle?: string;
  /** 最近一次流媒体下载测速错误信息 */
  lastSpeedTestError?: string;
  lastActive: number;
}

interface AuthState {
  servers: SavedServer[];
  currentServerId: string | null;
  danmuConfig: DanmuConfig;
  globalProxyConfig: ProxyConfig;
  streamSpeedTestConfig: StreamSpeedTestConfig;
  imageProxyRevision: number;

  // Actions
  addOrUpdateServer: (
    server: Omit<SavedServer, 'lastActive'>,
    options?: { makeCurrent?: boolean }
  ) => void;
  updateServer: (id: string, updates: Partial<Omit<SavedServer, 'id' | 'lastActive'>>) => void;
  removeServer: (id: string) => void;
  setCurrentServer: (id: string) => void;
  switchServerLine: (serverId: string, lineId: string) => void;
  updateServerLineTestResult: (
    serverId: string,
    lineId: string,
    result: { ok: boolean; latencyMs?: number; error?: string }
  ) => void;
  updateServerLineSpeedResult: (
    serverId: string,
    lineId: string,
    result: {
      ok: boolean;
      maxSpeedBps?: number;
      avgSpeedBps?: number;
      sampleTitle?: string;
      error?: string;
    }
  ) => void;
  updateDanmuConfig: (config: Partial<DanmuConfig>) => void;
  updateGlobalProxyConfig: (config: ProxyConfig) => void;
  updateStreamSpeedTestConfig: (config: Partial<StreamSpeedTestConfig>) => void;
  getCurrentServer: () => SavedServer | null;
  testProxyConnection: (
    proxy: ProxyConfig,
    targetUrl: string
  ) => Promise<{ ok: boolean; latency?: number; error?: string }>;
  importServers: (servers: SavedServer[], mode?: 'merge' | 'replace') => void;
}

const STORAGE_KEY = 'emby_auth_store';
const CURRENT_SERVER_KEY = 'emby_current_server_id';
const DANMU_STORAGE_KEY = 'emby_danmu_config';
const GLOBAL_PROXY_KEY = 'nocta_global_proxy';
const SPEED_TEST_CONFIG_KEY = 'nocta_stream_speed_test_config';

function loadInitialServers(): SavedServer[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const list: SavedServer[] = raw ? JSON.parse(raw) : [];
    return list
      .map((s) => reconcileServerLines(s))
      .sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));
  } catch {
    return [];
  }
}

function loadInitialCurrentServerId(servers: SavedServer[]): string | null {
  try {
    const savedId = localStorage.getItem(CURRENT_SERVER_KEY);
    if (savedId && servers.some((s) => s.id === savedId)) {
      return savedId;
    }
  } catch {}
  return servers.length > 0 ? servers[0].id : null;
}

function loadInitialDanmu(): DanmuConfig {
  try {
    const raw = localStorage.getItem(DANMU_STORAGE_KEY);
    return raw
      ? JSON.parse(raw)
      : {
          baseUrl: 'http://127.0.0.1:9321/87654321',
          preferredPlatform: '',
        };
  } catch {
    return {
      baseUrl: 'http://127.0.0.1:9321/87654321',
      preferredPlatform: '',
    };
  }
}

function loadInitialGlobalProxy(): ProxyConfig {
  try {
    const raw = localStorage.getItem(GLOBAL_PROXY_KEY);
    return raw ? JSON.parse(raw) : { type: 'system' };
  } catch {
    return { type: 'system' };
  }
}

function loadInitialSpeedTestConfig(): StreamSpeedTestConfig {
  try {
    const raw = localStorage.getItem(SPEED_TEST_CONFIG_KEY);
    return raw ? normalizeStreamSpeedTestConfig(JSON.parse(raw)) : { ...DEFAULT_STREAM_SPEED_TEST_CONFIG };
  } catch {
    return { ...DEFAULT_STREAM_SPEED_TEST_CONFIG };
  }
}

export function getServerLibraryProxyConfig(
  server?: SavedServer | Pick<SavedServer, 'directLibrary' | 'proxyConfig' | 'url' | 'primaryUrl' | 'primaryProxyMode' | 'backupLines' | 'activeLineId'> | null,
  lineProxyModeOverride?: RouteProxyMode,
  globalProxyOverride?: ProxyConfig
): ProxyConfig | undefined {
  if (!server) return undefined;
  const globalProxy = globalProxyOverride || useAuthStore.getState().globalProxyConfig;
  const effectiveMode =
    lineProxyModeOverride ??
    ('url' in server ? getActiveServerLine(server)?.proxyMode : undefined) ??
    'follow';
  const resolved = resolveLineProxyPolicy(effectiveMode, server, globalProxy, 'library');
  if (effectiveMode === 'follow' && !server.directLibrary && !server.proxyConfig) {
    return undefined;
  }
  return resolved.proxyConfig;
}

function matchesServerUrlPrefix(targetLower: string, serverPrefixLower: string): boolean {
  if (!serverPrefixLower || !targetLower.startsWith(serverPrefixLower)) {
    return false;
  }
  const nextChar = targetLower.charAt(serverPrefixLower.length);
  return nextChar === '' || nextChar === '/' || nextChar === '?' || nextChar === '#';
}

function findMatchingServerLineByUrl(
  servers: SavedServer[],
  currentServerId: string | null,
  targetUrl?: string
): { server: SavedServer; line: ResolvedServerLine } | null {
  if (!targetUrl) return null;
  const targetLower = targetUrl.trim().toLowerCase();
  if (!targetLower) return null;

  const matches: Array<{
    server: SavedServer;
    line: ResolvedServerLine;
    prefixLen: number;
    isActiveLine: boolean;
  }> = [];

  for (const server of servers) {
    const activeLineId = getActiveServerLine(server)?.id || PRIMARY_LINE_ID;
    for (const line of getServerAllLines(server)) {
      const prefixLower = normalizeServerUrl(line.url).toLowerCase();
      if (matchesServerUrlPrefix(targetLower, prefixLower)) {
        matches.push({
          server,
          line,
          prefixLen: prefixLower.length,
          isActiveLine: line.id === activeLineId,
        });
      }
    }
  }

  if (matches.length === 0) return null;

  matches.sort((a, b) => {
    if (b.prefixLen !== a.prefixLen) return b.prefixLen - a.prefixLen;
    const aCurrent = a.server.id === currentServerId ? 1 : 0;
    const bCurrent = b.server.id === currentServerId ? 1 : 0;
    if (bCurrent !== aCurrent) return bCurrent - aCurrent;
    const aActive = a.isActiveLine ? 1 : 0;
    const bActive = b.isActiveLine ? 1 : 0;
    if (bActive !== aActive) return bActive - aActive;
    return (b.server.lastActive || 0) - (a.server.lastActive || 0);
  });

  return { server: matches[0].server, line: matches[0].line };
}

function buildAndSyncRuntimeProxy(
  globalProxyConfig: ProxyConfig,
  servers: SavedServer[],
  currentServerId: string | null
) {
  const serverUserAgents: Record<string, string> = {};
  const serverProxies: Record<string, RuntimeServerProxyEntry> = {};

  const orderedServers = [...servers].sort((a, b) => {
    const aCurrent = a.id === currentServerId ? 1 : 0;
    const bCurrent = b.id === currentServerId ? 1 : 0;
    if (bCurrent !== aCurrent) return bCurrent - aCurrent;
    return (b.lastActive || 0) - (a.lastActive || 0);
  });

  const seenUaKeys = new Set<string>();
  const seenProxyKeys = new Set<string>();

  for (const s of orderedServers) {
    const activeLineId = getActiveServerLine(s)?.id || PRIMARY_LINE_ID;
    const orderedLines = [...getServerAllLines(s)].sort((a, b) => {
      const aActive = a.id === activeLineId ? 1 : 0;
      const bActive = b.id === activeLineId ? 1 : 0;
      return bActive - aActive;
    });

    for (const line of orderedLines) {
      const key = normalizeServerUrl(line.url);
      if (!key) continue;

      if (!seenUaKeys.has(key)) {
        seenUaKeys.add(key);
        const ua = s.userAgent?.trim();
        if (ua) serverUserAgents[key] = ua;
      }

      if (!seenProxyKeys.has(key)) {
        seenProxyKeys.add(key);
        if (line.proxyMode === 'direct') {
          serverProxies[key] = { mode: 'direct' };
        } else if (line.proxyMode === 'proxy') {
          const resolved = resolveLineProxyPolicy('proxy', s, globalProxyConfig, 'library');
          serverProxies[key] = {
            mode: resolved.proxyConfig.type || 'system',
            manualUrl: formatProxyUrl(resolved.proxyConfig),
          };
        } else if (s.directLibrary) {
          serverProxies[key] = { mode: 'direct' };
        } else if (s.proxyConfig) {
          serverProxies[key] = {
            mode: s.proxyConfig.type || 'system',
            manualUrl: formatProxyUrl(s.proxyConfig),
          };
        }
      }
    }
  }

  void syncRuntimeProxyToRust({
    mode: globalProxyConfig.type || 'system',
    manualUrl: formatProxyUrl(globalProxyConfig),
    defaultUserAgent: DEFAULT_EMBY_USER_AGENT,
    serverUserAgents,
    serverProxies,
  });
}

export const useAuthStore = create<AuthState>((set, get) => {
  const initialServers = loadInitialServers();
  const initialDanmu = loadInitialDanmu();
  const initialGlobalProxy = loadInitialGlobalProxy();
  const initialSpeedTestConfig = loadInitialSpeedTestConfig();
  const defaultCurrentId = loadInitialCurrentServerId(initialServers);

  const syncWithOptionalRevision = (bumpImage: boolean) => {
    const state = get();
    buildAndSyncRuntimeProxy(state.globalProxyConfig, state.servers, state.currentServerId);
    if (bumpImage) {
      const nextRev = bumpImageProxyRevision();
      set({ imageProxyRevision: nextRev });
      if ((state.globalProxyConfig.type || 'system') === 'system') {
        void fetchSystemProxy(true);
      }
    }
  };

  return {
    servers: initialServers,
    currentServerId: defaultCurrentId,
    danmuConfig: initialDanmu,
    globalProxyConfig: initialGlobalProxy,
    streamSpeedTestConfig: initialSpeedTestConfig,
    imageProxyRevision: 1,

    addOrUpdateServer: (serverData, options) => {
      const reconciled = reconcileServerLines<SavedServer>({
        ...serverData,
        primaryUrl: serverData.primaryUrl || serverData.url,
        lastActive: Date.now(),
      });
      set((state) => {
        const existingIdx = state.servers.findIndex((s) => s.id === reconciled.id);

        let newServers: SavedServer[];
        if (existingIdx >= 0) {
          newServers = [...state.servers];
          newServers[existingIdx] = reconciled;
        } else {
          newServers = [reconciled, ...state.servers];
        }

        // Sort by lastActive descending
        newServers.sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));

        // 未验证的服务器（例如离线时保存）不抢占当前选中项，避免首页加载出空媒体库
        const nextCurrentId =
          options?.makeCurrent === false
            ? state.currentServerId || reconciled.id
            : reconciled.id;

        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(newServers));
          if (nextCurrentId) {
            localStorage.setItem(CURRENT_SERVER_KEY, nextCurrentId);
          }
        } catch (e) {
          console.error(e);
        }

        return {
          servers: newServers,
          currentServerId: nextCurrentId,
        };
      });
      const hostsStore = useEmbyHostsStore.getState();
      for (const line of getServerAllLines(reconciled)) {
        hostsStore.recordUrl(reconciled.id, line.url, 'api');
      }
      syncWithOptionalRevision(true);
    },

    /**
     * 就地更新已保存服务器的信息（名称 / 地址 / 备用线路 / 账号 / 令牌 / 代理等）。
     * 不改变当前选中的服务器，也不刷新 lastActive 排序，仅用于"编辑服务器信息"场景。
     */
    updateServer: (id, updates) => {
      let changed = false;
      let updatedSnapshot: SavedServer | null = null;
      set((state) => {
        if (!state.servers.some((s) => s.id === id)) return state;
        changed = true;
        const newServers = state.servers.map((s) => {
          if (s.id !== id) return s;
          const isPrimaryActive = !s.activeLineId || s.activeLineId === PRIMARY_LINE_ID;
          const nextPrimaryUrl =
            updates.primaryUrl !== undefined
              ? updates.primaryUrl
              : updates.url !== undefined && isPrimaryActive
              ? updates.url
              : s.primaryUrl || s.url;
          const merged = reconcileServerLines<SavedServer>({
            ...s,
            ...updates,
            primaryUrl: nextPrimaryUrl,
          });
          updatedSnapshot = merged;
          return merged;
        });

        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(newServers));
        } catch (e) {
          console.error(e);
        }

        return { servers: newServers };
      });
      if (changed) {
        if (updatedSnapshot) {
          const hostsStore = useEmbyHostsStore.getState();
          for (const line of getServerAllLines(updatedSnapshot)) {
            hostsStore.recordUrl(id, line.url, 'api');
          }
        }
        syncWithOptionalRevision(true);
      }
    },

    removeServer: (id: string) => {
      set((state) => {
        const newServers = state.servers.filter((s) => s.id !== id);
        const nextId =
          state.currentServerId === id
            ? newServers.length > 0
              ? newServers[0].id
              : null
            : state.currentServerId;

        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(newServers));
          if (nextId) {
            localStorage.setItem(CURRENT_SERVER_KEY, nextId);
          } else {
            localStorage.removeItem(CURRENT_SERVER_KEY);
          }
        } catch (e) {
          console.error(e);
        }

        return {
          servers: newServers,
          currentServerId: nextId,
        };
      });
      useEmbyHostsStore.getState().removeServer(id);
      syncWithOptionalRevision(true);
    },

    setCurrentServer: (id: string) => {
      set((state) => {
        const now = Date.now();
        const newServers = state.servers
          .map((s) => (s.id === id ? { ...s, lastActive: now } : s))
          .sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(newServers));
          localStorage.setItem(CURRENT_SERVER_KEY, id);
        } catch (e) {
          console.error(e);
        }
        return {
          servers: newServers,
          currentServerId: id,
        };
      });
      syncWithOptionalRevision(false);
    },

    switchServerLine: (serverId: string, lineId: string) => {
      let switchedUrl: string | null = null;
      set((state) => {
        const target = state.servers.find((s) => s.id === serverId);
        if (!target) return state;

        const allLines = getServerAllLines(target);
        const nextLine =
          allLines.find((l) => l.id === lineId) ||
          allLines.find((l) => l.id === PRIMARY_LINE_ID) ||
          allLines[0];
        if (!nextLine) return state;

        switchedUrl = nextLine.url;
        const newServers = state.servers.map((s) => {
          if (s.id !== serverId) return s;
          return reconcileServerLines<SavedServer>({
            ...s,
            primaryUrl: getServerPrimaryUrl(s),
            activeLineId: nextLine.id,
            url: nextLine.url,
            lastTestOk: nextLine.lastTestOk,
            lastLatencyMs: nextLine.lastLatencyMs,
            lastTestError: nextLine.lastTestError,
            lastTestAt: nextLine.lastTestAt,
            lastMaxSpeedBps: nextLine.lastMaxSpeedBps,
            lastAvgSpeedBps: nextLine.lastAvgSpeedBps,
            lastSpeedTestAt: nextLine.lastSpeedTestAt,
            lastSpeedSampleTitle: nextLine.lastSpeedSampleTitle,
            lastSpeedTestError: nextLine.lastSpeedTestError,
          });
        });

        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(newServers));
        } catch (e) {
          console.error(e);
        }
        return { servers: newServers };
      });
      if (switchedUrl) {
        useEmbyHostsStore.getState().recordUrl(serverId, switchedUrl, 'api');
        syncWithOptionalRevision(true);
      }
    },

    updateServerLineTestResult: (serverId, lineId, result) => {
      const testedAt = Date.now();
      set((state) => {
        if (!state.servers.some((s) => s.id === serverId)) return state;
        const newServers = state.servers.map((s) => {
          if (s.id !== serverId) return s;
          const activeId = getActiveServerLine(s)?.id || PRIMARY_LINE_ID;
          const isUpdatingActive = lineId === activeId;
          const testPatch = {
            lastTestOk: result.ok,
            lastLatencyMs: result.ok ? result.latencyMs : undefined,
            lastTestError: result.ok ? undefined : result.error || '连接失败',
            lastTestAt: testedAt,
          };

          if (lineId === PRIMARY_LINE_ID) {
            return {
              ...s,
              primaryLastTestOk: testPatch.lastTestOk,
              primaryLastLatencyMs: testPatch.lastLatencyMs,
              primaryLastTestError: testPatch.lastTestError,
              primaryLastTestAt: testPatch.lastTestAt,
              ...(isUpdatingActive ? testPatch : {}),
            };
          }

          const nextBackups = (s.backupLines || []).map((line) =>
            line.id === lineId ? { ...line, ...testPatch } : line
          );
          return {
            ...s,
            backupLines: nextBackups,
            ...(isUpdatingActive ? testPatch : {}),
          };
        });

        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(newServers));
        } catch (e) {
          console.error(e);
        }
        return { servers: newServers };
      });
    },

    updateServerLineSpeedResult: (serverId, lineId, result) => {
      const testedAt = Date.now();
      set((state) => {
        if (!state.servers.some((s) => s.id === serverId)) return state;
        const newServers = state.servers.map((s) => {
          if (s.id !== serverId) return s;
          const activeId = getActiveServerLine(s)?.id || PRIMARY_LINE_ID;
          const isUpdatingActive = lineId === activeId;
          const speedPatch = result.ok
            ? {
                lastMaxSpeedBps: result.maxSpeedBps,
                lastAvgSpeedBps: result.avgSpeedBps,
                lastSpeedTestAt: testedAt,
                lastSpeedSampleTitle: result.sampleTitle,
                lastSpeedTestError: undefined,
              }
            : {
                lastSpeedTestAt: testedAt,
                lastSpeedTestError: result.error || '流媒体测速失败',
              };

          if (lineId === PRIMARY_LINE_ID) {
            return {
              ...s,
              ...(result.ok
                ? {
                    primaryLastMaxSpeedBps: result.maxSpeedBps,
                    primaryLastAvgSpeedBps: result.avgSpeedBps,
                    primaryLastSpeedSampleTitle: result.sampleTitle,
                    primaryLastSpeedTestError: undefined,
                  }
                : {
                    primaryLastSpeedTestError: result.error || '流媒体测速失败',
                  }),
              primaryLastSpeedTestAt: testedAt,
              ...(isUpdatingActive ? speedPatch : {}),
            };
          }

          const nextBackups = (s.backupLines || []).map((line) =>
            line.id === lineId ? { ...line, ...speedPatch } : line
          );
          return {
            ...s,
            backupLines: nextBackups,
            ...(isUpdatingActive ? speedPatch : {}),
          };
        });

        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(newServers));
        } catch (e) {
          console.error(e);
        }
        return { servers: newServers };
      });
    },

    updateDanmuConfig: (config) => {
      set((state) => {
        const newCfg = { ...state.danmuConfig, ...config };
        try {
          localStorage.setItem(DANMU_STORAGE_KEY, JSON.stringify(newCfg));
        } catch (e) {
          console.error(e);
        }
        return { danmuConfig: newCfg };
      });
    },

    updateStreamSpeedTestConfig: (config) => {
      set((state) => {
        const next = normalizeStreamSpeedTestConfig({
          ...state.streamSpeedTestConfig,
          ...config,
        });
        try {
          localStorage.setItem(SPEED_TEST_CONFIG_KEY, JSON.stringify(next));
        } catch (e) {
          console.error(e);
        }
        return { streamSpeedTestConfig: next };
      });
    },

    updateGlobalProxyConfig: (config) => {
      set({ globalProxyConfig: config });
      try {
        localStorage.setItem(GLOBAL_PROXY_KEY, JSON.stringify(config));
      } catch (e) {
        console.error(e);
      }
      syncWithOptionalRevision(true);
    },

    getCurrentServer: () => {
      const { servers, currentServerId } = get();
      if (!currentServerId) return servers[0] || null;
      return servers.find((s) => s.id === currentServerId) || null;
    },

    testProxyConnection: async (proxy, targetUrl) => {
      const startTime = performance.now();
      try {
        let cleanUrl = targetUrl.trim();
        if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
          cleanUrl = `https://${cleanUrl}`;
        }
        cleanUrl = cleanUrl.replace(/\/+$/, '');

        // 如果是 Emby 服务器根地址，自动测试 /emby/System/Info/Public
        let testEndpoint = cleanUrl;
        if (!cleanUrl.includes('google.com') && !cleanUrl.includes('/generate_204') && !cleanUrl.includes('/emby/')) {
          testEndpoint = `${cleanUrl}/emby/System/Info/Public`;
        }

        const res = await httpClient(testEndpoint, {
          method: 'GET',
          headers: { Accept: '*/*' },
          proxy,
          respectSystemBypass: false,
          fallbackToDirect: false,
        });
        const latency = Math.round(performance.now() - startTime);
        if (res.ok || res.status === 204 || (res.status >= 200 && res.status < 400)) {
          return { ok: true, latency };
        } else {
          return { ok: false, latency, error: `HTTP ${res.status} ${res.statusText}` };
        }
      } catch (err: any) {
        return { ok: false, error: err.message || '连接失败' };
      }
    },

    importServers: (importedServers, mode = 'merge') => {
      const normalizedImported = importedServers.map((s) => reconcileServerLines(s));
      set((state) => {
        let newServers: SavedServer[];
        if (mode === 'replace') {
          newServers = [...normalizedImported];
        } else {
          const map = new Map<string, SavedServer>();
          state.servers.forEach((s) => {
            const key = `${getServerPrimaryUrl(s).toLowerCase()}___${s.username.trim().toLowerCase()}`;
            map.set(key, reconcileServerLines(s));
          });

          normalizedImported.forEach((imp) => {
            const key = `${getServerPrimaryUrl(imp).toLowerCase()}___${imp.username.trim().toLowerCase()}`;
            const existing = map.get(key);
            if (existing) {
              const mergedBackups = mergeBackupLines(existing.backupLines, imp.backupLines);
              const preferredActiveId = resolveMergedActiveLineId(existing, imp, mergedBackups);
              const useImpPrimaryTest = (imp.primaryLastTestAt || 0) >= (existing.primaryLastTestAt || 0);
              const useImpPrimarySpeed =
                (imp.primaryLastSpeedTestAt || 0) >= (existing.primaryLastSpeedTestAt || 0);
              const merged = reconcileServerLines({
                ...existing,
                ...imp,
                primaryUrl: getServerPrimaryUrl(imp) || getServerPrimaryUrl(existing),
                primaryLineName: imp.primaryLineName ?? existing.primaryLineName,
                primaryProxyMode: imp.primaryProxyMode ?? existing.primaryProxyMode,
                primaryLastTestOk: useImpPrimaryTest
                  ? imp.primaryLastTestOk
                  : existing.primaryLastTestOk,
                primaryLastLatencyMs: useImpPrimaryTest
                  ? imp.primaryLastLatencyMs
                  : existing.primaryLastLatencyMs,
                primaryLastTestError: useImpPrimaryTest
                  ? imp.primaryLastTestError
                  : existing.primaryLastTestError,
                primaryLastTestAt: useImpPrimaryTest
                  ? imp.primaryLastTestAt
                  : existing.primaryLastTestAt,
                primaryLastMaxSpeedBps: useImpPrimarySpeed
                  ? imp.primaryLastMaxSpeedBps
                  : existing.primaryLastMaxSpeedBps,
                primaryLastAvgSpeedBps: useImpPrimarySpeed
                  ? imp.primaryLastAvgSpeedBps
                  : existing.primaryLastAvgSpeedBps,
                primaryLastSpeedTestAt: useImpPrimarySpeed
                  ? imp.primaryLastSpeedTestAt
                  : existing.primaryLastSpeedTestAt,
                primaryLastSpeedSampleTitle: useImpPrimarySpeed
                  ? imp.primaryLastSpeedSampleTitle
                  : existing.primaryLastSpeedSampleTitle,
                primaryLastSpeedTestError: useImpPrimarySpeed
                  ? imp.primaryLastSpeedTestError
                  : existing.primaryLastSpeedTestError,
                backupLines: mergedBackups,
                activeLineId: preferredActiveId,
                // 保留已有密码与令牌（若导入的数据处于脱敏状态）
                password: imp.password || existing.password,
                accessToken: imp.accessToken || existing.accessToken,
                userAgent: imp.userAgent !== undefined ? imp.userAgent : existing.userAgent,
                directLibrary:
                  imp.directLibrary !== undefined ? imp.directLibrary : existing.directLibrary,
                directPlayback:
                  imp.directPlayback !== undefined ? imp.directPlayback : existing.directPlayback,
                lastActive: Math.max(existing.lastActive || 0, imp.lastActive || 0),
              });
              const mergedActive = getActiveServerLine(merged);
              map.set(key, {
                ...merged,
                lastTestOk: mergedActive?.lastTestOk,
                lastLatencyMs: mergedActive?.lastLatencyMs,
                lastTestError: mergedActive?.lastTestError,
                lastTestAt: mergedActive?.lastTestAt,
                lastMaxSpeedBps: mergedActive?.lastMaxSpeedBps,
                lastAvgSpeedBps: mergedActive?.lastAvgSpeedBps,
                lastSpeedTestAt: mergedActive?.lastSpeedTestAt,
                lastSpeedSampleTitle: mergedActive?.lastSpeedSampleTitle,
                lastSpeedTestError: mergedActive?.lastSpeedTestError,
              });
            } else {
              map.set(key, imp);
            }
          });

          newServers = Array.from(map.values());
        }

        newServers.sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));

        let nextCurrentId = state.currentServerId;
        if (!nextCurrentId || !newServers.some((s) => s.id === nextCurrentId)) {
          nextCurrentId = newServers[0]?.id || null;
        }

        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(newServers));
          if (nextCurrentId) {
            localStorage.setItem(CURRENT_SERVER_KEY, nextCurrentId);
          }
        } catch (e) {
          console.error(e);
        }

        return {
          servers: newServers,
          currentServerId: nextCurrentId,
        };
      });
      const embyHostsStore = useEmbyHostsStore.getState();
      for (const srv of normalizedImported) {
        if (!srv.id) continue;
        for (const line of getServerAllLines(srv)) {
          embyHostsStore.recordUrl(srv.id, line.url, 'api');
        }
      }
      syncWithOptionalRevision(true);
    },
  };
});

// 初始化后立即把当前全局代理与各服务器所有线路 UA/代理同步到 Rust（供 nocta-img 图片协议直接使用）
{
  const initialState = useAuthStore.getState();
  buildAndSyncRuntimeProxy(
    initialState.globalProxyConfig,
    initialState.servers,
    initialState.currentServerId
  );
}

// 全局注册活动代理配置解析器，供 httpClient 按目标服务器及线路 URL 匹配媒体库代理策略
registerProxyGetter((targetUrl?: string) => {
  const state = useAuthStore.getState();
  if (targetUrl) {
    const matched = findMatchingServerLineByUrl(state.servers, state.currentServerId, targetUrl);
    if (matched) {
      return (
        getServerLibraryProxyConfig(matched.server, matched.line.proxyMode, state.globalProxyConfig) ||
        state.globalProxyConfig
      );
    }
  }
  return state.globalProxyConfig;
});

// 全局注册纯全局代理配置解析器（供 WebDAV 等不隶属特定 Emby 服务器的同步服务使用）
registerGlobalProxyGetter(() => useAuthStore.getState().globalProxyConfig);

// 全局注册视频播放代理策略解析器（结合当前激活线路的连接方式与服务器设置）
registerPlaybackProxyGetter(() => {
  const state = useAuthStore.getState();
  const current = state.getCurrentServer();
  if (!current) {
    return { directPlayback: false };
  }
  const resolved = resolveServerPlaybackProxyOptions(current, state.globalProxyConfig);
  return {
    directPlayback: resolved.directPlayback,
    forceProxy: resolved.forceProxy,
    proxyConfig: resolved.serverProxyConfig,
  };
});

// 全局注册自定义 User-Agent 解析器，按服务器所有线路 URL 精确匹配对应配置
registerEmbyUserAgentGetter((serverUrl?: string) => {
  const state = useAuthStore.getState();
  if (serverUrl) {
    const matched = findMatchingServerLineByUrl(state.servers, state.currentServerId, serverUrl);
    if (matched) {
      return matched.server.userAgent?.trim() || undefined;
    }
  }
  return state.getCurrentServer()?.userAgent?.trim() || undefined;
});
