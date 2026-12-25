// src/stores/useLoggingStore.ts
// 诊断日志偏好与运行时状态 Store（本机排障偏好，经 storageAdapter 落盘，不参与跨端云同步）

import { create } from 'zustand';
import { loggingCommands, LoggingStatusDto } from '../bridge/tauriCommands';
import { readStorageJson, writeStorageJson } from '../utils/storageAdapter';
import { LogLevel, normalizeLogLevel } from '../utils/loggerUtils';
import { isOsdOverlayWindow } from '../services/configSyncMeta';
import {
  configureLoggerRuntime,
  flushFrontendLogs,
  installGlobalLogCapture,
} from '../services/loggerService';

const LOGGING_STORAGE_KEY = 'nocta_logging_config_v1';

interface StoredLoggingConfig {
  enabled: boolean;
  level: LogLevel;
}

function readInitialLoggingConfig(): StoredLoggingConfig {
  const saved = readStorageJson<Partial<StoredLoggingConfig> | null>(LOGGING_STORAGE_KEY, null);
  return {
    enabled: Boolean(saved?.enabled),
    level: normalizeLogLevel(saved?.level),
  };
}

function persistLocalLoggingConfig(enabled: boolean, level: LogLevel): void {
  writeStorageJson(LOGGING_STORAGE_KEY, { enabled, level });
}

const initialConfig = readInitialLoggingConfig();
if (!isOsdOverlayWindow()) {
  configureLoggerRuntime(initialConfig.enabled, initialConfig.level);
}

// stateSeq 仅用于丢弃过期后端响应；独立在途计数确保交叉操作时 UI 按钮绝不永久卡死
let stateSeq = 0;
let loadingOps = 0;
let updatingOps = 0;
let clearingOps = 0;

interface LoggingState {
  enabled: boolean;
  level: LogLevel;
  logDir: string;
  activeLogFile: string | null;
  fileCount: number;
  totalBytes: number;
  droppedCount: number;
  initialized: boolean;
  isLoading: boolean;
  isUpdating: boolean;
  isOpeningDir: boolean;
  isClearing: boolean;
  error: string | null;

  init: () => Promise<void>;
  refreshStatus: () => Promise<void>;
  setEnabled: (enabled: boolean) => Promise<void>;
  setLevel: (level: LogLevel) => Promise<void>;
  openLogDir: () => Promise<void>;
  clearLogs: () => Promise<void>;
  clearError: () => void;
}

function applyBackendStatus(
  status: LoggingStatusDto,
  set: (partial: Partial<LoggingState>) => void
): void {
  const normalizedLevel = normalizeLogLevel(status.level);
  if (!isOsdOverlayWindow()) {
    configureLoggerRuntime(status.enabled, normalizedLevel);
    persistLocalLoggingConfig(status.enabled, normalizedLevel);
  }
  set({
    enabled: status.enabled,
    level: normalizedLevel,
    logDir: status.logDir,
    activeLogFile: status.activeLogFile,
    fileCount: status.fileCount,
    totalBytes: status.totalBytes,
    droppedCount: status.droppedCount,
    error: null,
  });
}

export const useLoggingStore = create<LoggingState>((set, get) => ({
  enabled: initialConfig.enabled,
  level: initialConfig.level,
  logDir: '',
  activeLogFile: null,
  fileCount: 0,
  totalBytes: 0,
  droppedCount: 0,
  initialized: false,
  isLoading: false,
  isUpdating: false,
  isOpeningDir: false,
  isClearing: false,
  error: null,

  init: async () => {
    if (isOsdOverlayWindow()) return;
    installGlobalLogCapture();
    if (get().initialized) return;
    const seq = ++stateSeq;
    loadingOps += 1;
    set({ initialized: true, isLoading: true, error: null });
    try {
      const status = await loggingCommands.getStatus();
      if (status && seq === stateSeq) {
        applyBackendStatus(status, set);
      }
    } catch (err: any) {
      if (seq === stateSeq) {
        set({ error: err?.message || String(err) });
      }
    } finally {
      loadingOps = Math.max(0, loadingOps - 1);
      set({ isLoading: loadingOps > 0 });
    }
  },

  refreshStatus: async () => {
    const seq = ++stateSeq;
    loadingOps += 1;
    set({ isLoading: true, error: null });
    try {
      await flushFrontendLogs({ drainAll: true });
      const status = await loggingCommands.getStatus();
      if (status && seq === stateSeq) {
        applyBackendStatus(status, set);
      }
    } catch (err: any) {
      if (seq === stateSeq) {
        set({ error: err?.message || String(err) });
      }
    } finally {
      loadingOps = Math.max(0, loadingOps - 1);
      set({ isLoading: loadingOps > 0 });
    }
  },

  setEnabled: async (nextEnabled: boolean) => {
    const seq = ++stateSeq;
    const prevEnabled = get().enabled;
    const { level } = get();
    updatingOps += 1;
    set({ isUpdating: true, error: null });
    try {
      if (!nextEnabled) {
        await flushFrontendLogs({ drainAll: true });
      }
      configureLoggerRuntime(nextEnabled, level);
      persistLocalLoggingConfig(nextEnabled, level);
      set({ enabled: nextEnabled });

      const status = await loggingCommands.setConfig(nextEnabled, level);
      if (status && seq === stateSeq) {
        applyBackendStatus(status, set);
      }
    } catch (err: any) {
      if (seq === stateSeq) {
        configureLoggerRuntime(prevEnabled, level);
        persistLocalLoggingConfig(prevEnabled, level);
        set({ enabled: prevEnabled, error: err?.message || String(err) });
      }
    } finally {
      updatingOps = Math.max(0, updatingOps - 1);
      set({ isUpdating: updatingOps > 0 });
    }
  },

  setLevel: async (nextLevel: LogLevel) => {
    const seq = ++stateSeq;
    const normalized = normalizeLogLevel(nextLevel);
    const prevLevel = get().level;
    const { enabled } = get();
    updatingOps += 1;
    set({ isUpdating: true, error: null });
    try {
      configureLoggerRuntime(enabled, normalized);
      persistLocalLoggingConfig(enabled, normalized);
      set({ level: normalized });

      const status = await loggingCommands.setConfig(enabled, normalized);
      if (status && seq === stateSeq) {
        applyBackendStatus(status, set);
      }
    } catch (err: any) {
      if (seq === stateSeq) {
        configureLoggerRuntime(enabled, prevLevel);
        persistLocalLoggingConfig(enabled, prevLevel);
        set({ level: prevLevel, error: err?.message || String(err) });
      }
    } finally {
      updatingOps = Math.max(0, updatingOps - 1);
      set({ isUpdating: updatingOps > 0 });
    }
  },

  openLogDir: async () => {
    set({ isOpeningDir: true, error: null });
    try {
      await flushFrontendLogs({ drainAll: true });
      const dir = await loggingCommands.openLogDir();
      if (dir) {
        set({ logDir: dir });
      }
    } catch (err: any) {
      set({ error: err?.message || String(err) });
    } finally {
      set({ isOpeningDir: false });
    }
  },

  clearLogs: async () => {
    const seq = ++stateSeq;
    clearingOps += 1;
    set({ isClearing: true, error: null });
    try {
      await flushFrontendLogs({ drainAll: true });
      const status = await loggingCommands.clearLogs();
      if (status && seq === stateSeq) {
        applyBackendStatus(status, set);
      }
    } catch (err: any) {
      if (seq === stateSeq) {
        set({ error: err?.message || String(err) });
      }
    } finally {
      clearingOps = Math.max(0, clearingOps - 1);
      set({ isClearing: clearingOps > 0 });
    }
  },

  clearError: () => set({ error: null }),
}));
