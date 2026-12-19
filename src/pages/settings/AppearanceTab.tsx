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

export const AppearanceTab: React.FC = () => {
  const themeMode = useThemeStore((s) => s.mode);
  const resolvedTheme = useThemeStore((s) => s.resolvedTheme);
  const setThemeMode = useThemeStore((s) => s.setMode);
  const nativeGlass = useThemeStore((s) => s.nativeGlass);
  const setNativeGlass = useThemeStore((s) => s.setNativeGlass);

  return (
            <div className="space-y-6">
              <div>
                <h2 className="text-lg font-bold text-[#1D1D1F] dark:text-white flex items-center space-x-2">
                  <Palette className="w-5 h-5 text-primary" />
                  <span>外观与主题</span>
                </h2>
                <p className="text-xs text-gray-400 mt-1">
                  切换应用主题外观与窗口背景效果
                </p>
              </div>

              {/* 三选一主题模式卡片 */}
              <div className="space-y-3">
                <div className="text-xs font-semibold text-gray-300">主题模式</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  {(
                    [
                      {
                        id: 'light',
                        title: '亮色模式',
                        desc: '明亮通透的浅色界面',
                        icon: Sun,
                        previewBg: 'bg-gradient-to-br from-[#F5F5F7] via-[#FFFFFF] to-[#EAEAEF]',
                        previewCard: 'bg-white/95 border-black/10',
                        previewBar: 'bg-[#1D1D1F]',
                      },
                      {
                        id: 'dark',
                        title: '暗色模式',
                        desc: '低眩光的沉浸深色界面',
                        icon: Moon,
                        previewBg: 'bg-gradient-to-br from-[#0A0A0C] via-[#161618] to-[#0A0A0C]',
                        previewCard: 'bg-[#1C1C1E]/95 border-white/15',
                        previewBar: 'bg-[#F5F5F7]',
                      },
                      {
                        id: 'system',
                        title: '跟随系统',
                        desc: `自动匹配系统偏好（当前：${resolvedTheme === 'light' ? '亮色' : '暗色'}）`,
                        icon: Monitor,
                        previewBg:
                          'bg-gradient-to-r from-[#F5F5F7] via-[#F5F5F7] 50% to-[#0A0A0C] 50%',
                        previewCard: 'bg-white/50 border-black/15',
                        previewBar: 'bg-[#1D1D1F]',
                      },
                    ] as Array<{
                      id: ThemeMode;
                      title: string;
                      desc: string;
                      icon: typeof Sun;
                      previewBg: string;
                      previewCard: string;
                      previewBar: string;
                    }>
                  ).map((opt) => {
                    const Icon = opt.icon;
                    const isSelected = themeMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setThemeMode(opt.id)}
                        className={`text-left p-3.5 rounded-2xl border transition-all cursor-pointer flex flex-col gap-3 ${
                          isSelected
                            ? 'bg-primary/15 border-primary ring-2 ring-primary/25 shadow-lg shadow-primary/10'
                            : 'bg-white/[0.04] border-white/[0.08] hover:bg-white/[0.08] hover:border-white/20'
                        }`}
                      >
                        <div
                          className={`preserve-dark w-full h-20 rounded-xl border border-black/10 dark:border-white/10 overflow-hidden p-2.5 flex flex-col justify-between ${opt.previewBg}`}
                        >
                          <div className="flex items-center justify-between">
                            <span className={`w-8 h-1.5 rounded-full ${opt.previewBar}`} />
                            <span className="w-2 h-2 rounded-full bg-emerald-400" />
                          </div>
                          <div className={`h-8 rounded-lg border px-2 flex items-center gap-1.5 ${opt.previewCard}`}>
                            <span className="w-4 h-4 rounded bg-sky-400/40" />
                            <span className="w-12 h-1.5 rounded-full bg-slate-400/50" />
                          </div>
                        </div>

                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-1.5 text-sm font-bold text-white">
                              <Icon className="w-4 h-4 text-primary" />
                              <span>{opt.title}</span>
                            </div>
                            <p className="text-[11px] text-gray-400 mt-1 leading-relaxed">
                              {opt.desc}
                            </p>
                          </div>
                          {isSelected && (
                            <span className="w-5 h-5 rounded-full bg-primary text-white flex items-center justify-center shrink-0">
                              <Check className="w-3 h-3 stroke-[3]" />
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 系统桌面透视毛玻璃开关 */}
              <div className="p-4 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-white">
                    <Sparkles className="w-4 h-4 text-primary" />
                    <span>窗口透明毛玻璃</span>
                  </div>
                  <p className="text-xs text-gray-400 leading-relaxed">
                    macOS 透出桌面背景，Windows 11 使用云母材质；关闭可获得最高界面响应速度，播放视频时自动关闭
                  </p>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={nativeGlass}
                  onClick={() => setNativeGlass(!nativeGlass)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                    nativeGlass ? 'bg-primary' : 'bg-black/15 dark:bg-white/20'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                      nativeGlass ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>
  );
};
