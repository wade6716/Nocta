// src/services/configMerge.ts
// 纯函数双向配置合并引擎：基于语义分组 LWW 时间戳与删除墓碑，彻底防止旧远端配置覆盖本地新修改。

import type { ProxyConfig } from '../api/http';
import type { SavedServer } from '../stores/useAuthStore';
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
  hasActiveSkipSegments,
  mergeSkipSegmentEntries,
  sanitizeSkipSegmentsRecord,
} from '../player/skipSegmentsUtils';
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
  sanitizeMapEntryTimestamps,
  sanitizeSectionTimestamps,
  sanitizeTombstoneList,
  type ConfigMapEntryTimestamps,
  type ConfigSectionKey,
  type ConfigSectionTimestamps,
  type ConfigTombstones,
  type DeletedItemTombstone,
} from './configSyncMeta';

/** 当前配置数据结构版本号：未标注视为遗留 v1；v2 引入片头/片尾字段级 LWW 与统一入站规范化入口 */
export const CURRENT_CONFIG_SCHEMA_VERSION = 2;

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
  const sameEndpoint =
    winner.type === loser.type &&
    (winner.server || '').trim().toLowerCase() === (loser.server || '').trim().toLowerCase() &&
    (winner.port ?? undefined) === (loser.port ?? undefined) &&
    normalizeProxyEndpointSignature(winner.serverUrl) ===
      normalizeProxyEndpointSignature(loser.serverUrl);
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

function mergeServerBackupLinesLww(
  localLines: ServerBackupLine[] | undefined,
  remoteLines: ServerBackupLine[] | undefined,
  localLinesAt: number,
  remoteLinesAt: number,
  legacyPreferRemote: boolean
): { backupLines: ServerBackupLine[]; linesUpdatedAt?: number } {
  if (localLinesAt === 0 && remoteLinesAt === 0) {
    return {
      backupLines: mergeBackupLines(localLines, remoteLines),
      linesUpdatedAt: undefined,
    };
  }

  const useRemote = shouldUseRemote(localLinesAt, remoteLinesAt, legacyPreferRemote);
  const winnerClean = sanitizeBackupLines(useRemote ? remoteLines : localLines);
  const loserClean = sanitizeBackupLines(useRemote ? localLines : remoteLines);
  const loserByUrl = new Map<string, ServerBackupLine>();
  for (const line of loserClean) {
    loserByUrl.set(line.url.toLowerCase(), line);
  }

  // 以较新一方的线路列表成员与配置为准（支持真正删除/改名备用线路），同时融合双方最新的测速遥测
  const merged = winnerClean.map((line) => {
    const other = loserByUrl.get(line.url.toLowerCase());
    if (!other) return line;
    const useOtherTest = (other.lastTestAt || 0) > (line.lastTestAt || 0);
    const useOtherSpeed = (other.lastSpeedTestAt || 0) > (line.lastSpeedTestAt || 0);
    return {
      ...line,
      lastTestOk: useOtherTest ? other.lastTestOk : line.lastTestOk,
      lastLatencyMs: useOtherTest ? other.lastLatencyMs : line.lastLatencyMs,
      lastTestError: useOtherTest ? other.lastTestError : line.lastTestError,
      lastTestAt: useOtherTest ? other.lastTestAt : line.lastTestAt,
      lastMaxSpeedBps: useOtherSpeed ? other.lastMaxSpeedBps : line.lastMaxSpeedBps,
      lastAvgSpeedBps: useOtherSpeed ? other.lastAvgSpeedBps : line.lastAvgSpeedBps,
      lastSpeedTestAt: useOtherSpeed ? other.lastSpeedTestAt : line.lastSpeedTestAt,
      lastSpeedSampleTitle: useOtherSpeed
        ? other.lastSpeedSampleTitle
        : line.lastSpeedSampleTitle,
      lastSpeedTestError: useOtherSpeed
        ? other.lastSpeedTestError
        : line.lastSpeedTestError,
    };
  });

  const maxTs = Math.max(localLinesAt, remoteLinesAt);
  return {
    backupLines: merged,
    linesUpdatedAt: maxTs > 0 ? maxTs : undefined,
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
  }
): SavedServer {
  const existing = reconcileServerLines(rawLocal);
  const r = reconcileServerLines(rawRemote);
  const legacyPreferRemote = options?.legacyPreferRemote ?? false;
  const localRedacted = isLikelyRedactedServer(existing, options?.localRedacted);
  const remoteRedacted = isLikelyRedactedServer(r, options?.remoteRedacted);

  // 1. 凭据组（username / password / accessToken / userId）
  const localCredAt = existing.credentialsUpdatedAt || 0;
  const remoteCredAt = r.credentialsUpdatedAt || 0;
  let useRemoteCred = shouldUseRemote(localCredAt, remoteCredAt, legacyPreferRemote);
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

  // 2. 基础配置组（name / primaryUrl / primaryLineName / primaryProxyMode / userAgent / proxyConfig / directLibrary / directPlayback）
  const localCfgAt = existing.configUpdatedAt || 0;
  const remoteCfgAt = r.configUpdatedAt || 0;
  const useRemoteCfg = shouldUseRemote(localCfgAt, remoteCfgAt, legacyPreferRemote);
  const cfgWinner = useRemoteCfg ? r : existing;
  const cfgLoser = useRemoteCfg ? existing : r;
  const cfgMaxTs = Math.max(localCfgAt, remoteCfgAt);

  // 3. 备用线路组
  const { backupLines: mergedBackups, linesUpdatedAt } = mergeServerBackupLinesLww(
    existing.backupLines,
    r.backupLines,
    existing.linesUpdatedAt || 0,
    r.linesUpdatedAt || 0,
    legacyPreferRemote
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
  const rawMergedProxyConfig =
    cfgMaxTs > 0 ? cfgWinner.proxyConfig : cfgWinner.proxyConfig ?? cfgLoser.proxyConfig;
  const cfgWinnerRedacted = useRemoteCfg
    ? Boolean(options?.remoteRedacted)
    : Boolean(options?.localRedacted);
  const cfgLoserRedacted = useRemoteCfg
    ? Boolean(options?.localRedacted)
    : Boolean(options?.remoteRedacted);
  const resolvedProxyConfig = preserveRedactedProxyConfig(
    rawMergedProxyConfig,
    cfgLoserRedacted ? undefined : cfgLoser.proxyConfig,
    cfgWinnerRedacted
  );

  const merged = reconcileServerLines<SavedServer>({
    ...cfgLoser,
    ...cfgWinner,
    id: canonicalId,
    name: cfgWinner.name || cfgLoser.name,
    primaryUrl: getServerPrimaryUrl(cfgWinner) || getServerPrimaryUrl(cfgLoser),
    primaryLineName:
      cfgMaxTs > 0
        ? cfgWinner.primaryLineName
        : cfgWinner.primaryLineName ?? cfgLoser.primaryLineName,
    primaryProxyMode: cfgWinner.primaryProxyMode ?? cfgLoser.primaryProxyMode,
    userAgent:
      cfgMaxTs > 0
        ? cfgWinner.userAgent
        : cfgWinner.userAgent !== undefined
        ? cfgWinner.userAgent
        : cfgLoser.userAgent,
    proxyConfig: resolvedProxyConfig,
    directLibrary:
      cfgMaxTs > 0
        ? cfgWinner.directLibrary
        : cfgWinner.directLibrary !== undefined
        ? cfgWinner.directLibrary
        : cfgLoser.directLibrary,
    directPlayback:
      cfgMaxTs > 0
        ? cfgWinner.directPlayback
        : cfgWinner.directPlayback !== undefined
        ? cfgWinner.directPlayback
        : cfgLoser.directPlayback,
    username: resolvedUsername,
    userId: resolvedUserId,
    password: resolvedPassword,
    accessToken: resolvedAccessToken,
    backupLines: mergedBackups,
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
function normalizeForRemoteDiff(
  data: NoctaConfigData,
  validServerIds: Set<string>,
  validDanmuIds: Set<string>
): Record<string, unknown> {
  const {
    schemaVersion: _schemaVersion,
    currentServerId,
    activeDanmuServerId,
    danmuServers,
    ...rest
  } = data;
  const cleanDanmu = (danmuServers || []).map((entry) => {
    const { status: _s, latency: _l, errorMessage: _e, ...persistent } = entry;
    return persistent;
  });

  return {
    ...rest,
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
  const mergedSecTs: ConfigSectionTimestamps = {};

  const pickSection = (section: ConfigSectionKey): boolean => {
    const lTs = localSecTs[section] || 0;
    const rTs = remoteSecTs[section] || 0;
    const maxTs = Math.max(lTs, rTs);
    if (maxTs > 0) {
      mergedSecTs[section] = maxTs;
    }
    return shouldUseRemote(lTs, rTs, legacyPreferRemote);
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

  // 4 & 5. 视频/剧集时间偏移与画面排版偏好合并（逐条目 LWW + 重置删除防复活）
  const offsetsResult = mergeLwwRecord(
    local.itemOffsets,
    remote.itemOffsets,
    localMapTs.itemOffsets,
    remoteMapTs.itemOffsets,
    legacyPreferRemote,
    now
  );
  const hasSeriesOffsets =
    local.seriesOffsets !== undefined ||
    remote.seriesOffsets !== undefined ||
    Boolean(localMapTs.seriesOffsets) ||
    Boolean(remoteMapTs.seriesOffsets);
  const seriesOffsetsResult = hasSeriesOffsets
    ? mergeLwwRecord(
        local.seriesOffsets,
        remote.seriesOffsets,
        localMapTs.seriesOffsets,
        remoteMapTs.seriesOffsets,
        legacyPreferRemote,
        now
      )
    : null;
  const layoutsResult = mergeLwwRecord(
    local.videoLayouts,
    remote.videoLayouts,
    localMapTs.videoLayouts,
    remoteMapTs.videoLayouts,
    legacyPreferRemote,
    now
  );

  // 6. 片头片尾标记合并（字段级 LWW 合并片头/片尾防互相覆盖 + 并发全清自动转墓碑防空壳乒乓 + 全清墓碑按字段折叠防旧字段复活）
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

  // 7. 弹幕偏好与屏蔽词合并（分节 LWW；双方均为旧版无时间戳时保留屏蔽词并集）
  const useRemoteDanmaku = pickSection('danmakuSettings');
  const danmakuHasTimestamp = Boolean(localSecTs.danmakuSettings || remoteSecTs.danmakuSettings);
  const mergedBlockedWords = danmakuHasTimestamp
    ? Array.from(
        new Set(
          (useRemoteDanmaku
            ? remote.danmakuSettings?.blockedWords
            : local.danmakuSettings?.blockedWords) || []
        )
      )
    : Array.from(
        new Set([
          ...(local.danmakuSettings?.blockedWords || []),
          ...(remote.danmakuSettings?.blockedWords || []),
        ])
      );
  const mergedDanmakuSettings: DanmakuSettings = useRemoteDanmaku
    ? {
        ...local.danmakuSettings,
        ...remote.danmakuSettings,
        blockedWords: mergedBlockedWords,
      }
    : {
        ...remote.danmakuSettings,
        ...local.danmakuSettings,
        blockedWords: mergedBlockedWords,
      };

  // 8. 其余全局分节设置（全部按 sectionUpdatedAt 公平双向 LWW，含脱敏代理密码保护）
  const useRemoteGlobalProxy = pickSection('globalProxyConfig');
  const rawMergedGlobalProxy: ProxyConfig =
    (useRemoteGlobalProxy ? remote.globalProxyConfig : local.globalProxyConfig) ||
    local.globalProxyConfig ||
    remote.globalProxyConfig;
  const mergedGlobalProxy: ProxyConfig =
    preserveRedactedProxyConfig(
      rawMergedGlobalProxy,
      useRemoteGlobalProxy
        ? local.secretsRedacted
          ? undefined
          : local.globalProxyConfig
        : remote.secretsRedacted
        ? undefined
        : remote.globalProxyConfig,
      useRemoteGlobalProxy ? remote.secretsRedacted : local.secretsRedacted
    ) || rawMergedGlobalProxy;

  const useRemoteSpeedTest = pickSection('streamSpeedTestConfig');
  const mergedSpeedTestConfig = normalizeStreamSpeedTestConfig(
    useRemoteSpeedTest
      ? {
          ...DEFAULT_STREAM_SPEED_TEST_CONFIG,
          ...(local.streamSpeedTestConfig || {}),
          ...(remote.streamSpeedTestConfig || {}),
        }
      : {
          ...DEFAULT_STREAM_SPEED_TEST_CONFIG,
          ...(remote.streamSpeedTestConfig || {}),
          ...(local.streamSpeedTestConfig || {}),
        }
  );

  const useRemoteEngine = pickSection('engineType');
  const mergedEngineType =
    (useRemoteEngine ? remote.engineType : local.engineType) ||
    local.engineType ||
    remote.engineType;

  const useRemoteSkipSettings = pickSection('skipSettings');
  const mergedSkipSettings: SkipSettings = useRemoteSkipSettings
    ? {
        ...DEFAULT_SKIP_SETTINGS,
        ...(local.skipSettings || {}),
        ...(remote.skipSettings || {}),
      }
    : {
        ...DEFAULT_SKIP_SETTINGS,
        ...(remote.skipSettings || {}),
        ...(local.skipSettings || {}),
      };

  const useRemotePlayerPrefs = pickSection('playerPreferences');
  const playerPrefsHasTimestamp = Boolean(
    localSecTs.playerPreferences || remoteSecTs.playerPreferences
  );
  // 存在分节时间戳时直接以默认值为基底规范化胜出方，防止败方已清空的可选语言偏好回渗
  const mergedPlayerPrefs = playerPrefsHasTimestamp
    ? normalizePlayerPreferences(
        useRemotePlayerPrefs ? remote.playerPreferences : local.playerPreferences,
        DEFAULT_PLAYER_PREFERENCES
      )
    : useRemotePlayerPrefs
    ? normalizePlayerPreferences(
        remote.playerPreferences,
        normalizePlayerPreferences(local.playerPreferences, DEFAULT_PLAYER_PREFERENCES)
      )
    : normalizePlayerPreferences(
        local.playerPreferences,
        normalizePlayerPreferences(remote.playerPreferences, DEFAULT_PLAYER_PREFERENCES)
      );

  const useRemoteCollectorSettings = pickSection('embyHostCollectorSettings');
  const mergedCollectorSettings: EmbyHostCollectorSettings = useRemoteCollectorSettings
    ? {
        ...DEFAULT_EMBY_HOST_COLLECTOR_SETTINGS,
        ...(local.embyHostCollectorSettings || {}),
        ...(remote.embyHostCollectorSettings || {}),
      }
    : {
        ...DEFAULT_EMBY_HOST_COLLECTOR_SETTINGS,
        ...(remote.embyHostCollectorSettings || {}),
        ...(local.embyHostCollectorSettings || {}),
      };

  const hasPlaybackSyncSettings = Boolean(
    local.playbackSyncSettings || remote.playbackSyncSettings
  );
  const useRemotePlaybackSyncSettings = pickSection('playbackSyncSettings');
  const mergedPlaybackSyncSettings: PlaybackSyncSettings | undefined = hasPlaybackSyncSettings
    ? normalizePlaybackSyncSettings(
        useRemotePlaybackSyncSettings
          ? {
              ...DEFAULT_PLAYBACK_SYNC_SETTINGS,
              ...(local.playbackSyncSettings || {}),
              ...(remote.playbackSyncSettings || {}),
            }
          : {
              ...DEFAULT_PLAYBACK_SYNC_SETTINGS,
              ...(remote.playbackSyncSettings || {}),
              ...(local.playbackSyncSettings || {}),
            }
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
    ...(Object.keys(mergedMapEntryTs).length > 0 ? { mapEntryUpdatedAt: mergedMapEntryTs } : {}),
    ...(Object.keys(mergedTombstones).length > 0 ? { tombstones: mergedTombstones } : {}),
  };

  const validServerIds = new Set(mergedServers.map((s) => s.id));
  const validDanmuIds = new Set(mergedDanmuServers.map((s) => s.id));

  const stripLocalDiffMeta = (
    cfg: NoctaConfigData,
    stripWatchHistory: boolean
  ): NoctaConfigData => {
    const clone: NoctaConfigData = { ...cfg };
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
    normalizeForRemoteDiff(rawRemote, validServerIds, validDanmuIds),
    normalizeForRemoteDiff(merged, validServerIds, validDanmuIds)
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
