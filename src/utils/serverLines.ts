import { ProxyConfig, formatProxyUrl } from '../api/http';
import {
  sanitizeTombstoneList,
  type DeletedItemTombstone,
} from '../services/configSyncMeta';

/** 单条线路的连接策略：跟随全局 / 强制直连 / 强制代理 */
export type RouteProxyMode = 'follow' | 'direct' | 'proxy';

export const PRIMARY_LINE_ID = 'primary';

export interface StreamSpeedTestConfig {
  /** 单次流媒体带宽测速时长（秒），默认 60 秒，范围 5..=180 秒 */
  durationSec: number;
  /** 单次测速流量上限（MB），0 表示不限制（默认 0，完整跑满测速时长） */
  maxTrafficMB: number;
}

export const DEFAULT_STREAM_SPEED_TEST_CONFIG: StreamSpeedTestConfig = {
  durationSec: 60,
  maxTrafficMB: 0,
};

export const SPEED_TEST_DURATION_PRESETS_SEC = [10, 30, 60, 120] as const;
export const SPEED_TEST_TRAFFIC_PRESETS_MB = [0, 128, 512, 1024, 2048] as const;

export function normalizeStreamSpeedTestConfig(
  raw?: Partial<StreamSpeedTestConfig> | null
): StreamSpeedTestConfig {
  const rawDur = Number(raw?.durationSec);
  const durationSec =
    Number.isFinite(rawDur) && rawDur > 0
      ? Math.max(5, Math.min(180, Math.round(rawDur)))
      : DEFAULT_STREAM_SPEED_TEST_CONFIG.durationSec;

  const rawMaxMB = Number(raw?.maxTrafficMB);
  const maxTrafficMB =
    Number.isFinite(rawMaxMB) && rawMaxMB > 0
      ? Math.max(16, Math.min(10240, Math.round(rawMaxMB)))
      : 0;

  return { durationSec, maxTrafficMB };
}

export type SpeedTier = 'excellent' | 'good' | 'fair' | 'slow';

export function getSpeedTier(bytesPerSec?: number): SpeedTier {
  const bps = bytesPerSec || 0;
  if (bps >= 15 * 1024 * 1024) return 'excellent'; // >= 15 MB/s (120 Mbps)
  if (bps >= 5 * 1024 * 1024) return 'good'; // >= 5 MB/s (40 Mbps)
  if (bps >= 1.5 * 1024 * 1024) return 'fair'; // >= 1.5 MB/s (12 Mbps)
  return 'slow';
}

export function formatSpeedBytesPerSec(bytesPerSec?: number): string {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 KB/s';
  const mbpsByte = bytesPerSec / (1024 * 1024);
  if (mbpsByte >= 100) return `${mbpsByte.toFixed(0)} MB/s`;
  if (mbpsByte >= 10) return `${mbpsByte.toFixed(1)} MB/s`;
  if (mbpsByte >= 1) return `${mbpsByte.toFixed(2)} MB/s`;
  const kbpsByte = bytesPerSec / 1024;
  return `${Math.max(1, Math.round(kbpsByte))} KB/s`;
}

export function formatSpeedMbps(bytesPerSec?: number): string {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 Mbps';
  const mbps = (bytesPerSec * 8) / (1000 * 1000);
  if (mbps >= 100) return `${Math.round(mbps)} Mbps`;
  if (mbps >= 10) return `${mbps.toFixed(1)} Mbps`;
  return `${mbps.toFixed(2)} Mbps`;
}

export function formatDownloadedBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 10) return `${mb.toFixed(0)} MB`;
  return `${mb.toFixed(1)} MB`;
}

export interface ServerBackupLine {
  id: string;
  name: string;
  url: string;
  proxyMode: RouteProxyMode;
  lastTestOk?: boolean;
  lastLatencyMs?: number;
  lastTestError?: string;
  lastTestAt?: number;
  /** 最近一次流媒体下载峰值最大网速（字节/秒） */
  lastMaxSpeedBps?: number;
  /** 最近一次流媒体下载平均网速（字节/秒） */
  lastAvgSpeedBps?: number;
  /** 最近一次流媒体测速时间戳（ms） */
  lastSpeedTestAt?: number;
  /** 最近一次流媒体测速抽样影片名 */
  lastSpeedSampleTitle?: string;
  /** 最近一次流媒体测速错误信息 */
  lastSpeedTestError?: string;
  /** 该条备用线路（名称 / 地址 / 代理模式）最后修改时间戳（ms） */
  updatedAt?: number;
}

export interface ResolvedServerLine {
  id: string;
  isPrimary: boolean;
  name: string;
  url: string;
  proxyMode: RouteProxyMode;
  lastTestOk?: boolean;
  lastLatencyMs?: number;
  lastTestError?: string;
  lastTestAt?: number;
  lastMaxSpeedBps?: number;
  lastAvgSpeedBps?: number;
  lastSpeedTestAt?: number;
  lastSpeedSampleTitle?: string;
  lastSpeedTestError?: string;
}

export interface ServerLinesLike {
  url: string;
  primaryUrl?: string;
  primaryLineName?: string;
  primaryProxyMode?: RouteProxyMode;
  primaryLastTestOk?: boolean;
  primaryLastLatencyMs?: number;
  primaryLastTestError?: string;
  primaryLastTestAt?: number;
  primaryLastMaxSpeedBps?: number;
  primaryLastAvgSpeedBps?: number;
  primaryLastSpeedTestAt?: number;
  primaryLastSpeedSampleTitle?: string;
  primaryLastSpeedTestError?: string;
  backupLines?: ServerBackupLine[];
  activeLineId?: string;
  proxyConfig?: ProxyConfig;
  directLibrary?: boolean;
  directPlayback?: boolean;
  lastTestOk?: boolean;
  lastLatencyMs?: number;
  lastTestError?: string;
  lastTestAt?: number;
  lastMaxSpeedBps?: number;
  lastAvgSpeedBps?: number;
  lastSpeedTestAt?: number;
  lastSpeedSampleTitle?: string;
  lastSpeedTestError?: string;
}

export function normalizeLineUrl(rawUrl: string): string {
  let clean = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
    clean = `http://${clean}`;
  }
  return clean;
}

export function normalizeRouteProxyMode(mode?: string | null): RouteProxyMode {
  if (mode === 'direct' || mode === 'proxy' || mode === 'follow') {
    return mode;
  }
  return 'follow';
}

export function formatLineHost(rawUrl: string): string {
  const clean = normalizeLineUrl(rawUrl);
  if (!clean) return '';
  try {
    return new URL(clean).host;
  } catch {
    return clean.replace(/^https?:\/\//, '');
  }
}

export function getRouteProxyModeLabel(mode?: RouteProxyMode): string {
  switch (mode) {
    case 'direct':
      return '直连';
    case 'proxy':
      return '代理';
    default:
      return '跟随全局';
  }
}

export function getServerPrimaryUrl(server?: Pick<ServerLinesLike, 'url' | 'primaryUrl'> | null): string {
  if (!server) return '';
  return normalizeLineUrl(server.primaryUrl || server.url || '');
}

export function sanitizeBackupLines(lines?: ServerBackupLine[] | null): ServerBackupLine[] {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const seenIds = new Set<string>();
  const result: ServerBackupLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw) continue;
    const cleanUrl = normalizeLineUrl(raw.url || '');
    if (!cleanUrl) continue;

    let id = (raw.id || '').trim();
    if (!id || id === PRIMARY_LINE_ID || seenIds.has(id)) {
      id = `line-${i + 1}-${Math.random().toString(36).slice(2, 8)}`;
    }
    seenIds.add(id);

    const cleanName = (raw.name || '').trim() || formatLineHost(cleanUrl) || `备用线路 ${result.length + 1}`;
    const updatedAt =
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
        ? Math.floor(raw.updatedAt)
        : undefined;
    result.push({
      id,
      name: cleanName,
      url: cleanUrl,
      proxyMode: normalizeRouteProxyMode(raw.proxyMode),
      lastTestOk: raw.lastTestOk,
      lastLatencyMs: raw.lastLatencyMs,
      lastTestError: raw.lastTestError,
      lastTestAt: raw.lastTestAt,
      lastMaxSpeedBps: raw.lastMaxSpeedBps,
      lastAvgSpeedBps: raw.lastAvgSpeedBps,
      lastSpeedTestAt: raw.lastSpeedTestAt,
      lastSpeedSampleTitle: raw.lastSpeedSampleTitle,
      lastSpeedTestError: raw.lastSpeedTestError,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
  }

  return result;
}

export function getServerAllLines(server?: ServerLinesLike | null): ResolvedServerLine[] {
  if (!server) return [];
  const primaryUrl = getServerPrimaryUrl(server);
  if (!primaryUrl) return [];

  const isPrimaryActive = !server.activeLineId || server.activeLineId === PRIMARY_LINE_ID;

  const primaryLine: ResolvedServerLine = {
    id: PRIMARY_LINE_ID,
    isPrimary: true,
    name: server.primaryLineName?.trim() || '主线路',
    url: primaryUrl,
    proxyMode: normalizeRouteProxyMode(server.primaryProxyMode),
    lastTestOk:
      server.primaryLastTestOk !== undefined
        ? server.primaryLastTestOk
        : isPrimaryActive
        ? server.lastTestOk
        : undefined,
    lastLatencyMs:
      server.primaryLastLatencyMs !== undefined
        ? server.primaryLastLatencyMs
        : isPrimaryActive
        ? server.lastLatencyMs
        : undefined,
    lastTestError:
      server.primaryLastTestError !== undefined
        ? server.primaryLastTestError
        : isPrimaryActive
        ? server.lastTestError
        : undefined,
    lastTestAt:
      server.primaryLastTestAt !== undefined
        ? server.primaryLastTestAt
        : isPrimaryActive
        ? server.lastTestAt
        : undefined,
    lastMaxSpeedBps:
      server.primaryLastMaxSpeedBps !== undefined
        ? server.primaryLastMaxSpeedBps
        : isPrimaryActive
        ? server.lastMaxSpeedBps
        : undefined,
    lastAvgSpeedBps:
      server.primaryLastAvgSpeedBps !== undefined
        ? server.primaryLastAvgSpeedBps
        : isPrimaryActive
        ? server.lastAvgSpeedBps
        : undefined,
    lastSpeedTestAt:
      server.primaryLastSpeedTestAt !== undefined
        ? server.primaryLastSpeedTestAt
        : isPrimaryActive
        ? server.lastSpeedTestAt
        : undefined,
    lastSpeedSampleTitle:
      server.primaryLastSpeedSampleTitle !== undefined
        ? server.primaryLastSpeedSampleTitle
        : isPrimaryActive
        ? server.lastSpeedSampleTitle
        : undefined,
    lastSpeedTestError:
      server.primaryLastSpeedTestError !== undefined
        ? server.primaryLastSpeedTestError
        : isPrimaryActive
        ? server.lastSpeedTestError
        : undefined,
  };

  const backups = sanitizeBackupLines(server.backupLines).map<ResolvedServerLine>((line) => ({
    ...line,
    isPrimary: false,
  }));

  return [primaryLine, ...backups];
}

export function getActiveServerLine(server?: ServerLinesLike | null): ResolvedServerLine | null {
  const all = getServerAllLines(server);
  if (all.length === 0) return null;
  const activeId = server?.activeLineId;
  if (activeId && activeId !== PRIMARY_LINE_ID) {
    const found = all.find((line) => line.id === activeId);
    if (found) return found;
  }
  return all[0];
}

export function hasBackupLines(server?: ServerLinesLike | null): boolean {
  return sanitizeBackupLines(server?.backupLines).length > 0;
}

/**
 * 为「强制代理」线路解析复用全局的代理通道：
 * 1. 若服务器自身配置了非 direct 的 proxyConfig，优先使用；
 * 2. 否则若全局配置中保留了手动代理地址（即使当前全局模式切为 direct），优先复用该手动代理；
 * 3. 否则退回 system（自动读取操作系统代理）。
 */
export function resolveForcedProxyConfig(
  globalProxy?: ProxyConfig | null,
  serverProxy?: ProxyConfig | null
): ProxyConfig {
  if (serverProxy && serverProxy.type !== 'direct') {
    return serverProxy;
  }

  if (globalProxy) {
    if (globalProxy.type === 'manual' || globalProxy.type === 'http' || globalProxy.type === 'socks5') {
      const manualUrl = formatProxyUrl(globalProxy);
      if (manualUrl) return globalProxy;
    }

    // 全局处于 direct/system 但用户此前填写过手动代理地址：
    // 若全局是 system 则尊重系统代理；若全局是 direct 但留有手动代理地址则复用手动代理
    if (globalProxy.type === 'direct') {
      const candidateManual: ProxyConfig = {
        ...globalProxy,
        type: 'manual',
      };
      if (formatProxyUrl(candidateManual)) {
        return candidateManual;
      }
    }
  }

  return { type: 'system' };
}

/**
 * 根据单条线路的连接方式，解析媒体库或视频播放对应的 ProxyConfig 与直连/强制代理标记。
 */
export function resolveLineProxyPolicy(
  lineProxyMode: RouteProxyMode | undefined,
  server: Pick<ServerLinesLike, 'proxyConfig' | 'directLibrary' | 'directPlayback'> | null | undefined,
  globalProxy: ProxyConfig,
  scope: 'library' | 'playback'
): {
  proxyConfig: ProxyConfig;
  direct: boolean;
  forceProxy: boolean;
} {
  const mode = normalizeRouteProxyMode(lineProxyMode);

  if (mode === 'direct') {
    return {
      proxyConfig: { type: 'direct' },
      direct: true,
      forceProxy: false,
    };
  }

  if (mode === 'proxy') {
    const forced = resolveForcedProxyConfig(globalProxy, server?.proxyConfig);
    return {
      proxyConfig: forced,
      direct: false,
      forceProxy: true,
    };
  }

  // follow: 遵循既有服务器直连开关与全局代理策略
  const isServerDirect =
    scope === 'library' ? Boolean(server?.directLibrary) : Boolean(server?.directPlayback);
  if (isServerDirect) {
    return {
      proxyConfig: { type: 'direct' },
      direct: true,
      forceProxy: false,
    };
  }

  const effective = server?.proxyConfig || globalProxy;
  return {
    proxyConfig: effective,
    direct: server?.proxyConfig?.type === 'direct',
    forceProxy: false,
  };
}

/**
 * 为播放/中转/诊断/预加载统一解析当前激活线路的代理选项，供 resolveMpvProxyDetailed 与 engine.load 复用。
 */
export function resolveServerPlaybackProxyOptions(
  server: ServerLinesLike | null | undefined,
  globalProxy: ProxyConfig
): {
  directPlayback: boolean;
  forceProxy: boolean;
  serverProxyConfig?: ProxyConfig;
} {
  if (!server) {
    return { directPlayback: false, forceProxy: false };
  }
  const activeLine = getActiveServerLine(server);
  const resolved = resolveLineProxyPolicy(
    activeLine?.proxyMode,
    server,
    globalProxy,
    'playback'
  );
  // 若线路/服务器要求直连，不强制覆写 serverProxyConfig 为 direct，以便播放器内临时「强制代理」覆写仍可生效
  const serverProxyConfig = resolved.forceProxy
    ? resolved.proxyConfig
    : resolved.direct
    ? server.proxyConfig && server.proxyConfig.type !== 'direct'
      ? server.proxyConfig
      : undefined
    : server.proxyConfig;

  return {
    directPlayback: resolved.direct,
    forceProxy: resolved.forceProxy,
    serverProxyConfig,
  };
}

/**
 * 合并本地与远端备份线路（按规范化 URL 去重，优先保留较新的测试状态与非空名称）
 */
export function mergeBackupLines(
  localLines?: ServerBackupLine[] | null,
  remoteLines?: ServerBackupLine[] | null
): ServerBackupLine[] {
  const localClean = sanitizeBackupLines(localLines);
  const remoteClean = sanitizeBackupLines(remoteLines);

  const byUrl = new Map<string, ServerBackupLine>();
  for (const line of localClean) {
    byUrl.set(line.url.toLowerCase(), line);
  }
  for (const line of remoteClean) {
    const key = line.url.toLowerCase();
    const existing = byUrl.get(key);
    if (existing) {
      const useRemoteTest = (line.lastTestAt || 0) >= (existing.lastTestAt || 0);
      const useRemoteSpeed = (line.lastSpeedTestAt || 0) >= (existing.lastSpeedTestAt || 0);
      byUrl.set(key, {
        ...existing,
        ...line,
        id: existing.id,
        name: line.name || existing.name,
        proxyMode: normalizeRouteProxyMode(line.proxyMode ?? existing.proxyMode),
        lastTestOk: useRemoteTest ? line.lastTestOk : existing.lastTestOk,
        lastLatencyMs: useRemoteTest ? line.lastLatencyMs : existing.lastLatencyMs,
        lastTestError: useRemoteTest ? line.lastTestError : existing.lastTestError,
        lastTestAt: useRemoteTest ? line.lastTestAt : existing.lastTestAt,
        lastMaxSpeedBps: useRemoteSpeed ? line.lastMaxSpeedBps : existing.lastMaxSpeedBps,
        lastAvgSpeedBps: useRemoteSpeed ? line.lastAvgSpeedBps : existing.lastAvgSpeedBps,
        lastSpeedTestAt: useRemoteSpeed ? line.lastSpeedTestAt : existing.lastSpeedTestAt,
        lastSpeedSampleTitle: useRemoteSpeed
          ? line.lastSpeedSampleTitle
          : existing.lastSpeedSampleTitle,
        lastSpeedTestError: useRemoteSpeed
          ? line.lastSpeedTestError
          : existing.lastSpeedTestError,
      });
    } else {
      byUrl.set(key, line);
    }
  }

  return Array.from(byUrl.values());
}

/**
 * 在本地新增/编辑服务器备用线路列表时，逐条计算单调 `updatedAt` 并维护被删线路墓碑：
 * - 未发生配置变化（`name` / `url` / `proxyMode` 均未变）的既有线路保持原 `updatedAt`，绝不虚高；
 * - 新增或被编辑的线路推进 `updatedAt > max(prevLine.updatedAt, matchingTombstone.deletedAt)` 并清除旧墓碑；
 * - 被移除的线路写入 90 天 TTL 墓碑，确保多端合并时既保留他端并发新增线路，又能同步删除不复活。
 */
export function reconcileUpdatedBackupLines(params: {
  prevLines?: ServerBackupLine[] | null;
  nextLines?: ServerBackupLine[] | null;
  prevTombstones?: DeletedItemTombstone[] | null;
  prevLinesUpdatedAt?: number;
  now?: number;
}): {
  backupLines: ServerBackupLine[];
  deletedBackupLines: DeletedItemTombstone[];
  changed: boolean;
} {
  const now = Math.floor(params.now ?? Date.now());
  const prevClean = sanitizeBackupLines(params.prevLines);
  const nextClean = sanitizeBackupLines(params.nextLines);
  const baseTombstones = sanitizeTombstoneList(params.prevTombstones, now);
  const legacyBaseline =
    typeof params.prevLinesUpdatedAt === 'number' &&
    Number.isFinite(params.prevLinesUpdatedAt) &&
    params.prevLinesUpdatedAt > 0
      ? Math.floor(params.prevLinesUpdatedAt)
      : 0;

  const prevById = new Map<string, ServerBackupLine>();
  const prevByUrl = new Map<string, ServerBackupLine>();
  for (const line of prevClean) {
    prevById.set(line.id, line);
    prevByUrl.set(line.url.toLowerCase(), line);
  }

  const findTombstoneMaxTs = (id: string, urlLower: string): number => {
    let maxTs = 0;
    for (const t of baseTombstones) {
      if ((id && t.id === id) || (urlLower && t.key === urlLower)) {
        if (t.deletedAt > maxTs) maxTs = t.deletedAt;
      }
    }
    return maxTs;
  };

  const matchedPrevIds = new Set<string>();
  const revivedIds = new Set<string>();
  const revivedUrls = new Set<string>();
  let changed = prevClean.length !== nextClean.length;

  const reconciledLines = nextClean.map((line, idx) => {
    const urlLower = line.url.toLowerCase();
    let prevMatch = prevById.get(line.id);
    if (!prevMatch || matchedPrevIds.has(prevMatch.id)) {
      const byUrl = prevByUrl.get(urlLower);
      if (byUrl && !matchedPrevIds.has(byUrl.id)) {
        prevMatch = byUrl;
      } else {
        prevMatch = undefined;
      }
    }

    if (prevMatch) {
      matchedPrevIds.add(prevMatch.id);
      if (prevClean[idx]?.id !== prevMatch.id) {
        changed = true;
      }
      const lineModified =
        prevMatch.url !== line.url ||
        prevMatch.name !== line.name ||
        prevMatch.proxyMode !== line.proxyMode;
      if (lineModified) {
        changed = true;
      }
      const prevTs = prevMatch.updatedAt ?? (legacyBaseline > 0 ? legacyBaseline : 0);
      const tombFloor = findTombstoneMaxTs(line.id, urlLower);
      const nextTs = lineModified
        ? Math.max(now, prevTs + 1, tombFloor + 1)
        : line.updatedAt ?? (prevTs > 0 ? prevTs : undefined);

      if (tombFloor > 0 && (nextTs || 0) > tombFloor) {
        revivedIds.add(line.id);
        revivedUrls.add(urlLower);
      }
      if (prevMatch.url.toLowerCase() !== urlLower) {
        // 既有线路改了 URL：为旧 URL 记录墓碑，防止远端旧 URL 副本并存复活
        baseTombstones.push({
          id: '',
          key: prevMatch.url.toLowerCase(),
          deletedAt: Math.max(now, prevTs + 1),
        });
      }
      return {
        ...line,
        updatedAt: nextTs,
      };
    }

    changed = true;
    const tombFloor = findTombstoneMaxTs(line.id, urlLower);
    const createdTs = Math.max(now, legacyBaseline + 1, tombFloor + 1);
    revivedIds.add(line.id);
    revivedUrls.add(urlLower);
    return {
      ...line,
      updatedAt: createdTs,
    };
  });

  const nextUrlSet = new Set(reconciledLines.map((l) => l.url.toLowerCase()));
  const nextIdSet = new Set(reconciledLines.map((l) => l.id));
  const rawNextTombs: DeletedItemTombstone[] = baseTombstones.filter((t) => {
    if (t.id && (revivedIds.has(t.id) || nextIdSet.has(t.id))) return false;
    if (t.key && (revivedUrls.has(t.key) || nextUrlSet.has(t.key))) return false;
    return true;
  });

  for (const prevLine of prevClean) {
    if (matchedPrevIds.has(prevLine.id)) continue;
    changed = true;
    const prevUrlLower = prevLine.url.toLowerCase();
    if (nextUrlSet.has(prevUrlLower)) continue;
    const prevTs = prevLine.updatedAt ?? legacyBaseline;
    rawNextTombs.push({
      id: prevLine.id,
      key: prevUrlLower,
      deletedAt: Math.max(now, prevTs + 1),
    });
  }

  return {
    backupLines: reconciledLines,
    deletedBackupLines: sanitizeTombstoneList(rawNextTombs, now),
    changed,
  };
}

/**
 * 合并本地与远端服务器配置时，将期望的激活线路 ID 映射到合并后的线路列表中：
 * 若本地与远端对同一 URL 分配了不同的随机 id，按规范化 URL 自动对齐，避免意外回退主线路。
 */
export function resolveMergedActiveLineId(
  existing: ServerLinesLike,
  incoming: ServerLinesLike,
  mergedBackups: ServerBackupLine[]
): string {
  const preferredId = incoming.activeLineId || existing.activeLineId || PRIMARY_LINE_ID;
  if (preferredId === PRIMARY_LINE_ID) {
    return PRIMARY_LINE_ID;
  }
  if (mergedBackups.some((line) => line.id === preferredId)) {
    return preferredId;
  }

  const sourceServer = incoming.activeLineId ? incoming : existing;
  const sourceLine = getServerAllLines(sourceServer).find((line) => line.id === preferredId);
  if (sourceLine && !sourceLine.isPrimary) {
    const targetUrlLower = sourceLine.url.toLowerCase();
    const matched = mergedBackups.find((line) => line.url.toLowerCase() === targetUrlLower);
    if (matched) {
      return matched.id;
    }
  }

  return PRIMARY_LINE_ID;
}

/**
 * 确保服务器记录的 primaryUrl、activeLineId 与 url 保持一致，避免删除激活线路后悬空。
 */
export function reconcileServerLines<T extends ServerLinesLike>(server: T): T {
  const primaryUrl = getServerPrimaryUrl(server);
  const backupLines = sanitizeBackupLines(server.backupLines);
  let activeLineId = server.activeLineId || PRIMARY_LINE_ID;

  let activeUrl = primaryUrl;
  if (activeLineId !== PRIMARY_LINE_ID) {
    const found = backupLines.find((line) => line.id === activeLineId);
    if (found) {
      activeUrl = found.url;
    } else {
      activeLineId = PRIMARY_LINE_ID;
      activeUrl = primaryUrl;
    }
  }

  return {
    ...server,
    url: activeUrl || server.url,
    primaryUrl: primaryUrl || server.primaryUrl,
    primaryProxyMode: normalizeRouteProxyMode(server.primaryProxyMode),
    backupLines,
    activeLineId,
  };
}
