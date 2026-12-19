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

export const PlaybackTab: React.FC = () => {
  const {
    engineType,
    setEngineType,
    skipSettings,
    updateSkipSettings,
    playerPreferences,
    updatePlayerPreferences,
  } = usePlayerStore(
    useShallow((s) => ({
      engineType: s.engineType,
      setEngineType: s.setEngineType,
      skipSettings: s.skipSettings,
      updateSkipSettings: s.updateSkipSettings,
      playerPreferences: s.playerPreferences,
      updatePlayerPreferences: s.updatePlayerPreferences,
    }))
  );

  return (
            <div className="space-y-6">
              <div className="border-b border-white/10 pb-4">
                <h2 className="text-base font-bold text-white">播放设置</h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  配置播放引擎、缓冲、预加载与跳过偏好
                </p>
              </div>

              {/* 播放引擎切换 */}
              <div className="space-y-3">
                <label className="text-xs font-semibold text-white block">播放引擎</label>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div
                    onClick={() => setEngineType('mpv')}
                    className={`p-4 rounded-xl border transition cursor-pointer ${
                      engineType === 'mpv'
                        ? 'bg-primary/15 border-primary text-white shadow-lg shadow-primary/15'
                        : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center space-x-2">
                        <Zap className="w-4 h-4 text-primary" />
                        <span className="text-sm font-bold">MPV 原生播放器（推荐）</span>
                      </div>
                      {engineType === 'mpv' && <CheckCircle2 className="w-4 h-4 text-primary" />}
                    </div>
                    <p className="text-xs text-gray-400 mt-2 leading-relaxed">
                      支持 4K HDR、多声道与绝大多数视频格式，硬件解码更流畅。
                    </p>
                  </div>

                  <div
                    onClick={() => setEngineType('html5')}
                    className={`p-4 rounded-xl border transition cursor-pointer ${
                      engineType === 'html5'
                        ? 'bg-primary/15 border-primary text-white shadow-lg shadow-primary/15'
                        : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center space-x-2">
                        <Cpu className="w-4 h-4 text-gray-400" />
                        <span className="text-sm font-bold">内置兼容播放器</span>
                      </div>
                      {engineType === 'html5' && <CheckCircle2 className="w-4 h-4 text-primary" />}
                    </div>
                    <p className="text-xs text-gray-400 mt-2 leading-relaxed">
                      适合常见 MP4 / H.264 视频；遇不支持格式可随时切回 MPV。
                    </p>
                  </div>
                </div>
              </div>

              {/* 缓冲与下一集预加载 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-sky-500/15 border border-sky-400/25 text-sky-400 flex items-center justify-center">
                      <Clock className="w-4 h-4" />
                    </div>
                    <div>
                      <h3 className="text-xs font-semibold text-white flex items-center gap-1.5">
                        <span>缓冲与下一集预加载</span>
                        <InfoHint
                          align="left"
                          placement="bottom"
                          content="缓存仅保存在临时内存中，不会写入硬盘；切换剧集时会自动停止并释放旧缓存。"
                        />
                      </h3>
                      <p className="text-[11px] text-gray-400 mt-0.5 leading-relaxed">
                        提前缓存视频以减少卡顿
                      </p>
                    </div>
                  </div>
                </div>

                {/* 提前缓冲时长 */}
                <div className="p-3.5 rounded-xl bg-black/25 border border-white/5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="text-xs font-medium text-gray-200 block">提前缓冲时长</span>
                      <span className="text-[11px] text-gray-500">
                        预先缓冲后续画面以减少卡顿（仅 MPV 生效）
                      </span>
                    </div>
                    <span className="text-xs font-mono font-bold text-primary">
                      {formatMinutesLabel(playerPreferences.bufferDurationSeconds)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min="60"
                    max="1800"
                    step="60"
                    value={playerPreferences.bufferDurationSeconds}
                    onChange={(e) =>
                      updatePlayerPreferences({ bufferDurationSeconds: Number(e.target.value) })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                  <div className="flex flex-wrap gap-1.5">
                    {BUFFER_DURATION_PRESETS_SEC.map((sec) => {
                      const active = playerPreferences.bufferDurationSeconds === sec;
                      return (
                        <button
                          key={sec}
                          type="button"
                          onClick={() => updatePlayerPreferences({ bufferDurationSeconds: sec })}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                            active
                              ? 'bg-primary text-white shadow-sm'
                              : 'bg-white/5 hover:bg-white/10 text-gray-300'
                          }`}
                        >
                          {formatMinutesLabel(sec)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 最大缓存占用 */}
                <div className="p-3.5 rounded-xl bg-black/25 border border-white/5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-gray-200 flex items-center gap-1.5">
                      <span>最大缓存占用</span>
                      <InfoHint
                        align="left"
                        content="限制单集缓冲可占用的内存上限，防止高码率影片占用过多内存。"
                      />
                    </span>
                    <span className="text-xs font-mono font-bold text-sky-300">
                      {formatMemoryCapLabel(playerPreferences.cacheMemoryCapMB)}
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-2">
                    {MEMORY_CAP_PRESETS_MB.map((cap) => {
                      const active = playerPreferences.cacheMemoryCapMB === cap.mb;
                      return (
                        <button
                          key={cap.mb}
                          type="button"
                          onClick={() => updatePlayerPreferences({ cacheMemoryCapMB: cap.mb })}
                          className={`py-1.5 rounded-lg text-xs font-mono font-semibold border transition cursor-pointer ${
                            active
                              ? 'bg-primary/20 border-primary text-white shadow-sm'
                              : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                          }`}
                        >
                          {cap.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 预加载下一集 */}
                <div className="p-3.5 rounded-xl bg-black/25 border border-white/5 space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <p className="text-xs font-medium text-gray-200">
                        预加载下一集
                      </p>
                      <p className="text-[11px] text-gray-500 mt-0.5 leading-relaxed">
                        提前缓存下一集开头实现秒切（自动跳过已标记片头）
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={playerPreferences.preloadNextEnabled}
                      onClick={() =>
                        updatePlayerPreferences({
                          preloadNextEnabled: !playerPreferences.preloadNextEnabled,
                        })
                      }
                      className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                        playerPreferences.preloadNextEnabled ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                      }`}
                      title="预加载下一集"
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                          playerPreferences.preloadNextEnabled ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>

                  {playerPreferences.preloadNextEnabled && (
                    <div className="space-y-4 pt-3 border-t border-white/10">
                      {/* 预加载时长 */}
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-medium text-gray-300">下一集预加载时长</span>
                          <span className="text-xs font-mono font-bold text-primary">
                            {formatMinutesLabel(playerPreferences.preloadNextDurationSeconds)}
                          </span>
                        </div>
                        <input
                          type="range"
                          min="60"
                          max="1800"
                          step="60"
                          value={playerPreferences.preloadNextDurationSeconds}
                          onChange={(e) =>
                            updatePlayerPreferences({
                              preloadNextDurationSeconds: Number(e.target.value),
                            })
                          }
                          className="w-full accent-primary cursor-pointer"
                        />
                        <div className="flex flex-wrap gap-1.5">
                          {BUFFER_DURATION_PRESETS_SEC.map((sec) => {
                            const active = playerPreferences.preloadNextDurationSeconds === sec;
                            return (
                              <button
                                key={sec}
                                type="button"
                                onClick={() =>
                                  updatePlayerPreferences({ preloadNextDurationSeconds: sec })
                                }
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                                  active
                                    ? 'bg-primary text-white shadow-sm'
                                    : 'bg-white/5 hover:bg-white/10 text-gray-300'
                                }`}
                              >
                                {formatMinutesLabel(sec)}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* 预加载触发时机模式 */}
                      <div className="space-y-2.5 pt-3 border-t border-white/10">
                        <label className="text-xs font-semibold text-white block">
                          预加载触发时机
                        </label>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          {PRELOAD_TRIGGER_MODE_OPTIONS.map((opt) => {
                            const active = playerPreferences.preloadTriggerMode === opt.id;
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() =>
                                  updatePlayerPreferences({ preloadTriggerMode: opt.id })
                                }
                                className={`p-3 rounded-lg border text-left transition cursor-pointer ${
                                  active
                                    ? 'bg-primary/15 border-primary/50 text-white'
                                    : 'bg-white/[0.03] border-white/10 text-gray-300 hover:border-white/20'
                                }`}
                              >
                                <span className="text-xs font-semibold block">{opt.label}</span>
                                <span className="text-[10px] text-gray-400 mt-0.5 block leading-relaxed">
                                  {opt.desc}
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        {/* 对应触发阈值调节 */}
                        <div className="grid grid-cols-1 gap-3 pt-1">
                          {(playerPreferences.preloadTriggerMode === 'smart' ||
                            playerPreferences.preloadTriggerMode === 'buffer_ready') && (
                            <div className="p-3 rounded-lg bg-white/[0.03] border border-white/5 space-y-2">
                              <div className="flex items-center justify-between text-[11px]">
                                <span className="text-gray-300 font-medium">
                                  当前集缓冲达到
                                </span>
                                <span className="font-mono text-sky-300 font-semibold">
                                  {playerPreferences.preloadTriggerBufferSeconds} 秒
                                </span>
                              </div>
                              <input
                                type="range"
                                min="10"
                                max="300"
                                step="5"
                                value={playerPreferences.preloadTriggerBufferSeconds}
                                onChange={(e) =>
                                  updatePlayerPreferences({
                                    preloadTriggerBufferSeconds: Number(e.target.value),
                                  })
                                }
                                className="w-full accent-primary cursor-pointer"
                              />
                              <div className="flex flex-wrap gap-1.5">
                                {TRIGGER_BUFFER_PRESETS_SEC.map((sec) => (
                                  <button
                                    key={sec}
                                    type="button"
                                    onClick={() =>
                                      updatePlayerPreferences({ preloadTriggerBufferSeconds: sec })
                                    }
                                    className={`px-2 py-0.5 rounded text-[11px] font-mono transition cursor-pointer ${
                                      playerPreferences.preloadTriggerBufferSeconds === sec
                                        ? 'bg-primary text-white'
                                        : 'bg-white/5 hover:bg-white/10 text-gray-300'
                                    }`}
                                  >
                                    {sec}秒
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}

                          {(playerPreferences.preloadTriggerMode === 'smart' ||
                            playerPreferences.preloadTriggerMode === 'remaining_time') && (
                            <div className="p-3 rounded-lg bg-white/[0.03] border border-white/5 space-y-2">
                              <div className="flex items-center justify-between text-[11px]">
                                <span className="text-gray-300 font-medium">
                                  距本集结束剩余
                                </span>
                                <span className="font-mono text-sky-300 font-semibold">
                                  剩余 &le;{' '}
                                  {playerPreferences.preloadTriggerRemainingSeconds >= 60
                                    ? formatMinutesLabel(
                                        playerPreferences.preloadTriggerRemainingSeconds
                                      )
                                    : `${playerPreferences.preloadTriggerRemainingSeconds} 秒`}
                                </span>
                              </div>
                              <input
                                type="range"
                                min="30"
                                max="900"
                                step="30"
                                value={playerPreferences.preloadTriggerRemainingSeconds}
                                onChange={(e) =>
                                  updatePlayerPreferences({
                                    preloadTriggerRemainingSeconds: Number(e.target.value),
                                  })
                                }
                                className="w-full accent-primary cursor-pointer"
                              />
                              <div className="flex flex-wrap gap-1.5">
                                {TRIGGER_REMAINING_PRESETS_SEC.map((sec) => (
                                  <button
                                    key={sec}
                                    type="button"
                                    onClick={() =>
                                      updatePlayerPreferences({
                                        preloadTriggerRemainingSeconds: sec,
                                      })
                                    }
                                    className={`px-2 py-0.5 rounded text-[11px] font-mono transition cursor-pointer ${
                                      playerPreferences.preloadTriggerRemainingSeconds === sec
                                        ? 'bg-primary text-white'
                                        : 'bg-white/5 hover:bg-white/10 text-gray-300'
                                    }`}
                                  >
                                    {formatShortMinutesLabel(sec)}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}

                          {(playerPreferences.preloadTriggerMode === 'smart' ||
                            playerPreferences.preloadTriggerMode === 'progress') && (
                            <div className="p-3 rounded-lg bg-white/[0.03] border border-white/5 space-y-2">
                              <div className="flex items-center justify-between text-[11px]">
                                <span className="text-gray-300 font-medium">
                                  本集播放进度达到
                                </span>
                                <span className="font-mono text-sky-300 font-semibold">
                                  &ge; {playerPreferences.preloadTriggerProgressPercent}%
                                </span>
                              </div>
                              <input
                                type="range"
                                min="10"
                                max="95"
                                step="5"
                                value={playerPreferences.preloadTriggerProgressPercent}
                                onChange={(e) =>
                                  updatePlayerPreferences({
                                    preloadTriggerProgressPercent: Number(e.target.value),
                                  })
                                }
                                className="w-full accent-primary cursor-pointer"
                              />
                              <div className="flex flex-wrap gap-1.5">
                                {TRIGGER_PROGRESS_PRESETS_PCT.map((pct) => (
                                  <button
                                    key={pct}
                                    type="button"
                                    onClick={() =>
                                      updatePlayerPreferences({
                                        preloadTriggerProgressPercent: pct,
                                      })
                                    }
                                    className={`px-2 py-0.5 rounded text-[11px] font-mono transition cursor-pointer ${
                                      playerPreferences.preloadTriggerProgressPercent === pct
                                        ? 'bg-primary text-white'
                                        : 'bg-white/5 hover:bg-white/10 text-gray-300'
                                    }`}
                                  >
                                    {pct}%
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* 耳机与系统媒体控制 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center">
                    <Headphones className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-semibold text-white">耳机与系统媒体控制</h3>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      支持系统媒体快捷键，耳机断开时自动暂停播放。
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-black/20 border border-white/5">
                  <div>
                    <p className="text-xs font-medium text-gray-200">耳机摘下 / 断开自动暂停</p>
                    <p className="text-[11px] text-gray-500 mt-0.5">
                      蓝牙或有线耳机断开时自动暂停，防止声音外放。
                    </p>
                  </div>
                  <button
                    role="switch"
                    aria-checked={playerPreferences.pauseOnHeadphoneDisconnect}
                    onClick={() =>
                      updatePlayerPreferences({
                        pauseOnHeadphoneDisconnect: !playerPreferences.pauseOnHeadphoneDisconnect,
                      })
                    }
                    className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                      playerPreferences.pauseOnHeadphoneDisconnect ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                    }`}
                    title="耳机摘下 / 断开自动暂停"
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                        playerPreferences.pauseOnHeadphoneDisconnect ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* 快进 / 快退按钮步长 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center">
                      <RotateCcw className="w-4 h-4" />
                    </div>
                    <div>
                      <h3 className="text-xs font-semibold text-white">快进 / 快退按钮步长</h3>
                      <p className="text-[11px] text-gray-400 mt-0.5">
                        控制播放器底部快退 / 快进按钮每次跳转的秒数，与播放页步长选择器保持同步
                      </p>
                    </div>
                  </div>
                  <span className="text-xs font-mono font-bold text-primary shrink-0">
                    {playerPreferences.seekStepSeconds} 秒
                  </span>
                </div>

                <div className="grid grid-cols-5 gap-2">
                  {[5, 10, 15, 30, 60].map((sec) => {
                    const active = playerPreferences.seekStepSeconds === sec;
                    return (
                      <button
                        key={sec}
                        type="button"
                        onClick={() => updatePlayerPreferences({ seekStepSeconds: sec })}
                        className={`py-1.5 rounded-lg text-xs font-mono font-semibold border transition cursor-pointer ${
                          active
                            ? 'bg-primary/20 border-primary text-white shadow-sm'
                            : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                        }`}
                      >
                        {sec} 秒
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 片头片尾自动跳过 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-4">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center">
                    <SkipForward className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-semibold text-white">片头片尾自动跳过</h3>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      在播放器中标记时间点后，下次播放会自动生效
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-black/20 border border-white/5">
                    <div>
                      <p className="text-xs font-medium text-gray-200">自动跳过片头</p>
                      <p className="text-[11px] text-gray-500 mt-0.5">
                        播放到片头时自动跳至正片
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={skipSettings.skipIntroEnabled}
                      onClick={() =>
                        updateSkipSettings({
                          skipIntroEnabled: !skipSettings.skipIntroEnabled,
                        })
                      }
                      className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                        skipSettings.skipIntroEnabled ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                      }`}
                      title="自动跳过片头"
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                          skipSettings.skipIntroEnabled ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-black/20 border border-white/5">
                    <div>
                      <p className="text-xs font-medium text-gray-200">片尾自动跳过与提示</p>
                      <p className="text-[11px] text-gray-500 mt-0.5">
                        默认在到达片尾标记前 5 秒弹出倒计时并自动跳过，可随时取消
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={skipSettings.skipOutroEnabled}
                      onClick={() =>
                        updateSkipSettings({
                          skipOutroEnabled: !skipSettings.skipOutroEnabled,
                        })
                      }
                      className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                        skipSettings.skipOutroEnabled ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                      }`}
                      title="片尾自动跳过与提示"
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                          skipSettings.skipOutroEnabled ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-[11px] font-semibold text-gray-300 block">
                    片尾倒计时结束后
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      {
                        id: 'auto' as const,
                        label: '自动跳过',
                        desc: '到达片尾前 5 秒弹出倒计时，5 秒后自动跳过',
                      },
                      {
                        id: 'ask' as const,
                        label: '仅提示',
                        desc: '到达片尾时弹出提示，倒计时结束不自动跳过',
                      },
                    ].map((option) => (
                      <button
                        key={option.id}
                        onClick={() => updateSkipSettings({ skipOutroAction: option.id })}
                        className={`p-3 rounded-lg border text-left transition cursor-pointer ${
                          skipSettings.skipOutroAction === option.id
                            ? 'bg-primary/15 border-primary/50 text-white'
                            : 'bg-black/20 border-white/5 text-gray-300 hover:border-white/15'
                        }`}
                      >
                        <span className="text-xs font-semibold block">{option.label}</span>
                        <span className="text-[10px] text-gray-500 mt-0.5 block">
                          {option.desc}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* 宽银幕画面沉浸贴底 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center">
                    <PlaySquare className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-semibold text-white">
                      宽银幕画面贴底
                    </h3>
                    <p className="text-[11px] text-gray-400 mt-0.5 leading-relaxed">
                      将宽银幕画面下移贴底，在顶部黑边区域显示弹幕，减少遮挡。
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-black/20 border border-white/5">
                  <div>
                    <p className="text-xs font-medium text-gray-200">默认开启画面贴底</p>
                    <p className="text-[11px] text-gray-500 mt-0.5">
                      对所有影片默认启用，播放时可随时为单部影片单独调整。
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={playerPreferences.defaultBottomAlign}
                    onClick={() =>
                      updatePlayerPreferences({
                        defaultBottomAlign: !playerPreferences.defaultBottomAlign,
                      })
                    }
                    className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                      playerPreferences.defaultBottomAlign ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                    }`}
                    title="默认开启画面沉浸贴底"
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                        playerPreferences.defaultBottomAlign ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
              </div>
            </div>
  );
};
