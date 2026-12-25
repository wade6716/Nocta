// src/services/loggerService.ts
// 前端诊断日志采集与批量 IPC 上报服务：
// - 关闭态热路径仅判定单布尔值，零序列化、零内存分配、零 IPC 开销
// - 自动拦截 console.error/warn/info/log/debug 与全局未捕获异常
// - 内置重入守卫与批量节流缓冲，绝不触发日志递归死循环

import { FrontendLogEntryDto, loggingCommands } from '../bridge/tauriCommands';
import { isOsdOverlayWindow } from './configSyncMeta';
import {
  extractTargetAndMessage,
  formatLogArgs,
  LogLevel,
  normalizeLogLevel,
  shouldEmitLog,
} from '../utils/loggerUtils';

const FLUSH_INTERVAL_MS = 250;
const FLUSH_BATCH_THRESHOLD = 40;
const MAX_PENDING_QUEUE = 500;

let runtimeEnabled = false;
let runtimeLevel: LogLevel = 'info';
let captureInstalled = false;
let isCapturing = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingQueue: FrontendLogEntryDto[] = [];
let inflightFlush: Promise<void> | null = null;

type ConsoleMethod = (...args: unknown[]) => void;

const originalConsole: {
  error: ConsoleMethod;
  warn: ConsoleMethod;
  info: ConsoleMethod;
  log: ConsoleMethod;
  debug: ConsoleMethod;
} = {
  error: console.error.bind(console),
  warn: console.warn.bind(console),
  info: console.info.bind(console),
  log: console.log.bind(console),
  debug: console.debug.bind(console),
};

function clearFlushTimer(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushFrontendLogs();
  }, FLUSH_INTERVAL_MS);
}

function enqueueEntry(entry: FrontendLogEntryDto): void {
  if (!runtimeEnabled) return;

  if (pendingQueue.length >= MAX_PENDING_QUEUE) {
    pendingQueue.splice(0, pendingQueue.length - MAX_PENDING_QUEUE + 1);
  }
  pendingQueue.push(entry);

  if (entry.level === 'error' || pendingQueue.length >= FLUSH_BATCH_THRESHOLD) {
    clearFlushTimer();
    void flushFrontendLogs();
  } else {
    scheduleFlush();
  }
}

export async function flushFrontendLogs(options?: { drainAll?: boolean }): Promise<void> {
  clearFlushTimer();
  const drainAll = Boolean(options?.drainAll);

  // Singleflight：非 drainAll 场景若已有在途上报，直接返回由当前在途循环继续排空队列，防止错误风暴堆积微任务
  if (inflightFlush && !drainAll) {
    return;
  }

  while (inflightFlush) {
    await inflightFlush;
  }
  if (pendingQueue.length === 0) return;

  const task = (async () => {
    let rounds = 0;
    while (pendingQueue.length > 0 && rounds < 10) {
      rounds += 1;
      const batch = pendingQueue.splice(0, 150);
      if (batch.length === 0) break;
      await loggingCommands.writeBatch(batch).catch(() => {
        // 日志上报失败必须静默，严禁再调 console 形成递归风暴
      });
    }
  })();

  inflightFlush = task;
  try {
    await task;
  } finally {
    if (inflightFlush === task) {
      inflightFlush = null;
    }
  }

  if (pendingQueue.length > 0 && runtimeEnabled) {
    scheduleFlush();
  }
}

export function configureLoggerRuntime(enabled: boolean, level: LogLevel): void {
  if (isOsdOverlayWindow()) {
    runtimeEnabled = false;
    clearFlushTimer();
    pendingQueue = [];
    return;
  }
  runtimeEnabled = Boolean(enabled);
  runtimeLevel = normalizeLogLevel(level);
  if (!runtimeEnabled) {
    clearFlushTimer();
    pendingQueue = [];
  }
}

export function writeAppLog(level: LogLevel, target: string, ...args: unknown[]): void {
  if (!runtimeEnabled || !shouldEmitLog(level, runtimeLevel)) {
    return;
  }
  try {
    const message = formatLogArgs(args);
    if (!message) return;
    enqueueEntry({
      timestampMs: Date.now(),
      level,
      target,
      message,
    });
  } catch {
    // 日志序列化异常必须静默，严禁影响业务调用方
  }
}

export const appLogger = {
  error: (target: string, ...args: unknown[]) => writeAppLog('error', target, ...args),
  warn: (target: string, ...args: unknown[]) => writeAppLog('warn', target, ...args),
  info: (target: string, ...args: unknown[]) => writeAppLog('info', target, ...args),
  debug: (target: string, ...args: unknown[]) => writeAppLog('debug', target, ...args),
  trace: (target: string, ...args: unknown[]) => writeAppLog('trace', target, ...args),
};

function wrapConsoleMethod(
  methodName: keyof typeof originalConsole,
  level: LogLevel
): void {
  const nativeFn = originalConsole[methodName];
  console[methodName] = (...args: unknown[]) => {
    nativeFn(...args);

    if (!runtimeEnabled || isCapturing || !shouldEmitLog(level, runtimeLevel)) {
      return;
    }
    isCapturing = true;
    try {
      const { target, message } = extractTargetAndMessage(args, 'console');
      if (message) {
        enqueueEntry({
          timestampMs: Date.now(),
          level,
          target,
          message,
        });
      }
    } catch {
      // 防止异常对象/Proxy getter 导致原始 console.* 抛错
    } finally {
      isCapturing = false;
    }
  };
}

/**
 * 安装全局前端日志采集钩子（幂等，仅主窗口调用，macOS OSD 浮层不启用）
 */
export function installGlobalLogCapture(): void {
  if (captureInstalled || typeof window === 'undefined' || isOsdOverlayWindow()) return;
  captureInstalled = true;

  wrapConsoleMethod('error', 'error');
  wrapConsoleMethod('warn', 'warn');
  wrapConsoleMethod('info', 'info');
  wrapConsoleMethod('log', 'info');
  wrapConsoleMethod('debug', 'debug');

  window.addEventListener('error', (event) => {
    if (!runtimeEnabled || !shouldEmitLog('error', runtimeLevel)) return;
    const detail =
      event.error instanceof Error
        ? event.error
        : `${event.message || 'Unhandled error'} (${event.filename || 'unknown'}:${event.lineno || 0}:${event.colno || 0})`;
    writeAppLog('error', 'window.error', detail);
  });

  window.addEventListener('unhandledrejection', (event) => {
    if (!runtimeEnabled || !shouldEmitLog('error', runtimeLevel)) return;
    writeAppLog('error', 'unhandledrejection', event.reason ?? 'Unhandled promise rejection');
  });

  const handleFlushOnExit = () => {
    if (runtimeEnabled && pendingQueue.length > 0) {
      void flushFrontendLogs();
    }
  };
  window.addEventListener('beforeunload', handleFlushOnExit);
  window.addEventListener('pagehide', handleFlushOnExit);
}
