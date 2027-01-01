// src/services/configMerge.ts
// 纯函数双向配置合并引擎：基于语义分组 LWW 时间戳与删除墓碑，彻底防止旧远端配置覆盖本地新修改。

import type { ProxyConfig } from '../api/http';
import type {
  SavedServer,
  SavedServerConfigFieldKey,
  SavedServerConfigFieldTimestamps,
} from '../stores/useAuthStore';
import type { DanmuServerEntry } from '../stores/useDanmuStore';
import {
  DEFAULT_PLAYER_PREFERENCES,
  DEFAULT_SKIP_SETTINGS,
  normalizePlayerPreferences,
  type DanmakuBinding,
  type DanmakuSettings,
  type PlayerPreferences,
  type SeriesDanmakuBinding,
  type SkipSegments,
  type SkipSettings,
  type VideoLayoutConfig,
} from '../stores/usePlayerStore';
import {
  collectSkipTombstoneCheckKeys,
  hasActiveSkipSegments,
  mergeSkipSegmentEntries,
  sanitizeSkipSegmentsRecord,
} from '../player/skipSegmentsUtils';
import {
  PLAYER_DICTIONARY_CAPS,
  pruneRecordByTimestamp,
} from '../utils/storageAdapter';
import {
  DEFAULT_STREAM_SPEED_TEST_CONFIG,
  getActiveServerLine,
  getServerAllLines,
  getServerPrimaryUrl,
  mergeBackupLines,
  normalizeStreamSpeedTestConfig,
  reconcileServerLines,
  resolveMergedActiveLineId,
  sanitizeBackupLines,
  type ServerBackupLine,
  type StreamSpeedTestConfig,
} from '../utils/serverLines';
import {
  DEFAULT_EMBY_HOST_COLLECTOR_SETTINGS,
  mergeCollectedHostLists,
  type CollectedHostEntry,
  type EmbyHostCollectorSettings,
} from './embyHostCollector';
import {
  DEFAULT_PLAYBACK_SYNC_SETTINGS,
  mergeWatchHistoryLedgers,
  normalizePlaybackSyncSettings,
  type CanonicalWatchRecord,
  type PlaybackSyncSettings,
} from './watchHistoryLedger';
import {
  TOMBSTONE_TTL_MS,
  sanitizeBlockedWordTimestamps,
  sanitizeFieldTimestamps,
  sanitizeMapEntryTimestamps,
  sanitizeSectionTimestamps,
  sanitizeTombstoneList,
  type BlockedWordTimestamps,
  type ConfigFieldTimestamps,
  type ConfigMapEntryTimestamps,
  type ConfigSectionKey,
  type ConfigSectionTimestamps,
  type ConfigTombstones,
  type DeletedItemTombstone,
} from './configSyncMeta';

/**
 * 当前配置数据结构版本号：
 * - v1：未标注版本
 * - v2：片头/片尾字段级 LWW 与统一入站规范化
 * - v3：全局复合设置逐字段 LWW、屏蔽词因果 OR-Set、服务器单字段与逐条备用线路 LWW+墓碑、片头片尾跨服规范墓碑折叠
 */
export const CURRENT_CONFIG_SCHEMA_VERSION = 3;

export interface NoctaConfigData {
  /** 配置数据结构版本（缺省视为 v1，导出与合并输出默认标注为 CURRENT_CONFIG_SCHEMA_VERSION） */
  schemaVersion?: number;
  servers: SavedServer[];
  currentServerId: string | null;
  danmuServers: DanmuServerEntry[];
  activeDanmuServerId: string;
  danmakuSettings: DanmakuSettings;
  globalProxyConfig: ProxyConfig;
  streamSpeedTestConfig?: StreamSpeedTestConfig;
  engineType: 'mpv' | 'html5';
  videoLayouts: Record<string, VideoLayoutConfig>;
  itemOffsets: Record<string, number>;
  seriesOffsets?: Record<string, number>;
  danmakuBindings: Record<string, DanmakuBinding>;
  seriesDanmakuBindings?: Record<string, SeriesDanmakuBinding>;
  skipSegments: Record<string, SkipSegments>;
  skipSettings: SkipSettings;
  playerPreferences?: Partial<PlayerPreferences>;
  embyCollectedHosts?: Record<string, CollectedHostEntry[]>;
  embyHostCollectorSettings?: EmbyHostCollectorSettings;
  playbackSyncSettings?: PlaybackSyncSettings;
  /** 本地通用观影进度账本（跨 Emby 服务器 + 多端 WebDAV/S3/SMB 同步） */
  watchHistoryLedger?: Record<string, CanonicalWatchRecord>;
  /** 导出时是否脱敏清除了密码与访问令牌 */
  secretsRedacted?: boolean;
  /** 各全局配置分节的最后修改时间戳（ms） */
  sectionUpdatedAt?: ConfigSectionTimestamps;
  /** 各全局复合配置分节内部的逐字段最后修改时间戳（ms，Schema v3） */
  fieldUpdatedAt?: ConfigFieldTimestamps;
  /** 弹幕屏蔽词逐词因果增删状态表（Schema v3，支持并发增词取并集与删词防复活） */
  blockedWordUpdatedAt?: BlockedWordTimestamps;
  /** 字典类配置（画面布局、时间偏移、弹幕绑定/跳过段删除记录）的逐条目时间戳（ms） */
  mapEntryUpdatedAt?: ConfigMapEntryTimestamps;
  /** 删除墓碑（防止多端合并时已删除的服务器或弹幕节点复活） */
  tombstones?: ConfigTombstones;
}

export interface MergeConfigContext {
  /** 远端备份的 exportedAt 时间戳（用于双方均无字段时间戳时的兜底裁决） */
  remoteExportedAt?: number;
  /** 本机最近一次成功同步的时间戳 */
  lastSyncTime?: number | null;
  /** 合并来源：云端同步 vs 手动文件导入 */
  source?: 'cloud_sync' | 'file_import';
  /** 仅用于测试注入当前时间 */
  now?: number;
}

export interface MergeSectionDiffCounts {
  added: number;
  updated: number;
  removed: number;
}

export interface MergeDiffSummary {
  local: MergeSectionDiffCounts;
  remote: MergeSectionDiffCounts;
  summaryText: string;
}

export interface MergeConfigReport {
  merged: NoctaConfigData;
  localChanged: boolean;
  remoteChanged: boolean;
  serversOrProxyChanged: boolean;
  diffSummary: MergeDiffSummary;
}

export function scrubDanmuBaseUrlToken(rawUrl?: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/') {
      return parsed.origin;
    }
    const apiMasked = cleanPath.replace(/\/([^/]+)\/api(\/(?:config|v2\b).*)?$/i, '/****/api$2');
    if (apiMasked !== cleanPath) {
      return `${parsed.origin}${apiMasked}`;
    }
    const segments = cleanPath.split('/').filter(Boolean);
    if (segments.length > 0) {
      segments[segments.length - 1] = '****';
      return `${parsed.origin}/${segments.join('/')}`;
    }
    return parsed.origin;
  } catch {
    return trimmed.replace(/\/[^/]+$/, '/****');
  }
}

export function scrubProxyServerUrlCredentials(rawUrl?: string): string | undefined {
  if (!rawUrl) return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
    const parsed = new URL(hasScheme ? trimmed : `http://${trimmed}`);
    if (!parsed.username && !parsed.password) {
      return rawUrl;
    }
    parsed.username = '';
    parsed.password = '';
    const cleaned = parsed.toString().replace(/\/+$/, '');
    return hasScheme ? cleaned : cleaned.replace(/^http:\/\//i, '');
  } catch {
    return rawUrl;
  }
}

function isRedactedDanmuBaseUrl(url?: string): boolean {
  if (!url) return false;
  return /\/\*+(?:\/|$)/.test(url.trim());
}

function normalizeProxyEndpointSignature(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
    const parsed = new URL(hasScheme ? trimmed : `http://${trimmed}`);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

function preserveRedactedProxyConfig(
  winner: ProxyConfig | undefined,
  loser: ProxyConfig | undefined,
  winnerRedacted?: boolean
): ProxyConfig | undefined {
  if (!winner || !winnerRedacted || !loser) return winner;
  const winServer = (winner.server || '').trim().toLowerCase();
  const loseServer = (loser.server || '').trim().toLowerCase();
  const winUrlSig = normalizeProxyEndpointSignature(winner.serverUrl);
  const loseUrlSig = normalizeProxyEndpointSignature(loser.serverUrl);
  const hasEndpoint = Boolean(winServer || winUrlSig);
  const sameEndpoint =
    winServer === loseServer &&
    (winner.port ?? undefined) === (loser.port ?? undefined) &&
    winUrlSig === loseUrlSig &&
    (hasEndpoint || winner.type === loser.type);
  if (!sameEndpoint) return winner;

  const next: ProxyConfig = { ...winner };
  if (!next.password && loser.password) {
    next.password = loser.password;
  }
  if (
    loser.serverUrl &&
    next.serverUrl &&
    loser.serverUrl !== next.serverUrl &&
    scrubProxyServerUrlCredentials(loser.serverUrl) === next.serverUrl
  ) {
    next.serverUrl = loser.serverUrl;
  }
  return next;
}

export function getEmbyServerSemanticKey(
  server: Pick<SavedServer, 'url' | 'primaryUrl' | 'username'>
): string {
  const primary = getServerPrimaryUrl(server).toLowerCase();
  const user = (server.username || '').trim().toLowerCase();
  return `${primary}___${user}`;
}

export function getDanmuServerSemanticKey(
  server: Pick<DanmuServerEntry, 'baseUrl'>
): string {
  return (server.baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

function pickCanonicalId(
  localId: string,
  remoteId: string,
  defaultPlaceholderId?: string
): string {
  const l = (localId || '').trim();
  const r = (remoteId || '').trim();
  if (!l) return r;
  if (!r) return l;
  if (l === r) return l;
  if (defaultPlaceholderId) {
    if (l === defaultPlaceholderId && r !== defaultPlaceholderId) return r;
    if (r === defaultPlaceholderId && l !== defaultPlaceholderId) return l;
  }
  // 确定性字典序收敛，确保双端合并后得到完全一致的规范 ID，消除乒乓上传
  return l < r ? l : r;
}

function resolveLegacyPreferRemote(context?: MergeConfigContext): boolean {
  if (context?.source === 'file_import') {
    return true;
  }
  const remoteExportedAt = context?.remoteExportedAt || 0;
  const lastSyncTime = context?.lastSyncTime || 0;
  if (remoteExportedAt > 0) {
    if (lastSyncTime > 0) {
      return remoteExportedAt > lastSyncTime;
    }
    // 首次同步（lastSyncTime <= 0）：远端已有存量备份时，未在本机显式修改过的无时间戳分节优先采用远端；
    // 若本机在首次同步前修改过任何分节/服务器，其时间戳 > 0，在 l !== r 分支中本机仍优先胜出。
    return true;
  }
  return false;
}

function shouldUseRemote(
  localTs: number | undefined,
  remoteTs: number | undefined,
  legacyPreferRemote: boolean
): boolean {
  const l = localTs || 0;
  const r = remoteTs || 0;
  if (l !== r) {
    return r > l;
  }
  return legacyPreferRemote;
}

function isLikelyRedactedServer(
  server: SavedServer,
  containerRedacted?: boolean
): boolean {
  if (containerRedacted) return true;
  // 兼容旧版未带 secretsRedacted 标记的脱敏备份：无凭据修改时间戳且密码、令牌同时为空串
  return (
    !server.credentialsUpdatedAt &&
    server.password === '' &&
    server.accessToken === ''
  );
}

function mergeSingleBackupLinePair(
  localLine: ServerBackupLine,
  remoteLine: ServerBackupLine,
  localFallbackTs: number,
  remoteFallbackTs: number,
  legacyPreferRemote: boolean,
  preserveExplicitUpdatedAt: boolean
): ServerBackupLine {
  const lExplicit = localLine.updatedAt !== undefined;
  const rExplicit = remoteLine.updatedAt !== undefined;
  const lTs = lExplicit ? localLine.updatedAt! : localFallbackTs;
  const rTs = rExplicit ? remoteLine.updatedAt! : remoteFallbackTs;
  let useRemote: boolean;
  if (lTs !== rTs) {
    useRemote = rTs > lTs;
  } else if (lExplicit !== rExplicit) {
    useRemote = rExplicit;
  } else if (lTs > 0) {
    const lSig = `${localLine.url.toLowerCase()}\u0000${localLine.name || ''}\u0000${localLine.proxyMode || ''}`;
    const rSig = `${remoteLine.url.toLowerCase()}\u0000${remoteLine.name || ''}\u0000${remoteLine.proxyMode || ''}`;
    useRemote = lSig !== rSig ? rSig < lSig : legacyPreferRemote;
  } else {
    useRemote = legacyPreferRemote;
  }
  const winner = useRemote ? remoteLine : localLine;
  const loser = useRemote ? localLine : remoteLine;
  const useOtherTest = (loser.lastTestAt || 0) > (winner.lastTestAt || 0);
  const useOtherSpeed = (loser.lastSpeedTestAt || 0) > (winner.lastSpeedTestAt || 0);
  const canonicalLineId = pickCanonicalId(localLine.id, remoteLine.id);
  const maxLineTs = Math.max(lTs, rTs);

  return {
    ...loser,
    ...winner,
    id: canonicalLineId || winner.id || loser.id,
    name: winner.name || loser.name,
    url: winner.url || loser.url,
    proxyMode: winner.proxyMode ?? loser.proxyMode,
    lastTestOk: useOtherTest ? loser.lastTestOk : winner.lastTestOk,
    lastLatencyMs: useOtherTest ? loser.lastLatencyMs : winner.lastLatencyMs,
    lastTestError: useOtherTest ? loser.lastTestError : winner.lastTestError,
    lastTestAt: useOtherTest ? loser.lastTestAt : winner.lastTestAt,
    lastMaxSpeedBps: useOtherSpeed ? loser.lastMaxSpeedBps : winner.lastMaxSpeedBps,
    lastAvgSpeedBps: useOtherSpeed ? loser.lastAvgSpeedBps : winner.lastAvgSpeedBps,
    lastSpeedTestAt: useOtherSpeed ? loser.lastSpeedTestAt : winner.lastSpeedTestAt,
    lastSpeedSampleTitle: useOtherSpeed
      ? loser.lastSpeedSampleTitle
      : winner.lastSpeedSampleTitle,
    lastSpeedTestError: useOtherSpeed
      ? loser.lastSpeedTestError
      : winner.lastSpeedTestError,
    ...(preserveExplicitUpdatedAt && maxLineTs > 0
      ? { updatedAt: maxLineTs }
      : { updatedAt: undefined }),
  };
}

function mergeServerBackupLinesLww(
  localLines: ServerBackupLine[] | undefined,
  remoteLines: ServerBackupLine[] | undefined,
  localLinesAt: number,
  remoteLinesAt: number,
  localDeletedLines: DeletedItemTombstone[] | undefined,
  remoteDeletedLines: DeletedItemTombstone[] | undefined,
  legacyPreferRemote: boolean,
  now: number
): {
  backupLines: ServerBackupLine[];
  linesUpdatedAt?: number;
  deletedBackupLines?: DeletedItemTombstone[];
} {
  const localClean = sanitizeBackupLines(localLines);
  const remoteClean = sanitizeBackupLines(remoteLines);
  const localHasPerLineMeta =
    Boolean(localDeletedLines && localDeletedLines.length > 0) ||
    localClean.some((l) => (l.updatedAt || 0) > 0);
  const remoteHasPerLineMeta =
    Boolean(remoteDeletedLines && remoteDeletedLines.length > 0) ||
    remoteClean.some((l) => (l.updatedAt || 0) > 0);

  // 纯 v1/v2 双端兼容分支：双方均无逐线元数据
  if (!localHasPerLineMeta && !remoteHasPerLineMeta) {
    if (localLinesAt === 0 && remoteLinesAt === 0) {
      return {
        backupLines: mergeBackupLines(localClean, remoteClean),
        linesUpdatedAt: undefined,
      };
    }

    const useRemote = shouldUseRemote(localLinesAt, remoteLinesAt, legacyPreferRemote);
    const winnerClean = useRemote ? remoteClean : localClean;
    const loserClean = useRemote ? localClean : remoteClean;
    const loserByUrl = new Map<string, ServerBackupLine>();
    for (const line of loserClean) {
      loserByUrl.set(line.url.toLowerCase(), line);
    }

    const mergedLegacy = winnerClean.map((line) => {
      const other = loserByUrl.get(line.url.toLowerCase());
      if (!other) return line;
      return mergeSingleBackupLinePair(
        useRemote ? other : line,
        useRemote ? line : other,
        localLinesAt,
        remoteLinesAt,
        legacyPreferRemote,
        false
      );
    });

    const maxTs = Math.max(localLinesAt, remoteLinesAt);
    return {
      backupLines: mergedLegacy,
      linesUpdatedAt: maxTs > 0 ? maxTs : undefined,
    };
  }

  // Schema v3 逐条备用线路实体 LWW + 删除墓碑合并：支持双端并发新增不同线路且删线不复活
  const combinedTombs = sanitizeTombstoneList(
    [...(localDeletedLines || []), ...(remoteDeletedLines || [])],
    now
  );

  const remoteById = new Map<string, number>();
  const remoteByUrl = new Map<string, number>();
  remoteClean.forEach((line, idx) => {
    remoteById.set(line.id, idx);
    remoteByUrl.set(line.url.toLowerCase(), idx);
  });

  const matchedRemoteIndices = new Set<number>();
  const localFallbackLineTs = localHasPerLineMeta ? 0 : localLinesAt;
  const remoteFallbackLineTs = remoteHasPerLineMeta ? 0 : remoteLinesAt;
  const candidates: Array<{
    line: ServerBackupLine;
    effectiveTs: number;
    fromLocalUrl?: string;
    fromRemoteUrl?: string;
  }> = [];

  for (const lLine of localClean) {
    const lUrl = lLine.url.toLowerCase();
    let rIdx = remoteByUrl.get(lUrl);
    if (rIdx === undefined || matchedRemoteIndices.has(rIdx)) {
      const byId = remoteById.get(lLine.id);
      if (byId !== undefined && !matchedRemoteIndices.has(byId)) {
        // 仅当远端同 ID 线路的新 URL 未在本地另存为独立线路时才按同实体改址配对
        const rUrl = remoteClean[byId].url.toLowerCase();
        if (!localClean.some((other) => other.id !== lLine.id && other.url.toLowerCase() === rUrl)) {
          rIdx = byId;
        }
      }
    }

    if (rIdx !== undefined && !matchedRemoteIndices.has(rIdx)) {
      matchedRemoteIndices.add(rIdx);
      const rLine = remoteClean[rIdx];
      const mergedLine = mergeSingleBackupLinePair(
        lLine,
        rLine,
        localFallbackLineTs,
        remoteFallbackLineTs,
        legacyPreferRemote,
        true
      );
      candidates.push({
        line: mergedLine,
        effectiveTs:
          mergedLine.updatedAt ?? Math.max(localFallbackLineTs, remoteFallbackLineTs),
        fromLocalUrl: lUrl,
        fromRemoteUrl: rLine.url.toLowerCase(),
      });
    } else {
      const lTs = lLine.updatedAt ?? localFallbackLineTs;
      // 若对端为无逐线元数据的旧版客户端且拥有更晚的 linesUpdatedAt，兼容其整组删除语义
      if (!remoteHasPerLineMeta && remoteLinesAt > lTs) {
        continue;
      }
      candidates.push({
        line: lTs > 0 ? { ...lLine, updatedAt: lTs } : { ...lLine },
        effectiveTs: lTs,
        fromLocalUrl: lUrl,
      });
    }
  }

  remoteClean.forEach((rLine, idx) => {
    if (matchedRemoteIndices.has(idx)) return;
    const rUrl = rLine.url.toLowerCase();
    const rTs = rLine.updatedAt ?? remoteFallbackLineTs;
    if (!localHasPerLineMeta && localLinesAt > rTs) {
      return;
    }
    candidates.push({
      line: rTs > 0 ? { ...rLine, updatedAt: rTs } : { ...rLine },
      effectiveTs: rTs,
      fromRemoteUrl: rUrl,
    });
  });

  const resurrectedIds = new Set<string>();
  const resurrectedUrls = new Set<string>();
  const survivingByUrl = new Map<string, ServerBackupLine>();
  const resolvedUrlFromLocal = new Map<string, string>();
  const resolvedUrlFromRemote = new Map<string, string>();
  let maxOverallLineTs = Math.max(localLinesAt, remoteLinesAt);

  for (const { line, effectiveTs, fromLocalUrl, fromRemoteUrl } of candidates) {
    const urlLower = line.url.toLowerCase();
    if (survivingByUrl.has(urlLower)) continue;
    const tomb = getLatestMatchingTombstone(combinedTombs, line.id, urlLower);
    if (tomb && tomb.deletedAt > effectiveTs) {
      if (tomb.deletedAt > maxOverallLineTs) {
        maxOverallLineTs = tomb.deletedAt;
      }
      continue;
    }
    if (tomb) {
      if (line.id) resurrectedIds.add(line.id);
      resurrectedUrls.add(urlLower);
    }
    survivingByUrl.set(urlLower, line);
    if (fromLocalUrl) resolvedUrlFromLocal.set(fromLocalUrl, urlLower);
    if (fromRemoteUrl) resolvedUrlFromRemote.set(fromRemoteUrl, urlLower);
    if (effectiveTs > maxOverallLineTs) {
      maxOverallLineTs = effectiveTs;
    }
  }

  // 严格满足交换律与单轮收敛的确定性顺序：优先尊重 linesUpdatedAt 较新方的线路排序，同时间戳按存活 URL 序列字典序决胜
  const localOrderUrls: string[] = [];
  const seenLocalOrder = new Set<string>();
  for (const l of localClean) {
    const targetUrl = resolvedUrlFromLocal.get(l.url.toLowerCase());
    if (targetUrl && survivingByUrl.has(targetUrl) && !seenLocalOrder.has(targetUrl)) {
      seenLocalOrder.add(targetUrl);
      localOrderUrls.push(targetUrl);
    }
  }
  const remoteOrderUrls: string[] = [];
  const seenRemoteOrder = new Set<string>();
  for (const r of remoteClean) {
    const targetUrl = resolvedUrlFromRemote.get(r.url.toLowerCase());
    if (targetUrl && survivingByUrl.has(targetUrl) && !seenRemoteOrder.has(targetUrl)) {
      seenRemoteOrder.add(targetUrl);
      remoteOrderUrls.push(targetUrl);
    }
  }
  const localOrderSig = localOrderUrls.join('\u0000');
  const remoteOrderSig = remoteOrderUrls.join('\u0000');
  const remoteOrderFirst =
    localLinesAt !== remoteLinesAt
      ? remoteLinesAt > localLinesAt
      : remoteOrderSig < localOrderSig;
  const orderedUrls = Array.from(
    new Set(
      remoteOrderFirst
        ? [...remoteOrderUrls, ...localOrderUrls]
        : [...localOrderUrls, ...remoteOrderUrls]
    )
  );
  const survivingLines = orderedUrls
    .map((u) => survivingByUrl.get(u)!)
    .filter(Boolean);

  const survivingTombstones = combinedTombs.filter((t) => {
    if (t.id && resurrectedIds.has(t.id)) return false;
    if (t.key && resurrectedUrls.has(t.key)) return false;
    return true;
  });

  return {
    backupLines: survivingLines,
    linesUpdatedAt: maxOverallLineTs > 0 ? maxOverallLineTs : undefined,
    ...(survivingTombstones.length > 0 ? { deletedBackupLines: survivingTombstones } : {}),
  };
}

export function mergeSingleEmbyServer(
  rawLocal: SavedServer,
  rawRemote: SavedServer,
  options?: {
    legacyPreferRemote?: boolean;
    localRedacted?: boolean;
    remoteRedacted?: boolean;
    canonicalId?: string;
    now?: number;
  }
): SavedServer {
  const existing = reconcileServerLines(rawLocal);
  const r = reconcileServerLines(rawRemote);
  const legacyPreferRemote = options?.legacyPreferRemote ?? false;
  const now = options?.now ?? Date.now();
  const localRedacted = isLikelyRedactedServer(existing, options?.localRedacted);
  const remoteRedacted = isLikelyRedactedServer(r, options?.remoteRedacted);

  // 1. 凭据组（username / password / accessToken / userId）
  const localCredAt = existing.credentialsUpdatedAt || 0;
  const remoteCredAt = r.credentialsUpdatedAt || 0;
  // 当双端凭据时间戳相同且 > 0 且账号密码一致时，优先保留本机（防止本机 401 静默刷新的鲜活 accessToken 被他端无关上传冲刷）
  const sameCredIdentityOnTie =
    localCredAt > 0 &&
    localCredAt === remoteCredAt &&
    !localRedacted &&
    !remoteRedacted &&
    (existing.username || '').trim().toLowerCase() === (r.username || '').trim().toLowerCase() &&
    (existing.password ?? '') === (r.password ?? '');
  let useRemoteCred = sameCredIdentityOnTie
    ? Boolean(!existing.accessToken && r.accessToken)
    : shouldUseRemote(localCredAt, remoteCredAt, legacyPreferRemote);
  let redactedOverride = false;

  // 脱敏备份防护：绝不用脱敏空凭据覆盖有效凭据；若本地缺凭据而远端有效则自动补齐
  if (useRemoteCred && remoteRedacted && !localRedacted) {
    useRemoteCred = false;
    redactedOverride = true;
  } else if (!useRemoteCred && localRedacted && !remoteRedacted) {
    useRemoteCred = true;
    redactedOverride = true;
  } else if (
    localCredAt === 0 &&
    remoteCredAt === 0 &&
    !useRemoteCred &&
    !existing.password &&
    !existing.accessToken &&
    (Boolean(r.password) || Boolean(r.accessToken))
  ) {
    useRemoteCred = true;
  }

  const credWinner = useRemoteCred ? r : existing;
  const credLoser = useRemoteCred ? existing : r;
  // 因脱敏防护改判胜出方时，必须保持胜出方自身原始时间戳，避免将脱敏备份的高时间戳污染到本地旧凭据
  const credEffectiveTs = redactedOverride
    ? credWinner.credentialsUpdatedAt || 0
    : Math.max(localCredAt, remoteCredAt);

  const winnerRedacted = useRemoteCred ? remoteRedacted : localRedacted;
  const sameUsername =
    (credWinner.username || '').trim().toLowerCase() ===
    (credLoser.username || '').trim().toLowerCase();

  // 区分显式空密码 ('') 与遗留未记密码 (undefined)：
  // - 胜出方显式具备时间戳且未脱敏时：若 password 为 '' 则尊重清空；若为 undefined 且同账号则回退保留败方已记住密码
  // - 双方均无时间戳时：空串安全回退，避免旧数据丢失密码
  const resolvedPassword =
    credEffectiveTs > 0 && !winnerRedacted
      ? credWinner.password === undefined && sameUsername && credLoser.password !== undefined
        ? credLoser.password
        : credWinner.password
      : credWinner.password || credLoser.password;
  const resolvedAccessToken =
    credEffectiveTs > 0 && !winnerRedacted
      ? credWinner.accessToken
      : credWinner.accessToken || credLoser.accessToken;
  const resolvedUserId =
    credEffectiveTs > 0 && !winnerRedacted && credWinner.accessToken === ''
      ? credWinner.userId
      : credWinner.userId || credLoser.userId;
  const resolvedUsername = credWinner.username || credLoser.username;

  // 2. 基础配置组（Schema v3 逐字段 LWW，防止修改名称/直连开关时覆盖另一端的自定义 UA 或单服代理）
  const localCfgAt = existing.configUpdatedAt || 0;
  const remoteCfgAt = r.configUpdatedAt || 0;
  const localFieldMap = existing.configFieldUpdatedAt;
  const remoteFieldMap = r.configFieldUpdatedAt;
  const localHasCfgFields = Boolean(localFieldMap && Object.keys(localFieldMap).length > 0);
  const remoteHasCfgFields = Boolean(remoteFieldMap && Object.keys(remoteFieldMap).length > 0);
  const anyHasCfgFields = localHasCfgFields || remoteHasCfgFields;
  const localCfgBase = localHasCfgFields ? (localFieldMap!.__base || 0) : localCfgAt;
  const remoteCfgBase = remoteHasCfgFields ? (remoteFieldMap!.__base || 0) : remoteCfgAt;
  const mergedCfgBase = Math.max(localCfgBase, remoteCfgBase);
  const mergedCfgFieldMap: SavedServerConfigFieldTimestamps =
    mergedCfgBase > 0 ? { __base: mergedCfgBase } : {};

  const pickCfgField = (field: SavedServerConfigFieldKey): {
    useRemote: boolean;
    maxTs: number;
  } => {
    const lExplicit = Boolean(localHasCfgFields && localFieldMap![field] !== undefined);
    const rExplicit = Boolean(remoteHasCfgFields && remoteFieldMap![field] !== undefined);
    const lTs = lExplicit ? localFieldMap![field]! : localHasCfgFields ? localCfgBase : localCfgAt;
    const rTs = rExplicit ? remoteFieldMap![field]! : remoteHasCfgFields ? remoteCfgBase : remoteCfgAt;
    const maxTs = Math.max(lTs, rTs);
    const winnerWasExplicit =
      (lExplicit && lTs === maxTs) || (rExplicit && rTs === maxTs);
    if (anyHasCfgFields && maxTs > 0 && (maxTs !== mergedCfgBase || winnerWasExplicit)) {
      mergedCfgFieldMap[field] = maxTs;
    }
    const useRemote =
      lTs !== rTs
        ? rTs > lTs
        : lExplicit !== rExplicit
        ? rExplicit
        : legacyPreferRemote;
    return {
      useRemote,
      maxTs,
    };
  };

  const nameDecision = pickCfgField('name');
  const primaryUrlDecision = pickCfgField('primaryUrl');
  const primaryLineNameDecision = pickCfgField('primaryLineName');
  const primaryProxyModeDecision = pickCfgField('primaryProxyMode');
  const userAgentDecision = pickCfgField('userAgent');
  const proxyConfigDecision = pickCfgField('proxyConfig');
  const directLibraryDecision = pickCfgField('directLibrary');
  const directPlaybackDecision = pickCfgField('directPlayback');

  const cfgMaxTs = Math.max(
    localCfgAt,
    remoteCfgAt,
    nameDecision.maxTs,
    primaryUrlDecision.maxTs,
    primaryLineNameDecision.maxTs,
    primaryProxyModeDecision.maxTs,
    userAgentDecision.maxTs,
    proxyConfigDecision.maxTs,
    directLibraryDecision.maxTs,
    directPlaybackDecision.maxTs
  );
  const useRemoteCfgFallback = shouldUseRemote(localCfgAt, remoteCfgAt, legacyPreferRemote);
  const cfgFallbackWinner = useRemoteCfgFallback ? r : existing;
  const cfgFallbackLoser = useRemoteCfgFallback ? existing : r;

  // 3. 备用线路组（逐线路实体 LWW + 删除墓碑 + 测速遥测独立择优）
  const {
    backupLines: mergedBackups,
    linesUpdatedAt,
    deletedBackupLines: mergedDeletedBackups,
  } = mergeServerBackupLinesLww(
    existing.backupLines,
    r.backupLines,
    existing.linesUpdatedAt || 0,
    r.linesUpdatedAt || 0,
    existing.deletedBackupLines,
    r.deletedBackupLines,
    legacyPreferRemote,
    now
  );

  // 4. 激活线路组
  const localActiveLineAt = existing.activeLineUpdatedAt || 0;
  const remoteActiveLineAt = r.activeLineUpdatedAt || 0;
  const useRemoteActiveLine = shouldUseRemote(
    localActiveLineAt,
    remoteActiveLineAt,
    legacyPreferRemote
  );
  const preferredActiveId = useRemoteActiveLine
    ? resolveMergedActiveLineId(existing, r, mergedBackups)
    : resolveMergedActiveLineId(r, existing, mergedBackups);
  const activeLineMaxTs = Math.max(localActiveLineAt, remoteActiveLineAt);

  // 5. 连通性与带宽测速遥测（完全独立于配置/凭据修改时间）
  const useRemotePrimaryTest = (r.primaryLastTestAt || 0) >= (existing.primaryLastTestAt || 0);
  const useRemotePrimarySpeed =
    (r.primaryLastSpeedTestAt || 0) >= (existing.primaryLastSpeedTestAt || 0);

  const canonicalId = options?.canonicalId || pickCanonicalId(existing.id, r.id);
  const proxyWinner = proxyConfigDecision.useRemote ? r : existing;
  const proxyLoser = proxyConfigDecision.useRemote ? existing : r;
  const rawMergedProxyConfig =
    proxyConfigDecision.maxTs > 0
      ? proxyWinner.proxyConfig
      : proxyWinner.proxyConfig ?? proxyLoser.proxyConfig;
  const oneSideSrvRedacted = Boolean(localRedacted) !== Boolean(remoteRedacted);
  const unredactedSrvProxy = localRedacted ? r.proxyConfig : existing.proxyConfig;
  const resolvedProxyConfig = oneSideSrvRedacted
    ? preserveRedactedProxyConfig(rawMergedProxyConfig, unredactedSrvProxy, true)
    : rawMergedProxyConfig;
  if (
    oneSideSrvRedacted &&
    resolvedProxyConfig &&
    rawMergedProxyConfig &&
    (resolvedProxyConfig.password !== rawMergedProxyConfig.password ||
      resolvedProxyConfig.serverUrl !== rawMergedProxyConfig.serverUrl)
  ) {
    const unredactedFieldMap = localRedacted ? remoteFieldMap : localFieldMap;
    const unredactedHasFields = localRedacted ? remoteHasCfgFields : localHasCfgFields;
    const unredactedBase = localRedacted ? remoteCfgBase : localCfgBase;
    const unredactedCfgAt = localRedacted ? remoteCfgAt : localCfgAt;
    const unredactedProxyTs = unredactedHasFields
      ? (unredactedFieldMap!.proxyConfig ?? unredactedBase)
      : unredactedCfgAt;
    if (anyHasCfgFields) {
      if (unredactedProxyTs > 0 && unredactedProxyTs !== mergedCfgBase) {
        mergedCfgFieldMap.proxyConfig = unredactedProxyTs;
      } else {
        delete mergedCfgFieldMap.proxyConfig;
      }
    }
  }

  const pickOptionalField = <K extends keyof SavedServer>(
    decision: { useRemote: boolean; maxTs: number },
    key: K
  ): SavedServer[K] => {
    const win = decision.useRemote ? r : existing;
    const lose = decision.useRemote ? existing : r;
    if (decision.maxTs > 0) {
      return win[key];
    }
    return win[key] !== undefined ? win[key] : lose[key];
  };

  const merged = reconcileServerLines<SavedServer>({
    ...cfgFallbackLoser,
    ...cfgFallbackWinner,
    id: canonicalId,
    name:
      (nameDecision.useRemote ? r.name : existing.name) ||
      (nameDecision.useRemote ? existing.name : r.name),
    primaryUrl:
      getServerPrimaryUrl(primaryUrlDecision.useRemote ? r : existing) ||
      getServerPrimaryUrl(primaryUrlDecision.useRemote ? existing : r),
    primaryLineName: pickOptionalField(primaryLineNameDecision, 'primaryLineName'),
    primaryProxyMode:
      (primaryProxyModeDecision.useRemote ? r.primaryProxyMode : existing.primaryProxyMode) ??
      (primaryProxyModeDecision.useRemote ? existing.primaryProxyMode : r.primaryProxyMode),
    userAgent: pickOptionalField(userAgentDecision, 'userAgent'),
    proxyConfig: resolvedProxyConfig,
    directLibrary: pickOptionalField(directLibraryDecision, 'directLibrary'),
    directPlayback: pickOptionalField(directPlaybackDecision, 'directPlayback'),
    username: resolvedUsername,
    userId: resolvedUserId,
    password: resolvedPassword,
    accessToken: resolvedAccessToken,
    backupLines: mergedBackups,
    ...(mergedDeletedBackups && mergedDeletedBackups.length > 0
      ? { deletedBackupLines: mergedDeletedBackups }
      : { deletedBackupLines: undefined }),
    activeLineId: preferredActiveId,
    primaryLastTestOk: useRemotePrimaryTest ? r.primaryLastTestOk : existing.primaryLastTestOk,
    primaryLastLatencyMs: useRemotePrimaryTest
      ? r.primaryLastLatencyMs
      : existing.primaryLastLatencyMs,
    primaryLastTestError: useRemotePrimaryTest
      ? r.primaryLastTestError
      : existing.primaryLastTestError,
    primaryLastTestAt: useRemotePrimaryTest ? r.primaryLastTestAt : existing.primaryLastTestAt,
    primaryLastMaxSpeedBps: useRemotePrimarySpeed
      ? r.primaryLastMaxSpeedBps
      : existing.primaryLastMaxSpeedBps,
    primaryLastAvgSpeedBps: useRemotePrimarySpeed
      ? r.primaryLastAvgSpeedBps
      : existing.primaryLastAvgSpeedBps,
    primaryLastSpeedTestAt: useRemotePrimarySpeed
      ? r.primaryLastSpeedTestAt
      : existing.primaryLastSpeedTestAt,
    primaryLastSpeedSampleTitle: useRemotePrimarySpeed
      ? r.primaryLastSpeedSampleTitle
      : existing.primaryLastSpeedSampleTitle,
    primaryLastSpeedTestError: useRemotePrimarySpeed
      ? r.primaryLastSpeedTestError
      : existing.primaryLastSpeedTestError,
    lastActive: Math.max(existing.lastActive || 0, r.lastActive || 0),
    credentialsUpdatedAt: credEffectiveTs > 0 ? credEffectiveTs : undefined,
    configUpdatedAt: cfgMaxTs > 0 ? cfgMaxTs : undefined,
    ...(anyHasCfgFields && Object.keys(mergedCfgFieldMap).length > 0
      ? { configFieldUpdatedAt: mergedCfgFieldMap }
      : { configFieldUpdatedAt: undefined }),
    linesUpdatedAt,
    activeLineUpdatedAt: activeLineMaxTs > 0 ? activeLineMaxTs : undefined,
  });

  const mergedActive = getActiveServerLine(merged);
  return {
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
  };
}

function getLatestMatchingTombstone(
  tombstones: DeletedItemTombstone[],
  id: string,
  semanticKey: string
): DeletedItemTombstone | null {
  let latest: DeletedItemTombstone | null = null;
  for (const t of tombstones) {
    const idMatch = Boolean(id && t.id && t.id === id);
    const keyMatch = Boolean(semanticKey && t.key && t.key === semanticKey);
    if (!idMatch && !keyMatch) continue;
    if (!latest || t.deletedAt > latest.deletedAt) {
      latest = t;
    }
  }
  return latest;
}

export function mergeEmbyServerLists(
  localServers: SavedServer[],
  remoteServers: SavedServer[],
  options?: {
    legacyPreferRemote?: boolean;
    localRedacted?: boolean;
    remoteRedacted?: boolean;
    localTombstones?: DeletedItemTombstone[];
    remoteTombstones?: DeletedItemTombstone[];
    now?: number;
  }
): {
  servers: SavedServer[];
  tombstones: DeletedItemTombstone[];
  idRemap: Map<string, string>;
} {
  const now = options?.now ?? Date.now();
  const legacyPreferRemote = options?.legacyPreferRemote ?? false;

  const mergedList: SavedServer[] = [];
  const indexById = new Map<string, number>();
  const indexByKey = new Map<string, number>();
  const idRemap = new Map<string, string>();

  for (const raw of localServers || []) {
    const s = reconcileServerLines(raw);
    const sKey = getEmbyServerSemanticKey(s);
    let matchedIdx: number | undefined;

    if (s.id && indexById.has(s.id)) {
      matchedIdx = indexById.get(s.id);
    } else if (indexByKey.has(sKey)) {
      matchedIdx = indexByKey.get(sKey);
    }

    if (matchedIdx !== undefined) {
      const prev = mergedList[matchedIdx];
      const prevId = prev.id;
      const prevKey = getEmbyServerSemanticKey(prev);
      const canonicalId = pickCanonicalId(prev.id, s.id);

      const merged = mergeSingleEmbyServer(prev, s, {
        legacyPreferRemote: false,
        localRedacted: options?.localRedacted,
        remoteRedacted: options?.localRedacted,
        canonicalId,
        now,
      });

      if (prevId && prevId !== merged.id) {
        idRemap.set(prevId, merged.id);
        if (indexById.get(prevId) === matchedIdx) {
          indexById.delete(prevId);
        }
      }
      if (s.id && s.id !== merged.id) {
        idRemap.set(s.id, merged.id);
      }

      const nextKey = getEmbyServerSemanticKey(merged);
      if (prevKey !== nextKey && indexByKey.get(prevKey) === matchedIdx) {
        indexByKey.delete(prevKey);
      }

      mergedList[matchedIdx] = merged;
      if (merged.id) indexById.set(merged.id, matchedIdx);
      indexByKey.set(nextKey, matchedIdx);
    } else {
      const idx = mergedList.length;
      mergedList.push(s);
      if (s.id) indexById.set(s.id, idx);
      indexByKey.set(sKey, idx);
    }
  }

  for (const raw of remoteServers || []) {
    const r = reconcileServerLines(raw);
    const rKey = getEmbyServerSemanticKey(r);
    let matchedIdx: number | undefined;

    if (r.id && indexById.has(r.id)) {
      matchedIdx = indexById.get(r.id);
    } else if (indexByKey.has(rKey)) {
      matchedIdx = indexByKey.get(rKey);
    }

    if (matchedIdx !== undefined) {
      const prev = mergedList[matchedIdx];
      const prevId = prev.id;
      const prevKey = getEmbyServerSemanticKey(prev);
      const canonicalId = pickCanonicalId(prev.id, r.id);

      const merged = mergeSingleEmbyServer(prev, r, {
        legacyPreferRemote,
        localRedacted: options?.localRedacted,
        remoteRedacted: options?.remoteRedacted,
        canonicalId,
        now,
      });

      if (prevId && prevId !== merged.id) {
        idRemap.set(prevId, merged.id);
        if (indexById.get(prevId) === matchedIdx) {
          indexById.delete(prevId);
        }
      }
      if (r.id && r.id !== merged.id) {
        idRemap.set(r.id, merged.id);
      }

      const nextKey = getEmbyServerSemanticKey(merged);
      if (prevKey !== nextKey && indexByKey.get(prevKey) === matchedIdx) {
        indexByKey.delete(prevKey);
      }

      mergedList[matchedIdx] = merged;
      if (merged.id) indexById.set(merged.id, matchedIdx);
      indexByKey.set(nextKey, matchedIdx);
    } else {
      const idx = mergedList.length;
      mergedList.push(r);
      if (r.id) indexById.set(r.id, idx);
      indexByKey.set(rKey, idx);
    }
  }

  // 合并双端删除墓碑并过滤已被删除的服务器
  const combinedTombstones = sanitizeTombstoneList(
    [...(options?.localTombstones || []), ...(options?.remoteTombstones || [])],
    now
  );

  const resurrectedKeys = new Set<string>();
  const resurrectedIds = new Set<string>();
  const survivingServers: SavedServer[] = [];

  for (const s of mergedList) {
    const key = getEmbyServerSemanticKey(s);
    const tomb = getLatestMatchingTombstone(combinedTombstones, s.id, key);
    if (!tomb) {
      survivingServers.push(s);
      continue;
    }

    const latestEditAt = Math.max(
      s.credentialsUpdatedAt || 0,
      s.configUpdatedAt || 0,
      s.linesUpdatedAt || 0
    );

    if (tomb.deletedAt > latestEditAt) {
      // 删除操作晚于该条目的最后编辑时间 -> 执行删除，不再复活
      continue;
    }

    // 该条目在删除之后被重新创建或编辑 -> 保留条目，并清理过期墓碑
    survivingServers.push(s);
    if (s.id) resurrectedIds.add(s.id);
    resurrectedKeys.add(key);
  }

  const survivingTombstones = combinedTombstones.filter((t) => {
    if (t.id && resurrectedIds.has(t.id)) return false;
    if (t.key && resurrectedKeys.has(t.key)) return false;
    return true;
  });

  survivingServers.sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));

  return {
    servers: survivingServers,
    tombstones: survivingTombstones,
    idRemap,
  };
}

function mergeDanmuServerLists(
  localServers: DanmuServerEntry[],
  remoteServers: DanmuServerEntry[],
  options: {
    legacyPreferRemote: boolean;
    localRedacted?: boolean;
    remoteRedacted?: boolean;
    localTombstones?: DeletedItemTombstone[];
    remoteTombstones?: DeletedItemTombstone[];
    now: number;
  }
): {
  danmuServers: DanmuServerEntry[];
  tombstones: DeletedItemTombstone[];
  idRemap: Map<string, string>;
} {
  const mergedList: DanmuServerEntry[] = [];
  const indexById = new Map<string, number>();
  const indexByKey = new Map<string, number>();
  const indexByRedactedKey = new Map<string, number>();
  const idRemap = new Map<string, string>();

  const registerDanmuIndexes = (entry: DanmuServerEntry, idx: number) => {
    if (entry.id) indexById.set(entry.id, idx);
    indexByKey.set(getDanmuServerSemanticKey(entry), idx);
    const scrubbedKey = scrubDanmuBaseUrlToken(entry.baseUrl).toLowerCase();
    if (scrubbedKey) indexByRedactedKey.set(scrubbedKey, idx);
  };

  for (const s of localServers || []) {
    const idx = mergedList.length;
    mergedList.push({ ...s });
    registerDanmuIndexes(s, idx);
  }

  for (const r of remoteServers || []) {
    const rKey = getDanmuServerSemanticKey(r);
    const rScrubbedKey = scrubDanmuBaseUrlToken(r.baseUrl).toLowerCase();
    let matchedIdx: number | undefined;
    if (r.id && indexById.has(r.id)) {
      matchedIdx = indexById.get(r.id);
    } else if (indexByKey.has(rKey)) {
      matchedIdx = indexByKey.get(rKey);
    } else if (
      (options.remoteRedacted || options.localRedacted || isRedactedDanmuBaseUrl(r.baseUrl)) &&
      rScrubbedKey &&
      indexByRedactedKey.has(rScrubbedKey)
    ) {
      matchedIdx = indexByRedactedKey.get(rScrubbedKey);
    }

    if (matchedIdx !== undefined) {
      const existing = mergedList[matchedIdx];
      const prevId = existing.id;
      const prevKey = getDanmuServerSemanticKey(existing);
      const localAt = existing.updatedAt || 0;
      const remoteAt = r.updatedAt || 0;
      const useRemote = shouldUseRemote(localAt, remoteAt, options.legacyPreferRemote);
      const winner = useRemote ? r : existing;
      const loser = useRemote ? existing : r;
      const winnerRedacted = useRemote ? Boolean(options.remoteRedacted) : Boolean(options.localRedacted);
      const loserRedacted = useRemote ? Boolean(options.localRedacted) : Boolean(options.remoteRedacted);
      const maxTs = Math.max(localAt, remoteAt);
      const canonicalId = pickCanonicalId(existing.id, r.id, 'default-local');

      let resolvedBaseUrl = winner.baseUrl;
      let resolvedToken = maxTs > 0 ? winner.token : winner.token || loser.token;
      let secretPreserved = false;

      // 脱敏备份防护：绝不用脱敏后的 **** 路径令牌或空 token 覆盖本机有效弹幕凭据
      if (winnerRedacted && !loserRedacted) {
        if (
          (isRedactedDanmuBaseUrl(resolvedBaseUrl) || !resolvedBaseUrl) &&
          loser.baseUrl &&
          !isRedactedDanmuBaseUrl(loser.baseUrl)
        ) {
          resolvedBaseUrl = loser.baseUrl;
          secretPreserved = true;
        }
        if (!resolvedToken && loser.token) {
          resolvedToken = loser.token;
          secretPreserved = true;
        }
      } else if (!winnerRedacted && !loserRedacted) {
        if (
          isRedactedDanmuBaseUrl(resolvedBaseUrl) &&
          loser.baseUrl &&
          !isRedactedDanmuBaseUrl(loser.baseUrl)
        ) {
          resolvedBaseUrl = loser.baseUrl;
        }
      }

      const merged: DanmuServerEntry = {
        ...loser,
        ...winner,
        id: canonicalId,
        baseUrl: resolvedBaseUrl,
        // 保留本机运行态测速状态，避免远端旧离线状态污染本机 UI
        status: existing.status ?? r.status,
        latency: existing.latency ?? r.latency,
        errorMessage: existing.errorMessage ?? r.errorMessage,
        token: resolvedToken,
        updatedAt: secretPreserved
          ? (loser.updatedAt || (maxTs > 0 ? maxTs : undefined))
          : maxTs > 0
          ? maxTs
          : undefined,
      };

      if (prevId && prevId !== merged.id) {
        idRemap.set(prevId, merged.id);
        if (indexById.get(prevId) === matchedIdx) {
          indexById.delete(prevId);
        }
      }
      if (r.id && r.id !== merged.id) {
        idRemap.set(r.id, merged.id);
      }

      const nextKey = getDanmuServerSemanticKey(merged);
      if (prevKey !== nextKey && indexByKey.get(prevKey) === matchedIdx) {
        indexByKey.delete(prevKey);
      }

      mergedList[matchedIdx] = merged;
      registerDanmuIndexes(merged, matchedIdx);
    } else {
      const idx = mergedList.length;
      mergedList.push({ ...r });
      registerDanmuIndexes(r, idx);
    }
  }

  const combinedTombstones = sanitizeTombstoneList(
    [...(options.localTombstones || []), ...(options.remoteTombstones || [])],
    options.now
  );

  const resurrectedIds = new Set<string>();
  const resurrectedKeys = new Set<string>();
  const surviving: DanmuServerEntry[] = [];

  for (const s of mergedList) {
    const key = getDanmuServerSemanticKey(s);
    const tomb = getLatestMatchingTombstone(combinedTombstones, s.id, key);
    if (!tomb) {
      surviving.push(s);
      continue;
    }
    const editAt = s.updatedAt || 0;
    if (tomb.deletedAt > editAt) {
      continue;
    }
    surviving.push(s);
    if (s.id) resurrectedIds.add(s.id);
    resurrectedKeys.add(key);
  }

  const survivingTombstones = combinedTombstones.filter((t) => {
    if (t.id && resurrectedIds.has(t.id)) return false;
    if (t.key && resurrectedKeys.has(t.key)) return false;
    return true;
  });

  return {
    danmuServers: surviving,
    tombstones: survivingTombstones,
    idRemap,
  };
}

function mergeLwwRecord<T>(
  localMap: Record<string, T> | undefined,
  remoteMap: Record<string, T> | undefined,
  localTsMap: Record<string, number> | undefined,
  remoteTsMap: Record<string, number> | undefined,
  legacyPreferRemote: boolean,
  now: number
): {
  merged: Record<string, T>;
  timestamps: Record<string, number>;
} {
  const merged: Record<string, T> = {};
  const timestamps: Record<string, number> = {};
  const cutoff = now - TOMBSTONE_TTL_MS;
  const keys = new Set([
    ...Object.keys(localMap || {}),
    ...Object.keys(remoteMap || {}),
    ...Object.keys(localTsMap || {}),
    ...Object.keys(remoteTsMap || {}),
  ]);

  for (const k of keys) {
    const hasLocal = localMap !== undefined && Object.prototype.hasOwnProperty.call(localMap, k);
    const hasRemote = remoteMap !== undefined && Object.prototype.hasOwnProperty.call(remoteMap, k);
    const lTs = localTsMap?.[k] || 0;
    const rTs = remoteTsMap?.[k] || 0;

    if (hasLocal && !hasRemote) {
      if (rTs > lTs) {
        // 远端于更晚时间显式删除了该条目 -> 保持删除态并保留墓碑时间戳（TTL 内）
        if (rTs >= cutoff) timestamps[k] = rTs;
      } else {
        merged[k] = localMap![k];
        const maxTs = Math.max(lTs, rTs);
        if (maxTs > 0) timestamps[k] = maxTs;
      }
    } else if (!hasLocal && hasRemote) {
      if (lTs > rTs) {
        // 本地于更晚时间显式删除了该条目（如 resetVideoLayout）-> 保持删除态，不再复活
        if (lTs >= cutoff) timestamps[k] = lTs;
      } else {
        merged[k] = remoteMap![k];
        const maxTs = Math.max(lTs, rTs);
        if (maxTs > 0) timestamps[k] = maxTs;
      }
    } else if (hasLocal && hasRemote) {
      const useRemote = shouldUseRemote(lTs, rTs, legacyPreferRemote);
      merged[k] = useRemote ? remoteMap![k] : localMap![k];
      const maxTs = Math.max(lTs, rTs);
      if (maxTs > 0) timestamps[k] = maxTs;
    } else {
      // 双端均已删除但仍存在墓碑时间戳 -> 在 TTL 内继续透传以同步至其他离线设备
      const maxTs = Math.max(lTs, rTs);
      if (maxTs >= cutoff) {
        timestamps[k] = maxTs;
      }
    }
  }

  return { merged, timestamps };
}

function mergeTimestampedRecordWithDeletes<T>(
  localMap: Record<string, T> | undefined,
  remoteMap: Record<string, T> | undefined,
  getEntryTs: (entry: T) => number,
  localDelTs: Record<string, number> | undefined,
  remoteDelTs: Record<string, number> | undefined,
  now: number,
  combineEntries?: (localEntry: T, remoteEntry: T) => T,
  isEmptyEntry?: (entry: T) => boolean,
  applyDeleteTimestamp?: (entry: T, delTs: number) => T
): {
  merged: Record<string, T>;
  deleteTimestamps: Record<string, number>;
} {
  const merged: Record<string, T> = {};
  const deleteTimestamps: Record<string, number> = {};
  const cutoff = now - TOMBSTONE_TTL_MS;
  const keys = new Set([
    ...Object.keys(localMap || {}),
    ...Object.keys(remoteMap || {}),
    ...Object.keys(localDelTs || {}),
    ...Object.keys(remoteDelTs || {}),
  ]);

  for (const k of keys) {
    const localEntry = localMap?.[k];
    const remoteEntry = remoteMap?.[k];
    const delTs = Math.max(localDelTs?.[k] || 0, remoteDelTs?.[k] || 0);

    let winner: T | undefined;
    if (localEntry && remoteEntry) {
      winner = combineEntries
        ? combineEntries(localEntry, remoteEntry)
        : getEntryTs(remoteEntry) >= getEntryTs(localEntry)
        ? remoteEntry
        : localEntry;
    } else {
      winner = localEntry || remoteEntry;
    }

    if (winner) {
      if (delTs > 0 && applyDeleteTimestamp) {
        winner = applyDeleteTimestamp(winner, delTs);
      }
      const entryTs = getEntryTs(winner);
      if (isEmptyEntry?.(winner)) {
        // 双端并发分别清除不同字段或全量删除墓碑折叠后导致条目全空 -> 转为删除墓碑，彻底杜绝空壳记录反复同步乒乓
        const effectiveDelTs = Math.max(delTs, entryTs);
        if (effectiveDelTs >= cutoff) {
          deleteTimestamps[k] = effectiveDelTs;
        }
      } else if (delTs > entryTs) {
        // 删除时间晚于该条目最后修改时间 -> 执行删除并保留墓碑
        if (delTs >= cutoff) {
          deleteTimestamps[k] = delTs;
        }
      } else {
        merged[k] = winner;
      }
    } else if (delTs >= cutoff) {
      deleteTimestamps[k] = delTs;
    }
  }

  return { merged, deleteTimestamps };
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
    const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(objB, k)) return false;
      if (!deepEqual(objA[k], objB[k])) return false;
    }
    return true;
  }
  return false;
}

function pickServerConnectionFingerprint(servers: SavedServer[]) {
  return [...servers]
    .sort((a, b) => (a.id || '').localeCompare(b.id || ''))
    .map((s) => ({
      id: s.id,
      url: s.url,
      primaryUrl: s.primaryUrl,
      primaryProxyMode: s.primaryProxyMode,
      activeLineId: s.activeLineId,
      username: s.username,
      userId: s.userId,
      password: s.password,
      accessToken: s.accessToken,
      userAgent: s.userAgent,
      proxyConfig: s.proxyConfig,
      directLibrary: s.directLibrary,
      directPlayback: s.directPlayback,
      backupLines: (s.backupLines || []).map((l) => ({
        id: l.id,
        url: l.url,
        proxyMode: l.proxyMode,
      })),
    }));
}

export function resolveConfigSchemaVersion(
  data?: Pick<NoctaConfigData, 'schemaVersion'> | null
): number {
  const raw = data?.schemaVersion;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? raw : 1;
}

/**
 * 统一入站配置 Schema 规范化入口（向后兼容未标注版本的 v1 与 v2+ 配置）：
 * - 不修改入参对象，也不注入原对象不存在的可选键；
 * - 清洗损坏或缺失基线时间戳的 skipSegments（同时保留 v2 字段清除记录供合并转墓碑）；
 * - 将有效版本号收敛至至少 CURRENT_CONFIG_SCHEMA_VERSION（保留更高的未来版本号）。
 */
export function normalizeIncomingConfigSchema(data: NoctaConfigData): NoctaConfigData {
  const version = resolveConfigSchemaVersion(data);
  const nextSchemaVersion = Math.max(version, CURRENT_CONFIG_SCHEMA_VERSION);
  const servers = Array.isArray(data.servers) ? data.servers : [];
  const danmuServers = Array.isArray(data.danmuServers) ? data.danmuServers : [];
  const skipSegments =
    data.skipSegments && typeof data.skipSegments === 'object' && !Array.isArray(data.skipSegments)
      ? sanitizeSkipSegmentsRecord<SkipSegments>(data.skipSegments, {
          preserveClearOnlyEntries: true,
        })
      : {};

  return {
    ...data,
    schemaVersion: nextSchemaVersion,
    servers,
    danmuServers,
    skipSegments,
  };
}

/**
 * 剥离本机运行态/私有选择字段后再比对远端差异，避免不同设备停留在不同服务器或弹幕延迟不同导致无限乒乓上传
 */
function nonEmptyRecordOrUndefined<T extends Record<string, unknown>>(
  rec?: T | null
): T | undefined {
  if (!rec || typeof rec !== 'object') return undefined;
  return Object.keys(rec).length > 0 ? rec : undefined;
}

function isSameLiveCredentialTie(
  a: SavedServer,
  b: SavedServer,
  aRedacted?: boolean,
  bRedacted?: boolean
): boolean {
  const aCredAt = a.credentialsUpdatedAt || 0;
  const bCredAt = b.credentialsUpdatedAt || 0;
  if (aCredAt <= 0 || aCredAt !== bCredAt) return false;
  if (isLikelyRedactedServer(a, aRedacted) || isLikelyRedactedServer(b, bRedacted)) {
    return false;
  }
  if (!a.accessToken || !b.accessToken) return false;
  return (
    (a.username || '').trim().toLowerCase() === (b.username || '').trim().toLowerCase() &&
    (a.password ?? '') === (b.password ?? '') &&
    (a.userId || '') === (b.userId || '')
  );
}

function normalizeForRemoteDiff(
  data: NoctaConfigData,
  validServerIds: Set<string>,
  validDanmuIds: Set<string>,
  peerData?: NoctaConfigData
): Record<string, unknown> {
  const {
    schemaVersion: _schemaVersion,
    currentServerId,
    activeDanmuServerId,
    servers,
    danmuServers,
    seriesOffsets,
    seriesDanmakuBindings,
    embyCollectedHosts,
    ...rest
  } = data;
  const peerById = new Map<string, SavedServer>();
  const peerByKey = new Map<string, SavedServer>();
  for (const ps of peerData?.servers || []) {
    if (ps.id) peerById.set(ps.id, ps);
    peerByKey.set(getEmbyServerSemanticKey(ps), ps);
  }
  const cleanServers = (servers || []).map((srv) => {
    const peer =
      (srv.id ? peerById.get(srv.id) : undefined) ||
      peerByKey.get(getEmbyServerSemanticKey(srv));
    if (
      peer &&
      isSameLiveCredentialTie(srv, peer, data.secretsRedacted, peerData?.secretsRedacted)
    ) {
      return {
        ...srv,
        accessToken: '__SAME_CRED_LIVE_TOKEN__',
      };
    }
    return srv;
  });
  const cleanDanmu = (danmuServers || []).map((entry) => {
    const { status: _s, latency: _l, errorMessage: _e, ...persistent } = entry;
    return persistent;
  });

  return {
    ...rest,
    servers: cleanServers,
    seriesOffsets: nonEmptyRecordOrUndefined(seriesOffsets),
    seriesDanmakuBindings: nonEmptyRecordOrUndefined(seriesDanmakuBindings),
    embyCollectedHosts: nonEmptyRecordOrUndefined(embyCollectedHosts),
    danmuServers: cleanDanmu,
    // 只要双方都指向有效条目，本机当前选中的服务器/弹幕节点不触发乒乓回写；仅当原选中的条目失效时才更新
    currentServerId:
      currentServerId && validServerIds.has(currentServerId) ? '__VALID__' : currentServerId,
    activeDanmuServerId:
      activeDanmuServerId && validDanmuIds.has(activeDanmuServerId)
        ? '__VALID__'
        : activeDanmuServerId,
  };
}

/**
 * 智能双向合并两套配置数据（返回合并后的完整配置与差异报告）
 */
function pruneLwwRecordWithTimestamps<T>(
  record: Record<string, T>,
  timestamps: Record<string, number>,
  maxEntries: number
): {
  merged: Record<string, T>;
  timestamps: Record<string, number>;
} {
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) {
    return { merged: record, timestamps };
  }
  const ranked = keys.map((key, index) => ({
    key,
    ts: timestamps[key] || 0,
    index,
  }));
  ranked.sort((a, b) => {
    if (b.ts !== a.ts) return b.ts - a.ts;
    return b.index - a.index;
  });
  const keepSet = new Set(ranked.slice(0, maxEntries).map((item) => item.key));
  const nextMerged: Record<string, T> = {};
  for (const k of keys) {
    if (keepSet.has(k)) {
      nextMerged[k] = record[k];
    }
  }
  // 仅移除因超出容量而被无墓碑淘汰的活跃条目时间戳，保留真正的已删条目墓碑（不在 record 中的键）
  const nextTimestamps: Record<string, number> = {};
  for (const [k, ts] of Object.entries(timestamps)) {
    const wasActiveEntry = Object.prototype.hasOwnProperty.call(record, k);
    if (!wasActiveEntry || keepSet.has(k)) {
      nextTimestamps[k] = ts;
    }
  }
  return { merged: nextMerged, timestamps: nextTimestamps };
}

function getNestedValue(obj: Record<string, unknown> | undefined, path: string): unknown {
  if (!obj) return undefined;
  const parts = path.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

function setNestedValue(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    const existing = cur[p];
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      cur[p] = {};
    } else {
      cur[p] = { ...(existing as Record<string, unknown>) };
    }
    cur = cur[p] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  if (value === undefined) {
    delete cur[leaf];
  } else {
    cur[leaf] = value;
  }
}

function mergeBlockedWordsOrSet(params: {
  localWords: readonly string[] | undefined;
  remoteWords: readonly string[] | undefined;
  localMeta: BlockedWordTimestamps;
  remoteMeta: BlockedWordTimestamps;
  localOrderTs: number;
  remoteOrderTs: number;
  localFallbackWordTs: number;
  remoteFallbackWordTs: number;
  localIsV3Tracked: boolean;
  remoteIsV3Tracked: boolean;
  legacyPreferRemote: boolean;
  now: number;
}): {
  words: string[];
  meta?: BlockedWordTimestamps;
} {
  const {
    localWords,
    remoteWords,
    localMeta,
    remoteMeta,
    localOrderTs,
    remoteOrderTs,
    localFallbackWordTs,
    remoteFallbackWordTs,
    localIsV3Tracked,
    remoteIsV3Tracked,
    legacyPreferRemote,
    now,
  } = params;
  const cutoff = now - TOMBSTONE_TTL_MS;
  const cleanLocal = Array.from(
    new Set((localWords || []).map((w) => w.trim()).filter(Boolean))
  );
  const cleanRemote = Array.from(
    new Set((remoteWords || []).map((w) => w.trim()).filter(Boolean))
  );
  const hasLocalMeta = Object.keys(localMeta).length > 0;
  const hasRemoteMeta = Object.keys(remoteMeta).length > 0;

  // 纯 v1/v2 兼容分支：双端均无逐词元数据
  if (!hasLocalMeta && !hasRemoteMeta) {
    if (localOrderTs === 0 && remoteOrderTs === 0) {
      const localSig = cleanLocal.join('\u0000');
      const remoteSig = cleanRemote.join('\u0000');
      const ordered = remoteSig < localSig
        ? [...cleanRemote, ...cleanLocal]
        : [...cleanLocal, ...cleanRemote];
      return {
        words: Array.from(new Set(ordered)),
      };
    }
    const useRemote = shouldUseRemote(localOrderTs, remoteOrderTs, legacyPreferRemote);
    return {
      words: Array.from(new Set(useRemote ? cleanRemote : cleanLocal)),
    };
  }

  const localSet = new Set(cleanLocal);
  const remoteSet = new Set(cleanRemote);
  const allCandidates = new Set<string>([
    ...cleanLocal,
    ...cleanRemote,
    ...Object.keys(localMeta),
    ...Object.keys(remoteMeta),
  ]);

  const resolveSideWordState = (
    word: string,
    sideSet: Set<string>,
    sideMeta: BlockedWordTimestamps,
    isSideV3Tracked: boolean,
    sideFallbackWordTs: number
  ): { state: 'added' | 'removed'; updatedAt: number; explicit: boolean } | undefined => {
    const explicitEntry = sideMeta[word];
    if (explicitEntry) {
      // 若词仍在当前列表中但旧元数据标为 removed，以当前存活态矫正
      if (sideSet.has(word) && explicitEntry.state === 'removed') {
        return {
          state: 'added',
          updatedAt: Math.max(explicitEntry.updatedAt, sideFallbackWordTs),
          explicit: true,
        };
      }
      return { ...explicitEntry, explicit: true };
    }
    if (sideSet.has(word)) {
      return { state: 'added', updatedAt: sideFallbackWordTs, explicit: false };
    }
    // 仅当对端为无 v3 元数据的旧版 v2 快照且曾整体修改过 danmakuSettings 时，缺失才视为整组删除
    if (!isSideV3Tracked && sideFallbackWordTs > 0) {
      return { state: 'removed', updatedAt: sideFallbackWordTs, explicit: false };
    }
    return undefined;
  };

  const survivingSet = new Set<string>();
  const mergedMeta: BlockedWordTimestamps = {};

  for (const word of allCandidates) {
    const lState = resolveSideWordState(
      word,
      localSet,
      localMeta,
      localIsV3Tracked,
      localFallbackWordTs
    );
    const rState = resolveSideWordState(
      word,
      remoteSet,
      remoteMeta,
      remoteIsV3Tracked,
      remoteFallbackWordTs
    );
    if (!lState && !rState) continue;

    let winner: { state: 'added' | 'removed'; updatedAt: number; explicit: boolean };
    if (lState && rState) {
      if (lState.updatedAt !== rState.updatedAt) {
        winner = rState.updatedAt > lState.updatedAt ? rState : lState;
      } else if (lState.state !== rState.state) {
        // 同时间戳冲突优先保留用户添加的屏蔽词（Add-Wins OR-Set 语义）
        winner = lState.state === 'added' ? lState : rState;
      } else {
        winner = rState.explicit ? rState : lState;
      }
    } else {
      winner = (lState || rState)!;
    }

    const maxAt = Math.max(lState?.updatedAt || 0, rState?.updatedAt || 0);
    if (winner.state === 'added') {
      survivingSet.add(word);
      if (maxAt > 0 && (lState?.explicit || rState?.explicit)) {
        mergedMeta[word] = { state: 'added', updatedAt: maxAt };
      }
    } else if (maxAt >= cutoff && (lState?.explicit || rState?.explicit)) {
      mergedMeta[word] = { state: 'removed', updatedAt: maxAt };
    }
  }

  // 严格满足交换律与单轮收敛的存活词排序
  const localSurviving = cleanLocal.filter((w) => survivingSet.has(w));
  const remoteSurviving = cleanRemote.filter((w) => survivingSet.has(w));
  const localOrderSig = localSurviving.join('\u0000');
  const remoteOrderSig = remoteSurviving.join('\u0000');
  const remoteOrderFirst =
    localOrderTs !== remoteOrderTs
      ? remoteOrderTs > localOrderTs
      : remoteOrderSig < localOrderSig;
  const remainingSorted = Array.from(survivingSet).sort();
  const survivingWords = Array.from(
    new Set(
      remoteOrderFirst
        ? [...remoteSurviving, ...localSurviving, ...remainingSorted]
        : [...localSurviving, ...remoteSurviving, ...remainingSorted]
    )
  );

  return {
    words: survivingWords,
    ...(Object.keys(mergedMeta).length > 0 ? { meta: mergedMeta } : {}),
  };
}

export function mergeConfigDataWithReport(
  rawLocal: NoctaConfigData,
  rawRemote: NoctaConfigData,
  context?: MergeConfigContext
): MergeConfigReport {
  const now = context?.now ?? Date.now();
  const legacyPreferRemote = resolveLegacyPreferRemote(context);
  const local = normalizeIncomingConfigSchema(rawLocal);
  const remote = normalizeIncomingConfigSchema(rawRemote);
  const mergedSchemaVersion = Math.max(
    resolveConfigSchemaVersion(rawLocal),
    resolveConfigSchemaVersion(rawRemote),
    CURRENT_CONFIG_SCHEMA_VERSION
  );

  const localSecTs = sanitizeSectionTimestamps(local.sectionUpdatedAt);
  const remoteSecTs = sanitizeSectionTimestamps(remote.sectionUpdatedAt);
  const localFieldTs = sanitizeFieldTimestamps(local.fieldUpdatedAt);
  const remoteFieldTs = sanitizeFieldTimestamps(remote.fieldUpdatedAt);
  const localBlockedWordTs = sanitizeBlockedWordTimestamps(local.blockedWordUpdatedAt, now);
  const remoteBlockedWordTs = sanitizeBlockedWordTimestamps(remote.blockedWordUpdatedAt, now);
  const mergedSecTs: ConfigSectionTimestamps = {};
  const mergedFieldTs: ConfigFieldTimestamps = {};

  const pickSection = (section: ConfigSectionKey): boolean => {
    const lTs = localSecTs[section] || 0;
    const rTs = remoteSecTs[section] || 0;
    const maxTs = Math.max(lTs, rTs);
    if (maxTs > 0) {
      mergedSecTs[section] = maxTs;
    }
    return shouldUseRemote(lTs, rTs, legacyPreferRemote);
  };

  /**
   * 复合设置分节逐字段 LWW 合并器（Schema v3）：
   * - 支持顶层与嵌套属性路径（如 `'colorAdjust.contrast'`），不同设备并发修改同分节的不同字段互不覆盖；
   * - 仅当至少一端携带该分节的 `fieldUpdatedAt` 时才输出 `mergedFieldTs[section]`，保证纯 v1/v2 双端零元数据膨胀。
   */
  const mergeSectionObjectFields = <T extends object>(
    section: ConfigSectionKey,
    fieldPaths: readonly string[],
    localObj: Partial<T> | undefined,
    remoteObj: Partial<T> | undefined,
    defaultObj: T
  ): { merged: Record<string, unknown>; maxSectionTs: number; preferRemoteBase: boolean } => {
    const lSecTs = localSecTs[section] || 0;
    const rSecTs = remoteSecTs[section] || 0;
    const lMap = localFieldTs[section];
    const rMap = remoteFieldTs[section];
    const hasLMap = Boolean(lMap && Object.keys(lMap).length > 0);
    const hasRMap = Boolean(rMap && Object.keys(rMap).length > 0);
    const anyHasFieldMap = hasLMap || hasRMap;

    const lBase = hasLMap ? (lMap!.__base || 0) : lSecTs;
    const rBase = hasRMap ? (rMap!.__base || 0) : rSecTs;
    const mergedBase = Math.max(lBase, rBase);
    const secFieldOut: Record<string, number> = mergedBase > 0 ? { __base: mergedBase } : {};

    const preferRemoteBase = shouldUseRemote(lSecTs, rSecTs, legacyPreferRemote);
    const outObj: Record<string, unknown> = {
      ...(defaultObj as Record<string, unknown>),
      ...((preferRemoteBase ? localObj : remoteObj) as Record<string, unknown> | undefined),
      ...((preferRemoteBase ? remoteObj : localObj) as Record<string, unknown> | undefined),
    };

    let maxSectionTs = Math.max(lSecTs, rSecTs);
    for (const path of fieldPaths) {
      const lExplicit = Boolean(hasLMap && lMap![path] !== undefined);
      const rExplicit = Boolean(hasRMap && rMap![path] !== undefined);
      const lTs = lExplicit ? lMap![path]! : hasLMap ? lBase : lSecTs;
      const rTs = rExplicit ? rMap![path]! : hasRMap ? rBase : rSecTs;
      const winTs = Math.max(lTs, rTs);
      if (winTs > maxSectionTs) {
        maxSectionTs = winTs;
      }
      const winnerWasExplicit =
        (lExplicit && lTs === winTs) || (rExplicit && rTs === winTs);
      if (anyHasFieldMap && winTs > 0 && (winTs !== mergedBase || winnerWasExplicit)) {
        secFieldOut[path] = winTs;
      }

      const useRemote =
        lTs !== rTs
          ? rTs > lTs
          : lExplicit !== rExplicit
          ? rExplicit
          : legacyPreferRemote;
      const winnerSrc = (useRemote ? remoteObj : localObj) as Record<string, unknown> | undefined;
      const loserSrc = (useRemote ? localObj : remoteObj) as Record<string, unknown> | undefined;
      const defaultVal = getNestedValue(defaultObj as Record<string, unknown>, path);
      const winVal = getNestedValue(winnerSrc, path);
      const loseVal = getNestedValue(loserSrc, path);

      // 当存在明确时间戳（winTs > 0）时严格尊重胜出方（包括将可选字段清空为 undefined），绝不让败方旧值回渗
      const resolvedVal =
        winTs > 0
          ? winVal !== undefined
            ? winVal
            : defaultVal
          : winVal !== undefined
          ? winVal
          : loseVal !== undefined
          ? loseVal
          : defaultVal;
      setNestedValue(outObj, path, resolvedVal);
    }

    if (maxSectionTs > 0) {
      mergedSecTs[section] = maxSectionTs;
    }
    if (anyHasFieldMap && Object.keys(secFieldOut).length > 0) {
      mergedFieldTs[section] = secFieldOut;
    }

    return { merged: outObj, maxSectionTs, preferRemoteBase };
  };

  // 1. Emby 服务器合并（语义分组 LWW + 规范 ID 收敛 + 删除墓碑）
  const {
    servers: mergedServers,
    tombstones: mergedServerTombstones,
    idRemap: serverIdRemap,
  } = mergeEmbyServerLists(local.servers || [], remote.servers || [], {
    legacyPreferRemote,
    localRedacted: local.secretsRedacted,
    remoteRedacted: remote.secretsRedacted,
    localTombstones: local.tombstones?.servers,
    remoteTombstones: remote.tombstones?.servers,
    now,
  });

  // 2. 弹幕 API 节点合并（LWW + 规范 ID 收敛 + 删除墓碑 + 脱敏保护）
  const {
    danmuServers: mergedDanmuServers,
    tombstones: mergedDanmuTombstones,
    idRemap: danmuIdRemap,
  } = mergeDanmuServerLists(local.danmuServers || [], remote.danmuServers || [], {
    legacyPreferRemote,
    localRedacted: local.secretsRedacted,
    remoteRedacted: remote.secretsRedacted,
    localTombstones: local.tombstones?.danmuServers,
    remoteTombstones: remote.tombstones?.danmuServers,
    now,
  });

  const localMapTs = sanitizeMapEntryTimestamps(local.mapEntryUpdatedAt, now);
  const remoteMapTs = sanitizeMapEntryTimestamps(remote.mapEntryUpdatedAt, now);

  // 3. 弹幕绑定记录合并（按 boundAt LWW + 解绑删除时间戳防复活 + 脱敏 baseUrl 保护）
  const bindingsResult = mergeTimestampedRecordWithDeletes(
    local.danmakuBindings,
    remote.danmakuBindings,
    (entry) => entry.boundAt || 0,
    localMapTs.danmakuBindings,
    remoteMapTs.danmakuBindings,
    now
  );
  if (remote.secretsRedacted && !local.secretsRedacted) {
    for (const [k, entry] of Object.entries(bindingsResult.merged)) {
      const localEntry = local.danmakuBindings?.[k];
      if (
        localEntry?.danmuServerBaseUrl &&
        !isRedactedDanmuBaseUrl(localEntry.danmuServerBaseUrl) &&
        (!entry.danmuServerBaseUrl ||
          (isRedactedDanmuBaseUrl(entry.danmuServerBaseUrl) &&
            scrubDanmuBaseUrlToken(localEntry.danmuServerBaseUrl).toLowerCase() ===
              scrubDanmuBaseUrlToken(entry.danmuServerBaseUrl).toLowerCase()))
      ) {
        bindingsResult.merged[k] = {
          ...entry,
          danmuServerBaseUrl: localEntry.danmuServerBaseUrl,
        };
      }
    }
  }

  // 3.5 剧集级弹幕绑定合并（按 boundAt LWW + 删除时间戳防复活 + 脱敏 baseUrl 保护）
  const hasSeriesBindings =
    local.seriesDanmakuBindings !== undefined ||
    remote.seriesDanmakuBindings !== undefined ||
    Boolean(localMapTs.seriesDanmakuBindings) ||
    Boolean(remoteMapTs.seriesDanmakuBindings);
  const seriesBindingsResult = hasSeriesBindings
    ? mergeTimestampedRecordWithDeletes(
        local.seriesDanmakuBindings,
        remote.seriesDanmakuBindings,
        (entry) => entry.boundAt || 0,
        localMapTs.seriesDanmakuBindings,
        remoteMapTs.seriesDanmakuBindings,
        now
      )
    : null;
  if (seriesBindingsResult && remote.secretsRedacted && !local.secretsRedacted) {
    for (const [k, entry] of Object.entries(seriesBindingsResult.merged)) {
      const localEntry = local.seriesDanmakuBindings?.[k];
      if (
        localEntry?.danmuServerBaseUrl &&
        !isRedactedDanmuBaseUrl(localEntry.danmuServerBaseUrl) &&
        (!entry.danmuServerBaseUrl ||
          (isRedactedDanmuBaseUrl(entry.danmuServerBaseUrl) &&
            scrubDanmuBaseUrlToken(localEntry.danmuServerBaseUrl).toLowerCase() ===
              scrubDanmuBaseUrlToken(entry.danmuServerBaseUrl).toLowerCase()))
      ) {
        seriesBindingsResult.merged[k] = {
          ...entry,
          danmuServerBaseUrl: localEntry.danmuServerBaseUrl,
        };
      }
    }
  }

  // 4 & 5. 视频/剧集时间偏移与画面排版偏好合并（逐条目 LWW + 重置删除防复活 + 容量上限双端对齐裁剪）
  const rawOffsetsResult = mergeLwwRecord(
    local.itemOffsets,
    remote.itemOffsets,
    localMapTs.itemOffsets,
    remoteMapTs.itemOffsets,
    legacyPreferRemote,
    now
  );
  const offsetsResult = pruneLwwRecordWithTimestamps(
    rawOffsetsResult.merged,
    rawOffsetsResult.timestamps,
    PLAYER_DICTIONARY_CAPS.itemOffsets
  );

  const hasSeriesOffsets =
    local.seriesOffsets !== undefined ||
    remote.seriesOffsets !== undefined ||
    Boolean(localMapTs.seriesOffsets) ||
    Boolean(remoteMapTs.seriesOffsets);
  const rawSeriesOffsetsResult = hasSeriesOffsets
    ? mergeLwwRecord(
        local.seriesOffsets,
        remote.seriesOffsets,
        localMapTs.seriesOffsets,
        remoteMapTs.seriesOffsets,
        legacyPreferRemote,
        now
      )
    : null;
  const seriesOffsetsResult = rawSeriesOffsetsResult
    ? pruneLwwRecordWithTimestamps(
        rawSeriesOffsetsResult.merged,
        rawSeriesOffsetsResult.timestamps,
        PLAYER_DICTIONARY_CAPS.seriesOffsets
      )
    : null;

  const rawLayoutsResult = mergeLwwRecord(
    local.videoLayouts,
    remote.videoLayouts,
    localMapTs.videoLayouts,
    remoteMapTs.videoLayouts,
    legacyPreferRemote,
    now
  );
  const layoutsResult = pruneLwwRecordWithTimestamps(
    rawLayoutsResult.merged,
    rawLayoutsResult.timestamps,
    PLAYER_DICTIONARY_CAPS.videoLayouts
  );

  bindingsResult.merged = pruneRecordByTimestamp(
    bindingsResult.merged,
    PLAYER_DICTIONARY_CAPS.danmakuBindings,
    (b) => b.boundAt || 0
  );
  if (seriesBindingsResult) {
    seriesBindingsResult.merged = pruneRecordByTimestamp(
      seriesBindingsResult.merged,
      PLAYER_DICTIONARY_CAPS.seriesDanmakuBindings,
      (b) => b.boundAt || 0
    );
  }

  // 6. 片头片尾标记合并（字段级 LWW + 跨服同季规范墓碑折叠 + 同服旧未分季键自动归并收敛 + 容量裁剪对齐）
  const combinedSkipTombs: Record<string, number> = {};
  const skipCutoff = now - TOMBSTONE_TTL_MS;
  for (const src of [localMapTs.skipSegments, remoteMapTs.skipSegments]) {
    if (!src) continue;
    for (const [k, ts] of Object.entries(src)) {
      if (ts >= skipCutoff) {
        combinedSkipTombs[k] = Math.max(combinedSkipTombs[k] || 0, ts);
      }
    }
  }

  const skipSegmentsResult = mergeTimestampedRecordWithDeletes(
    local.skipSegments,
    remote.skipSegments,
    (entry) => entry.updatedAt || 0,
    localMapTs.skipSegments,
    remoteMapTs.skipSegments,
    now,
    mergeSkipSegmentEntries,
    (entry) => !hasActiveSkipSegments(entry),
    (entry, delTs) =>
      mergeSkipSegmentEntries(entry, {
        itemId: entry.itemId,
        introUpdatedAt: delTs,
        outroUpdatedAt: delTs,
        updatedAt: delTs,
      })
  );

  // 6.1 折叠跨服同季规范墓碑（canon::*）：例如在服务器 1 全清某剧第 1 季后，离线服务器 2 的同剧第 1 季旧标记同步被折叠
  for (const [k, entry] of Object.entries(skipSegmentsResult.merged)) {
    let maxCanonDelTs = 0;
    for (const ck of collectSkipTombstoneCheckKeys(k, entry)) {
      if ((combinedSkipTombs[ck] || 0) > maxCanonDelTs) {
        maxCanonDelTs = combinedSkipTombs[ck];
      }
    }
    if (maxCanonDelTs <= 0) continue;
    const folded = mergeSkipSegmentEntries(entry, {
      itemId: entry.itemId,
      introUpdatedAt: maxCanonDelTs,
      outroUpdatedAt: maxCanonDelTs,
      updatedAt: maxCanonDelTs,
    } as SkipSegments);
    if (!hasActiveSkipSegments(folded)) {
      delete skipSegmentsResult.merged[k];
      skipSegmentsResult.deleteTimestamps[k] = Math.max(
        skipSegmentsResult.deleteTimestamps[k] || 0,
        maxCanonDelTs,
        entry.updatedAt || 0
      );
    } else {
      skipSegmentsResult.merged[k] = folded;
    }
  }

  // 6.2 同服遗留未分季键 `series_<id>` 向第一季新键 `series_<id>::S1` 自动折叠收敛，并写入因果墓碑防远端旧键回弹
  for (const k of Object.keys(skipSegmentsResult.merged)) {
    const legacyMatch = k.match(/^series_([^:]+)$/);
    if (!legacyMatch) continue;
    const legacyEntry = skipSegmentsResult.merged[k];
    if (
      !legacyEntry ||
      (legacyEntry.seasonNumber !== undefined && legacyEntry.seasonNumber !== 1)
    ) {
      continue;
    }
    const season1Key = `${k}::S1`;
    const season1Entry = skipSegmentsResult.merged[season1Key];
    if (!season1Entry) continue;

    const foldedS1 = mergeSkipSegmentEntries(legacyEntry, season1Entry);
    delete skipSegmentsResult.merged[k];
    const tombTs = Math.max(
      skipSegmentsResult.deleteTimestamps[k] || 0,
      (legacyEntry.updatedAt || 0) + 1,
      foldedS1.updatedAt || 0
    );
    if (tombTs >= skipCutoff) {
      skipSegmentsResult.deleteTimestamps[k] = tombTs;
    }
    if (hasActiveSkipSegments(foldedS1)) {
      skipSegmentsResult.merged[season1Key] = {
        ...foldedS1,
        seasonNumber: foldedS1.seasonNumber ?? 1,
      };
    } else {
      delete skipSegmentsResult.merged[season1Key];
      if (tombTs >= skipCutoff) {
        skipSegmentsResult.deleteTimestamps[season1Key] = Math.max(
          skipSegmentsResult.deleteTimestamps[season1Key] || 0,
          tombTs
        );
      }
    }
  }

  // 透传 TTL 内的 canon::* 规范墓碑供后续与第三台离线设备合并使用
  for (const [k, ts] of Object.entries(combinedSkipTombs)) {
    if (k.startsWith('canon::') && ts >= skipCutoff) {
      skipSegmentsResult.deleteTimestamps[k] = Math.max(
        skipSegmentsResult.deleteTimestamps[k] || 0,
        ts
      );
    }
  }

  skipSegmentsResult.merged = pruneRecordByTimestamp(
    skipSegmentsResult.merged,
    PLAYER_DICTIONARY_CAPS.skipSegments,
    (s) => s.updatedAt || 0
  );

  const mergedMapEntryTs: ConfigMapEntryTimestamps = {};
  if (Object.keys(layoutsResult.timestamps).length > 0) {
    mergedMapEntryTs.videoLayouts = layoutsResult.timestamps;
  }
  if (Object.keys(offsetsResult.timestamps).length > 0) {
    mergedMapEntryTs.itemOffsets = offsetsResult.timestamps;
  }
  if (seriesOffsetsResult && Object.keys(seriesOffsetsResult.timestamps).length > 0) {
    mergedMapEntryTs.seriesOffsets = seriesOffsetsResult.timestamps;
  }
  if (Object.keys(bindingsResult.deleteTimestamps).length > 0) {
    mergedMapEntryTs.danmakuBindings = bindingsResult.deleteTimestamps;
  }
  if (seriesBindingsResult && Object.keys(seriesBindingsResult.deleteTimestamps).length > 0) {
    mergedMapEntryTs.seriesDanmakuBindings = seriesBindingsResult.deleteTimestamps;
  }
  if (Object.keys(skipSegmentsResult.deleteTimestamps).length > 0) {
    mergedMapEntryTs.skipSegments = skipSegmentsResult.deleteTimestamps;
  }

  // 7. 弹幕偏好（逐字段 LWW）与屏蔽词（因果 OR-Set 并集 + 删词不复活）合并
  const DANMAKU_SCALAR_FIELDS = [
    'visible',
    'opacity',
    'area',
    'maxLines',
    'speed',
    'fontSize',
    'fontWeight',
    'strokeWidth',
    'bottomMargin',
    'colorMode',
    'blockScroll',
    'blockTop',
    'blockBottom',
    'blockColor',
    'mergeDuplicates',
    'showHeatmap',
  ] as const;
  const DEFAULT_DANMAKU_FALLBACK: DanmakuSettings = {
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
  const danmakuFieldMerged = mergeSectionObjectFields<DanmakuSettings>(
    'danmakuSettings',
    [...DANMAKU_SCALAR_FIELDS, 'blockedWords'],
    local.danmakuSettings,
    remote.danmakuSettings,
    {
      ...DEFAULT_DANMAKU_FALLBACK,
      ...(local.danmakuSettings || {}),
      ...(remote.danmakuSettings || {}),
    }
  );
  const localDanmakuFieldMap = localFieldTs.danmakuSettings;
  const remoteDanmakuFieldMap = remoteFieldTs.danmakuSettings;
  const hasLocalDanmakuFields = Boolean(
    localDanmakuFieldMap && Object.keys(localDanmakuFieldMap).length > 0
  );
  const hasRemoteDanmakuFields = Boolean(
    remoteDanmakuFieldMap && Object.keys(remoteDanmakuFieldMap).length > 0
  );
  const localIsV3Words =
    Object.keys(localBlockedWordTs).length > 0 || hasLocalDanmakuFields;
  const remoteIsV3Words =
    Object.keys(remoteBlockedWordTs).length > 0 || hasRemoteDanmakuFields;
  const localBlockedOrderTs = hasLocalDanmakuFields
    ? (localDanmakuFieldMap!.blockedWords ?? localDanmakuFieldMap!.__base ?? 0)
    : (localSecTs.danmakuSettings || 0);
  const remoteBlockedOrderTs = hasRemoteDanmakuFields
    ? (remoteDanmakuFieldMap!.blockedWords ?? remoteDanmakuFieldMap!.__base ?? 0)
    : (remoteSecTs.danmakuSettings || 0);
  const localFallbackWordTs = localIsV3Words
    ? (localDanmakuFieldMap?.__base ?? 0)
    : (localSecTs.danmakuSettings || 0);
  const remoteFallbackWordTs = remoteIsV3Words
    ? (remoteDanmakuFieldMap?.__base ?? 0)
    : (remoteSecTs.danmakuSettings || 0);
  const blockedWordsMerged = mergeBlockedWordsOrSet({
    localWords: local.danmakuSettings?.blockedWords,
    remoteWords: remote.danmakuSettings?.blockedWords,
    localMeta: localBlockedWordTs,
    remoteMeta: remoteBlockedWordTs,
    localOrderTs: localBlockedOrderTs,
    remoteOrderTs: remoteBlockedOrderTs,
    localFallbackWordTs,
    remoteFallbackWordTs,
    localIsV3Tracked: localIsV3Words,
    remoteIsV3Tracked: remoteIsV3Words,
    legacyPreferRemote,
    now,
  });
  const mergedDanmakuSettings: DanmakuSettings = {
    ...(danmakuFieldMerged.merged as unknown as DanmakuSettings),
    blockedWords: blockedWordsMerged.words,
  };

  // 8. 其余全局复合分节设置（全部升级为逐字段 LWW，含脱敏代理密码保护）
  const proxyFieldMerged = mergeSectionObjectFields<ProxyConfig>(
    'globalProxyConfig',
    ['type', 'serverUrl', 'server', 'port', 'username', 'password'],
    local.globalProxyConfig,
    remote.globalProxyConfig,
    { type: 'system' }
  );
  const rawMergedGlobalProxy = proxyFieldMerged.merged as unknown as ProxyConfig;
  const oneSideGlobalRedacted =
    Boolean(local.secretsRedacted) !== Boolean(remote.secretsRedacted);
  const unredactedGlobalProxy = local.secretsRedacted
    ? remote.globalProxyConfig
    : local.globalProxyConfig;
  const mergedGlobalProxy: ProxyConfig = oneSideGlobalRedacted
    ? preserveRedactedProxyConfig(rawMergedGlobalProxy, unredactedGlobalProxy, true) ||
      rawMergedGlobalProxy
    : rawMergedGlobalProxy;
  if (oneSideGlobalRedacted && mergedFieldTs.globalProxyConfig) {
    const unredactedMap = local.secretsRedacted
      ? remoteFieldTs.globalProxyConfig
      : localFieldTs.globalProxyConfig;
    const unredactedHasFields = Boolean(
      unredactedMap && Object.keys(unredactedMap).length > 0
    );
    const unredactedSecTs = local.secretsRedacted
      ? remoteSecTs.globalProxyConfig || 0
      : localSecTs.globalProxyConfig || 0;
    const unredactedBase = unredactedHasFields
      ? unredactedMap!.__base || 0
      : unredactedSecTs;
    const restoreUnredactedProxyFieldTs = (field: 'password' | 'serverUrl') => {
      const unredactedTs = unredactedHasFields
        ? unredactedMap![field] ?? unredactedBase
        : unredactedSecTs;
      const mergedBase = mergedFieldTs.globalProxyConfig!.__base || 0;
      if (unredactedTs > 0 && unredactedTs !== mergedBase) {
        mergedFieldTs.globalProxyConfig![field] = unredactedTs;
      } else {
        delete mergedFieldTs.globalProxyConfig![field];
      }
    };
    if (mergedGlobalProxy.password !== rawMergedGlobalProxy.password) {
      restoreUnredactedProxyFieldTs('password');
    }
    if (mergedGlobalProxy.serverUrl !== rawMergedGlobalProxy.serverUrl) {
      restoreUnredactedProxyFieldTs('serverUrl');
    }
    if (Object.keys(mergedFieldTs.globalProxyConfig).length === 0) {
      delete mergedFieldTs.globalProxyConfig;
    }
  }

  const speedTestFieldMerged = mergeSectionObjectFields<StreamSpeedTestConfig>(
    'streamSpeedTestConfig',
    ['durationSec', 'maxTrafficMB'],
    local.streamSpeedTestConfig,
    remote.streamSpeedTestConfig,
    DEFAULT_STREAM_SPEED_TEST_CONFIG
  );
  const mergedSpeedTestConfig = normalizeStreamSpeedTestConfig(
    speedTestFieldMerged.merged as Partial<StreamSpeedTestConfig>
  );

  const useRemoteEngine = pickSection('engineType');
  const mergedEngineType =
    (useRemoteEngine ? remote.engineType : local.engineType) ||
    local.engineType ||
    remote.engineType;

  const skipSettingsFieldMerged = mergeSectionObjectFields<SkipSettings>(
    'skipSettings',
    ['skipIntroEnabled', 'skipOutroEnabled', 'skipOutroAction'],
    local.skipSettings,
    remote.skipSettings,
    DEFAULT_SKIP_SETTINGS
  );
  const mergedSkipSettings: SkipSettings = {
    ...DEFAULT_SKIP_SETTINGS,
    ...(skipSettingsFieldMerged.merged as Partial<SkipSettings>),
  };

  const PLAYER_PREF_FIELD_PATHS = [
    'hwdecMode',
    'toneMapping',
    'deband',
    'videoAspect',
    'colorAdjust.brightness',
    'colorAdjust.contrast',
    'colorAdjust.saturation',
    'colorAdjust.gamma',
    'audioDelay',
    'nightMode',
    'subDelay',
    'subScale',
    'subPos',
    'subOpacity',
    'subColor',
    'subBorderSize',
    'subBackOpacity',
    'subBold',
    'subOverrideAssStyle',
    'subAvoidOsd',
    'autoPlayNext',
    'pauseOnHeadphoneDisconnect',
    'defaultBottomAlign',
    'longPressSpeed',
    'seekStepSeconds',
    'skipIntroSeconds',
    'showRemainingTime',
    'preferredAudioLang',
    'preferredSubLang',
    'bufferDurationSeconds',
    'preloadNextEnabled',
    'preloadNextDurationSeconds',
    'cacheMemoryCapMB',
    'preloadTriggerMode',
    'preloadTriggerBufferSeconds',
    'preloadTriggerRemainingSeconds',
    'preloadTriggerProgressPercent',
  ] as const;
  const playerPrefsFieldMerged = mergeSectionObjectFields<PlayerPreferences>(
    'playerPreferences',
    PLAYER_PREF_FIELD_PATHS,
    local.playerPreferences,
    remote.playerPreferences,
    DEFAULT_PLAYER_PREFERENCES
  );
  const mergedPlayerPrefs = normalizePlayerPreferences(
    playerPrefsFieldMerged.merged as Partial<PlayerPreferences>,
    DEFAULT_PLAYER_PREFERENCES
  );

  const collectorFieldMerged = mergeSectionObjectFields<EmbyHostCollectorSettings>(
    'embyHostCollectorSettings',
    ['enabled', 'probePlaybackRedirects'],
    local.embyHostCollectorSettings,
    remote.embyHostCollectorSettings,
    DEFAULT_EMBY_HOST_COLLECTOR_SETTINGS
  );
  const mergedCollectorSettings: EmbyHostCollectorSettings = {
    ...DEFAULT_EMBY_HOST_COLLECTOR_SETTINGS,
    ...(collectorFieldMerged.merged as Partial<EmbyHostCollectorSettings>),
  };

  const hasPlaybackSyncSettings = Boolean(
    local.playbackSyncSettings ||
      remote.playbackSyncSettings ||
      localFieldTs.playbackSyncSettings ||
      remoteFieldTs.playbackSyncSettings ||
      localSecTs.playbackSyncSettings ||
      remoteSecTs.playbackSyncSettings
  );
  const playbackSyncFieldMerged = hasPlaybackSyncSettings
    ? mergeSectionObjectFields<PlaybackSyncSettings>(
        'playbackSyncSettings',
        ['enabled', 'syncViaCloud', 'promptMode', 'syncEpisodes', 'syncMovies'],
        local.playbackSyncSettings,
        remote.playbackSyncSettings,
        DEFAULT_PLAYBACK_SYNC_SETTINGS
      )
    : null;
  const mergedPlaybackSyncSettings: PlaybackSyncSettings | undefined = playbackSyncFieldMerged
    ? normalizePlaybackSyncSettings(
        playbackSyncFieldMerged.merged as Partial<PlaybackSyncSettings>
      )
    : undefined;

  // 8.5 本地通用观影进度账本双向合并（严格遵循 syncViaCloud 开关，关闭时不向远端泄露删除墓碑也不误传本地账本）
  const localWantsCloudLedger = local.playbackSyncSettings?.syncViaCloud !== false;
  const mergedWantsCloudLedger = mergedPlaybackSyncSettings?.syncViaCloud !== false;
  let mergedWatchHistoryLedger: Record<string, CanonicalWatchRecord> | undefined;

  if (mergedWantsCloudLedger && localWantsCloudLedger) {
    const watchHistoryResult = mergeWatchHistoryLedgers({
      localRecords: local.watchHistoryLedger,
      remoteRecords: remote.watchHistoryLedger,
      localDeleteTimestamps: localMapTs.watchHistory,
      remoteDeleteTimestamps: remoteMapTs.watchHistory,
      now,
    });
    if (
      Object.keys(watchHistoryResult.merged).length > 0 ||
      local.watchHistoryLedger !== undefined ||
      remote.watchHistoryLedger !== undefined
    ) {
      mergedWatchHistoryLedger = watchHistoryResult.merged;
    }
    if (Object.keys(watchHistoryResult.deleteTimestamps).length > 0) {
      mergedMapEntryTs.watchHistory = watchHistoryResult.deleteTimestamps;
    }
  } else {
    // 当任意一侧未启用云端账本同步（或最终合并结果关闭云端同步）时，完整保留远端账本与远端墓碑不变，防止误删或误传
    if (remote.watchHistoryLedger !== undefined) {
      mergedWatchHistoryLedger = remote.watchHistoryLedger;
    }
    if (remoteMapTs.watchHistory && Object.keys(remoteMapTs.watchHistory).length > 0) {
      mergedMapEntryTs.watchHistory = remoteMapTs.watchHistory;
    }
  }

  // 9. 已收集域名列表合并（按 lastSeenAt 合并，保留存活服务器主线路及历史备用线路键以便迁移，同时裁剪已删服务器的孤儿键防无限 localChanged）
  const survivingServerKeys = new Set<string>();
  for (const s of mergedServers) {
    survivingServerKeys.add(getEmbyServerSemanticKey(s));
    const user = (s.username || '').trim().toLowerCase();
    for (const line of getServerAllLines(s)) {
      const lineUrl = (line.url || '').trim().replace(/\/+$/, '').toLowerCase();
      if (lineUrl) {
        survivingServerKeys.add(`${lineUrl}___${user}`);
      }
    }
  }
  const mergedCollectedHosts: Record<string, CollectedHostEntry[]> = {};
  const hostKeys = new Set([
    ...Object.keys(local.embyCollectedHosts || {}),
    ...Object.keys(remote.embyCollectedHosts || {}),
  ]);
  for (const k of hostKeys) {
    if (!survivingServerKeys.has(k.trim().toLowerCase())) continue;
    const mergedList = mergeCollectedHostLists(
      local.embyCollectedHosts?.[k] || [],
      remote.embyCollectedHosts?.[k] || []
    );
    if (mergedList.length > 0) {
      mergedCollectedHosts[k] = mergedList;
    }
  }

  // 10. 当前选中项保持本机稳定（支持多跳规范 ID 收敛链重映射，若已删除则回退）
  const resolveRemappedId = (
    rawId: string | null | undefined,
    remap: Map<string, string>
  ): string | null => {
    if (!rawId) return null;
    let cur = rawId;
    const visited = new Set<string>([cur]);
    while (remap.has(cur)) {
      const next = remap.get(cur)!;
      if (!next || visited.has(next)) break;
      visited.add(next);
      cur = next;
    }
    return cur;
  };

  const remappedLocalServerId = resolveRemappedId(local.currentServerId, serverIdRemap);
  const remappedRemoteServerId = resolveRemappedId(remote.currentServerId, serverIdRemap);
  const nextCurrentServerId =
    remappedLocalServerId && mergedServers.some((s) => s.id === remappedLocalServerId)
      ? remappedLocalServerId
      : remappedRemoteServerId && mergedServers.some((s) => s.id === remappedRemoteServerId)
      ? remappedRemoteServerId
      : mergedServers[0]?.id || null;

  const remappedLocalDanmuId = resolveRemappedId(local.activeDanmuServerId, danmuIdRemap) || '';
  const remappedRemoteDanmuId = resolveRemappedId(remote.activeDanmuServerId, danmuIdRemap) || '';
  const nextActiveDanmuId =
    remappedLocalDanmuId && mergedDanmuServers.some((s) => s.id === remappedLocalDanmuId)
      ? remappedLocalDanmuId
      : remappedRemoteDanmuId && mergedDanmuServers.some((s) => s.id === remappedRemoteDanmuId)
      ? remappedRemoteDanmuId
      : mergedDanmuServers[0]?.id || remappedLocalDanmuId || remappedRemoteDanmuId;

  const mergedTombstones: ConfigTombstones = {};
  if (mergedServerTombstones.length > 0) {
    mergedTombstones.servers = mergedServerTombstones;
  }
  if (mergedDanmuTombstones.length > 0) {
    mergedTombstones.danmuServers = mergedDanmuTombstones;
  }

  const merged: NoctaConfigData = {
    schemaVersion: mergedSchemaVersion,
    servers: mergedServers,
    currentServerId: nextCurrentServerId,
    danmuServers: mergedDanmuServers,
    activeDanmuServerId: nextActiveDanmuId,
    danmakuSettings: mergedDanmakuSettings,
    globalProxyConfig: mergedGlobalProxy,
    streamSpeedTestConfig: mergedSpeedTestConfig,
    engineType: mergedEngineType,
    videoLayouts: layoutsResult.merged,
    itemOffsets: offsetsResult.merged,
    ...(seriesOffsetsResult ? { seriesOffsets: seriesOffsetsResult.merged } : {}),
    danmakuBindings: bindingsResult.merged,
    ...(seriesBindingsResult ? { seriesDanmakuBindings: seriesBindingsResult.merged } : {}),
    skipSegments: skipSegmentsResult.merged,
    skipSettings: mergedSkipSettings,
    playerPreferences: mergedPlayerPrefs,
    embyCollectedHosts: mergedCollectedHosts,
    embyHostCollectorSettings: mergedCollectorSettings,
    ...(mergedPlaybackSyncSettings ? { playbackSyncSettings: mergedPlaybackSyncSettings } : {}),
    ...(mergedWatchHistoryLedger !== undefined ? { watchHistoryLedger: mergedWatchHistoryLedger } : {}),
    ...(Object.keys(mergedSecTs).length > 0 ? { sectionUpdatedAt: mergedSecTs } : {}),
    ...(Object.keys(mergedFieldTs).length > 0 ? { fieldUpdatedAt: mergedFieldTs } : {}),
    ...(blockedWordsMerged.meta && Object.keys(blockedWordsMerged.meta).length > 0
      ? { blockedWordUpdatedAt: blockedWordsMerged.meta }
      : {}),
    ...(Object.keys(mergedMapEntryTs).length > 0 ? { mapEntryUpdatedAt: mergedMapEntryTs } : {}),
    ...(Object.keys(mergedTombstones).length > 0 ? { tombstones: mergedTombstones } : {}),
  };

  const validServerIds = new Set(mergedServers.map((s) => s.id));
  const validDanmuIds = new Set(mergedDanmuServers.map((s) => s.id));

  const stripLocalDiffMeta = (
    cfg: NoctaConfigData,
    stripWatchHistory: boolean
  ): NoctaConfigData => {
    const clone: NoctaConfigData = {
      ...cfg,
      seriesOffsets: nonEmptyRecordOrUndefined(cfg.seriesOffsets),
      seriesDanmakuBindings: nonEmptyRecordOrUndefined(cfg.seriesDanmakuBindings),
      embyCollectedHosts: nonEmptyRecordOrUndefined(cfg.embyCollectedHosts),
    };
    delete clone.schemaVersion;
    if (stripWatchHistory) {
      delete clone.watchHistoryLedger;
      if (clone.mapEntryUpdatedAt?.watchHistory) {
        const nextMapTs = { ...clone.mapEntryUpdatedAt };
        delete nextMapTs.watchHistory;
        if (Object.keys(nextMapTs).length > 0) {
          clone.mapEntryUpdatedAt = nextMapTs;
        } else {
          delete clone.mapEntryUpdatedAt;
        }
      }
    }
    return clone;
  };

  const localChanged = !deepEqual(
    stripLocalDiffMeta(rawLocal, !mergedWantsCloudLedger),
    stripLocalDiffMeta(merged, !mergedWantsCloudLedger)
  );
  const remoteChanged = !deepEqual(
    normalizeForRemoteDiff(rawRemote, validServerIds, validDanmuIds, merged),
    normalizeForRemoteDiff(merged, validServerIds, validDanmuIds, rawRemote)
  );
  const serversOrProxyChanged =
    !deepEqual(
      pickServerConnectionFingerprint(local.servers || []),
      pickServerConnectionFingerprint(merged.servers)
    ) || !deepEqual(local.globalProxyConfig, merged.globalProxyConfig);

  const countConfigDiff = (
    baseline: NoctaConfigData,
    target: NoctaConfigData,
    includeWatchLedger: boolean
  ): MergeSectionDiffCounts => {
    let added = 0;
    let updated = 0;
    let removed = 0;

    // Emby servers
    const baseServers = new Map<string, SavedServer>();
    for (const s of baseline.servers || []) {
      baseServers.set(getEmbyServerSemanticKey(s), s);
    }
    const targetServers = new Map<string, SavedServer>();
    for (const s of target.servers || []) {
      targetServers.set(getEmbyServerSemanticKey(s), s);
    }
    for (const [k, s] of targetServers) {
      const prev = baseServers.get(k);
      if (!prev) {
        added += 1;
      } else if (
        !deepEqual(pickServerConnectionFingerprint([prev]), pickServerConnectionFingerprint([s])) ||
        prev.name !== s.name
      ) {
        updated += 1;
      }
    }
    for (const k of baseServers.keys()) {
      if (!targetServers.has(k)) removed += 1;
    }

    // Danmu servers
    const stripDanmuRuntime = (d: DanmuServerEntry) => {
      const { status: _s, latency: _l, errorMessage: _e, ...rest } = d;
      return rest;
    };
    const baseDanmu = new Map<string, DanmuServerEntry>();
    for (const d of baseline.danmuServers || []) {
      baseDanmu.set(getDanmuServerSemanticKey(d), d);
    }
    const targetDanmu = new Map<string, DanmuServerEntry>();
    for (const d of target.danmuServers || []) {
      targetDanmu.set(getDanmuServerSemanticKey(d), d);
    }
    for (const [k, d] of targetDanmu) {
      const prev = baseDanmu.get(k);
      if (!prev) {
        added += 1;
      } else if (!deepEqual(stripDanmuRuntime(prev), stripDanmuRuntime(d))) {
        updated += 1;
      }
    }
    for (const k of baseDanmu.keys()) {
      if (!targetDanmu.has(k)) removed += 1;
    }

    // Record maps
    const diffRecord = <T,>(
      bMap?: Record<string, T>,
      tMap?: Record<string, T>
    ) => {
      const b = bMap || {};
      const t = tMap || {};
      const bKeys = Object.keys(b);
      const tKeys = Object.keys(t);
      for (const k of tKeys) {
        if (!Object.prototype.hasOwnProperty.call(b, k)) {
          added += 1;
        } else if (!deepEqual(b[k], t[k])) {
          updated += 1;
        }
      }
      for (const k of bKeys) {
        if (!Object.prototype.hasOwnProperty.call(t, k)) {
          removed += 1;
        }
      }
    };

    diffRecord(baseline.videoLayouts, target.videoLayouts);
    diffRecord(baseline.itemOffsets, target.itemOffsets);
    diffRecord(baseline.seriesOffsets, target.seriesOffsets);
    diffRecord(baseline.danmakuBindings, target.danmakuBindings);
    diffRecord(baseline.seriesDanmakuBindings, target.seriesDanmakuBindings);
    diffRecord(baseline.skipSegments, target.skipSegments);
    if (includeWatchLedger) {
      diffRecord(baseline.watchHistoryLedger, target.watchHistoryLedger);
    }

    // Scalar/object sections
    const sectionPairs: Array<[unknown, unknown]> = [
      [baseline.danmakuSettings, target.danmakuSettings],
      [baseline.globalProxyConfig, target.globalProxyConfig],
      [baseline.streamSpeedTestConfig, target.streamSpeedTestConfig],
      [baseline.engineType, target.engineType],
      [baseline.skipSettings, target.skipSettings],
      [baseline.playerPreferences, target.playerPreferences],
      [baseline.embyHostCollectorSettings, target.embyHostCollectorSettings],
      [baseline.playbackSyncSettings, target.playbackSyncSettings],
    ];
    for (const [bSec, tSec] of sectionPairs) {
      if (bSec !== undefined && tSec !== undefined && !deepEqual(bSec, tSec)) {
        updated += 1;
      }
    }

    return { added, updated, removed };
  };

  const formatDiffCounts = (c: MergeSectionDiffCounts): string => {
    const parts: string[] = [];
    if (c.added > 0) parts.push(`+${c.added} 新增`);
    if (c.updated > 0) parts.push(`~${c.updated} 更新`);
    if (c.removed > 0) parts.push(`-${c.removed} 移除`);
    return parts.join(' / ');
  };

  const localDiff = countConfigDiff(rawLocal, merged, mergedWantsCloudLedger);
  const remoteDiff = countConfigDiff(rawRemote, merged, mergedWantsCloudLedger);
  const localText = formatDiffCounts(localDiff);
  const remoteText = formatDiffCounts(remoteDiff);
  let summaryText = '无变更';
  if (localText && remoteText) {
    summaryText = `本地 ${localText} · 远端 ${remoteText}`;
  } else if (localText) {
    summaryText = `拉取 ${localText}`;
  } else if (remoteText) {
    summaryText = `推送 ${remoteText}`;
  } else if (localChanged || remoteChanged) {
    summaryText = '~1 元数据同步';
  }

  return {
    merged,
    localChanged,
    remoteChanged,
    serversOrProxyChanged,
    diffSummary: {
      local: localDiff,
      remote: remoteDiff,
      summaryText,
    },
  };
}

export function mergeConfigData(
  local: NoctaConfigData,
  remote: NoctaConfigData,
  context?: MergeConfigContext
): NoctaConfigData {
  return mergeConfigDataWithReport(local, remote, context).merged;
}
