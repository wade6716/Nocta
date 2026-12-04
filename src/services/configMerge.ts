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
  type SkipSegments,
  type SkipSettings,
  type VideoLayoutConfig,
} from '../stores/usePlayerStore';
import {
  DEFAULT_STREAM_SPEED_TEST_CONFIG,
  getActiveServerLine,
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

export interface NoctaConfigData {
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
  danmakuBindings: Record<string, DanmakuBinding>;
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

export interface MergeConfigReport {
  merged: NoctaConfigData;
  localChanged: boolean;
  remoteChanged: boolean;
  serversOrProxyChanged: boolean;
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
    proxyConfig:
      cfgMaxTs > 0 ? cfgWinner.proxyConfig : cfgWinner.proxyConfig ?? cfgLoser.proxyConfig,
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
  const idRemap = new Map<string, string>();

  for (const s of localServers || []) {
    const idx = mergedList.length;
    mergedList.push({ ...s });
    if (s.id) indexById.set(s.id, idx);
    indexByKey.set(getDanmuServerSemanticKey(s), idx);
  }

  for (const r of remoteServers || []) {
    const rKey = getDanmuServerSemanticKey(r);
    let matchedIdx: number | undefined;
    if (r.id && indexById.has(r.id)) {
      matchedIdx = indexById.get(r.id);
    } else if (indexByKey.has(rKey)) {
      matchedIdx = indexByKey.get(rKey);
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
      const maxTs = Math.max(localAt, remoteAt);
      const canonicalId = pickCanonicalId(existing.id, r.id, 'default-local');

      const merged: DanmuServerEntry = {
        ...loser,
        ...winner,
        id: canonicalId,
        // 保留本机运行态测速状态，避免远端旧离线状态污染本机 UI
        status: existing.status ?? r.status,
        latency: existing.latency ?? r.latency,
        errorMessage: existing.errorMessage ?? r.errorMessage,
        token: maxTs > 0 ? winner.token : winner.token || loser.token,
        updatedAt: maxTs > 0 ? maxTs : undefined,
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
      if (merged.id) indexById.set(merged.id, matchedIdx);
      indexByKey.set(nextKey, matchedIdx);
    } else {
      const idx = mergedList.length;
      mergedList.push({ ...r });
      if (r.id) indexById.set(r.id, idx);
      indexByKey.set(rKey, idx);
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
  now: number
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
      winner = getEntryTs(remoteEntry) >= getEntryTs(localEntry) ? remoteEntry : localEntry;
    } else {
      winner = localEntry || remoteEntry;
    }

    if (winner) {
      const entryTs = getEntryTs(winner);
      if (delTs > entryTs) {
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

/**
 * 剥离本机运行态/私有选择字段后再比对远端差异，避免不同设备停留在不同服务器或弹幕延迟不同导致无限乒乓上传
 */
function normalizeForRemoteDiff(
  data: NoctaConfigData,
  validServerIds: Set<string>,
  validDanmuIds: Set<string>
): Record<string, unknown> {
  const { currentServerId, activeDanmuServerId, danmuServers, ...rest } = data;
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
  local: NoctaConfigData,
  remote: NoctaConfigData,
  context?: MergeConfigContext
): MergeConfigReport {
  const now = context?.now ?? Date.now();
  const legacyPreferRemote = resolveLegacyPreferRemote(context);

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

  // 2. 弹幕 API 节点合并（LWW + 规范 ID 收敛 + 删除墓碑）
  const {
    danmuServers: mergedDanmuServers,
    tombstones: mergedDanmuTombstones,
    idRemap: danmuIdRemap,
  } = mergeDanmuServerLists(local.danmuServers || [], remote.danmuServers || [], {
    legacyPreferRemote,
    localTombstones: local.tombstones?.danmuServers,
    remoteTombstones: remote.tombstones?.danmuServers,
    now,
  });

  const localMapTs = sanitizeMapEntryTimestamps(local.mapEntryUpdatedAt, now);
  const remoteMapTs = sanitizeMapEntryTimestamps(remote.mapEntryUpdatedAt, now);

  // 3. 弹幕绑定记录合并（按 boundAt LWW + 解绑删除时间戳防复活）
  const bindingsResult = mergeTimestampedRecordWithDeletes(
    local.danmakuBindings,
    remote.danmakuBindings,
    (entry) => entry.boundAt || 0,
    localMapTs.danmakuBindings,
    remoteMapTs.danmakuBindings,
    now
  );

  // 4 & 5. 视频时间偏移与画面排版偏好合并（逐条目 LWW + 重置删除防复活）
  const offsetsResult = mergeLwwRecord(
    local.itemOffsets,
    remote.itemOffsets,
    localMapTs.itemOffsets,
    remoteMapTs.itemOffsets,
    legacyPreferRemote,
    now
  );
  const layoutsResult = mergeLwwRecord(
    local.videoLayouts,
    remote.videoLayouts,
    localMapTs.videoLayouts,
    remoteMapTs.videoLayouts,
    legacyPreferRemote,
    now
  );

  // 6. 片头片尾标记合并（按 updatedAt LWW + 清空删除时间戳防复活）
  const skipSegmentsResult = mergeTimestampedRecordWithDeletes(
    local.skipSegments,
    remote.skipSegments,
    (entry) => entry.updatedAt || 0,
    localMapTs.skipSegments,
    remoteMapTs.skipSegments,
    now
  );

  const mergedMapEntryTs: ConfigMapEntryTimestamps = {};
  if (Object.keys(layoutsResult.timestamps).length > 0) {
    mergedMapEntryTs.videoLayouts = layoutsResult.timestamps;
  }
  if (Object.keys(offsetsResult.timestamps).length > 0) {
    mergedMapEntryTs.itemOffsets = offsetsResult.timestamps;
  }
  if (Object.keys(bindingsResult.deleteTimestamps).length > 0) {
    mergedMapEntryTs.danmakuBindings = bindingsResult.deleteTimestamps;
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

  // 8. 其余全局分节设置（全部按 sectionUpdatedAt 公平双向 LWW）
  const useRemoteGlobalProxy = pickSection('globalProxyConfig');
  const mergedGlobalProxy: ProxyConfig =
    (useRemoteGlobalProxy ? remote.globalProxyConfig : local.globalProxyConfig) ||
    local.globalProxyConfig ||
    remote.globalProxyConfig;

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

  // 9. 已收集域名列表合并（按 lastSeenAt 合并）
  const mergedCollectedHosts: Record<string, CollectedHostEntry[]> = {};
  const hostKeys = new Set([
    ...Object.keys(local.embyCollectedHosts || {}),
    ...Object.keys(remote.embyCollectedHosts || {}),
  ]);
  for (const k of hostKeys) {
    mergedCollectedHosts[k] = mergeCollectedHostLists(
      local.embyCollectedHosts?.[k] || [],
      remote.embyCollectedHosts?.[k] || []
    );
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
    danmakuBindings: bindingsResult.merged,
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

  const stripWatchHistoryForLocalDiff = (cfg: NoctaConfigData): NoctaConfigData => {
    const clone: NoctaConfigData = { ...cfg };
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
    return clone;
  };

  const localChanged = mergedWantsCloudLedger
    ? !deepEqual(local, merged)
    : !deepEqual(stripWatchHistoryForLocalDiff(local), stripWatchHistoryForLocalDiff(merged));
  const remoteChanged = !deepEqual(
    normalizeForRemoteDiff(remote, validServerIds, validDanmuIds),
    normalizeForRemoteDiff(merged, validServerIds, validDanmuIds)
  );
  const serversOrProxyChanged =
    !deepEqual(
      pickServerConnectionFingerprint(local.servers || []),
      pickServerConnectionFingerprint(merged.servers)
    ) || !deepEqual(local.globalProxyConfig, merged.globalProxyConfig);

  return {
    merged,
    localChanged,
    remoteChanged,
    serversOrProxyChanged,
  };
}

export function mergeConfigData(
  local: NoctaConfigData,
  remote: NoctaConfigData,
  context?: MergeConfigContext
): NoctaConfigData {
  return mergeConfigDataWithReport(local, remote, context).merged;
}
