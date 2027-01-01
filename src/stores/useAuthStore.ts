import { readStorageRaw, removeStorageKey, writeStorageRaw } from '../utils/storageAdapter';
import { create } from 'zustand';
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
  normalizeStreamSpeedTestConfig,
  reconcileServerLines,
  reconcileUpdatedBackupLines,
  resolveLineProxyPolicy,
  resolveServerPlaybackProxyOptions,
  sanitizeBackupLines,
} from '../utils/serverLines';
import {
  clearDeletedTombstone,
  getMaxMatchingTombstoneTimestamp,
  isApplyingSyncedConfig,
  isOsdOverlayWindow,
  notifyLocalConfigMutated,
  recordDeletedTombstone,
  touchConfigFields,
  type DeletedItemTombstone,
} from '../services/configSyncMeta';
import { getEmbyServerSemanticKey, mergeEmbyServerLists } from '../services/configMerge';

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

export type SavedServerConfigFieldKey =
  | 'name'
  | 'primaryUrl'
  | 'primaryLineName'
  | 'primaryProxyMode'
  | 'userAgent'
  | 'proxyConfig'
  | 'directLibrary'
  | 'directPlayback';

export type SavedServerConfigFieldTimestamps = Partial<
  Record<SavedServerConfigFieldKey | '__base', number>
>;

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
  /** 凭据（username / password / accessToken / userId）最后修改时间戳（ms） */
  credentialsUpdatedAt?: number;
  /** 基础配置（名称 / 主线路 / UA / 代理 / 直连策略）最后修改时间戳（ms） */
  configUpdatedAt?: number;
  /** 基础配置逐字段最后修改时间戳（ms），防止并发修改不同属性（如名称 vs UA）互相覆盖 */
  configFieldUpdatedAt?: SavedServerConfigFieldTimestamps;
  /** 备用线路列表（增删改）最后修改时间戳（ms） */
  linesUpdatedAt?: number;
  /** 单服已删除备用线路墓碑（90 天 TTL），支持多端并发新增不同线路且删线不复活 */
  deletedBackupLines?: DeletedItemTombstone[];
  /** 当前激活线路切换时间戳（ms） */
  activeLineUpdatedAt?: number;
  lastActive: number;
}

interface AuthState {
  servers: SavedServer[];
  currentServerId: string | null;
  globalProxyConfig: ProxyConfig;
  streamSpeedTestConfig: StreamSpeedTestConfig;
  imageProxyRevision: number;

  // Actions
  addOrUpdateServer: (
    server: Omit<SavedServer, 'lastActive'>,
    options?: { makeCurrent?: boolean }
  ) => void;
  updateServer: (
    id: string,
    updates: Partial<Omit<SavedServer, 'id' | 'lastActive'>>,
    options?: { silent?: boolean }
  ) => void;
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
  updateGlobalProxyConfig: (config: ProxyConfig) => void;
  updateStreamSpeedTestConfig: (config: Partial<StreamSpeedTestConfig>) => void;
  getCurrentServer: () => SavedServer | null;
  testProxyConnection: (
    proxy: ProxyConfig,
    targetUrl: string
  ) => Promise<{ ok: boolean; latency?: number; error?: string }>;
  importServers: (
    servers: SavedServer[],
    mode?: 'merge' | 'replace',
    preferredCurrentId?: string | null
  ) => void;
}

const STORAGE_KEY = 'emby_auth_store';
const CURRENT_SERVER_KEY = 'emby_current_server_id';
const GLOBAL_PROXY_KEY = 'nocta_global_proxy';
const SPEED_TEST_CONFIG_KEY = 'nocta_stream_speed_test_config';

function loadInitialServers(): SavedServer[] {
  try {
    const raw = readStorageRaw(STORAGE_KEY);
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
    const savedId = readStorageRaw(CURRENT_SERVER_KEY);
    if (savedId && servers.some((s) => s.id === savedId)) {
      return savedId;
    }
  } catch {}
  return servers.length > 0 ? servers[0].id : null;
}

function loadInitialGlobalProxy(): ProxyConfig {
  try {
    const raw = readStorageRaw(GLOBAL_PROXY_KEY);
    return raw ? JSON.parse(raw) : { type: 'system' };
  } catch {
    return { type: 'system' };
  }
}

function loadInitialSpeedTestConfig(): StreamSpeedTestConfig {
  try {
    const raw = readStorageRaw(SPEED_TEST_CONFIG_KEY);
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
  // macOS 全屏透明 OSD 浮层严禁直接下发全局代理到 Rust，统一由主窗口同步
  if (isOsdOverlayWindow()) return;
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
      const key = normalizeServerUrl(line.url).toLowerCase();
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
            forceProxy: true,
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

function bumpMonotonicTs(prev: number | undefined, now: number): number {
  return Math.max(now, (prev || 0) + 1);
}

function backupLinesStructurallyEqual(
  a?: ServerBackupLine[],
  b?: ServerBackupLine[]
): boolean {
  const cleanA = sanitizeBackupLines(a);
  const cleanB = sanitizeBackupLines(b);
  if (cleanA.length !== cleanB.length) return false;
  for (let i = 0; i < cleanA.length; i++) {
    if (
      cleanA[i].url !== cleanB[i].url ||
      cleanA[i].name !== cleanB[i].name ||
      cleanA[i].proxyMode !== cleanB[i].proxyMode
    ) {
      return false;
    }
  }
  return true;
}

function proxyConfigEqual(a?: ProxyConfig, b?: ProxyConfig): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    (a.type || 'system') === (b.type || 'system') &&
    (a.serverUrl || '') === (b.serverUrl || '') &&
    (a.server || '') === (b.server || '') &&
    (a.port ?? null) === (b.port ?? null) &&
    (a.username || '') === (b.username || '') &&
    (a.password || '') === (b.password || '')
  );
}

const ALL_SERVER_CONFIG_FIELDS: SavedServerConfigFieldKey[] = [
  'name',
  'primaryUrl',
  'primaryLineName',
  'primaryProxyMode',
  'userAgent',
  'proxyConfig',
  'directLibrary',
  'directPlayback',
];

function computeChangedServerConfigFields(
  prev: SavedServer | undefined,
  next: SavedServer
): SavedServerConfigFieldKey[] {
  if (!prev) {
    return [...ALL_SERVER_CONFIG_FIELDS];
  }
  const changed: SavedServerConfigFieldKey[] = [];
  if (prev.name !== next.name) changed.push('name');
  if (getServerPrimaryUrl(prev) !== getServerPrimaryUrl(next)) changed.push('primaryUrl');
  if (prev.primaryLineName !== next.primaryLineName) changed.push('primaryLineName');
  if ((prev.primaryProxyMode || 'follow') !== (next.primaryProxyMode || 'follow')) {
    changed.push('primaryProxyMode');
  }
  if ((prev.userAgent || '') !== (next.userAgent || '')) changed.push('userAgent');
  if (!proxyConfigEqual(prev.proxyConfig, next.proxyConfig)) changed.push('proxyConfig');
  if (Boolean(prev.directLibrary) !== Boolean(next.directLibrary)) changed.push('directLibrary');
  if (Boolean(prev.directPlayback) !== Boolean(next.directPlayback)) changed.push('directPlayback');
  return changed;
}

function advanceServerConfigFieldTimestamps(
  prev: SavedServer | undefined,
  changedFields: SavedServerConfigFieldKey[],
  nextTs: number,
  explicitIncoming?: SavedServerConfigFieldTimestamps
): SavedServerConfigFieldTimestamps | undefined {
  if (explicitIncoming && Object.keys(explicitIncoming).length > 0) {
    return { ...explicitIncoming };
  }
  if (changedFields.length === 0) {
    return prev?.configFieldUpdatedAt;
  }
  const nextMap: SavedServerConfigFieldTimestamps = prev?.configFieldUpdatedAt
    ? { ...prev.configFieldUpdatedAt }
    : prev?.configUpdatedAt && prev.configUpdatedAt > 0
    ? { __base: prev.configUpdatedAt }
    : {};
  for (const field of changedFields) {
    nextMap[field] = Math.max(nextTs, (nextMap[field] || 0) + 1);
  }
  return nextMap;
}

export const useAuthStore = create<AuthState>((set, get) => {
  const initialServers = loadInitialServers();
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
    globalProxyConfig: initialGlobalProxy,
    streamSpeedTestConfig: initialSpeedTestConfig,
    imageProxyRevision: 1,

    addOrUpdateServer: (serverData, options) => {
      const now = Date.now();
      let savedSnapshot: SavedServer | null = null;
      set((state) => {
        let existingIdx = state.servers.findIndex((s) => s.id === serverData.id);
        if (existingIdx < 0) {
          const incomingPrimary = getServerPrimaryUrl({
            url: serverData.url,
            primaryUrl: serverData.primaryUrl,
          });
          const incomingUser = (serverData.username || '').trim();
          if (incomingPrimary && incomingUser) {
            const incomingKey = getEmbyServerSemanticKey({
              url: serverData.url,
              primaryUrl: serverData.primaryUrl,
              username: incomingUser,
            });
            existingIdx = state.servers.findIndex(
              (s) => getEmbyServerSemanticKey(s) === incomingKey
            );
          }
        }
        const prev = existingIdx >= 0 ? state.servers[existingIdx] : undefined;

        const baseReconciled = reconcileServerLines<SavedServer>({
          ...(prev || {}),
          ...serverData,
          // 若按主线路+用户名命中既有服务器，保留原有规范 ID 避免重复条目与旧密码残留
          id: prev ? prev.id : serverData.id,
          primaryUrl: serverData.primaryUrl || serverData.url,
          primaryLineName:
            'primaryLineName' in serverData ? serverData.primaryLineName : prev?.primaryLineName,
          primaryProxyMode: serverData.primaryProxyMode ?? prev?.primaryProxyMode,
          backupLines: serverData.backupLines ?? prev?.backupLines,
          activeLineId: serverData.activeLineId ?? prev?.activeLineId,
          userAgent: 'userAgent' in serverData ? serverData.userAgent : prev?.userAgent,
          proxyConfig: 'proxyConfig' in serverData ? serverData.proxyConfig : prev?.proxyConfig,
          directLibrary: serverData.directLibrary ?? prev?.directLibrary,
          directPlayback: serverData.directPlayback ?? prev?.directPlayback,
          lastActive: now,
        });

        let reconciled = baseReconciled;
        if (!isApplyingSyncedConfig()) {
          const tombFloor = Math.max(
            getMaxMatchingTombstoneTimestamp('servers', {
              id: baseReconciled.id,
              key: getEmbyServerSemanticKey(baseReconciled),
            }),
            prev
              ? getMaxMatchingTombstoneTimestamp('servers', {
                  id: prev.id,
                  key: getEmbyServerSemanticKey(prev),
                })
              : 0
          );
          const causalNow = Math.max(now, tombFloor + 1);
          const credChanged =
            !prev ||
            prev.username !== baseReconciled.username ||
            prev.password !== baseReconciled.password ||
            prev.accessToken !== baseReconciled.accessToken ||
            prev.userId !== baseReconciled.userId;
          const changedCfgFields = computeChangedServerConfigFields(prev, baseReconciled);
          const cfgChanged = !prev || changedCfgFields.length > 0;
          const linesChanged =
            !prev || !backupLinesStructurallyEqual(prev.backupLines, baseReconciled.backupLines);
          const activeLineChanged =
            !prev ||
            (prev.activeLineId || PRIMARY_LINE_ID) !==
              (baseReconciled.activeLineId || PRIMARY_LINE_ID);

          const resolvedCfgTs =
            serverData.configUpdatedAt ??
            (cfgChanged ? bumpMonotonicTs(prev?.configUpdatedAt, causalNow) : prev?.configUpdatedAt);
          const nextFieldTs = advanceServerConfigFieldTimestamps(
            prev,
            changedCfgFields,
            resolvedCfgTs || causalNow,
            serverData.configFieldUpdatedAt
          );
          const lineReconciled =
            linesChanged || (!prev && (baseReconciled.backupLines?.length || 0) > 0)
              ? reconcileUpdatedBackupLines({
                  prevLines: prev?.backupLines,
                  nextLines: baseReconciled.backupLines,
                  prevTombstones: serverData.deletedBackupLines ?? prev?.deletedBackupLines,
                  prevLinesUpdatedAt: prev?.linesUpdatedAt,
                  now: causalNow,
                })
              : null;

          reconciled = reconcileServerLines<SavedServer>({
            ...baseReconciled,
            ...(lineReconciled
              ? {
                  backupLines: lineReconciled.backupLines,
                  ...(lineReconciled.deletedBackupLines.length > 0
                    ? { deletedBackupLines: lineReconciled.deletedBackupLines }
                    : { deletedBackupLines: undefined }),
                }
              : {}),
            credentialsUpdatedAt:
              serverData.credentialsUpdatedAt ??
              (credChanged
                ? bumpMonotonicTs(prev?.credentialsUpdatedAt, causalNow)
                : prev?.credentialsUpdatedAt),
            configUpdatedAt: resolvedCfgTs,
            ...(nextFieldTs ? { configFieldUpdatedAt: nextFieldTs } : {}),
            linesUpdatedAt:
              serverData.linesUpdatedAt ??
              (linesChanged
                ? bumpMonotonicTs(prev?.linesUpdatedAt, causalNow)
                : prev?.linesUpdatedAt),
            activeLineUpdatedAt:
              serverData.activeLineUpdatedAt ??
              (activeLineChanged
                ? bumpMonotonicTs(prev?.activeLineUpdatedAt, causalNow)
                : prev?.activeLineUpdatedAt),
          });
        }

        savedSnapshot = reconciled;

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
          writeStorageRaw(STORAGE_KEY, JSON.stringify(newServers));
          if (nextCurrentId) {
            writeStorageRaw(CURRENT_SERVER_KEY, nextCurrentId);
          }
        } catch (e) {
          console.error(e);
        }

        return {
          servers: newServers,
          currentServerId: nextCurrentId,
        };
      });
      if (savedSnapshot) {
        const finalServer: SavedServer = savedSnapshot;
        const hostsStore = useEmbyHostsStore.getState();
        for (const line of getServerAllLines(finalServer)) {
          hostsStore.recordUrl(finalServer.id, line.url, 'api');
        }
        clearDeletedTombstone('servers', {
          id: finalServer.id,
          key: getEmbyServerSemanticKey(finalServer),
        });
        notifyLocalConfigMutated('emby_server_upsert');
      }
      syncWithOptionalRevision(true);
    },

    /**
     * 就地更新已保存服务器的信息（名称 / 地址 / 备用线路 / 账号 / 令牌 / 代理等）。
     * 不改变当前选中的服务器，也不刷新 lastActive 排序，仅用于"编辑服务器信息"场景。
     * 当 options.silent 为 true 时（如首页 401 静默刷新访问令牌），仅更新本地会话状态，
     * 绝不抬高 credentialsUpdatedAt 或触发云端自动同步，避免覆盖他端/本机的新密码。
     */
    updateServer: (id, updates, options) => {
      let changed = false;
      let syncRelevantChanged = false;
      let updatedSnapshot: SavedServer | null = null;
      const isSilentUpdate = options?.silent === true;
      const now = Date.now();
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
          let merged = reconcileServerLines<SavedServer>({
            ...s,
            ...updates,
            primaryUrl: nextPrimaryUrl,
          });

          if (!isApplyingSyncedConfig() && !isSilentUpdate) {
            const tombFloor = Math.max(
              getMaxMatchingTombstoneTimestamp('servers', {
                id: s.id,
                key: getEmbyServerSemanticKey(merged),
              }),
              getMaxMatchingTombstoneTimestamp('servers', {
                id: s.id,
                key: getEmbyServerSemanticKey(s),
              })
            );
            const causalNow = Math.max(now, tombFloor + 1);
            const credChanged =
              (updates.username !== undefined && updates.username !== s.username) ||
              (updates.password !== undefined && updates.password !== s.password) ||
              (updates.accessToken !== undefined && updates.accessToken !== s.accessToken) ||
              (updates.userId !== undefined && updates.userId !== s.userId);
            const changedCfgFields = computeChangedServerConfigFields(s, merged);
            const cfgChanged = changedCfgFields.length > 0;
            const linesChanged =
              updates.backupLines !== undefined &&
              !backupLinesStructurallyEqual(s.backupLines, merged.backupLines);
            const activeLineChanged =
              updates.activeLineId !== undefined &&
              (merged.activeLineId || PRIMARY_LINE_ID) !== (s.activeLineId || PRIMARY_LINE_ID);

            if (credChanged || cfgChanged || linesChanged || activeLineChanged) {
              syncRelevantChanged = true;
              const resolvedCfgTs =
                updates.configUpdatedAt ??
                (cfgChanged ? bumpMonotonicTs(s.configUpdatedAt, causalNow) : s.configUpdatedAt);
              const nextFieldTs = advanceServerConfigFieldTimestamps(
                s,
                changedCfgFields,
                resolvedCfgTs || causalNow,
                updates.configFieldUpdatedAt
              );
              const lineReconciled = linesChanged
                ? reconcileUpdatedBackupLines({
                    prevLines: s.backupLines,
                    nextLines: merged.backupLines,
                    prevTombstones: updates.deletedBackupLines ?? s.deletedBackupLines,
                    prevLinesUpdatedAt: s.linesUpdatedAt,
                    now: causalNow,
                  })
                : null;

              merged = reconcileServerLines<SavedServer>({
                ...merged,
                ...(lineReconciled
                  ? {
                      backupLines: lineReconciled.backupLines,
                      ...(lineReconciled.deletedBackupLines.length > 0
                        ? { deletedBackupLines: lineReconciled.deletedBackupLines }
                        : { deletedBackupLines: undefined }),
                    }
                  : {}),
                credentialsUpdatedAt:
                  updates.credentialsUpdatedAt ??
                  (credChanged
                    ? bumpMonotonicTs(s.credentialsUpdatedAt, causalNow)
                    : s.credentialsUpdatedAt),
                configUpdatedAt: resolvedCfgTs,
                ...(nextFieldTs ? { configFieldUpdatedAt: nextFieldTs } : {}),
                linesUpdatedAt:
                  updates.linesUpdatedAt ??
                  (linesChanged ? bumpMonotonicTs(s.linesUpdatedAt, causalNow) : s.linesUpdatedAt),
                activeLineUpdatedAt:
                  updates.activeLineUpdatedAt ??
                  (activeLineChanged
                    ? bumpMonotonicTs(s.activeLineUpdatedAt, causalNow)
                    : s.activeLineUpdatedAt),
              });
            }
          }

          updatedSnapshot = merged;
          return merged;
        });

        try {
          writeStorageRaw(STORAGE_KEY, JSON.stringify(newServers));
        } catch (e) {
          console.error(e);
        }

        return { servers: newServers };
      });
      if (changed) {
        if (updatedSnapshot) {
          const finalServer: SavedServer = updatedSnapshot;
          const hostsStore = useEmbyHostsStore.getState();
          for (const line of getServerAllLines(finalServer)) {
            hostsStore.recordUrl(id, line.url, 'api');
          }
          if (syncRelevantChanged) {
            clearDeletedTombstone('servers', {
              id: finalServer.id,
              key: getEmbyServerSemanticKey(finalServer),
            });
            notifyLocalConfigMutated('emby_server_update');
          }
        }
        syncWithOptionalRevision(!isSilentUpdate);
      }
    },

    removeServer: (id: string) => {
      let removedTarget: SavedServer | undefined;
      set((state) => {
        removedTarget = state.servers.find((s) => s.id === id);
        const newServers = state.servers.filter((s) => s.id !== id);
        const nextId =
          state.currentServerId === id
            ? newServers.length > 0
              ? newServers[0].id
              : null
            : state.currentServerId;

        try {
          writeStorageRaw(STORAGE_KEY, JSON.stringify(newServers));
          if (nextId) {
            writeStorageRaw(CURRENT_SERVER_KEY, nextId);
          } else {
            removeStorageKey(CURRENT_SERVER_KEY);
          }
        } catch (e) {
          console.error(e);
        }

        return {
          servers: newServers,
          currentServerId: nextId,
        };
      });
      if (removedTarget) {
        const entityMaxTs = Math.max(
          removedTarget.credentialsUpdatedAt || 0,
          removedTarget.configUpdatedAt || 0,
          removedTarget.linesUpdatedAt || 0,
          removedTarget.activeLineUpdatedAt || 0
        );
        recordDeletedTombstone('servers', {
          id: removedTarget.id,
          key: getEmbyServerSemanticKey(removedTarget),
          minTimestamp: entityMaxTs > 0 ? entityMaxTs + 1 : undefined,
        });
        notifyLocalConfigMutated('emby_server_remove');
      }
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
          writeStorageRaw(STORAGE_KEY, JSON.stringify(newServers));
          writeStorageRaw(CURRENT_SERVER_KEY, id);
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
      let lineActuallyChanged = false;
      const now = Date.now();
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
        lineActuallyChanged = (target.activeLineId || PRIMARY_LINE_ID) !== nextLine.id;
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
            activeLineUpdatedAt:
              lineActuallyChanged && !isApplyingSyncedConfig()
                ? bumpMonotonicTs(s.activeLineUpdatedAt, now)
                : s.activeLineUpdatedAt,
          });
        });

        try {
          writeStorageRaw(STORAGE_KEY, JSON.stringify(newServers));
        } catch (e) {
          console.error(e);
        }
        return { servers: newServers };
      });
      if (switchedUrl) {
        useEmbyHostsStore.getState().recordUrl(serverId, switchedUrl, 'api');
        if (lineActuallyChanged) {
          notifyLocalConfigMutated('emby_server_switch_line');
        }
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
          writeStorageRaw(STORAGE_KEY, JSON.stringify(newServers));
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
          writeStorageRaw(STORAGE_KEY, JSON.stringify(newServers));
        } catch (e) {
          console.error(e);
        }
        return { servers: newServers };
      });
    },

    updateStreamSpeedTestConfig: (config) => {
      const prev = get().streamSpeedTestConfig;
      const next = normalizeStreamSpeedTestConfig({
        ...prev,
        ...config,
      });
      const changedFields: string[] = [];
      if (prev.durationSec !== next.durationSec) changedFields.push('durationSec');
      if (prev.maxTrafficMB !== next.maxTrafficMB) changedFields.push('maxTrafficMB');
      if (changedFields.length === 0) return;

      set({ streamSpeedTestConfig: next });
      try {
        writeStorageRaw(SPEED_TEST_CONFIG_KEY, JSON.stringify(next));
      } catch (e) {
        console.error(e);
      }
      touchConfigFields('streamSpeedTestConfig', changedFields);
      notifyLocalConfigMutated('stream_speed_test_config');
    },

    updateGlobalProxyConfig: (config) => {
      const prev = get().globalProxyConfig;
      const semanticallySame = proxyConfigEqual(prev, config);
      if (semanticallySame && !isApplyingSyncedConfig()) {
        return;
      }
      const changedFields: string[] = [];
      if (!semanticallySame) {
        if ((prev.type || 'system') !== (config.type || 'system')) changedFields.push('type');
        if ((prev.serverUrl || '') !== (config.serverUrl || '')) changedFields.push('serverUrl');
        if ((prev.server || '') !== (config.server || '')) changedFields.push('server');
        if ((prev.port ?? null) !== (config.port ?? null)) changedFields.push('port');
        if ((prev.username || '') !== (config.username || '')) changedFields.push('username');
        if ((prev.password || '') !== (config.password || '')) changedFields.push('password');
      }

      set({ globalProxyConfig: config });
      try {
        writeStorageRaw(GLOBAL_PROXY_KEY, JSON.stringify(config));
      } catch (e) {
        console.error(e);
      }
      if (!semanticallySame) {
        touchConfigFields(
          'globalProxyConfig',
          changedFields.length > 0 ? changedFields : ['type']
        );
        notifyLocalConfigMutated('global_proxy_config');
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

    importServers: (importedServers, mode = 'merge', preferredCurrentId) => {
      const normalizedImported = importedServers.map((s) => reconcileServerLines(s));
      set((state) => {
        let newServers: SavedServer[];
        if (mode === 'replace') {
          newServers = [...normalizedImported];
        } else {
          newServers = mergeEmbyServerLists(state.servers, normalizedImported).servers;
        }

        newServers.sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));

        let nextCurrentId =
          preferredCurrentId && newServers.some((s) => s.id === preferredCurrentId)
            ? preferredCurrentId
            : state.currentServerId;
        if (!nextCurrentId || !newServers.some((s) => s.id === nextCurrentId)) {
          nextCurrentId = newServers[0]?.id || null;
        }

        try {
          writeStorageRaw(STORAGE_KEY, JSON.stringify(newServers));
          if (nextCurrentId) {
            writeStorageRaw(CURRENT_SERVER_KEY, nextCurrentId);
          } else {
            removeStorageKey(CURRENT_SERVER_KEY);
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

// 全局注册活动代理配置解析器，供 httpClient 按目标服务器及线路 URL 匹配媒体库代理策略（透传 forceProxy）
registerProxyGetter((targetUrl?: string) => {
  const state = useAuthStore.getState();
  if (targetUrl) {
    const matched = findMatchingServerLineByUrl(state.servers, state.currentServerId, targetUrl);
    if (matched) {
      const resolved = resolveLineProxyPolicy(
        matched.line.proxyMode,
        matched.server,
        state.globalProxyConfig,
        'library'
      );
      if (resolved.forceProxy) {
        return { proxyConfig: resolved.proxyConfig, forceProxy: true };
      }
      if (
        matched.line.proxyMode === 'follow' &&
        !matched.server.directLibrary &&
        !matched.server.proxyConfig
      ) {
        return state.globalProxyConfig;
      }
      return resolved.proxyConfig;
    }
  }
  return state.globalProxyConfig;
});

// 全局注册纯全局代理配置解析器（供 WebDAV 等不隶属特定 Emby 服务器的同步服务使用）
registerGlobalProxyGetter(() => useAuthStore.getState().globalProxyConfig);

// 全局注册视频播放代理策略解析器（支持按 serverId 或线路 URL 精确解析，缺省回退当前活跃服务器）
registerPlaybackProxyGetter((serverIdOrUrl?: string) => {
  const state = useAuthStore.getState();
  let targetServer: SavedServer | null = null;
  let matchedLine: ResolvedServerLine | undefined;

  if (serverIdOrUrl) {
    const byId = state.servers.find((s) => s.id === serverIdOrUrl);
    if (byId) {
      targetServer = byId;
    } else {
      const matched = findMatchingServerLineByUrl(
        state.servers,
        state.currentServerId,
        serverIdOrUrl
      );
      if (matched) {
        targetServer = matched.server;
        matchedLine = matched.line;
      }
    }
  }

  if (!targetServer) {
    targetServer = state.getCurrentServer();
  }
  if (!targetServer) {
    return { directPlayback: false };
  }

  const serverForPolicy = matchedLine
    ? { ...targetServer, activeLineId: matchedLine.id, url: matchedLine.url }
    : targetServer;
  const resolved = resolveServerPlaybackProxyOptions(serverForPolicy, state.globalProxyConfig);
  return {
    directPlayback: resolved.directPlayback,
    forceProxy: resolved.forceProxy,
    proxyConfig: resolved.serverProxyConfig,
  };
});

// 全局注册自定义 User-Agent 解析器，按服务器所有线路 URL 精确匹配对应配置
registerEmbyUserAgentGetter((serverUrl?: string) => {
  const state = useAuthStore.getState();
  const current = state.getCurrentServer();
  if (serverUrl) {
    const matched = findMatchingServerLineByUrl(state.servers, state.currentServerId, serverUrl);
    if (matched) {
      return matched.server.userAgent?.trim() || undefined;
    }
  }
  return current?.userAgent?.trim() || undefined;
});
