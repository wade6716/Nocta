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

export const DanmakuPrefTab: React.FC = () => {
  const { danmakuSettings, updateDanmakuSettings } = usePlayerStore(
    useShallow((s) => ({
      danmakuSettings: s.danmakuSettings,
      updateDanmakuSettings: s.updateDanmakuSettings,
    }))
  );
  // 屏蔽词状态
  const [newBlockedWord, setNewBlockedWord] = useState('');

  // 添加屏蔽词
  const handleAddBlockedWord = (e: React.FormEvent) => {
    e.preventDefault();
    const word = newBlockedWord.trim();
    if (!word) return;
    if (danmakuSettings.blockedWords.includes(word)) {
      setNewBlockedWord('');
      return;
    }
    updateDanmakuSettings({
      blockedWords: [...danmakuSettings.blockedWords, word],
    });
    setNewBlockedWord('');
  };

  // 移除屏蔽词
  const handleRemoveBlockedWord = (word: string) => {
    updateDanmakuSettings({
      blockedWords: danmakuSettings.blockedWords.filter((w) => w !== word),
    });
  };

  return (
            <div className="space-y-6">
              <div className="border-b border-white/10 pb-4">
                <h2 className="text-base font-bold text-white">弹幕显示偏好</h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  个性化配置全屏弹幕透明度、字号、滚动速度与色彩过滤
                </p>
              </div>

              {/* 弹幕常规参数 */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-2">
                  <div className="flex justify-between text-xs text-gray-300">
                    <span>不透明度</span>
                    <span className="font-mono">{Math.round(danmakuSettings.opacity * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min="10"
                    max="100"
                    value={Math.round(danmakuSettings.opacity * 100)}
                    onChange={(e) =>
                      updateDanmakuSettings({ opacity: Number(e.target.value) / 100 })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                </div>

                <div className="space-y-2">
                  <div className="flex justify-between text-xs text-gray-300">
                    <span>字体大小</span>
                    <span className="font-mono">{danmakuSettings.fontSize} px</span>
                  </div>
                  <input
                    type="range"
                    min="16"
                    max="36"
                    value={danmakuSettings.fontSize}
                    onChange={(e) =>
                      updateDanmakuSettings({ fontSize: Number(e.target.value) })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                </div>

                <div className="space-y-2">
                  <div className="flex justify-between text-xs text-gray-300">
                    <span>滚动速度</span>
                    <span className="font-mono">{danmakuSettings.speed}x</span>
                  </div>
                  <input
                    type="range"
                    min="0.5"
                    max="2.0"
                    step="0.1"
                    value={danmakuSettings.speed}
                    onChange={(e) =>
                      updateDanmakuSettings({ speed: Number(e.target.value) })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                </div>

                <div className="space-y-2">
                  <div className="flex justify-between text-xs text-gray-300">
                    <span>底部字幕避让间距</span>
                    <span className="font-mono">{danmakuSettings.bottomMargin} px</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="120"
                    step="8"
                    value={danmakuSettings.bottomMargin}
                    onChange={(e) =>
                      updateDanmakuSettings({ bottomMargin: Number(e.target.value) })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                </div>
              </div>

              {/* 色彩模式 */}
              <div className="space-y-3 pt-2">
                <label className="text-xs font-semibold text-white block">弹幕色彩模式</label>
                <div className="grid grid-cols-3 gap-3">
                  {(
                    [
                      { id: 'vibrant', label: '绚丽彩色', desc: '保留原始彩色' },
                      { id: 'monochrome', label: '纯净白字', desc: '统一显示为白色' },
                      { id: 'blocked', label: '屏蔽彩弹', desc: '仅显示白色弹幕' },
                    ] as const
                  ).map((m) => {
                    const isSelected = danmakuSettings.colorMode === m.id;
                    return (
                      <button
                        key={m.id}
                        onClick={() => updateDanmakuSettings({ colorMode: m.id as DanmakuColorMode })}
                        className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                          isSelected
                            ? 'bg-primary/20 border-primary text-white'
                            : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                        }`}
                      >
                        <div className="text-xs font-semibold">{m.label}</div>
                        <div className="text-[10px] text-gray-400 mt-0.5">{m.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 屏蔽词管理 */}
              <div className="space-y-3 pt-4 border-t border-white/10">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-white">屏蔽词管理</label>
                  <span className="text-[11px] text-gray-400 font-mono">
                    已设 {danmakuSettings.blockedWords.length} 条
                  </span>
                </div>

                <form onSubmit={handleAddBlockedWord} className="flex gap-2">
                  <input
                    type="text"
                    value={newBlockedWord}
                    onChange={(e) => setNewBlockedWord(e.target.value)}
                    placeholder="输入要屏蔽的关键词并回车添加"
                    className="flex-1 px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                  />
                  <button
                    type="submit"
                    className="px-4 py-2 bg-white/10 hover:bg-white/20 text-white rounded-xl text-xs font-medium transition cursor-pointer"
                  >
                    添加
                  </button>
                </form>

                <div className="flex flex-wrap gap-2 max-h-36 overflow-y-auto pt-1">
                  {danmakuSettings.blockedWords.map((word) => (
                    <span
                      key={word}
                      className="inline-flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-xs text-gray-300"
                    >
                      <span>{word}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveBlockedWord(word)}
                        className="text-gray-500 hover:text-red-400 cursor-pointer"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {danmakuSettings.blockedWords.length === 0 && (
                    <span className="text-xs text-gray-500 italic">暂无屏蔽词</span>
                  )}
                </div>
              </div>
            </div>
  );
};
