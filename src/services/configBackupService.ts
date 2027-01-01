// src/services/configBackupService.ts

import { useAuthStore } from '../stores/useAuthStore';
import { useDanmuStore } from '../stores/useDanmuStore';
import { usePlayerStore } from '../stores/usePlayerStore';
import { useMediaStore } from '../stores/useMediaStore';
import { useEmbyHostsStore } from '../stores/useEmbyHostsStore';
import { usePlaybackSyncStore } from '../stores/usePlaybackSyncStore';
import { isTauriEnvironment } from '../api/http';
import { systemCommands } from '../bridge/tauriCommands';
import { encryptData, decryptData } from '../utils/crypto';
import { readStorageRaw, writeStorageRaw } from '../utils/storageAdapter';
import {
  getBlockedWordTimestampsSnapshot,
  getFieldTimestampsSnapshot,
  getMapEntryTimestampsSnapshot,
  getSectionTimestampsSnapshot,
  getTombstonesSnapshot,
  notifyLocalConfigMutated,
  replaceSyncMetaSnapshots,
  runWithSyncApplySuppression,
} from './configSyncMeta';
import {
  CURRENT_CONFIG_SCHEMA_VERSION,
  mergeConfigData,
  mergeConfigDataWithReport,
  normalizeIncomingConfigSchema,
  scrubDanmuBaseUrlToken,
  scrubProxyServerUrlCredentials,
  type MergeConfigContext,
  type MergeConfigReport,
  type MergeDiffSummary,
  type NoctaConfigData,
} from './configMerge';

export {
  CURRENT_CONFIG_SCHEMA_VERSION,
  mergeConfigData,
  mergeConfigDataWithReport,
  normalizeIncomingConfigSchema,
};
export type { NoctaConfigData, MergeConfigContext, MergeConfigReport, MergeDiffSummary };

export interface NoctaBackupPayload {
  version: 1;
  exportedAt: number;
  clientVersion: string;
  deviceId: string;
  encrypted?: boolean;
  iv?: string;
  salt?: string;
  ciphertext?: string;
  data?: NoctaConfigData;
}

export interface ConfigStats {
  serverCount: number;
  danmuServerCount: number;
  bindingCount: number;
  skipSegmentCount: number;
  layoutCount: number;
  blockedWordCount: number;
}

export interface ApplyConfigOptions {
  remoteExportedAt?: number;
  lastSyncTime?: number | null;
  source?: 'cloud_sync' | 'file_import';
  skipMediaCacheClear?: boolean;
}

const CLIENT_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.1.0';

function getOrCreateDeviceId(): string {
  try {
    let id = readStorageRaw('nocta_device_id');
    if (!id) {
      id = crypto.randomUUID();
      writeStorageRaw('nocta_device_id', id);
    }
    return id;
  } catch {
    return 'unknown-device';
  }
}

/**
 * 获取当前本机的完整配置数据快照
 */
export function getLocalConfigSnapshot(options?: { includeSecrets?: boolean }): NoctaConfigData {
  const authState = useAuthStore.getState();
  const danmuState = useDanmuStore.getState();
  const playerState = usePlayerStore.getState();

  const includeSecrets = options?.includeSecrets ?? true;

  // 处理服务器脱敏（含单服代理密码与内嵌凭据）
  const servers = authState.servers.map((s) => {
    if (includeSecrets) return { ...s };
    return {
      ...s,
      password: '',
      accessToken: '',
      ...(s.proxyConfig
        ? {
            proxyConfig: {
              ...s.proxyConfig,
              ...(s.proxyConfig.password ? { password: '' } : {}),
              ...(s.proxyConfig.serverUrl
                ? { serverUrl: scrubProxyServerUrlCredentials(s.proxyConfig.serverUrl) }
                : {}),
            },
          }
        : {}),
    };
  });

  // 处理全局代理脱敏
  const globalProxyConfig = includeSecrets
    ? { ...authState.globalProxyConfig }
    : {
        ...authState.globalProxyConfig,
        ...(authState.globalProxyConfig.password ? { password: '' } : {}),
        ...(authState.globalProxyConfig.serverUrl
          ? { serverUrl: scrubProxyServerUrlCredentials(authState.globalProxyConfig.serverUrl) }
          : {}),
      };

  // 处理弹幕节点脱敏（清空历史 token 字段，并遮蔽 baseUrl 路径中的令牌段）
  const danmuServers = danmuState.servers.map((s) => {
    if (includeSecrets) return { ...s };
    return {
      ...s,
      baseUrl: scrubDanmuBaseUrlToken(s.baseUrl),
      ...(s.token !== undefined ? { token: '' } : {}),
    };
  });

  // 处理弹幕绑定记录中的节点 URL 路径令牌脱敏
  const danmakuBindings = includeSecrets
    ? { ...playerState.danmakuBindings }
    : Object.fromEntries(
        Object.entries(playerState.danmakuBindings || {}).map(([k, v]) => [
          k,
          v?.danmuServerBaseUrl
            ? { ...v, danmuServerBaseUrl: scrubDanmuBaseUrlToken(v.danmuServerBaseUrl) }
            : { ...v },
        ])
      );
  const seriesDanmakuBindings = includeSecrets
    ? { ...playerState.seriesDanmakuBindings }
    : Object.fromEntries(
        Object.entries(playerState.seriesDanmakuBindings || {}).map(([k, v]) => [
          k,
          v?.danmuServerBaseUrl
            ? { ...v, danmuServerBaseUrl: scrubDanmuBaseUrlToken(v.danmuServerBaseUrl) }
            : { ...v },
        ])
      );

  const embyHostsState = useEmbyHostsStore.getState();
  const playbackSyncState = usePlaybackSyncStore.getState();
  const includeWatchHistory = playbackSyncState.settings.syncViaCloud !== false;
  const sectionUpdatedAt = getSectionTimestampsSnapshot();
  const fieldUpdatedAt = getFieldTimestampsSnapshot();
  const blockedWordUpdatedAt = getBlockedWordTimestampsSnapshot();
  const rawMapEntryUpdatedAt = getMapEntryTimestampsSnapshot();
  const mapEntryUpdatedAt = includeWatchHistory
    ? rawMapEntryUpdatedAt
    : (() => {
        const cloned = { ...rawMapEntryUpdatedAt };
        delete cloned.watchHistory;
        return cloned;
      })();
  const tombstones = getTombstonesSnapshot();

  return {
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    servers,
    currentServerId: authState.currentServerId,
    danmuServers,
    activeDanmuServerId: danmuState.activeServerId,
    danmakuSettings: { ...playerState.danmakuSettings },
    globalProxyConfig,
    streamSpeedTestConfig: { ...authState.streamSpeedTestConfig },
    engineType: playerState.engineType,
    videoLayouts: { ...playerState.videoLayouts },
    itemOffsets: { ...playerState.itemOffsets },
    seriesOffsets: { ...playerState.seriesOffsets },
    danmakuBindings,
    seriesDanmakuBindings,
    skipSegments: { ...playerState.skipSegments },
    skipSettings: { ...playerState.skipSettings },
    playerPreferences: { ...playerState.playerPreferences },
    embyCollectedHosts: embyHostsState.exportHostsByServerKey(servers),
    embyHostCollectorSettings: { ...embyHostsState.settings },
    playbackSyncSettings: { ...playbackSyncState.settings },
    ...(includeWatchHistory ? { watchHistoryLedger: { ...playbackSyncState.records } } : {}),
    ...(!includeSecrets ? { secretsRedacted: true } : {}),
    ...(Object.keys(sectionUpdatedAt).length > 0 ? { sectionUpdatedAt } : {}),
    ...(Object.keys(fieldUpdatedAt).length > 0 ? { fieldUpdatedAt } : {}),
    ...(Object.keys(blockedWordUpdatedAt).length > 0 ? { blockedWordUpdatedAt } : {}),
    ...(Object.keys(mapEntryUpdatedAt).length > 0 ? { mapEntryUpdatedAt } : {}),
    ...(Object.keys(tombstones).length > 0 ? { tombstones } : {}),
  };
}

/**
 * 导出配置为 NoctaBackupPayload（支持可选加密、脱敏或直接传入已合并快照）
 */
export async function exportLocalConfig(options?: {
  includeSecrets?: boolean;
  passphrase?: string;
  snapshotOverride?: NoctaConfigData;
}): Promise<NoctaBackupPayload> {
  const rawSnapshot =
    options?.snapshotOverride ??
    getLocalConfigSnapshot({ includeSecrets: options?.includeSecrets ?? true });
  const snapshot: NoctaConfigData =
    rawSnapshot.schemaVersion !== undefined
      ? rawSnapshot
      : { schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION, ...rawSnapshot };
  const deviceId = getOrCreateDeviceId();
  const exportedAt = Date.now();

  if (options?.passphrase && options.passphrase.trim()) {
    const jsonStr = JSON.stringify(snapshot);
    const enc = await encryptData(jsonStr, options.passphrase.trim());

    return {
      version: 1,
      exportedAt,
      clientVersion: CLIENT_VERSION,
      deviceId,
      encrypted: true,
      iv: enc.iv,
      salt: enc.salt,
      ciphertext: enc.ciphertext,
    };
  }

  return {
    version: 1,
    exportedAt,
    clientVersion: CLIENT_VERSION,
    deviceId,
    encrypted: false,
    data: snapshot,
  };
}

/**
 * 解析并解密备份数据对象或字符串
 */
export async function parseBackupPayload(
  rawInput: string | NoctaBackupPayload,
  passphrase?: string
): Promise<{ payload: NoctaBackupPayload; data: NoctaConfigData }> {
  let parsed: NoctaBackupPayload;
  if (typeof rawInput === 'string') {
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      throw new Error('无法识别该备份文件格式');
    }
  } else {
    parsed = rawInput;
  }

  if (!parsed || parsed.version !== 1) {
    throw new Error('不支持的配置文件版本或未知文件格式');
  }

  if (parsed.encrypted) {
    if (!passphrase || !passphrase.trim()) {
      throw new Error('该配置文件已加密，请输入解密密码');
    }
    if (!parsed.ciphertext || !parsed.iv || !parsed.salt) {
      throw new Error('加密配置文件格式损坏');
    }

    const decryptedJson = await decryptData(
      parsed.ciphertext,
      parsed.iv,
      parsed.salt,
      passphrase.trim()
    );

    const decryptedData: NoctaConfigData = normalizeIncomingConfigSchema(JSON.parse(decryptedJson));
    return { payload: parsed, data: decryptedData };
  }

  if (!parsed.data) {
    throw new Error('配置文件中缺少有效配置数据项');
  }

  return { payload: parsed, data: normalizeIncomingConfigSchema(parsed.data) };
}

function applyResolvedSnapshotToStores(
  resolved: NoctaConfigData,
  shouldClearMediaCache: boolean
): ConfigStats {
  const authStore = useAuthStore.getState();
  const danmuStore = useDanmuStore.getState();
  const playerStore = usePlayerStore.getState();

  const prevPlaybackSync = usePlaybackSyncStore.getState();
  const prevSyncViaCloud = prevPlaybackSync.settings.syncViaCloud !== false;
  const prevLocalRecordCount = Object.keys(prevPlaybackSync.records).length;
  const prevLocalWatchHistoryTs = getMapEntryTimestampsSnapshot().watchHistory;
  let shouldNotifyWatchLedgerUpload = false;

  runWithSyncApplySuppression(() => {
    // 1. 恢复 Emby 服务器（已通过 mergeConfigData 或 replace 模式得到权威列表，单次写入避免二次合并复活）
    if (Array.isArray(resolved.servers)) {
      authStore.importServers(resolved.servers, 'replace', resolved.currentServerId);
    }

    // 1.5 恢复 Emby 域名收集器设置与已收集域名列表
    if (resolved.embyHostCollectorSettings) {
      useEmbyHostsStore.getState().setSettings(resolved.embyHostCollectorSettings);
    }
    if (resolved.embyCollectedHosts) {
      const latestServers = useAuthStore.getState().servers;
      useEmbyHostsStore
        .getState()
        .importHostsByServerKey(resolved.embyCollectedHosts, latestServers, 'replace');
    }

    // 1.6 恢复跨服本地观影进度同步设置与观影进度账本
    if (resolved.playbackSyncSettings) {
      usePlaybackSyncStore.getState().replaceSettings(resolved.playbackSyncSettings);
    }
    const nextSyncViaCloud = usePlaybackSyncStore.getState().settings.syncViaCloud !== false;
    if (nextSyncViaCloud) {
      if (!prevSyncViaCloud && prevLocalRecordCount > 0) {
        // 由关闭云同步切换为开启时，必须合并保留本机离线期间积累的观影记录，绝不直接清空覆盖
        usePlaybackSyncStore
          .getState()
          .importRecords(resolved.watchHistoryLedger || {}, 'merge');
        shouldNotifyWatchLedgerUpload = true;
      } else if (
        resolved.watchHistoryLedger !== undefined ||
        resolved.mapEntryUpdatedAt?.watchHistory
      ) {
        usePlaybackSyncStore
          .getState()
          .importRecords(resolved.watchHistoryLedger || {}, 'replace');
      }
    }

    // 2. 恢复代理与流媒体测速设置
    if (resolved.globalProxyConfig) {
      authStore.updateGlobalProxyConfig(resolved.globalProxyConfig);
    }
    if (resolved.streamSpeedTestConfig) {
      authStore.updateStreamSpeedTestConfig(resolved.streamSpeedTestConfig);
    }

    // 3. 恢复弹幕节点（允许空数组传入，由 useDanmuStore 统一安全兜底）
    if (Array.isArray(resolved.danmuServers)) {
      danmuStore.importServers(resolved.danmuServers, resolved.activeDanmuServerId, 'replace');
    }

    // 4. 恢复播放器偏好、绑定与布局
    playerStore.importPlayerConfigs(
      {
        danmakuSettings: resolved.danmakuSettings,
        itemOffsets: resolved.itemOffsets,
        seriesOffsets: resolved.seriesOffsets,
        danmakuBindings: resolved.danmakuBindings,
        seriesDanmakuBindings: resolved.seriesDanmakuBindings,
        videoLayouts: resolved.videoLayouts,
        skipSegments: resolved.skipSegments,
        skipSettings: resolved.skipSettings,
        playerPreferences: resolved.playerPreferences,
        engineType: resolved.engineType,
      },
      'replace'
    );

    // 5. 同步落盘合并后的分节时间戳、字典条目时间戳与删除墓碑
    const nextMapEntryUpdatedAt = { ...(resolved.mapEntryUpdatedAt ?? {}) };
    if (!nextSyncViaCloud) {
      if (prevLocalWatchHistoryTs && Object.keys(prevLocalWatchHistoryTs).length > 0) {
        nextMapEntryUpdatedAt.watchHistory = prevLocalWatchHistoryTs;
      } else {
        delete nextMapEntryUpdatedAt.watchHistory;
      }
    }
    replaceSyncMetaSnapshots({
      sectionUpdatedAt: resolved.sectionUpdatedAt ?? {},
      fieldUpdatedAt: resolved.fieldUpdatedAt ?? {},
      blockedWordUpdatedAt: resolved.blockedWordUpdatedAt ?? {},
      mapEntryUpdatedAt: nextMapEntryUpdatedAt,
      tombstones: resolved.tombstones ?? {},
    });
  });

  if (shouldNotifyWatchLedgerUpload) {
    notifyLocalConfigMutated('watch_history_ledger');
  }

  // 按需清除媒体库缓存以触发当前服务器更新
  if (shouldClearMediaCache) {
    useMediaStore.getState().clearMediaCache();
  }

  return {
    serverCount: resolved.servers?.length || 0,
    danmuServerCount: resolved.danmuServers?.length || 0,
    bindingCount: Object.keys(resolved.danmakuBindings || {}).length,
    skipSegmentCount: Object.keys(resolved.skipSegments || {}).length,
    layoutCount: Object.keys(resolved.videoLayouts || {}).length,
    blockedWordCount: resolved.danmakuSettings?.blockedWords?.length || 0,
  };
}

/**
 * 将配置数据应用恢复到本地 Stores
 */
export function applyConfigToStores(
  data: NoctaConfigData,
  mode: 'merge' | 'replace',
  options?: ApplyConfigOptions
): ConfigStats {
  if (mode === 'merge') {
    const localSnapshot = getLocalConfigSnapshot({ includeSecrets: true });
    const report = mergeConfigDataWithReport(localSnapshot, data, {
      remoteExportedAt: options?.remoteExportedAt,
      lastSyncTime: options?.lastSyncTime,
      source: options?.source ?? 'file_import',
    });
    const shouldClearCache =
      options?.skipMediaCacheClear === true ? false : report.serversOrProxyChanged;
    return applyResolvedSnapshotToStores(report.merged, shouldClearCache);
  }

  const shouldClearCache = options?.skipMediaCacheClear !== true;
  return applyResolvedSnapshotToStores(normalizeIncomingConfigSchema(data), shouldClearCache);
}

export interface BackupFileDownloadResult {
  success: boolean;
  filePath?: string;
  fileName: string;
  directory?: string;
  openedFolder: boolean;
}

/**
 * 触发备份文件保存：
 * - 在桌面端（Tauri 环境）：直接保存至系统下载目录（Downloads），并自动在文件管理器/访达中高亮选中定位；
 * - 在浏览器环境：降级触发标准 Blob 文件下载。
 */
export async function downloadBackupFile(
  payload: NoctaBackupPayload,
  filename?: string
): Promise<BackupFileDownloadResult> {
  const jsonStr = JSON.stringify(payload, null, 2);
  const defaultName = filename || `nocta-backup-${new Date().toISOString().slice(0, 10)}.json`;

  if (isTauriEnvironment()) {
    try {
      const res = await systemCommands.saveBackupFile(jsonStr, defaultName, true);

      return {
        success: true,
        filePath: res.file_path,
        fileName: res.file_name,
        directory: res.directory,
        openedFolder: true,
      };
    } catch (err) {
      console.warn('[downloadBackupFile] Tauri native save failed, falling back to blob:', err);
    }
  }

  // 纯浏览器环境或 Tauri 异常降级 fallback
  const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = defaultName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  return {
    success: true,
    fileName: defaultName,
    openedFolder: false,
  };
}

/**
 * 在系统文件管理器或访达中高亮显示文件
 */
export async function revealBackupInFileManager(filePath: string): Promise<void> {
  if (isTauriEnvironment() && filePath) {
    try {
      await systemCommands.showInFileManager(filePath);
    } catch (err) {
      console.warn('[revealBackupInFileManager] failed:', err);
    }
  }
}

/**
 * 复制 JSON 到系统剪贴板
 */
export async function copyBackupToClipboard(payload: NoctaBackupPayload): Promise<void> {
  const jsonStr = JSON.stringify(payload, null, 2);
  await navigator.clipboard.writeText(jsonStr);
}
