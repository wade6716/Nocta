import React from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  Copy,
  Globe,
  RefreshCw,
  Wifi,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_EMBY_USER_AGENT,
  EMBY_USER_AGENT_PRESETS,
  stripImageFormatWebp,
  type EmbyItem,
} from '../../api/embyClient';
import { isTauriEnvironment } from '../../api/http';
import type { ResolvedStreamProxyInfo, StreamProxyOverride } from '../../player/types';
import type { StreamDiagnosticReport } from '../../player/hooks/useStreamDiagnosticsAndRelay';
import type { SavedServer } from '../../stores/useAuthStore';
import { formatNetworkSpeed, formatTime } from './PlayerOsd';

export interface PlayerLoadingOverlayProps {
  item: EmbyItem;
  backdropUrl: string;
  isLoadingVideo: boolean;
  videoError: string | null;
  isSeeking: boolean;
  initialTimeSeconds: number;
  networkSpeed: number;
  stallNotice: string | null;
  stallReport: StreamDiagnosticReport | null;
  canQuickMkvSlice: boolean;
  onQuickMkvSlice: () => void;
  onPlayFromStart: () => void;
  onRetryDirect: (overrideMode?: StreamProxyOverride) => void;
  onRetryWithUrl: (url: string) => void;
  onStartRelay: () => void;
  onCopyDiagnostic: () => void;
  diagnosticCopied: boolean;
  onBack: () => void;
  // Error diagnostics panel
  engineType: 'mpv' | 'html5';
  currentServer: SavedServer | null;
  currentUserAgent: string;
  proxyInfo: ResolvedStreamProxyInfo | null;
  proxySummaryLabel: string;
  usingRelayStream: boolean;
  showErrorDiagnostics: boolean;
  onToggleErrorDiagnostics: () => void;
  diagnosingStream: boolean;
  diagnosticReport: StreamDiagnosticReport | null;
  onRunDiagnostic: (autoRelay: boolean) => void;
  onOpenServerUaModal: () => void;
  onQuickSwitchUa: (nextUa: string) => void;
  onSwitchToMpv: () => void;
  onOpenProxyModal: () => void;
  canRetryDirectStreamCandidate: boolean;
  directStreamCandidate: string | null;
}

/**
 * 播放器首帧加载遮罩 (z-[15]，与 PlayerOsd disableCenterClick 协同避免吞点击)
 * 与播放失败诊断恢复面板 (z-30)。
 */
export const PlayerLoadingOverlay: React.FC<PlayerLoadingOverlayProps> = ({
  item,
  backdropUrl,
  isLoadingVideo,
  videoError,
  isSeeking,
  initialTimeSeconds,
  networkSpeed,
  stallNotice,
  stallReport,
  canQuickMkvSlice,
  onQuickMkvSlice,
  onPlayFromStart,
  onRetryDirect,
  onRetryWithUrl,
  onStartRelay,
  onCopyDiagnostic,
  diagnosticCopied,
  onBack,
  engineType,
  currentServer,
  currentUserAgent,
  proxyInfo,
  proxySummaryLabel,
  usingRelayStream,
  showErrorDiagnostics,
  onToggleErrorDiagnostics,
  diagnosingStream,
  diagnosticReport,
  onRunDiagnostic,
  onOpenServerUaModal,
  onQuickSwitchUa,
  onSwitchToMpv,
  onOpenProxyModal,
  canRetryDirectStreamCandidate,
  directStreamCandidate,
}) => {
  return (
    <>
      {/* Loading Overlay */}
      {isLoadingVideo && !videoError && (
        <div className="absolute inset-0 z-[15] flex flex-col items-center justify-center bg-[#F5F5F7]/[0.94] dark:bg-[#0A0A0C]/[0.94] pointer-events-auto px-4">
          {backdropUrl && (
            <img
              key={backdropUrl}
              src={backdropUrl}
              alt={item.SeriesName || item.Name}
              onError={(e) => {
                const target = e.currentTarget;
                if (!target.dataset.fallbackStep) {
                  const noWebp = stripImageFormatWebp(target.src);
                  if (noWebp) {
                    target.dataset.fallbackStep = '1';
                    target.src = noWebp;
                    return;
                  }
                }
                target.dataset.fallbackStep = 'done';
                target.style.display = 'none';
              }}
              className="absolute inset-0 w-full h-full object-cover filter blur-2xl opacity-15 dark:opacity-25"
            />
          )}
          <div className="relative z-10 flex flex-col items-center space-y-4 max-w-md w-full pt-16 pb-32 max-h-full overflow-y-auto">
            <div className="w-12 h-12 border-[3px] border-[#1D1D1F] dark:border-white border-t-transparent rounded-full animate-spin shrink-0" />
            <div className="text-center space-y-1.5">
              <h2 className="text-base font-bold text-[#1D1D1F] dark:text-white tracking-wide">
                {item.Name}
              </h2>
              <p className="text-xs text-[#6E6E73] dark:text-white/65">
                {isSeeking && initialTimeSeconds > 15
                  ? `正在定位至 ${formatTime(initialTimeSeconds)}...`
                  : '正在加载...'}
              </p>
              {networkSpeed > 0 && (
                <p className="text-[11px] text-[#047857] dark:text-emerald-300/90 font-mono tabular-nums">
                  {formatNetworkSpeed(networkSpeed)}
                </p>
              )}
            </div>

            {stallNotice && (
              <div className="w-full rounded-2xl bg-white/[0.95] dark:bg-[#141416]/[0.94] border border-black/[0.12] dark:border-white/[0.14] p-3.5 space-y-2.5 text-left">
                <div className="text-xs font-medium text-[#B45309] dark:text-amber-300 leading-relaxed">
                  {stallNotice}
                </div>
                <div className="flex flex-wrap gap-2 pt-0.5">
                  {stallReport?.hasMkvCues === false &&
                    stallReport?.midRangeSupported !== false &&
                    initialTimeSeconds > 60 &&
                    canQuickMkvSlice && (
                      <button
                        onClick={onQuickMkvSlice}
                        className="px-3 py-1.5 rounded-lg bg-emerald-500/[0.14] hover:bg-emerald-500/25 border border-emerald-600/25 dark:border-emerald-400/30 text-[#047857] dark:text-emerald-200 text-xs font-semibold transition cursor-pointer"
                      >
                        快速跳转至 {formatTime(initialTimeSeconds)}
                      </button>
                    )}
                  {initialTimeSeconds > 15 ? (
                    <button
                      onClick={onPlayFromStart}
                      className="px-3 py-1.5 rounded-lg bg-[#1D1D1F] hover:bg-black text-white dark:bg-white dark:hover:bg-white/90 dark:text-[#1D1D1F] text-xs font-semibold transition cursor-pointer"
                    >
                      从 00:00 重新播放
                    </button>
                  ) : (
                    <button
                      onClick={() => onRetryDirect()}
                      className="px-3 py-1.5 rounded-lg bg-[#1D1D1F] hover:bg-black text-white dark:bg-white dark:hover:bg-white/90 dark:text-[#1D1D1F] text-xs font-semibold transition cursor-pointer"
                    >
                      重新加载
                    </button>
                  )}
                  <button
                    onClick={onCopyDiagnostic}
                    className="px-3 py-1.5 rounded-lg bg-black/[0.05] hover:bg-black/[0.10] border border-black/[0.08] text-[#48484A] dark:bg-white/5 dark:hover:bg-white/15 dark:border-white/10 dark:text-white/80 text-xs transition cursor-pointer"
                  >
                    {diagnosticCopied ? '已复制诊断日志' : '复制诊断日志'}
                  </button>
                </div>
              </div>
            )}

            <button
              onClick={onBack}
              className="mt-2 px-4 py-2 bg-black/[0.06] hover:bg-black/[0.12] text-[#1D1D1F] dark:bg-white/10 dark:hover:bg-white/20 dark:text-white rounded-xl text-xs flex items-center space-x-1.5 transition cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>返回详情页</span>
            </button>
          </div>
        </div>
      )}

      {/* Error Overlay (增强：显示当前代理路线 + 自动逐跳诊断 + 内置中转救援 + 切换 UA) */}
      {videoError && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-[#F5F5F7]/[0.95] dark:bg-[#0A0A0C]/[0.95] p-4 sm:p-6 pointer-events-auto">
          <div className="max-w-lg w-full max-h-[88vh] overflow-y-auto custom-scrollbar bg-white dark:bg-[#161618] border border-rose-500/25 dark:border-red-500/30 rounded-2xl p-5 sm:p-6 space-y-3.5 text-center">
            <div className="w-11 h-11 mx-auto rounded-full bg-red-500/20 text-red-400 flex items-center justify-center">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-[#1D1D1F] dark:text-white">视频无法播放</h3>
              <p className="text-xs text-[#6E6E73] dark:text-gray-400 mt-1.5 leading-relaxed">
                {videoError}
              </p>
            </div>

            {(proxyInfo || engineType === 'mpv') && (
              <div className="text-left">
                <button
                  type="button"
                  onClick={onToggleErrorDiagnostics}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-black/[0.04] hover:bg-black/[0.08] dark:bg-white/[0.04] dark:hover:bg-white/[0.08] border border-black/[0.08] dark:border-white/10 text-xs font-medium text-[#48484A] dark:text-slate-300 transition cursor-pointer"
                >
                  <span>排查与诊断</span>
                  <ChevronDown
                    className={`w-4 h-4 transition-transform ${
                      showErrorDiagnostics ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {showErrorDiagnostics && (
                  <div className="mt-2 space-y-2.5">
                    <div className="p-2.5 rounded-xl bg-black/30 border border-white/10 text-[11px] text-slate-300 font-mono space-y-1 text-left">
                      {proxyInfo && (
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center space-x-2 min-w-0">
                            <Wifi className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                            <span className="truncate">
                              当前路线:{' '}
                              {proxyInfo.configuredProxy ||
                                proxyInfo.effectiveProxy ||
                                proxySummaryLabel}
                            </span>
                          </div>
                          {usingRelayStream && (
                            <span className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 text-[10px] shrink-0 font-sans">
                              中转通道
                            </span>
                          )}
                        </div>
                      )}
                      {engineType === 'mpv' && (
                        <div className="truncate text-slate-400" title={currentUserAgent}>
                          User-Agent: <span className="text-slate-200">{currentUserAgent}</span>
                        </div>
                      )}
                    </div>

                    {engineType === 'mpv' &&
                      isTauriEnvironment() &&
                      (diagnosingStream || diagnosticReport) && (
                        <div className="p-2.5 rounded-xl bg-black/35 border border-white/10 space-y-2 text-left text-[11px]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-slate-200">
                              {diagnosingStream ? '正在诊断连接...' : '连接诊断结果'}
                            </span>
                            <div className="flex items-center space-x-2 shrink-0">
                              {!diagnosingStream && (
                                <button
                                  type="button"
                                  onClick={() => onRunDiagnostic(false)}
                                  className="text-sky-400 hover:text-sky-300 transition cursor-pointer"
                                >
                                  重新诊断
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={onCopyDiagnostic}
                                className="flex items-center space-x-1 text-slate-300 hover:text-white transition cursor-pointer"
                              >
                                {diagnosticCopied ? (
                                  <>
                                    <Check className="w-3 h-3 text-emerald-400" />
                                    <span className="text-emerald-400">已复制</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3 h-3" />
                                    <span>复制日志</span>
                                  </>
                                )}
                              </button>
                            </div>
                          </div>

                          {diagnosingStream && !diagnosticReport && (
                            <div className="flex items-center space-x-2 text-slate-400">
                              <div className="w-3.5 h-3.5 border-2 border-sky-400 border-t-transparent rounded-full animate-spin shrink-0" />
                              <span>正在检查服务器连通性...</span>
                            </div>
                          )}

                          {diagnosticReport && (
                            <>
                              <p
                                className={`leading-relaxed ${
                                  diagnosticReport.reachable
                                    ? 'text-emerald-300'
                                    : 'text-amber-300'
                                }`}
                              >
                                {diagnosticReport.summary}
                              </p>
                              <div className="space-y-1.5 max-h-36 overflow-y-auto custom-scrollbar font-mono text-[10px]">
                                {diagnosticReport.hops.map((hop) => (
                                  <div
                                    key={hop.hop}
                                    className="p-1.5 rounded-lg bg-white/[0.03] border border-white/[0.06] space-y-0.5"
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span
                                        className={`font-semibold ${
                                          hop.status && hop.status >= 200 && hop.status < 300
                                            ? 'text-emerald-400'
                                            : hop.status && hop.status >= 300 && hop.status < 400
                                            ? 'text-sky-400'
                                            : 'text-red-400'
                                        }`}
                                      >
                                        Hop {hop.hop}:{' '}
                                        {hop.status
                                          ? `HTTP ${hop.status} ${hop.statusText || ''}`
                                          : '请求失败'}
                                      </span>
                                      {(hop.cfMitigated || hop.cfRay || hop.server) && (
                                        <span className="text-slate-500 truncate">
                                          {[
                                            hop.server,
                                            hop.cfMitigated
                                              ? `cf-mitigated=${hop.cfMitigated}`
                                              : null,
                                            hop.cfRay ? `ray=${hop.cfRay}` : null,
                                          ]
                                            .filter(Boolean)
                                            .join(' · ')}
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-slate-400 truncate" title={hop.url}>
                                      {hop.url}
                                    </div>
                                    {hop.location && (
                                      <div
                                        className="text-sky-300/90 truncate"
                                        title={hop.location}
                                      >
                                        → {hop.location}
                                      </div>
                                    )}
                                    {hop.contentType && (
                                      <div className="text-slate-400 truncate">
                                        Content-Type: {hop.contentType}
                                        {hop.contentRange ? ` · ${hop.contentRange}` : ''}
                                      </div>
                                    )}
                                    {hop.error && (
                                      <div className="text-red-300 break-all">{hop.error}</div>
                                    )}
                                    {hop.bodySnippet && (
                                      <div className="text-amber-200/80 break-all line-clamp-2">
                                        {hop.bodySnippet}
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </>
                          )}
                        </div>
                      )}

                    {engineType === 'mpv' && currentServer && (
                      <div className="p-2.5 rounded-xl bg-white/[0.03] border border-white/10 space-y-2 text-left">
                        <div className="flex items-center justify-between text-[11px] text-gray-400">
                          <span>切换请求标识 (User-Agent) 重试</span>
                          <button
                            type="button"
                            onClick={onOpenServerUaModal}
                            className="text-sky-400 hover:text-sky-300 transition cursor-pointer"
                          >
                            自定义
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {EMBY_USER_AGENT_PRESETS.map((preset) => {
                            const isSelected =
                              (currentServer.userAgent || '').trim() === preset.value;
                            return (
                              <button
                                key={preset.id}
                                type="button"
                                onClick={() => onQuickSwitchUa(preset.value)}
                                title={preset.value || DEFAULT_EMBY_USER_AGENT}
                                className={`px-2 py-1 rounded-lg text-[11px] border transition cursor-pointer ${
                                  isSelected
                                    ? 'bg-primary/20 border-primary/50 text-primary font-medium'
                                    : 'bg-white/5 border-white/10 text-gray-300 hover:text-white hover:bg-white/10'
                                }`}
                              >
                                {preset.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="pt-1 flex flex-col gap-2">
              {engineType === 'html5' ? (
                <div className="flex gap-2">
                  <button
                    onClick={onSwitchToMpv}
                    className="flex-1 py-2.5 bg-[#1D1D1F] hover:bg-black text-white dark:bg-white dark:hover:bg-white/90 dark:text-[#1D1D1F] rounded-xl text-xs font-semibold flex items-center justify-center space-x-1.5 transition cursor-pointer"
                  >
                    <Zap className="w-3.5 h-3.5" />
                    <span>切换为原生播放器</span>
                  </button>
                  <button
                    onClick={() => onRetryDirect()}
                    className="py-2.5 px-4 bg-black/[0.06] hover:bg-black/[0.12] text-[#1D1D1F] dark:bg-white/10 dark:hover:bg-white/20 dark:text-white rounded-xl text-xs font-semibold flex items-center justify-center space-x-1.5 transition cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>重试</span>
                  </button>
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() => onRetryDirect()}
                      className="py-2.5 bg-[#1D1D1F] hover:bg-black text-white dark:bg-white dark:hover:bg-white/90 dark:text-[#1D1D1F] rounded-xl text-xs font-semibold flex items-center justify-center space-x-1.5 transition cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>重试</span>
                    </button>
                    <button
                      onClick={() => onRetryDirect('direct')}
                      className="py-2.5 bg-black/[0.06] hover:bg-black/[0.12] text-[#1D1D1F] dark:bg-white/10 dark:hover:bg-white/20 dark:text-white rounded-xl text-xs font-semibold flex items-center justify-center space-x-1.5 transition cursor-pointer"
                    >
                      <Wifi className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400" />
                      <span>直连重试</span>
                    </button>
                  </div>

                  {((diagnosticReport?.reachable && !usingRelayStream) ||
                    canRetryDirectStreamCandidate) && (
                    <div className="flex flex-wrap gap-2">
                      {diagnosticReport?.reachable && !usingRelayStream && (
                        <button
                          type="button"
                          onClick={onStartRelay}
                          className="flex-1 py-2 px-3 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 rounded-xl text-xs font-semibold flex items-center justify-center space-x-1.5 transition cursor-pointer"
                        >
                          <Zap className="w-3.5 h-3.5" />
                          <span>尝试中转播放</span>
                        </button>
                      )}
                      {canRetryDirectStreamCandidate && directStreamCandidate && (
                        <button
                          type="button"
                          onClick={() => onRetryWithUrl(directStreamCandidate)}
                          className="flex-1 py-2 px-3 bg-sky-500/15 hover:bg-sky-500/25 text-sky-700 dark:text-sky-300 border border-sky-500/30 rounded-xl text-xs font-semibold flex items-center justify-center space-x-1.5 transition cursor-pointer"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>切换备用线路</span>
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}

              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={onOpenProxyModal}
                  className="py-2 bg-black/[0.04] hover:bg-black/[0.08] text-[#1D1D1F] dark:bg-white/5 dark:hover:bg-white/15 dark:text-sky-300 rounded-xl text-xs font-medium flex items-center justify-center space-x-1.5 transition cursor-pointer border border-black/[0.08] dark:border-white/10"
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>网络与代理</span>
                </button>
                <button
                  onClick={onBack}
                  className="py-2 bg-black/[0.04] hover:bg-black/[0.08] text-[#48484A] hover:text-[#1D1D1F] dark:bg-white/5 dark:hover:bg-white/15 dark:text-gray-300 dark:hover:text-white rounded-xl text-xs font-medium flex items-center justify-center space-x-1.5 transition cursor-pointer border border-black/[0.08] dark:border-white/10"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>返回</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
