import React, { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowLeft,
  Server,
  MessagesSquare,
  Sliders,
  PlaySquare,
  Globe,
  Info,
  Plus,
  Trash2,
  Edit2,
  Check,
  CheckCircle2,
  AlertCircle,
  Eye,
  EyeOff,
  Activity,
  Zap,
  RefreshCw,
  ExternalLink,
  Shield,
  Palette,
  Volume2,
  Cpu,
  FolderSync,
  Download,
  Upload,
  Copy,
  Lock,
  Unlock,
  FileText,
  CheckCheck,
  HardDrive,
  Cloud,
  Network,
  ShieldCheck,
  ArrowUpDown,
  FolderOpen,
  X,
  SkipForward,
  Clock,
  RotateCcw,
  Sparkles,
  Headphones,
  Sun,
  Moon,
  Monitor,
} from 'lucide-react';
import { useAuthStore, SavedServer, getServerLibraryProxyConfig } from '../../stores/useAuthStore';
import { useDanmuStore, DanmuServerEntry } from '../../stores/useDanmuStore';
import { usePlayerStore, DanmakuColorMode } from '../../stores/usePlayerStore';
import { useEmbyHostsStore } from '../../stores/useEmbyHostsStore';
import { useThemeStore, ThemeMode } from '../../stores/useThemeStore';
import { EmbyHostsModal } from '../../components/settings/EmbyHostsModal';
import { BackupLinesEditor } from '../../components/settings/BackupLinesEditor';
import {
  ActiveServersSpeedBanner,
  BatchServersSpeedTestButton,
  ServerRowSpeedBadge,
  ServerRowSpeedButton,
  StreamSpeedTestSettingsBar,
} from '../../components/settings/StreamSpeedTestControls';
import { CrossServerSyncPanel } from '../../components/settings/CrossServerSyncPanel';
import { InfoHint } from '../../components/common/InfoHint';
import {
  RouteProxyMode,
  ServerBackupLine,
  getActiveServerLine,
  getServerAllLines,
  getServerPrimaryUrl,
  hasBackupLines,
  normalizeRouteProxyMode,
  resolveLineProxyPolicy,
  sanitizeBackupLines,
} from '../../utils/serverLines';
import {
  BUFFER_DURATION_PRESETS_SEC,
  MEMORY_CAP_PRESETS_MB,
  PRELOAD_TRIGGER_MODE_OPTIONS,
  TRIGGER_BUFFER_PRESETS_SEC,
  TRIGGER_PROGRESS_PRESETS_PCT,
  TRIGGER_REMAINING_PRESETS_SEC,
  formatMemoryCapLabel,
  formatMinutesLabel,
  formatShortMinutesLabel,
} from '../../player/preloadUtils';
import { useMediaStore } from '../../stores/useMediaStore';
import { useSyncStore, SyncProviderType } from '../../stores/useSyncStore';
import {
  formatUpdateBytes,
  formatUpdateSpeed,
  hasUnignoredUpdate,
  useUpdaterStore,
} from '../../stores/useUpdaterStore';
import { getEmbyServerSemanticKey } from '../../services/configMerge';
import {
  exportLocalConfig,
  parseBackupPayload,
  applyConfigToStores,
  downloadBackupFile,
  revealBackupInFileManager,
  copyBackupToClipboard,
  NoctaBackupPayload,
  BackupFileDownloadResult,
  ConfigStats,
} from '../../services/configBackupService';
import {
  testServerConnection,
  authenticateByName,
  normalizeServerUrl,
  DEFAULT_EMBY_USER_AGENT,
  EMBY_USER_AGENT_PRESETS,
  isCustomClientUserAgent,
  resolveEmbyClientName,
} from '../../api/embyClient';
import { CustomUaRiskModal } from '../../components/common/CustomUaRiskModal';
import { ProxyConfig, ProxyType, formatHttpErrorMessage } from '../../api/http';
import { ReleaseNotesContent } from '../../components/common/UpdateBannerModal';

export const AboutTab: React.FC = () => {
  const updater = useUpdaterStore(
    useShallow((s) => ({
      autoCheckOnStartup: s.autoCheckOnStartup,
      channel: s.channel,
      checkForUpdates: s.checkForUpdates,
      clearIgnoredVersion: s.clearIgnoredVersion,
      error: s.error,
      ignoredVersion: s.ignoredVersion,
      installUpdate: s.installUpdate,
      lastCheckedAt: s.lastCheckedAt,
      mirrorPrefix: s.mirrorPrefix,
      platformTarget: s.platformTarget,
      progress: s.progress,
      relaunchToApply: s.relaunchToApply,
      runtimeVersion: s.runtimeVersion,
      setDetailsModalOpen: s.setDetailsModalOpen,
      status: s.status,
      updateInfo: s.updateInfo,
      updatePreferences: s.updatePreferences,
    }))
  );

  return (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/10 pb-6">
                <div className="flex items-center space-x-4">
                  <img
                    src="/app-icon.svg"
                    alt="Nocta"
                    className="w-16 h-16 rounded-2xl p-1 bg-white/5 border border-white/10"
                  />
                  <div>
                    <h2 className="text-xl font-bold text-[#1D1D1F] dark:text-white flex flex-wrap items-center gap-2">
                      <span>Nocta · 诺塔</span>
                      <span className="text-xs px-2 py-0.5 rounded-full bg-black/[0.06] dark:bg-white/10 text-[#48484A] dark:text-gray-200 font-mono font-normal">
                        v{updater.runtimeVersion}
                      </span>
                      {updater.platformTarget && (
                        <InfoHint
                          align="left"
                          placement="bottom"
                          content={`当前系统架构：${updater.platformTarget}`}
                        />
                      )}
                    </h2>
                    <p className="text-xs text-gray-400 mt-1">
                      私人影院客户端 · 支持 Emby / Jellyfin 媒体库与弹幕播放
                    </p>
                    <p className="text-[11px] text-gray-500 mt-1 flex items-center space-x-1.5">
                      <Clock className="w-3 h-3" />
                      <span>
                        上次检查：
                        {updater.lastCheckedAt
                          ? new Date(updater.lastCheckedAt).toLocaleString()
                          : '尚未检查'}
                      </span>
                    </p>
                  </div>
                </div>

                <button
                  onClick={() => updater.checkForUpdates({ silent: false })}
                  disabled={
                    updater.status === 'checking' ||
                    updater.status === 'downloading' ||
                    updater.status === 'installing'
                  }
                  className="px-4 py-2 rounded-xl bg-primary hover:bg-primary-hover text-slate-950 font-semibold text-xs inline-flex items-center space-x-2 transition cursor-pointer disabled:opacity-50 self-start sm:self-center shadow-lg shadow-sky-500/20"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${updater.status === 'checking' ? 'animate-spin' : ''}`}
                  />
                  <span>
                    {updater.status === 'checking' ? '正在检查更新...' : '检查更新'}
                  </span>
                </button>
              </div>

              {/* 更新状态展示卡 */}
              {updater.status === 'up_to_date' && (
                <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center space-x-2.5 text-xs text-emerald-200">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                  <span>当前 v{updater.runtimeVersion} 已是所选通道的最新版本。</span>
                </div>
              )}

              {updater.status === 'error' && updater.error && (
                <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 flex items-start justify-between gap-3 text-xs text-red-200">
                  <div className="flex items-start space-x-2.5 min-w-0">
                    <AlertCircle className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" />
                    <div className="space-y-1 min-w-0">
                      <p className="font-medium break-words">{updater.error}</p>
                      <p className="text-[11px] text-red-300/80">
                        请检查网络或代理设置，也可在下方填写下载加速镜像地址。
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={() => updater.checkForUpdates({ silent: false })}
                    className="px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-100 text-[11px] font-medium shrink-0 transition cursor-pointer"
                  >
                    重试
                  </button>
                </div>
              )}

              {updater.updateInfo &&
                (updater.status === 'available' ||
                  updater.status === 'downloading' ||
                  updater.status === 'installing' ||
                  updater.status === 'ready_to_restart') && (
                  <div className="p-4 rounded-2xl bg-sky-500/[0.08] border border-sky-400/30 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center space-x-2">
                        <Sparkles className="w-4 h-4 text-sky-400" />
                        <span className="text-sm font-bold text-[#1D1D1F] dark:text-white">
                          发现新版本 v{updater.updateInfo.version}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                            updater.updateInfo.channel === 'prerelease'
                              ? 'bg-amber-500/15 border-amber-400/30 text-amber-300'
                              : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
                          }`}
                        >
                          {updater.updateInfo.channel === 'prerelease' ? '预发布' : '正式版'}
                        </span>
                      </div>

                      <div className="flex items-center space-x-2">
                        <button
                          onClick={() => updater.setDetailsModalOpen(true)}
                          className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-slate-200 text-xs transition cursor-pointer"
                        >
                          完整详情
                        </button>
                        {updater.status === 'ready_to_restart' ? (
                          <button
                            onClick={() => updater.relaunchToApply()}
                            className="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs inline-flex items-center space-x-1.5 transition cursor-pointer"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>立即重启更新</span>
                          </button>
                        ) : (
                          <button
                            onClick={() => updater.installUpdate()}
                            disabled={
                              updater.status === 'downloading' || updater.status === 'installing'
                            }
                            className="px-3.5 py-1.5 rounded-lg bg-[#38BDF8] hover:bg-[#0ea5e9] text-slate-950 font-bold text-xs inline-flex items-center space-x-1.5 transition cursor-pointer disabled:opacity-60"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>
                              {updater.status === 'installing'
                                ? '正在安装...'
                                : updater.status === 'downloading'
                                ? '正在下载...'
                                : '下载并安装'}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>

                    {updater.updateInfo.body && (
                      <div className="max-h-40 overflow-y-auto custom-scrollbar rounded-xl bg-black/30 border border-white/[0.07] p-3 text-xs text-slate-300 leading-relaxed">
                        <ReleaseNotesContent body={updater.updateInfo.body} />
                      </div>
                    )}

                    {(updater.status === 'downloading' || updater.status === 'installing') && (
                      <div className="space-y-1.5 pt-1">
                        <div className="w-full h-2 rounded-full bg-black/40 overflow-hidden">
                          <div
                            className="h-full bg-gradient-to-r from-sky-400 to-cyan-300 transition-all duration-150"
                            style={{
                              width: `${
                                typeof updater.progress?.percent === 'number'
                                  ? Math.max(0, Math.min(100, Math.round(updater.progress.percent)))
                                  : 12
                              }%`,
                            }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono tabular-nums">
                          <span>
                            {formatUpdateBytes(updater.progress?.downloadedBytes)}
                            {updater.progress?.totalBytes
                              ? ` / ${formatUpdateBytes(updater.progress.totalBytes)}`
                              : ''}
                          </span>
                          <span>
                            {[
                              typeof updater.progress?.percent === 'number'
                                ? `${Math.round(updater.progress.percent)}%`
                                : null,
                              formatUpdateSpeed(updater.progress?.speedBps),
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}

              {/* 自动更新偏好设置 */}
              <div className="p-4 rounded-xl bg-white/[0.03] border border-white/10 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white">启动时自动检查更新</h3>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      在后台静默检查新版本，观影期间不打扰。
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer flex-shrink-0">
                    <input
                      type="checkbox"
                      checked={updater.autoCheckOnStartup}
                      onChange={(e) =>
                        updater.updatePreferences({ autoCheckOnStartup: e.target.checked })
                      }
                      className="sr-only peer"
                    />
                    <div className="w-10 h-5 bg-black/15 dark:bg-white/15 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:shadow-sm after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-primary" />
                  </label>
                </div>

                <div className="border-t border-white/[0.06] pt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white">更新通道</h3>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      正式版更稳定，预发布版可抢先体验新功能。
                    </p>
                  </div>
                  <div className="inline-flex rounded-xl bg-black/40 p-1 border border-white/10 self-start">
                    {(
                      [
                        { id: 'stable', label: '正式版' },
                        { id: 'prerelease', label: '预发布版' },
                      ] as const
                    ).map((opt) => {
                      const active = updater.channel === opt.id;
                      return (
                        <button
                          key={opt.id}
                          onClick={() => updater.updatePreferences({ channel: opt.id })}
                          className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                            active
                              ? 'bg-primary text-slate-950 font-semibold shadow'
                              : 'text-gray-400 hover:text-white'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="border-t border-white/[0.06] pt-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white flex items-center gap-1.5">
                      <span>更新下载加速镜像（可选）</span>
                      <InfoHint
                        align="left"
                        content="安装包均经过安全校验，镜像仅用于加速下载。"
                      />
                    </h3>
                    {updater.ignoredVersion && (
                      <div className="flex items-center space-x-2 text-[11px] text-amber-300">
                        <span>已忽略 v{updater.ignoredVersion}</span>
                        <button
                          onClick={() => updater.clearIgnoredVersion()}
                          className="text-sky-400 hover:underline cursor-pointer"
                        >
                          恢复提醒
                        </button>
                      </div>
                    )}
                  </div>
                  <input
                    type="text"
                    value={updater.mirrorPrefix}
                    onChange={(e) => updater.updatePreferences({ mirrorPrefix: e.target.value })}
                    onBlur={(e) =>
                      updater.updatePreferences({ mirrorPrefix: e.target.value.trim() })
                    }
                    placeholder="例如 https://gh-proxy.example.com/ （留空则直接连接或走全局代理）"
                    className="w-full px-3 py-2 rounded-xl bg-black/40 border border-white/10 focus:border-sky-400/60 focus:outline-none text-xs text-gray-200 placeholder:text-gray-500 font-mono"
                  />
                </div>
              </div>

              {/* 快捷键速查表 */}
              <div className="space-y-3">
                <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white">快捷键指南</h3>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-2.5 text-xs">
                  {[
                    { key: '空格 (Space)', desc: '播放 / 暂停' },
                    { key: 'D', desc: '弹幕显示 / 隐藏' },
                    { key: 'F', desc: '全屏模式切换' },
                    { key: 'Ctrl + K', desc: '全局聚合搜索' },
                    { key: '← / →', desc: '快退 / 快进 5 秒' },
                    { key: '↑ / ↓', desc: '音量增加 / 减小' },
                  ].map((s) => (
                    <div
                      key={s.key}
                      className="p-2.5 rounded-xl bg-white/5 border border-white/5 flex items-center justify-between"
                    >
                      <span className="font-mono text-gray-300">{s.key}</span>
                      <span className="text-gray-500">{s.desc}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* 开源仓库 */}
              <div className="p-4 rounded-xl bg-white/5 border border-white/10 text-xs text-gray-400 leading-relaxed">
                <p>
                  <strong>开源仓库</strong>：
                  <a
                    href="https://github.com/wade6716/Nocta"
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary hover:underline ml-1 inline-flex items-center space-x-1"
                  >
                    <span>github.com/wade6716/Nocta</span>
                    <ExternalLink className="w-3 h-3 inline" />
                  </a>
                </p>
              </div>
            </div>
  );
};

