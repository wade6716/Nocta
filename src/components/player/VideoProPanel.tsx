import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Sparkles,
  Cpu,
  Subtitles,
  Volume2,
  ArrowDownToLine,
  RotateCcw,
  Camera,
  Repeat,
  Layers,
  Clock,
} from 'lucide-react';
import { InfoHint } from '../common/InfoHint';
import {
  HwdecMode,
  NextEpisodePreloadStatus,
  PlayerTelemetry,
  ToneMappingMode,
  VideoAspectPreset,
} from '../../player/types';
import { MappedTrack } from '../../api/embyClient';
import { PlayerPreferences, usePlayerStore } from '../../stores/usePlayerStore';
import {
  classifySubtitleTrackKind,
  DEFAULT_SUBTITLE_COLOR,
  SUBTITLE_COLOR_PRESETS,
} from '../../player/subtitleStyleUtils';
import {
  BUFFER_DURATION_PRESETS_SEC,
  MEMORY_CAP_PRESETS_MB,
  PRELOAD_TRIGGER_MODE_OPTIONS,
  formatMemoryCapLabel,
  formatMinutesLabel,
  formatPreloadDurationMMSS,
  formatPreloadStateText,
  formatShortMinutesLabel,
} from '../../player/preloadUtils';

interface VideoProPanelProps {
  isOpen: boolean;
  onClose: () => void;
  layoutKey: string;
  seriesName?: string;
  videoAspectRatio?: number;
  isWidescreen: boolean;
  telemetry: PlayerTelemetry;
  subtitleTracks: MappedTrack[];
  selectedSubtitleId: string | null;
  selectedSecondarySubtitleId: string | null;
  onSelectSubtitleTrack: (id: string | null) => void;
  onSelectSecondarySubtitleTrack: (id: string | null) => void;
  abLoopA: number | null;
  abLoopB: number | null;
  onSetAbLoop: (point: 'a' | 'b' | 'clear') => void;
  onTakeScreenshot: () => void;
  volume: number;
  onVolumeChange: (vol: number) => void;
  hasNextEpisode?: boolean;
  nextPreloadStatus?: NextEpisodePreloadStatus | null;
  onSubPosPreviewChange?: (active: boolean) => void;
}

function formatSec(s: number | null): string {
  if (s === null || Number.isNaN(s)) return '--:--';
  const total = Math.floor(s);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return `${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
}

export const VideoProPanel: React.FC<VideoProPanelProps> = ({
  isOpen,
  onClose,
  layoutKey,
  seriesName,
  telemetry,
  subtitleTracks,
  selectedSubtitleId,
  selectedSecondarySubtitleId,
  onSelectSubtitleTrack,
  onSelectSecondarySubtitleTrack,
  abLoopA,
  abLoopB,
  onSetAbLoop,
  onTakeScreenshot,
  volume,
  onVolumeChange,
  hasNextEpisode,
  nextPreloadStatus,
  onSubPosPreviewChange,
}) => {
  const [activeTab, setActiveTab] = useState<'video' | 'subtitle' | 'audio'>('video');
  const subPosPreviewTimerRef = useRef<number | null>(null);
  const onSubPosPreviewChangeRef = useRef(onSubPosPreviewChange);
  onSubPosPreviewChangeRef.current = onSubPosPreviewChange;

  useEffect(() => {
    if (!isOpen) {
      if (subPosPreviewTimerRef.current !== null) {
        window.clearTimeout(subPosPreviewTimerRef.current);
        subPosPreviewTimerRef.current = null;
      }
      onSubPosPreviewChangeRef.current?.(false);
    }
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (subPosPreviewTimerRef.current !== null) {
        window.clearTimeout(subPosPreviewTimerRef.current);
        subPosPreviewTimerRef.current = null;
      }
      onSubPosPreviewChangeRef.current?.(false);
    };
  }, []);

  const startSubPosPreview = () => {
    if (subPosPreviewTimerRef.current !== null) {
      window.clearTimeout(subPosPreviewTimerRef.current);
      subPosPreviewTimerRef.current = null;
    }
    onSubPosPreviewChange?.(true);
  };

  const endSubPosPreviewSoon = () => {
    if (subPosPreviewTimerRef.current !== null) {
      window.clearTimeout(subPosPreviewTimerRef.current);
    }
    subPosPreviewTimerRef.current = window.setTimeout(() => {
      subPosPreviewTimerRef.current = null;
      onSubPosPreviewChangeRef.current?.(false);
    }, 800);
  };

  const engineType = usePlayerStore((s) => s.engineType);
  const setEngineType = usePlayerStore((s) => s.setEngineType);
  const videoLayouts = usePlayerStore((s) => s.videoLayouts);
  const setVideoLayout = usePlayerStore((s) => s.setVideoLayout);
  const playerPreferences = usePlayerStore((s) => s.playerPreferences);
  const updatePlayerPreferences = usePlayerStore((s) => s.updatePlayerPreferences);
  const resetVideoEnhancements = usePlayerStore((s) => s.resetVideoEnhancements);

  if (!isOpen) return null;

  const currentLayout = (layoutKey && videoLayouts[layoutKey]) || {
    bottomAlign: playerPreferences.defaultBottomAlign,
    verticalOffset: 100,
  };
  const isMpv = engineType === 'mpv';

  // 次字幕仅支持内封或数字 ID 轨道
  const internalSubTracks = subtitleTracks.filter((t) => !t.isExternal && typeof t.mpvId === 'number');
  const activeSubtitleTrack = subtitleTracks.find((t) => t.id === selectedSubtitleId) || null;
  const activeSubtitleKind = classifySubtitleTrackKind(activeSubtitleTrack?.codec);
  const subtitleKindBadge =
    activeSubtitleKind === 'ass'
      ? { label: 'ASS 特效', cls: 'bg-sky-500/15 text-sky-300 border-sky-400/25' }
      : activeSubtitleKind === 'bitmap'
      ? { label: '图形字幕', cls: 'bg-amber-500/15 text-amber-300 border-amber-400/25' }
      : activeSubtitleKind === 'text'
      ? { label: '文本字幕', cls: 'bg-white/10 text-gray-300 border-white/10' }
      : null;

  const updateSubtitleAppearance = (patch: Partial<PlayerPreferences>) => {
    updatePlayerPreferences(
      playerPreferences.subOverrideAssStyle ? patch : { ...patch, subOverrideAssStyle: true }
    );
  };

  return (
    <>
      <div className="fixed inset-0 z-20 bg-transparent" onClick={onClose} />
      <div className="fixed top-16 bottom-24 right-6 z-30 w-80 md:w-96 rounded-2xl bg-white/[0.96] dark:bg-[#141416]/[0.95] border border-black/[0.12] dark:border-white/[0.12] flex flex-col text-[#1D1D1F] dark:text-white/90 select-none animate-in slide-in-from-right duration-200 overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-black/[0.08] dark:border-white/10 bg-black/[0.02] dark:bg-white/[0.02]">
          <div className="flex items-center space-x-2">
            <Sparkles className="w-4 h-4 text-[#B45309] dark:text-amber-400" />
            <h2 className="text-sm font-semibold tracking-wide text-[#1D1D1F] dark:text-white">画面与音频</h2>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-black/[0.08] dark:hover:bg-white/10 text-[#6E6E73] hover:text-[#1D1D1F] dark:text-white/60 dark:hover:text-white transition cursor-pointer"
            title="关闭 (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 3-Tab Switcher */}
        <div className="p-3 border-b border-black/[0.08] dark:border-white/10 bg-black/[0.015] dark:bg-white/[0.01]">
          <div className="flex bg-black/[0.05] dark:bg-white/[0.06] p-1 rounded-xl border border-black/[0.06] dark:border-white/[0.06] text-xs font-medium">
            <button
              onClick={() => setActiveTab('video')}
              className={`flex-1 py-1.5 rounded-lg transition flex items-center justify-center space-x-1 cursor-pointer ${
                activeTab === 'video'
                  ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                  : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-white/60 dark:hover:text-white'
              }`}
            >
              <Cpu className="w-3.5 h-3.5" />
              <span>画面</span>
            </button>
            <button
              onClick={() => setActiveTab('subtitle')}
              className={`flex-1 py-1.5 rounded-lg transition flex items-center justify-center space-x-1 cursor-pointer ${
                activeTab === 'subtitle'
                  ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                  : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-white/60 dark:hover:text-white'
              }`}
            >
              <Subtitles className="w-3.5 h-3.5" />
              <span>字幕</span>
            </button>
            <button
              onClick={() => setActiveTab('audio')}
              className={`flex-1 py-1.5 rounded-lg transition flex items-center justify-center space-x-1 cursor-pointer ${
                activeTab === 'audio'
                  ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                  : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-white/60 dark:hover:text-white'
              }`}
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>音频</span>
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-5 custom-scrollbar text-xs">
          {activeTab === 'video' && (
            <>
              {/* 硬件解码 */}
              <div className="bg-black/35 rounded-2xl p-4 border border-white/10 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-white flex items-center space-x-1.5">
                    <Cpu className="w-3.5 h-3.5 text-emerald-400" />
                    <span>硬件解码</span>
                    <InfoHint
                      surface="player"
                      align="left"
                      placement="bottom"
                      content="优先使用显卡解码以降低 CPU 占用，画面异常时可切换为兼容硬解或软件解码。"
                    />
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold ${
                      telemetry.hwdecCurrent && telemetry.hwdecCurrent !== 'no'
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                        : 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                    }`}
                  >
                    {telemetry.hwdecCurrent && telemetry.hwdecCurrent !== 'no'
                      ? '硬解中'
                      : isMpv
                      ? '软解中'
                      : '兼容模式'}
                  </span>
                </div>

                {isMpv && (
                  <div className="grid grid-cols-4 gap-1.5">
                    {(
                      [
                        { mode: 'auto-safe', label: '自动' },
                        { mode: 'auto', label: '强制硬解' },
                        { mode: 'auto-copy', label: '兼容硬解' },
                        { mode: 'no', label: '软件解码' },
                      ] as { mode: HwdecMode; label: string }[]
                    ).map((opt) => (
                      <button
                        key={opt.mode}
                        onClick={() => updatePlayerPreferences({ hwdecMode: opt.mode })}
                        className={`py-1.5 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                          playerPreferences.hwdecMode === opt.mode
                            ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                            : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* 画面比例与裁切 */}
              {isMpv && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between text-gray-300">
                    <span className="font-medium">画面比例与填充</span>
                    <span className="font-mono text-primary font-semibold">
                      {playerPreferences.videoAspect === 'auto'
                        ? '原始比例'
                        : playerPreferences.videoAspect === 'fill'
                        ? '全屏裁切填充'
                        : playerPreferences.videoAspect}
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-1.5">
                    {(
                      [
                        { id: 'auto', label: '原比例' },
                        { id: '16:9', label: '16:9' },
                        { id: '21:9', label: '21:9' },
                        { id: '4:3', label: '4:3' },
                        { id: 'fill', label: '铺满' },
                      ] as { id: VideoAspectPreset; label: string }[]
                    ).map((p) => (
                      <button
                        key={p.id}
                        onClick={() => updatePlayerPreferences({ videoAspect: p.id })}
                        className={`py-1.5 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                          playerPreferences.videoAspect === p.id
                            ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                            : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                        }`}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* 宽银幕画面贴底 */}
              <div className="bg-black/35 rounded-2xl p-4 border border-white/10 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-2">
                    <ArrowDownToLine className="w-4 h-4 text-primary" />
                    <span className="font-semibold text-white">宽银幕贴底</span>
                    <InfoHint
                      surface="player"
                      align="left"
                      content="将宽银幕画面移至屏幕底部，顶部黑边区域用于显示弹幕，减少画面遮挡。"
                    />
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={currentLayout.bottomAlign}
                      onChange={(e) =>
                        layoutKey && setVideoLayout(layoutKey, { bottomAlign: e.target.checked })
                      }
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-black/[0.14] dark:bg-white/15 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[#1D1D1F] dark:peer-checked:bg-emerald-500" />
                  </label>
                </div>

                {currentLayout.bottomAlign && layoutKey && (
                  <div className="space-y-2.5 pt-2 border-t border-white/10">
                    <div className="flex justify-between items-center text-[11px]">
                      <span className="text-gray-300">垂直对齐锚点</span>
                      <span className="font-mono text-primary font-bold">
                        {currentLayout.verticalOffset}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min="50"
                      max="100"
                      step="1"
                      value={currentLayout.verticalOffset}
                      onChange={(e) =>
                        setVideoLayout(layoutKey, {
                          verticalOffset: parseInt(e.target.value, 10),
                        })
                      }
                      className="w-full h-1.5 bg-white/20 rounded-lg cursor-pointer accent-primary"
                    />
                    <div className="grid grid-cols-3 gap-1.5">
                      {[
                        { val: 100, label: '完全贴底' },
                        { val: 95, label: '微浮避让' },
                        { val: 50, label: '居中' },
                      ].map((item) => (
                        <button
                          key={item.val}
                          onClick={() => setVideoLayout(layoutKey, { verticalOffset: item.val })}
                          className={`py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                            currentLayout.verticalOffset === item.val
                              ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                              : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                          }`}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                    <div className="text-[10px] text-slate-400 truncate">
                      {seriesName ? `已记住为《${seriesName}》全剧设置` : '已保存为本视频设置'}
                    </div>
                  </div>
                )}
              </div>

              {/* HDR 色调映射 & 去色带 & 色彩调校 */}
              {isMpv && (
                <div className="space-y-4 pt-2 border-t border-white/10">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-gray-300">
                      <span className="font-medium flex items-center gap-1.5">
                        <span>HDR 色调映射</span>
                        <InfoHint
                          surface="player"
                          align="left"
                          content="在普通 SDR 屏幕上观看 HDR 影片时优化色彩与亮度还原。"
                        />
                      </span>
                      <span className="font-mono text-primary text-[11px]">
                        {playerPreferences.toneMapping}
                      </span>
                    </div>
                    <div className="grid grid-cols-5 gap-1">
                      {(
                        [
                          { id: 'auto', label: '自动' },
                          { id: 'bt.2446a', label: '2446a' },
                          { id: 'spline', label: 'Spline' },
                          { id: 'hable', label: 'Hable' },
                          { id: 'clip', label: '直出' },
                        ] as { id: ToneMappingMode; label: string }[]
                      ).map((t) => (
                        <button
                          key={t.id}
                          onClick={() => updatePlayerPreferences({ toneMapping: t.id })}
                          className={`py-1.5 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                            playerPreferences.toneMapping === t.id
                              ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                              : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                          }`}
                        >
                          {t.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 去色带开关 */}
                  <div className="flex items-center justify-between p-3 rounded-xl bg-black/30 border border-white/10">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium text-white">动画去色带</span>
                      <InfoHint
                        surface="player"
                        align="left"
                        content="平滑暗场画面的色彩断层，改善动漫暗部观感。"
                      />
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={playerPreferences.deband}
                        onChange={(e) => updatePlayerPreferences({ deband: e.target.checked })}
                        className="sr-only peer"
                      />
                      <div className="w-9 h-5 bg-black/[0.14] dark:bg-white/15 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[#1D1D1F] dark:peer-checked:bg-emerald-500" />
                    </label>
                  </div>

                  {/* 色彩微调 */}
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-gray-300">实时画面色彩微调</span>
                      <button
                        onClick={resetVideoEnhancements}
                        className="text-[11px] text-sky-400 hover:underline flex items-center space-x-1 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>重置全部画质</span>
                      </button>
                    </div>
                    {(
                      [
                        { key: 'brightness', label: '亮度' },
                        { key: 'contrast', label: '对比度' },
                        { key: 'saturation', label: '饱和度' },
                        { key: 'gamma', label: '伽马' },
                      ] as const
                    ).map((item) => (
                      <div key={item.key} className="space-y-1">
                        <div className="flex justify-between text-[11px] text-slate-400">
                          <span>{item.label}</span>
                          <span className="font-mono text-white">
                            {playerPreferences.colorAdjust[item.key]}
                          </span>
                        </div>
                        <input
                          type="range"
                          min="-30"
                          max="30"
                          step="1"
                          value={playerPreferences.colorAdjust[item.key]}
                          onChange={(e) =>
                            updatePlayerPreferences({
                              colorAdjust: {
                                ...playerPreferences.colorAdjust,
                                [item.key]: parseInt(e.target.value, 10),
                              },
                            })
                          }
                          className="w-full h-1.5 bg-white/20 rounded-lg cursor-pointer accent-primary"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 缓冲与下一集预加载 */}
              <div className="bg-black/35 rounded-2xl p-4 border border-white/10 space-y-3.5">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-white flex items-center space-x-1.5">
                    <Clock className="w-3.5 h-3.5 text-sky-400" />
                    <span>缓冲与预加载</span>
                    <InfoHint
                      surface="player"
                      align="left"
                      content="提前缓存当前视频与下一集开头内容以减少卡顿，仅占用临时内存，不写入硬盘。"
                    />
                  </span>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/30 font-mono">
                    上限 {formatMemoryCapLabel(playerPreferences.cacheMemoryCapMB)}
                  </span>
                </div>

                {/* 当前播放缓冲时长 */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-gray-300">
                    <span>提前缓冲时长</span>
                    <span className="font-mono text-primary font-semibold">
                      {formatMinutesLabel(playerPreferences.bufferDurationSeconds)}
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-1">
                    {BUFFER_DURATION_PRESETS_SEC.map((sec) => (
                      <button
                        key={sec}
                        onClick={() => updatePlayerPreferences({ bufferDurationSeconds: sec })}
                        className={`py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                          playerPreferences.bufferDurationSeconds === sec
                            ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                            : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                        }`}
                      >
                        {formatShortMinutesLabel(sec)}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 单缓存内存上限 */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-gray-300">
                    <span>缓存上限</span>
                    <span className="font-mono text-slate-300">
                      {formatMemoryCapLabel(playerPreferences.cacheMemoryCapMB)}
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-1">
                    {MEMORY_CAP_PRESETS_MB.map((cap) => (
                      <button
                        key={cap.mb}
                        onClick={() => updatePlayerPreferences({ cacheMemoryCapMB: cap.mb })}
                        className={`py-1 rounded-lg text-[10px] font-mono font-medium transition cursor-pointer ${
                          playerPreferences.cacheMemoryCapMB === cap.mb
                            ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                            : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                        }`}
                      >
                        {cap.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 下一集预加载开关与时长 */}
                <div className="pt-2.5 border-t border-white/10 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium text-white">预加载下一集</span>
                      <InfoHint
                        surface="player"
                        align="left"
                        content="提前缓存下一集开头（自动跳过已标记片头），切集更迅速。"
                      />
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={playerPreferences.preloadNextEnabled}
                        onChange={(e) =>
                          updatePlayerPreferences({ preloadNextEnabled: e.target.checked })
                        }
                        className="sr-only peer"
                      />
                      <div className="w-9 h-5 bg-black/[0.14] dark:bg-white/15 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[#1D1D1F] dark:peer-checked:bg-emerald-500" />
                    </label>
                  </div>

                  {playerPreferences.preloadNextEnabled && (
                    <>
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] text-gray-300">
                          <span>下一集预载时长</span>
                          <span className="font-mono text-primary font-semibold">
                            {formatMinutesLabel(playerPreferences.preloadNextDurationSeconds)}
                          </span>
                        </div>
                        <div className="grid grid-cols-5 gap-1">
                          {BUFFER_DURATION_PRESETS_SEC.map((sec) => (
                            <button
                              key={sec}
                              onClick={() =>
                                updatePlayerPreferences({ preloadNextDurationSeconds: sec })
                              }
                              className={`py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                                playerPreferences.preloadNextDurationSeconds === sec
                                  ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                                  : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                              }`}
                            >
                              {formatShortMinutesLabel(sec)}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] text-gray-300">
                          <span>预加载触发时机</span>
                          <span className="text-[10px] text-sky-300">
                            {PRELOAD_TRIGGER_MODE_OPTIONS.find(
                              (o) => o.id === playerPreferences.preloadTriggerMode
                            )?.shortLabel || '智能'}
                          </span>
                        </div>
                        <div className="grid grid-cols-4 gap-1">
                          {PRELOAD_TRIGGER_MODE_OPTIONS.map((opt) => (
                            <button
                              key={opt.id}
                              onClick={() =>
                                updatePlayerPreferences({ preloadTriggerMode: opt.id })
                              }
                              className={`py-1 rounded-lg text-[10px] font-medium transition cursor-pointer ${
                                playerPreferences.preloadTriggerMode === opt.id
                                  ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                                  : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                              }`}
                            >
                              {opt.shortLabel}
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* 实时下一集预加载进度条 */}
                      {(hasNextEpisode || nextPreloadStatus) && (
                        <div className="p-2.5 rounded-xl bg-white/[0.04] border border-white/10 space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-medium text-white truncate">
                              {nextPreloadStatus
                                ? `下集${
                                    nextPreloadStatus.episodeNumber
                                      ? ` E${nextPreloadStatus.episodeNumber}`
                                      : ''
                                  } · ${nextPreloadStatus.itemName}`
                                : '下一集就绪待预载'}
                            </span>
                            <span
                              className={`text-[10px] font-mono shrink-0 ${
                                nextPreloadStatus?.status === 'ready'
                                  ? 'text-emerald-400'
                                  : nextPreloadStatus?.status === 'error'
                                  ? 'text-rose-400'
                                  : 'text-sky-300'
                              }`}
                            >
                              {formatPreloadStateText(nextPreloadStatus)}
                            </span>
                          </div>

                          {nextPreloadStatus && (
                            <>
                              <div className="w-full h-1.5 bg-white/10 rounded-full overflow-hidden">
                                <div
                                  className={`h-full transition-all duration-300 ${
                                    nextPreloadStatus.status === 'ready'
                                      ? 'bg-emerald-400'
                                      : nextPreloadStatus.status === 'error'
                                      ? 'bg-rose-400'
                                      : 'bg-sky-400'
                                  }`}
                                  style={{
                                    width: `${
                                      nextPreloadStatus.targetDurationSec > 0
                                        ? Math.min(
                                            100,
                                            Math.round(
                                              (nextPreloadStatus.cachedDurationSec /
                                                nextPreloadStatus.targetDurationSec) *
                                                100
                                            )
                                          )
                                        : 0
                                    }%`,
                                  }}
                                />
                              </div>
                              <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono">
                                <span>
                                  {formatPreloadDurationMMSS(nextPreloadStatus.cachedDurationSec)} /{' '}
                                  {formatPreloadDurationMMSS(nextPreloadStatus.targetDurationSec)}
                                </span>
                                <span>
                                  {(nextPreloadStatus.cachedBytes / (1024 * 1024)).toFixed(1)} MB
                                </span>
                              </div>
                              {nextPreloadStatus.skippedIntro && (
                                <div className="flex flex-wrap gap-1 pt-0.5">
                                  <span className="px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-300 border border-violet-500/30 text-[10px] font-mono">
                                    已跳过片头 {formatSec(nextPreloadStatus.startSeconds)}
                                  </span>
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>

              {/* 播放引擎切换 */}
              <div className="space-y-2 pt-3 border-t border-white/10">
                <div className="flex justify-between items-center text-gray-300">
                  <span className="font-medium">播放引擎</span>
                  <span className="font-mono text-primary font-bold text-[11px]">
                    {isMpv ? '原生播放器' : '兼容模式'}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    onClick={() => setEngineType('mpv')}
                    className={`py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                      isMpv
                        ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                        : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                    }`}
                  >
                    原生播放器
                  </button>
                  <button
                    onClick={() => setEngineType('html5')}
                    className={`py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                      !isMpv
                        ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-semibold'
                        : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                    }`}
                  >
                    兼容模式
                  </button>
                </div>
              </div>
            </>
          )}

          {activeTab === 'subtitle' && (
            <div className="space-y-5">
              {/* 主字幕快捷选择 */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">
                    主字幕轨道 (快捷键 C 轮换)
                  </span>
                  <InfoHint
                    surface="player"
                    align="left"
                    placement="bottom"
                    content="可将电脑上的 .srt / .ass / .ssa / .vtt 字幕文件直接拖入播放窗口加载。"
                  />
                </div>
                <select
                  value={selectedSubtitleId || ''}
                  onChange={(e) => onSelectSubtitleTrack(e.target.value || null)}
                  className="w-full px-3 py-2 rounded-xl bg-black/40 border border-white/10 text-xs text-white focus:outline-none focus:border-primary"
                >
                  <option value="">关闭字幕</option>
                  {subtitleTracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
                </select>
              </div>

              {/* 双语次字幕 */}
              {isMpv && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider flex items-center space-x-1">
                      <Layers className="w-3.5 h-3.5 text-sky-400" />
                      <span>双语次字幕 (顶部显示)</span>
                    </span>
                  </div>
                  <select
                    value={selectedSecondarySubtitleId || ''}
                    onChange={(e) => onSelectSecondarySubtitleTrack(e.target.value || null)}
                    className="w-full px-3 py-2 rounded-xl bg-black/40 border border-white/10 text-xs text-white focus:outline-none focus:border-primary"
                  >
                    <option value="">关闭双语次字幕</option>
                    {internalSubTracks.map((t) => (
                      <option key={t.id} value={t.id} disabled={t.id === selectedSubtitleId}>
                        {t.title}
                        {t.id === selectedSubtitleId ? ' (主字幕使用中)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* 字幕时间延迟校准 */}
              {isMpv && (
                <div className="bg-black/35 rounded-2xl p-4 border border-white/10 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-white">字幕时间延迟 (Z / X)</span>
                    <span className="font-mono text-primary font-bold">
                      {playerPreferences.subDelay > 0
                        ? `+${playerPreferences.subDelay.toFixed(1)}`
                        : playerPreferences.subDelay.toFixed(1)}
                      s
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-1.5">
                    {[
                      { d: -5, label: '-5s' },
                      { d: -0.5, label: '-0.5s' },
                      { d: 0, label: '归零' },
                      { d: 0.5, label: '+0.5s' },
                      { d: 5, label: '+5s' },
                    ].map((btn) => (
                      <button
                        key={btn.label}
                        onClick={() =>
                          updatePlayerPreferences({
                            subDelay:
                              btn.d === 0
                                ? 0
                                : Math.round((playerPreferences.subDelay + btn.d) * 10) / 10,
                          })
                        }
                        className={`py-1.5 rounded-lg font-mono text-[11px] font-semibold transition cursor-pointer ${
                          btn.d === 0
                            ? 'bg-primary/20 text-primary hover:bg-primary hover:text-white'
                            : 'bg-white/5 hover:bg-white/15 text-gray-200'
                        }`}
                      >
                        {btn.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* 字幕外观样式 */}
              {isMpv && (
                <div className="bg-black/35 rounded-2xl p-4 border border-white/10 space-y-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-medium text-white">字幕外观样式</span>
                      {activeSubtitleTrack && subtitleKindBadge && (
                        <span
                          className={`px-1.5 py-0.5 rounded-md text-[10px] leading-none font-medium border shrink-0 ${subtitleKindBadge.cls}`}
                        >
                          {subtitleKindBadge.label}
                        </span>
                      )}
                    </div>
                    <button
                      onClick={() =>
                        updatePlayerPreferences({
                          subOpacity: 100,
                          subColor: DEFAULT_SUBTITLE_COLOR,
                          subBorderSize: 2.5,
                          subBackOpacity: 0,
                          subBold: false,
                          subOverrideAssStyle: false,
                          subScale: 1.0,
                          subPos: 100,
                          subAvoidOsd: true,
                        })
                      }
                      className="flex items-center space-x-1 text-[11px] text-gray-300 hover:text-white transition cursor-pointer shrink-0"
                      title="恢复字幕默认样式与位置"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>恢复默认</span>
                    </button>
                  </div>

                  {/* 文字颜色 */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-gray-300">
                      <span>文字颜色</span>
                      <span className="font-mono text-[11px] text-gray-400">
                        {playerPreferences.subColor}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center space-x-2">
                        {SUBTITLE_COLOR_PRESETS.map((preset) => {
                          const isSelected =
                            playerPreferences.subColor.toUpperCase() === preset.value.toUpperCase();
                          return (
                            <button
                              key={preset.value}
                              onClick={() => updateSubtitleAppearance({ subColor: preset.value })}
                              className={`w-6 h-6 rounded-full border transition cursor-pointer ${
                                isSelected
                                  ? 'ring-2 ring-primary ring-offset-2 ring-offset-[#141416] border-white'
                                  : 'border-white/25 hover:scale-110'
                              }`}
                              style={{ backgroundColor: preset.value }}
                              title={preset.label}
                            />
                          );
                        })}
                      </div>
                      <label
                        className="px-2 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] text-gray-200 cursor-pointer flex items-center space-x-1.5"
                        title="自定义文字颜色"
                      >
                        <span
                          className="w-3 h-3 rounded-sm border border-white/30"
                          style={{ backgroundColor: playerPreferences.subColor }}
                        />
                        <span>自定义</span>
                        <input
                          type="color"
                          value={playerPreferences.subColor}
                          onChange={(e) =>
                            updateSubtitleAppearance({ subColor: e.target.value.toUpperCase() })
                          }
                          className="sr-only"
                        />
                      </label>
                    </div>
                  </div>

                  {/* 文字不透明度 */}
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs text-gray-300">
                      <span>文字不透明度</span>
                      <span className="font-mono text-primary font-bold">
                        {playerPreferences.subOpacity}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min="30"
                      max="100"
                      step="5"
                      value={playerPreferences.subOpacity}
                      onChange={(e) =>
                        updateSubtitleAppearance({ subOpacity: parseInt(e.target.value, 10) })
                      }
                      className="w-full h-1.5 bg-white/20 rounded-lg cursor-pointer accent-primary"
                    />
                  </div>

                  {/* 描边粗细 */}
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs text-gray-300">
                      <span>描边粗细</span>
                      <span className="font-mono text-primary font-bold">
                        {playerPreferences.subBorderSize.toFixed(1)}
                      </span>
                    </div>
                    <input
                      type="range"
                      min="0"
                      max="5"
                      step="0.5"
                      value={playerPreferences.subBorderSize}
                      onChange={(e) =>
                        updateSubtitleAppearance({ subBorderSize: parseFloat(e.target.value) })
                      }
                      className="w-full h-1.5 bg-white/20 rounded-lg cursor-pointer accent-primary"
                    />
                  </div>

                  {/* 背景底框透明度 */}
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs text-gray-300">
                      <span>背景底框透明度</span>
                      <span className="font-mono text-primary font-bold">
                        {playerPreferences.subBackOpacity === 0
                          ? '关闭'
                          : `${playerPreferences.subBackOpacity}%`}
                      </span>
                    </div>
                    <input
                      type="range"
                      min="0"
                      max="85"
                      step="5"
                      value={playerPreferences.subBackOpacity}
                      onChange={(e) =>
                        updateSubtitleAppearance({ subBackOpacity: parseInt(e.target.value, 10) })
                      }
                      className="w-full h-1.5 bg-white/20 rounded-lg cursor-pointer accent-primary"
                    />
                  </div>

                  {/* 加粗 & 覆盖 ASS 样式开关 */}
                  <div className="grid grid-cols-2 gap-2 pt-0.5">
                    <button
                      onClick={() =>
                        updateSubtitleAppearance({ subBold: !playerPreferences.subBold })
                      }
                      className={`px-3 py-2 rounded-xl text-[11px] font-medium border transition cursor-pointer flex items-center justify-between ${
                        playerPreferences.subBold
                          ? 'bg-primary/20 border-primary text-white'
                          : 'bg-white/5 border-white/10 text-gray-300 hover:bg-white/10'
                      }`}
                    >
                      <span>字体加粗</span>
                      <span className="font-mono text-[10px]">
                        {playerPreferences.subBold ? '开' : '关'}
                      </span>
                    </button>

                    <button
                      onClick={() =>
                        updatePlayerPreferences({
                          subOverrideAssStyle: !playerPreferences.subOverrideAssStyle,
                        })
                      }
                      className={`px-3 py-2 rounded-xl text-[11px] font-medium border transition cursor-pointer flex items-center justify-between ${
                        playerPreferences.subOverrideAssStyle
                          ? 'bg-primary/20 border-primary text-white'
                          : 'bg-white/5 border-white/10 text-gray-300 hover:bg-white/10'
                      }`}
                      title="开启后将剥离 ASS/SSA 与 SRT 内联样式标签以应用自定义外观；关闭可恢复原生 ASS 特效"
                    >
                      <span>覆盖 ASS 样式</span>
                      <span className="font-mono text-[10px]">
                        {playerPreferences.subOverrideAssStyle ? '开' : '关'}
                      </span>
                    </button>
                  </div>

                  <p className="text-[11px] text-gray-400 leading-relaxed">
                    调整颜色、不透明度、描边、背景底框或加粗时会自动开启「覆盖 ASS 样式」以剥离 ASS 内联透明与色值标签；关闭即可恢复原生 ASS 样式；蓝光图形字幕（PGS/VobSub）仅支持缩放与位置调节。
                  </p>
                </div>
              )}

              {/* 字幕缩放与位置 */}
              {isMpv && (
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs text-gray-300">
                      <span>字幕字体缩放</span>
                      <span className="font-mono text-primary font-bold">
                        {playerPreferences.subScale.toFixed(2)}x
                      </span>
                    </div>
                    <input
                      type="range"
                      min="0.6"
                      max="1.8"
                      step="0.05"
                      value={playerPreferences.subScale}
                      onChange={(e) =>
                        updatePlayerPreferences({ subScale: parseFloat(e.target.value) })
                      }
                      className="w-full h-1.5 bg-white/20 rounded-lg cursor-pointer accent-primary"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs text-gray-300">
                      <span>字幕基准垂直位置</span>
                      <span className="font-mono text-primary font-bold">
                        {playerPreferences.subPos}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min="50"
                      max="100"
                      step="1"
                      value={playerPreferences.subPos}
                      onPointerDown={startSubPosPreview}
                      onTouchStart={startSubPosPreview}
                      onChange={(e) => {
                        startSubPosPreview();
                        updatePlayerPreferences({ subPos: parseInt(e.target.value, 10) });
                      }}
                      onPointerUp={endSubPosPreviewSoon}
                      onTouchEnd={endSubPosPreviewSoon}
                      onBlur={endSubPosPreviewSoon}
                      className="w-full h-1.5 bg-white/20 rounded-lg cursor-pointer accent-primary"
                    />
                  </div>

                  {/* 控制栏自动避让开关 */}
                  <div className="flex items-center justify-between gap-3 bg-black/35 rounded-2xl p-3.5 border border-white/10">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-white">控制栏出现时自动避让字幕</div>
                      <div className="text-[11px] text-gray-400 mt-0.5">
                        唤出底部控制栏时自动上移字幕防止遮挡，隐藏后自动回落
                      </div>
                    </div>
                    <button
                      onClick={() =>
                        updatePlayerPreferences({ subAvoidOsd: !playerPreferences.subAvoidOsd })
                      }
                      className={`shrink-0 px-3 py-1.5 rounded-xl text-[11px] font-semibold border transition cursor-pointer ${
                        playerPreferences.subAvoidOsd
                          ? 'bg-primary text-white border-primary'
                          : 'bg-white/5 text-gray-300 border-white/10 hover:bg-white/10'
                      }`}
                    >
                      {playerPreferences.subAvoidOsd ? '已开启' : '已关闭'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === 'audio' && (
            <div className="space-y-5">
              {/* 音量增强 */}
              <div className="bg-black/35 rounded-2xl p-4 border border-white/10 space-y-2.5">
                <div className="flex justify-between items-center">
                  <span className="font-semibold text-white flex items-center gap-1.5">
                    <span>音量增强</span>
                    <InfoHint
                      surface="player"
                      align="left"
                      placement="bottom"
                      content="人声偏小时可突破 100% 音量上限放大声音。"
                    />
                  </span>
                  <span
                    className={`font-mono font-bold ${
                      volume > 100 ? 'text-amber-400' : 'text-primary'
                    }`}
                  >
                    {volume}%
                  </span>
                </div>
                <input
                  type="range"
                  min="0"
                  max={isMpv ? 200 : 100}
                  step="5"
                  value={volume}
                  onChange={(e) => onVolumeChange(parseInt(e.target.value, 10))}
                  className={`w-full h-1.5 bg-white/20 rounded-lg cursor-pointer ${
                    volume > 100 ? 'accent-amber-500 dark:accent-amber-400' : 'accent-primary'
                  }`}
                />
              </div>

              {isMpv && (
                <>
                  {/* 夜间人声均衡 */}
                  <div className="flex items-center justify-between p-3.5 rounded-xl bg-black/30 border border-white/10">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium text-white">夜间人声均衡</span>
                      <InfoHint
                        surface="player"
                        align="left"
                        content="平衡宏大音效与对白音量，夜间观影更清晰不吵人。"
                      />
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={playerPreferences.nightMode}
                        onChange={(e) =>
                          updatePlayerPreferences({ nightMode: e.target.checked })
                        }
                        className="sr-only peer"
                      />
                      <div className="w-9 h-5 bg-black/[0.14] dark:bg-white/15 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[#1D1D1F] dark:peer-checked:bg-emerald-500" />
                    </label>
                  </div>

                  {/* 音频延迟校准 */}
                  <div className="bg-black/35 rounded-2xl p-4 border border-white/10 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-white">音频延迟校准 (蓝牙耳机对齐)</span>
                      <span className="font-mono text-primary font-bold">
                        {playerPreferences.audioDelay > 0
                          ? `+${playerPreferences.audioDelay.toFixed(1)}`
                          : playerPreferences.audioDelay.toFixed(1)}
                        s
                      </span>
                    </div>
                    <div className="grid grid-cols-5 gap-1.5">
                      {[
                        { d: -0.5, label: '-0.5s' },
                        { d: -0.1, label: '-0.1s' },
                        { d: 0, label: '归零' },
                        { d: 0.1, label: '+0.1s' },
                        { d: 0.5, label: '+0.5s' },
                      ].map((btn) => (
                        <button
                          key={btn.label}
                          onClick={() =>
                            updatePlayerPreferences({
                              audioDelay:
                                btn.d === 0
                                  ? 0
                                  : Math.round((playerPreferences.audioDelay + btn.d) * 10) / 10,
                            })
                          }
                          className={`py-1.5 rounded-lg font-mono text-[11px] font-semibold transition cursor-pointer ${
                            btn.d === 0
                              ? 'bg-primary/20 text-primary hover:bg-primary hover:text-white'
                              : 'bg-white/5 hover:bg-white/15 text-gray-200'
                          }`}
                        >
                          {btn.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {/* 长按右方向键倍率 & A-B 循环 & 截图 */}
              <div className="space-y-3 pt-2 border-t border-white/10">
                <div className="flex items-center justify-between">
                  <span className="text-gray-300 font-medium">长按 → 临时加速倍率</span>
                  <div className="flex space-x-1.5">
                    {([2.0, 2.5, 3.0] as const).map((r) => (
                      <button
                        key={r}
                        onClick={() => updatePlayerPreferences({ longPressSpeed: r })}
                        className={`px-2.5 py-1 rounded-lg font-mono text-[11px] transition cursor-pointer ${
                          playerPreferences.longPressSpeed === r
                            ? 'bg-[#1D1D1F] text-white dark:bg-white dark:text-[#1D1D1F] font-bold'
                            : 'bg-black/[0.05] hover:bg-black/[0.10] text-[#48484A] dark:bg-white/[0.06] dark:hover:bg-white/10 dark:text-white/75'
                        }`}
                      >
                        {r}x
                      </button>
                    ))}
                  </div>
                </div>

                {isMpv && (
                  <div className="p-3.5 rounded-xl bg-black/30 border border-white/10 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-white flex items-center space-x-1.5">
                        <Repeat className="w-3.5 h-3.5 text-sky-400" />
                        <span>A-B 片段复读循环</span>
                      </span>
                      <span className="font-mono text-[11px] text-sky-300">
                        {formatSec(abLoopA)} → {formatSec(abLoopB)}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      <button
                        onClick={() => onSetAbLoop('a')}
                        className="py-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-white text-[11px] font-medium cursor-pointer"
                      >
                        设为 A 点
                      </button>
                      <button
                        onClick={() => onSetAbLoop('b')}
                        className="py-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-white text-[11px] font-medium cursor-pointer"
                      >
                        设为 B 点
                      </button>
                      <button
                        onClick={() => onSetAbLoop('clear')}
                        className="py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 text-[11px] font-medium cursor-pointer"
                      >
                        清除循环
                      </button>
                    </div>
                  </div>
                )}

                {isMpv && (
                  <button
                    onClick={onTakeScreenshot}
                    className="w-full py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white font-medium flex items-center justify-center space-x-2 transition cursor-pointer border border-white/10"
                  >
                    <Camera className="w-4 h-4 text-sky-400" />
                    <span>截取当前画面 (S)</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
};

export default VideoProPanel;
