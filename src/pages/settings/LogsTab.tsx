import React, { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertCircle,
  Check,
  Copy,
  FileText,
  FolderOpen,
  HardDrive,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { isTauriEnvironment } from '../../api/http';
import { useLoggingStore } from '../../stores/useLoggingStore';
import {
  formatLogSize,
  LOG_LEVEL_OPTIONS,
  LogLevel,
} from '../../utils/loggerUtils';

const LEVEL_BADGE_STYLES: Record<LogLevel, string> = {
  error: 'bg-red-500/15 text-red-400 border-red-500/30',
  warn: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  info: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
  debug: 'bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30',
  trace: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
};

export const LogsTab: React.FC = () => {
  const isDesktop = isTauriEnvironment();
  const logging = useLoggingStore(
    useShallow((s) => ({
      enabled: s.enabled,
      level: s.level,
      logDir: s.logDir,
      activeLogFile: s.activeLogFile,
      fileCount: s.fileCount,
      totalBytes: s.totalBytes,
      droppedCount: s.droppedCount,
      isLoading: s.isLoading,
      isUpdating: s.isUpdating,
      isOpeningDir: s.isOpeningDir,
      isClearing: s.isClearing,
      error: s.error,
      init: s.init,
      refreshStatus: s.refreshStatus,
      setEnabled: s.setEnabled,
      setLevel: s.setLevel,
      openLogDir: s.openLogDir,
      clearLogs: s.clearLogs,
      clearError: s.clearError,
    }))
  );

  const [copiedPath, setCopiedPath] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    void logging.init().then(() => {
      if (isDesktop) {
        void logging.refreshStatus();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDesktop]);

  useEffect(() => {
    if (!copiedPath) return;
    const timer = setTimeout(() => setCopiedPath(false), 1800);
    return () => clearTimeout(timer);
  }, [copiedPath]);

  const handleCopyLogDir = async () => {
    if (!logging.logDir) return;
    try {
      await navigator.clipboard.writeText(logging.logDir);
      setCopiedPath(true);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleConfirmClear = async () => {
    try {
      await logging.clearLogs();
    } finally {
      setConfirmClear(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* 顶部标题与一键打开日志目录 */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/10 pb-4">
        <div>
          <h2 className="text-lg font-bold text-[#1D1D1F] dark:text-white flex items-center space-x-2">
            <ScrollText className="w-5 h-5 text-primary" />
            <span>日志与诊断</span>
          </h2>
          <p className="text-xs text-gray-400 mt-1">
            开启本地运行日志并配置日志级别，快速定位播放、网络与弹幕异常
          </p>
        </div>

        <button
          type="button"
          onClick={() => void logging.openLogDir()}
          disabled={!isDesktop || logging.isOpeningDir}
          className="px-4 py-2 rounded-xl bg-primary hover:bg-primary-hover text-white font-semibold text-xs inline-flex items-center space-x-2 transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed self-start sm:self-center shadow-lg shadow-primary/20"
          title={isDesktop ? '在系统文件管理器中打开日志目录' : '仅桌面客户端支持打开本地日志目录'}
        >
          <FolderOpen className="w-3.5 h-3.5" />
          <span>{logging.isOpeningDir ? '正在打开...' : '打开日志目录'}</span>
        </button>
      </div>

      {/* 非桌面端提示 */}
      {!isDesktop && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center space-x-2.5 text-xs text-amber-700 dark:text-amber-200">
          <AlertCircle className="w-4 h-4 text-amber-500 dark:text-amber-400 flex-shrink-0" />
          <span>当前运行在浏览器预览模式，本地日志文件写入与目录打开仅在桌面客户端可用。</span>
        </div>
      )}

      {/* 错误提示 */}
      {logging.error && (
        <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 flex items-start justify-between gap-3 text-xs text-red-200">
          <div className="flex items-start space-x-2.5 min-w-0">
            <AlertCircle className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" />
            <p className="break-words">{logging.error}</p>
          </div>
          <button
            type="button"
            onClick={logging.clearError}
            className="px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-100 text-[11px] font-medium shrink-0 transition cursor-pointer"
          >
            关闭
          </button>
        </div>
      )}

      {/* 日志记录主开关 */}
      <div className="p-4 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[#1D1D1F] dark:text-white">
            <span>启用日志记录</span>
            <span
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                logging.enabled
                  ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                  : 'bg-black/10 dark:bg-white/10 text-gray-400 border-white/10'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  logging.enabled ? 'bg-emerald-400 animate-pulse' : 'bg-gray-400'
                }`}
              />
              <span>{logging.enabled ? '记录中' : '已关闭'}</span>
            </span>
          </div>
          <p className="text-xs text-gray-400 leading-relaxed">
            开启后将把前端运行事件（播放、弹幕、网络、异常堆栈）与 Rust 后端诊断日志写入本地文件；关闭时零磁盘写入，不影响性能。
          </p>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={logging.enabled}
          aria-label="启用日志记录"
          disabled={logging.isUpdating}
          onClick={() => void logging.setEnabled(!logging.enabled)}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer disabled:opacity-50 ${
            logging.enabled ? 'bg-primary' : 'bg-black/15 dark:bg-white/20'
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
              logging.enabled ? 'translate-x-6' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      {/* 日志级别设置 */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white">日志级别</h3>
            <p className="text-[11px] text-gray-400 mt-0.5">
              {logging.enabled
                ? '修改后立即生效，无需重启客户端'
                : '可预先选择级别，开启日志记录后立即按此级别采集'}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {LOG_LEVEL_OPTIONS.map((opt) => {
            const isSelected = logging.level === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={logging.isUpdating}
                onClick={() => void logging.setLevel(opt.value)}
                className={`text-left p-3.5 rounded-xl border transition-all cursor-pointer disabled:opacity-60 flex flex-col justify-between gap-2 ${
                  isSelected
                    ? 'bg-primary/15 border-primary ring-2 ring-primary/20 shadow-lg shadow-primary/10'
                    : 'bg-white/[0.03] border-white/[0.08] hover:bg-white/[0.07] hover:border-white/20'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold border ${
                        LEVEL_BADGE_STYLES[opt.value]
                      }`}
                    >
                      {opt.shortLabel}
                    </span>
                    <span className="text-xs font-semibold text-[#1D1D1F] dark:text-white truncate">
                      {opt.label.split(' ')[0]}
                    </span>
                  </div>
                  {isSelected && (
                    <span className="w-4 h-4 rounded-full bg-primary text-white flex items-center justify-center shrink-0">
                      <Check className="w-2.5 h-2.5 stroke-[3]" />
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-gray-400 leading-relaxed">
                  {opt.description}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* 日志目录与存储统计 */}
      <div className="p-4 rounded-2xl bg-white/[0.03] border border-white/10 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white">
            日志目录与文件管理
          </h3>
          <button
            type="button"
            disabled={!isDesktop || logging.isLoading}
            onClick={() => void logging.refreshStatus()}
            className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-xs text-gray-300 inline-flex items-center space-x-1.5 transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${logging.isLoading ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
        </div>

        {/* 目录路径展示与复制 */}
        <div className="space-y-1.5">
          <div className="text-[11px] text-gray-400">日志保存路径</div>
          <div className="flex items-center gap-2">
            <div className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-black/30 border border-white/10 font-mono text-[11px] text-gray-300 truncate select-all">
              {logging.logDir || (isDesktop ? '正在读取路径...' : '浏览器预览环境不可用')}
            </div>
            <button
              type="button"
              disabled={!logging.logDir}
              onClick={() => void handleCopyLogDir()}
              className="px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-gray-300 inline-flex items-center space-x-1.5 transition cursor-pointer shrink-0 disabled:opacity-40"
              title="复制日志目录路径"
            >
              {copiedPath ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-400">已复制</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>复制</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* 状态指标 */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
          <div className="p-3 rounded-xl bg-white/[0.04] border border-white/[0.06] space-y-1">
            <div className="text-[11px] text-gray-400 flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 text-primary" />
              <span>最新日志文件</span>
            </div>
            <div className="font-mono text-xs text-[#1D1D1F] dark:text-gray-200 truncate">
              {logging.activeLogFile || '暂无日志文件'}
            </div>
          </div>

          <div className="p-3 rounded-xl bg-white/[0.04] border border-white/[0.06] space-y-1">
            <div className="text-[11px] text-gray-400 flex items-center gap-1.5">
              <ScrollText className="w-3.5 h-3.5 text-primary" />
              <span>文件数量</span>
            </div>
            <div className="font-mono text-xs text-[#1D1D1F] dark:text-gray-200">
              {logging.fileCount} 个
            </div>
          </div>

          <div className="p-3 rounded-xl bg-white/[0.04] border border-white/[0.06] space-y-1">
            <div className="text-[11px] text-gray-400 flex items-center gap-1.5">
              <HardDrive className="w-3.5 h-3.5 text-primary" />
              <span>占用空间</span>
            </div>
            <div className="font-mono text-xs text-[#1D1D1F] dark:text-gray-200">
              {formatLogSize(logging.totalBytes)}
              {logging.droppedCount > 0 && (
                <span className="ml-2 text-[10px] text-amber-400">
                  (已丢弃 {logging.droppedCount} 条突发日志)
                </span>
              )}
            </div>
          </div>
        </div>

        {/* 操作按钮区 */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-white/[0.06]">
          <button
            type="button"
            onClick={() => void logging.openLogDir()}
            disabled={!isDesktop || logging.isOpeningDir}
            className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/10 text-xs font-medium text-[#1D1D1F] dark:text-white inline-flex items-center space-x-1.5 transition cursor-pointer disabled:opacity-50"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>在文件管理器中打开</span>
          </button>

          {confirmClear ? (
            <div className="flex items-center space-x-2">
              <span className="text-[11px] text-amber-300">确认删除全部历史日志？</span>
              <button
                type="button"
                disabled={logging.isClearing}
                onClick={() => void handleConfirmClear()}
                className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-semibold transition cursor-pointer disabled:opacity-50"
              >
                {logging.isClearing ? '清空中...' : '确认清空'}
              </button>
              <button
                type="button"
                disabled={logging.isClearing}
                onClick={() => setConfirmClear(false)}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 text-xs transition cursor-pointer"
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!isDesktop || logging.fileCount === 0 || logging.isClearing}
              onClick={() => setConfirmClear(true)}
              className="px-3.5 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/25 text-xs font-medium text-red-400 inline-flex items-center space-x-1.5 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>清空日志</span>
            </button>
          )}
        </div>
      </div>

      {/* 隐私脱敏与自动清理说明 */}
      <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] flex items-start space-x-3 text-xs text-gray-400 leading-relaxed">
        <ShieldCheck className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p className="font-semibold text-[#1D1D1F] dark:text-gray-200">
            隐私保护与自动轮转策略
          </p>
          <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
            <li>写入日志前自动脱敏 URL 账号密码、api_key、Token、Authorization 与密码等敏感字段。</li>
            <li>按天自动生成日志文件（nocta-YYYY-MM-DD.log），单文件满 10 MB 自动轮转，自动保留最近 7 天（最多 14 个文件）。</li>
            <li>日志开关与级别仅保存在本机，不会同步至云端或其他设备；重启客户端后仍保持生效，便于排查启动期问题。</li>
          </ul>
        </div>
      </div>
    </div>
  );
};
