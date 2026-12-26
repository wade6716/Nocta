import { readStorageRaw, writeStorageRaw } from '../utils/storageAdapter';
// src/stores/useSyncStore.ts

import { create } from 'zustand';
import { formatHttpErrorMessage } from '../api/http';
import {
  WebDavConfig,
  WebDavSyncDriver,
  SyncDriverTestResult,
  SyncRemoteFileNotFoundError,
} from '../api/sync/webdav';
import { S3Config, S3SyncDriver } from '../api/sync/s3';
import { SmbConfig, SmbSyncDriver } from '../api/sync/smb';
import {
  getLocalConfigSnapshot,
  exportLocalConfig,
  parseBackupPayload,
  mergeConfigDataWithReport,
  applyConfigToStores,
} from '../services/configBackupService';
import {
  getLocalConfigMutationSeq,
  isOsdOverlayWindow,
  registerLocalConfigMutationListener,
} from '../services/configSyncMeta';

export type SyncProviderType = 'webdav' | 's3' | 'smb';

export interface SyncState {
  enabled: boolean;
  provider: SyncProviderType;
  webdav: WebDavConfig;
  s3: S3Config;
  smb: SmbConfig;
  encryptionPassphrase: string;
  autoSyncOnStartup: boolean;
  autoSyncOnChange: boolean;

  // 状态追踪
  isSyncing: boolean;
  lastSyncTime: number | null;
  lastSyncStatus: 'success' | 'error' | 'idle' | 'syncing';
  lastSyncMessage: string | null;
  lastSyncDiffSummary: string | null;

  // Actions
  updateSyncConfig: (partial: Partial<Omit<SyncState, 'webdav' | 's3' | 'smb'>>) => void;
  updateWebDavConfig: (partial: Partial<WebDavConfig>) => void;
  updateS3Config: (partial: Partial<S3Config>) => void;
  updateSmbConfig: (partial: Partial<SmbConfig>) => void;
  testConnection: () => Promise<SyncDriverTestResult>;
  syncNow: (
    mode?: 'smart_merge' | 'upload_only' | 'download_only'
  ) => Promise<{ success: boolean; message: string }>;
}

const SYNC_CONFIG_KEY = 'nocta_sync_configuration_v1';
const AUTO_SYNC_DEBOUNCE_MS = 4000;
const AUTO_SYNC_FAST_DEBOUNCE_MS = 300;
const AUTO_SYNC_TRAILING_MS = 1200;
const MAX_FUTURE_CLOCK_SKEW_MS = 300_000;

function clampSyncTimestamp(...candidates: Array<number | undefined | null>): number {
  const now = Date.now();
  const maxAllowed = now + MAX_FUTURE_CLOCK_SKEW_MS;
  let best = now;
  for (const ts of candidates) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > best) {
      best = Math.min(ts, maxAllowed);
    }
  }
  return best;
}

function isSmbTargetFileNotFoundError(err: unknown): boolean {
  const msg = formatHttpErrorMessage(err, '').trim();
  return (
    msg === '远程配置文件不存在' ||
    msg === 'ERROR_FILE_NOT_FOUND' ||
    msg.startsWith('ERROR_FILE_NOT_FOUND:')
  );
}

const HIGH_PRIORITY_SYNC_REASONS = new Set([
  'emby_server_upsert',
  'emby_server_update',
  'emby_server_remove',
  'danmu_server_add',
  'danmu_server_update',
  'danmu_server_remove',
  'skip_segment',
  'skip_segment_clear',
  'skip_settings',
]);

let autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
let autoSyncScheduledAt = 0;
let autoSyncTimerHighPriority = false;
let pendingAutoSync = false;
let pendingAutoSyncFast = false;
let pendingFailedRetryUsed = false;

function cancelScheduledAutoSync() {
  if (autoSyncTimer) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
  }
  autoSyncScheduledAt = 0;
  autoSyncTimerHighPriority = false;
  pendingAutoSync = false;
  pendingAutoSyncFast = false;
  pendingFailedRetryUsed = false;
}

const DEFAULT_WEBDAV: WebDavConfig = {
  url: '',
  username: '',
  password: '',
  fileName: 'nocta-sync.json',
};

const DEFAULT_S3: S3Config = {
  endpoint: '',
  region: 'auto',
  bucket: '',
  accessKeyId: '',
  secretAccessKey: '',
  prefix: 'nocta/',
  fileName: 'nocta-sync.json',
  forcePathStyle: true,
};

const DEFAULT_SMB: SmbConfig = {
  host: '',
  share: '',
  path: 'nocta',
  username: '',
  password: '',
  domain: '',
  fileName: 'nocta-sync.json',
};

function loadInitialSyncState() {
  try {
    const raw = readStorageRaw(SYNC_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const autoSyncOnStartup = parsed.autoSyncOnStartup ?? false;
      return {
        enabled: parsed.enabled ?? false,
        provider: parsed.provider ?? 'webdav',
        webdav: { ...DEFAULT_WEBDAV, ...(parsed.webdav || {}) },
        s3: { ...DEFAULT_S3, ...(parsed.s3 || {}) },
        smb: { ...DEFAULT_SMB, ...(parsed.smb || {}) },
        encryptionPassphrase: parsed.encryptionPassphrase ?? '',
        autoSyncOnStartup,
        autoSyncOnChange: parsed.autoSyncOnChange ?? autoSyncOnStartup,
        lastSyncTime: parsed.lastSyncTime ?? null,
        lastSyncStatus: parsed.lastSyncStatus ?? 'idle',
        lastSyncMessage: parsed.lastSyncMessage ?? null,
        lastSyncDiffSummary: parsed.lastSyncDiffSummary ?? null,
      };
    }
  } catch (e) {
    console.error('Failed to load sync store:', e);
  }

  return {
    enabled: false,
    provider: 'webdav' as SyncProviderType,
    webdav: DEFAULT_WEBDAV,
    s3: DEFAULT_S3,
    smb: DEFAULT_SMB,
    encryptionPassphrase: '',
    autoSyncOnStartup: false,
    autoSyncOnChange: true,
    lastSyncTime: null,
    lastSyncStatus: 'idle' as const,
    lastSyncMessage: null,
    lastSyncDiffSummary: null,
  };
}

function persistSyncState(state: Partial<SyncState>) {
  try {
    const payload = {
      enabled: state.enabled,
      provider: state.provider,
      webdav: state.webdav,
      s3: state.s3,
      smb: state.smb,
      encryptionPassphrase: state.encryptionPassphrase,
      autoSyncOnStartup: state.autoSyncOnStartup,
      autoSyncOnChange: state.autoSyncOnChange,
      lastSyncTime: state.lastSyncTime,
      lastSyncStatus: state.lastSyncStatus,
      lastSyncMessage: state.lastSyncMessage,
      lastSyncDiffSummary: state.lastSyncDiffSummary,
    };
    writeStorageRaw(SYNC_CONFIG_KEY, JSON.stringify(payload));
  } catch (e) {
    console.error('Failed to persist sync state:', e);
  }
}

function getSyncDriver(
  state: SyncState,
  onWebDavUrlUpgraded?: (newUrl: string) => void
) {
  switch (state.provider) {
    case 'webdav':
      return new WebDavSyncDriver(state.webdav, { onUrlUpgraded: onWebDavUrlUpgraded });
    case 's3':
      return new S3SyncDriver(state.s3);
    case 'smb':
      return new SmbSyncDriver(state.smb);
  }
}

function scheduleDebouncedAutoSync(
  delayMs: number = AUTO_SYNC_DEBOUNCE_MS,
  options?: { highPriority?: boolean; fromUserMutation?: boolean }
) {
  if (typeof window === 'undefined' || isOsdOverlayWindow()) return;
  const state = useSyncStore.getState();
  if (!state.enabled || !state.autoSyncOnChange) return;

  if (options?.fromUserMutation) {
    pendingFailedRetryUsed = false;
  }

  if (state.isSyncing) {
    pendingAutoSync = true;
    if (options?.highPriority) {
      pendingAutoSyncFast = true;
    }
    return;
  }

  const now = Date.now();
  const targetAt = now + Math.max(0, delayMs);
  const incomingHighPriority = Boolean(options?.highPriority);
  // 若已有更早触发的高优先级定时器，不被后续普通变更向后推迟；普通变更之间仍保持标准尾部防抖
  if (
    autoSyncTimer &&
    autoSyncTimerHighPriority &&
    !incomingHighPriority &&
    autoSyncScheduledAt > 0 &&
    autoSyncScheduledAt <= targetAt
  ) {
    return;
  }

  if (autoSyncTimer) {
    clearTimeout(autoSyncTimer);
  }
  autoSyncScheduledAt = targetAt;
  autoSyncTimerHighPriority = incomingHighPriority;
  autoSyncTimer = setTimeout(() => {
    const wasHighPriority = autoSyncTimerHighPriority;
    autoSyncTimer = null;
    autoSyncScheduledAt = 0;
    autoSyncTimerHighPriority = false;
    const latest = useSyncStore.getState();
    if (!latest.enabled || !latest.autoSyncOnChange) return;
    if (latest.isSyncing) {
      pendingAutoSync = true;
      if (wasHighPriority) {
        pendingAutoSyncFast = true;
      }
      return;
    }
    void latest.syncNow('smart_merge').then((res) => {
      if (!res.success) {
        console.warn('[Nocta Sync] 变更自动同步未完成:', res.message);
      }
    });
  }, Math.max(0, delayMs));
}

function flushPendingAutoSync() {
  if (typeof window === 'undefined' || isOsdOverlayWindow()) return;
  if (!autoSyncTimer && !pendingAutoSync) return;
  const latest = useSyncStore.getState();
  if (!latest.enabled || !latest.autoSyncOnChange || latest.isSyncing) return;

  if (autoSyncTimer) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
    autoSyncScheduledAt = 0;
    autoSyncTimerHighPriority = false;
  }
  pendingAutoSync = false;
  pendingAutoSyncFast = false;
  void latest.syncNow('smart_merge').then((res) => {
    if (!res.success) {
      console.warn('[Nocta Sync] 窗口隐藏/退出前刷新同步未完成:', res.message);
    }
  });
}

export const useSyncStore = create<SyncState>((set, get) => {
  const initial = loadInitialSyncState();

  return {
    ...initial,
    isSyncing: false,

    updateSyncConfig: (partial) => {
      set((state) => {
        const next = { ...state, ...partial };
        if (!next.enabled || !next.autoSyncOnChange) {
          cancelScheduledAutoSync();
        }
        persistSyncState(next);
        return next;
      });
    },

    updateWebDavConfig: (partial) => {
      set((state) => {
        const next = { ...state, webdav: { ...state.webdav, ...partial } };
        persistSyncState(next);
        return next;
      });
    },

    updateS3Config: (partial) => {
      set((state) => {
        const next = { ...state, s3: { ...state.s3, ...partial } };
        persistSyncState(next);
        return next;
      });
    },

    updateSmbConfig: (partial) => {
      set((state) => {
        const next = { ...state, smb: { ...state.smb, ...partial } };
        persistSyncState(next);
        return next;
      });
    },

    testConnection: async () => {
      const state = get();
      const driver = getSyncDriver(state, (upgradedUrl) => {
        get().updateWebDavConfig({ url: upgradedUrl });
      });
      return await driver.testConnection();
    },

    syncNow: async (mode = 'smart_merge') => {
      if (isOsdOverlayWindow()) {
        return { success: false, message: '浮层窗口不执行配置同步' };
      }
      const state = get();
      if (state.isSyncing) {
        return { success: false, message: '同步任务正在进行中，请勿重复操作' };
      }

      if (autoSyncTimer) {
        clearTimeout(autoSyncTimer);
        autoSyncTimer = null;
        autoSyncScheduledAt = 0;
        autoSyncTimerHighPriority = false;
      }

      set({ isSyncing: true, lastSyncStatus: 'syncing' });
      const driver = getSyncDriver(state, (upgradedUrl) => {
        get().updateWebDavConfig({ url: upgradedUrl });
      });
      const passphrase = state.encryptionPassphrase?.trim() || undefined;
      let syncSucceeded = false;
      let lastHandledMutationSeq = -1;

      try {
        if (mode === 'upload_only') {
          // 单向强制推送到远端
          lastHandledMutationSeq = getLocalConfigMutationSeq();
          const payload = await exportLocalConfig({ includeSecrets: true, passphrase });
          await driver.upload(JSON.stringify(payload, null, 2));

          const msg = '本地配置已成功上传并覆盖远端备份';
          const diffSummary = '单向覆盖上传至远端';
          const now = Date.now();
          set({
            isSyncing: false,
            lastSyncTime: now,
            lastSyncStatus: 'success',
            lastSyncMessage: msg,
            lastSyncDiffSummary: diffSummary,
          });
          persistSyncState({
            ...get(),
            lastSyncTime: now,
            lastSyncStatus: 'success',
            lastSyncMessage: msg,
            lastSyncDiffSummary: diffSummary,
          });
          syncSucceeded = true;
          return { success: true, message: msg };
        }

        if (mode === 'download_only') {
          // 单向强制从远端拉取覆盖本机
          const raw = await driver.download();
          const { payload: remotePayload, data: remoteData } = await parseBackupPayload(
            raw,
            passphrase
          );
          const stats = applyConfigToStores(remoteData, 'replace');

          const msg = `已从远端拉取并全量还原配置 (${stats.serverCount} 个服务器, ${stats.danmuServerCount} 个弹幕节点, ${stats.bindingCount} 个弹幕绑定)`;
          const diffSummary = '单向全量还原至本地';
          const now = clampSyncTimestamp(remotePayload.exportedAt);
          set({
            isSyncing: false,
            lastSyncTime: now,
            lastSyncStatus: 'success',
            lastSyncMessage: msg,
            lastSyncDiffSummary: diffSummary,
          });
          persistSyncState({
            ...get(),
            lastSyncTime: now,
            lastSyncStatus: 'success',
            lastSyncMessage: msg,
            lastSyncDiffSummary: diffSummary,
          });
          syncSucceeded = true;
          return { success: true, message: msg };
        }

        // smart_merge (双向智能合并)
        let remoteRaw: string | null = null;
        try {
          remoteRaw = await driver.download();
        } catch (e: unknown) {
          // 仅在目标配置文件明确 404 / NoSuchKey / SMB ERROR_FILE_NOT_FOUND 时视作远端尚未初始化，严禁宽泛子串匹配误覆写
          if (
            e instanceof SyncRemoteFileNotFoundError ||
            (state.provider === 'smb' && isSmbTargetFileNotFoundError(e))
          ) {
            remoteRaw = null;
          } else {
            throw e;
          }
        }

        if (!remoteRaw) {
          // 远端文件尚未生成，初始化推送
          lastHandledMutationSeq = getLocalConfigMutationSeq();
          const payload = await exportLocalConfig({ includeSecrets: true, passphrase });
          await driver.upload(JSON.stringify(payload, null, 2));

          const msg = '远端尚无配置文件，已自动完成首次全量上传';
          const diffSummary = '首次初始化上传';
          const now = Date.now();
          set({
            isSyncing: false,
            lastSyncTime: now,
            lastSyncStatus: 'success',
            lastSyncMessage: msg,
            lastSyncDiffSummary: diffSummary,
          });
          persistSyncState({
            ...get(),
            lastSyncTime: now,
            lastSyncStatus: 'success',
            lastSyncMessage: msg,
            lastSyncDiffSummary: diffSummary,
          });
          syncSucceeded = true;
          return { success: true, message: msg };
        }

        // 远端存在配置文件，执行解析并基于语义时间戳的智能双向合并
        const { payload: initialRemotePayload, data: initialRemoteData } = await parseBackupPayload(
          remoteRaw,
          passphrase
        );

        let currentRemoteData = initialRemoteData;
        let currentRemoteExportedAt = initialRemotePayload.exportedAt;
        let currentLastSyncTime = state.lastSyncTime;
        let anyLocalChanged = false;
        let anyRemoteChanged = false;
        let uploadedExportedAt = 0;
        let latestDiffSummaryText = '无变更';
        let finalStats = {
          serverCount: 0,
          danmuServerCount: 0,
          bindingCount: 0,
          layoutCount: 0,
          blockedWordCount: 0,
        };

        // 最多执行两轮合并：若在异步加密或上传期间发生新的本地修改（如刚修改 Emby 密码），
        // 立刻基于最新快照补跑一轮合并回写，绝不把并发改密码前的旧快照留在远端。
        for (let pass = 0; pass < 2; pass++) {
          let seqAtSnapshot = getLocalConfigMutationSeq();
          let localData = getLocalConfigSnapshot({ includeSecrets: true });
          let report = mergeConfigDataWithReport(localData, currentRemoteData, {
            remoteExportedAt: currentRemoteExportedAt,
            lastSyncTime: currentLastSyncTime,
            source: 'cloud_sync',
          });
          latestDiffSummaryText = report.diffSummary.summaryText;

          // 仅在本地确有变化时以 replace 模式单次落盘，避免二次合并复活已删条目
          const stats = report.localChanged
            ? applyConfigToStores(report.merged, 'replace', {
                skipMediaCacheClear: !report.serversOrProxyChanged,
              })
            : {
                serverCount: report.merged.servers.length,
                danmuServerCount: report.merged.danmuServers.length,
                bindingCount: Object.keys(report.merged.danmakuBindings || {}).length,
                layoutCount: Object.keys(report.merged.videoLayouts || {}).length,
                blockedWordCount: report.merged.danmakuSettings?.blockedWords?.length || 0,
              };
          finalStats = stats;
          if (report.localChanged) anyLocalChanged = true;

          // 仅在合并结果与远端存在差异时回写远端（无论明文还是加密均写入同一份权威合并快照）
          if (report.remoteChanged) {
            let mergedPayload = await exportLocalConfig({
              includeSecrets: true,
              passphrase,
              snapshotOverride: report.merged,
            });

            // 若在异步 PBKDF2 加密期间本地又发生了新改动，上传前先重算合并，避免推送过期密码
            if (getLocalConfigMutationSeq() !== seqAtSnapshot) {
              seqAtSnapshot = getLocalConfigMutationSeq();
              localData = getLocalConfigSnapshot({ includeSecrets: true });
              report = mergeConfigDataWithReport(localData, currentRemoteData, {
                remoteExportedAt: currentRemoteExportedAt,
                lastSyncTime: currentLastSyncTime,
                source: 'cloud_sync',
              });
              latestDiffSummaryText = report.diffSummary.summaryText;
              if (report.localChanged) {
                finalStats = applyConfigToStores(report.merged, 'replace', {
                  skipMediaCacheClear: !report.serversOrProxyChanged,
                });
                anyLocalChanged = true;
              } else {
                finalStats = {
                  serverCount: report.merged.servers.length,
                  danmuServerCount: report.merged.danmuServers.length,
                  bindingCount: Object.keys(report.merged.danmakuBindings || {}).length,
                  layoutCount: Object.keys(report.merged.videoLayouts || {}).length,
                  blockedWordCount: report.merged.danmakuSettings?.blockedWords?.length || 0,
                };
              }
              if (report.remoteChanged) {
                mergedPayload = await exportLocalConfig({
                  includeSecrets: true,
                  passphrase,
                  snapshotOverride: report.merged,
                });
              }
            }

            if (report.remoteChanged) {
              await driver.upload(JSON.stringify(mergedPayload, null, 2));
              uploadedExportedAt = mergedPayload.exportedAt;
              anyRemoteChanged = true;
              currentRemoteData = report.merged;
              currentRemoteExportedAt = uploadedExportedAt;
              currentLastSyncTime = Math.max(currentLastSyncTime || 0, uploadedExportedAt);
            }
          }

          // 若整个合并+上传期间没有新的并发本地改动，直接结束；否则补跑第 2 轮把并发新改动同步上去
          lastHandledMutationSeq = seqAtSnapshot;
          if (getLocalConfigMutationSeq() === seqAtSnapshot) {
            break;
          }
        }

        const summary = `(${finalStats.serverCount} 个服务器, ${finalStats.danmuServerCount} 个弹幕节点, ${finalStats.bindingCount} 个弹幕绑定)`;
        const msg = !anyLocalChanged && !anyRemoteChanged
          ? `双端配置已是最新，无需更新 ${summary}`
          : anyRemoteChanged && !anyLocalChanged
          ? `本地变更已合并并推送至远端 ${summary}`
          : anyLocalChanged && !anyRemoteChanged
          ? `已从远端同步最新配置到本地 ${summary}`
          : `智能同步完成：已双向合并并写回远端 ${summary}`;

        const now = clampSyncTimestamp(initialRemotePayload.exportedAt, uploadedExportedAt);
        set({
          isSyncing: false,
          lastSyncTime: now,
          lastSyncStatus: 'success',
          lastSyncMessage: msg,
          lastSyncDiffSummary: latestDiffSummaryText,
        });
        persistSyncState({
          ...get(),
          lastSyncTime: now,
          lastSyncStatus: 'success',
          lastSyncMessage: msg,
          lastSyncDiffSummary: latestDiffSummaryText,
        });
        syncSucceeded = true;
        return { success: true, message: msg };
      } catch (err: unknown) {
        const errorMsg = formatHttpErrorMessage(err, '同步失败，请检查网络或配置信息');
        set({
          isSyncing: false,
          lastSyncStatus: 'error',
          lastSyncMessage: errorMsg,
        });
        persistSyncState({ ...get(), lastSyncStatus: 'error', lastSyncMessage: errorMsg });
        return { success: false, message: errorMsg };
      } finally {
        if (syncSucceeded) {
          pendingFailedRetryUsed = false;
          if (lastHandledMutationSeq >= 0 && getLocalConfigMutationSeq() === lastHandledMutationSeq) {
            pendingAutoSync = false;
            pendingAutoSyncFast = false;
          }
        }
        if (pendingAutoSync) {
          const shouldFast = pendingAutoSyncFast;
          pendingAutoSync = false;
          pendingAutoSyncFast = false;
          if (syncSucceeded) {
            scheduleDebouncedAutoSync(
              shouldFast ? AUTO_SYNC_FAST_DEBOUNCE_MS : AUTO_SYNC_TRAILING_MS,
              { highPriority: shouldFast }
            );
          } else if (!pendingFailedRetryUsed) {
            // 若前一次并发同步因瞬时网络抖动失败，对期间产生的新变更允许有界补试 1 次，避免静默丢弃改密推送
            pendingFailedRetryUsed = true;
            scheduleDebouncedAutoSync(AUTO_SYNC_TRAILING_MS, { highPriority: shouldFast });
          }
        }
      }
    },
  };
});

// 仅在主窗口订阅本地配置变更，按优先级防抖自动触发智能合并推送（严禁在 macOS OSD 浮层窗口触发）
if (!isOsdOverlayWindow()) {
  registerLocalConfigMutationListener((reason) => {
    const highPriority = HIGH_PRIORITY_SYNC_REASONS.has(reason);
    scheduleDebouncedAutoSync(
      highPriority ? AUTO_SYNC_FAST_DEBOUNCE_MS : AUTO_SYNC_DEBOUNCE_MS,
      { highPriority, fromUserMutation: true }
    );
  });

  // 仅保留 visibilitychange(hidden) 刷新同步；移除 beforeunload/pagehide 异步 PUT 防止窗口销毁截断远端同步文件
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushPendingAutoSync();
      }
    });
  }
}

