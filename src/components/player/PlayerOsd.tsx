import React, { useState, useRef, useEffect, useLayoutEffect } from 'react';
import {
  ArrowLeft,
  Home,
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  SkipForward,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  AppWindow,
  Sliders,
  MessageSquare,
  MessageSquareOff,
  ListVideo,
  AudioLines,
  Subtitles,
  Info,
  ArrowDown,
  Sparkles,
  Pin,
  Minus,
  X,
  Layers,
  Crosshair,
  Loader2,
} from 'lucide-react';
import {
  EmbyChapter,
  EmbyMediaSource,
  MappedTrack,
  ticksToSeconds,
} from '../../api/embyClient';
import { PlayerTelemetry, ResolvedStreamProxyInfo } from '../../player/types';
import { formatMediaSourceMeta } from '../../player/playbackSessionService';
import { hasSeekPositionConverged } from '../../player/playbackStateGuard';
import { computeSafeMaxSubPos } from '../../player/subtitleStyleUtils';
import { formatSubtitleCodecLabel } from '../../player/subtitleTrackUtils';
import { SkipSegments, SkipSettings } from '../../stores/usePlayerStore';
import type { DanmakuPeakPhrase } from '../../player/danmakuWorkerCore';

const IS_MACOS =
  typeof navigator !== 'undefined' && /Macintosh|Mac OS X/i.test(navigator.userAgent);

interface PlayerOsdProps {
  title: string;
  subtitle?: string;
  visible: boolean;
  paused: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  playbackRate: number;
  engineType?: 'mpv' | 'html5';
  telemetry?: PlayerTelemetry;
  videoSpecLabel?: string;
  danmakuVisible: boolean;
  audioTracks: MappedTrack[];
  subtitleTracks: MappedTrack[];
  selectedAudioId: string | null;
  selectedSubtitleId: string | null;
  selectedSecondarySubtitleId?: string | null;
  isFullscreen: boolean;
  isMaximized?: boolean;
  isPinned?: boolean;
  isTauri?: boolean;
  networkSpeed?: number;
  proxyInfo?: ResolvedStreamProxyInfo | null;

  chapters?: EmbyChapter[];
  danmakuHeatmap?: number[];
  danmakuPeakPhrases?: Array<DanmakuPeakPhrase | null>;
  showHeatmap?: boolean;
  abLoopA?: number | null;
  abLoopB?: number | null;
  showRemainingTime?: boolean;
  onToggleRemainingTime?: () => void;

  hasNextEpisode?: boolean;
  nextEpisodeLabel?: string;
  episodesLoading?: boolean;
  isSwitchingEpisode?: boolean;
  isEpisodeItem?: boolean;
  onNextEpisode?: () => void;

  availableMediaSources?: EmbyMediaSource[];
  activeMediaSourceId?: string;
  onSelectMediaSource?: (ms: EmbyMediaSource) => void;

  danmakuCount?: number;
  danmakuOffset?: number;
  matchedTitle?: string;
  skipSegments?: SkipSegments | null;
  skipSettings?: SkipSettings;
  seekStepSeconds?: number;

  isDanmakuDrawerOpen?: boolean;
  isVideoProPanelOpen?: boolean;
  isEpisodeDrawerOpen?: boolean;
  isNetworkPopoverOpen?: boolean;
  isPlaybackInfoOpen?: boolean;
  disableCenterClick?: boolean;
  dimBottomBar?: boolean;
  onBottomBarMetricsChange?: (safeMaxSubPos: number) => void;

  onBack: () => void;
  onHome?: () => void;
  onTogglePlay: () => void;
  onSeek: (seconds: number) => void;
  onSeekDelta?: (deltaSeconds: number) => void;
  onSeekStepChange?: (seconds: number) => void;
  onVolumeChange: (vol: number) => void;
  onRateChange: (rate: number) => void;
  onToggleDanmaku: () => void;
  onToggleDanmakuDrawer: () => void;
  onToggleVideoProPanel?: () => void;
  onToggleEpisodeDrawer?: () => void;
  onToggleNetworkPopover?: () => void;
  onTogglePlaybackInfo?: () => void;
  onSelectAudioTrack: (id: string | null) => void;
  onSelectSubtitleTrack: (id: string | null) => void;
  onTogglePin?: () => void;
  onMinimizeWindow?: () => void;
  onCloseWindow?: () => void;
  onToggleWindowMode: () => void;
  onToggleFullscreen: () => void;
  onMarkIntroEnd?: () => void;
  onMarkOutroStart?: () => void;
  onClearSkipSegment?: (field: 'introEnd' | 'outroStart') => void;
  onUpdateSkipSettings?: (patch: Partial<SkipSettings>) => void;
  onVideoClick?: () => void;
  onVideoDoubleClick?: (e?: React.MouseEvent) => void;
  onOsdHoverChange?: (hovered: boolean) => void;
}

export function formatTime(seconds: number): string {
  if (isNaN(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

export function formatNetworkSpeed(bytesPerSec?: number): string {
  if (!bytesPerSec || isNaN(bytesPerSec) || bytesPerSec <= 0) {
    return '0 KB/s';
  }
  if (bytesPerSec < 1024) {
    return `${Math.round(bytesPerSec)} B/s`;
  }
  if (bytesPerSec < 1024 * 1024) {
    return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  }
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

function getProxyShortBadge(info?: ResolvedStreamProxyInfo | null): {
  text: string;
  cls: string;
} {
  if (!info) return { text: '网络', cls: 'text-white/65' };
  switch (info.mode) {
    case 'system_http':
    case 'manual_http':
      return { text: '代理', cls: 'text-emerald-400' };
    case 'socks5_bridge':
      return { text: '隧道', cls: 'text-emerald-400' };
    case 'lan_bypass':
    case 'socks5_fallback_direct':
    case 'direct':
    default:
      return { text: '直连', cls: 'text-white/65' };
  }
}

interface SkipSegmentRowProps {
  label: string;
  value?: number;
  hint?: string;
  onMark?: () => void;
  onClear?: () => void;
  onSeek: (seconds: number) => void;
  children?: React.ReactNode;
}

const SkipSegmentRow: React.FC<SkipSegmentRowProps> = ({
  label,
  value,
  hint,
  onMark,
  onClear,
  onSeek,
  children,
}) => (
  <div className="rounded-xl bg-white/[0.05] border border-white/10 p-2.5">
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-[11px] font-medium text-white/65 shrink-0">{label}</span>
        {hint && (
          <span className="text-[10px] font-mono tabular-nums text-white/85 bg-white/10 border border-white/15 px-1.5 py-0.5 rounded truncate">
            {hint}
          </span>
        )}
      </div>
      {value !== undefined ? (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onSeek(value);
          }}
          className="text-xs font-mono tabular-nums text-white hover:text-white/80 font-semibold transition cursor-pointer"
          title="跳转到该标记位置"
        >
          {formatTime(value)}
        </button>
      ) : (
        <span className="text-[11px] text-white/40">未标记</span>
      )}
    </div>

    <div className="flex items-center gap-1.5 mt-2">
      <button
        onClick={(e) => {
          e.stopPropagation();
          onMark?.();
        }}
        disabled={!onMark}
        className="flex-1 py-1.5 rounded-lg text-[11px] font-semibold text-white/90 bg-white/[0.06] border border-white/10 hover:bg-white/[0.14] transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-1.5"
      >
        <Crosshair className="w-3 h-3" />
        <span>标记当前</span>
      </button>
      {value !== undefined && onClear && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onClear();
          }}
          className="p-1.5 rounded-lg text-white/60 bg-white/[0.06] border border-white/10 hover:text-rose-400 hover:bg-rose-500/15 transition cursor-pointer"
          title="清除该标记"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>

    {children && (
      <div className="mt-2.5 pt-2.5 border-t border-white/10 space-y-2">
        {children}
      </div>
    )}
  </div>
);

const PlayerOsdComponent: React.FC<PlayerOsdProps> = ({
  title,
  subtitle,
  visible,
  paused,
  currentTime,
  duration,
  volume,
  playbackRate,
  engineType = 'mpv',
  telemetry,
  danmakuVisible,
  audioTracks,
  subtitleTracks,
  selectedAudioId,
  selectedSubtitleId,
  selectedSecondarySubtitleId,
  isFullscreen,
  isMaximized = false,
  isPinned = false,
  isTauri = false,
  networkSpeed = 0,
  proxyInfo,
  chapters = [],
  danmakuHeatmap = [],
  danmakuPeakPhrases = [],
  showHeatmap = true,
  abLoopA = null,
  abLoopB = null,
  showRemainingTime = false,
  onToggleRemainingTime,
  hasNextEpisode = false,
  nextEpisodeLabel,
  episodesLoading = false,
  isSwitchingEpisode = false,
  isEpisodeItem = false,
  onNextEpisode,
  availableMediaSources = [],
  activeMediaSourceId,
  onSelectMediaSource,
  danmakuCount,
  danmakuOffset,
  matchedTitle,
  isDanmakuDrawerOpen = false,
  isVideoProPanelOpen = false,
  isEpisodeDrawerOpen = false,
  isNetworkPopoverOpen = false,
  isPlaybackInfoOpen = false,
  disableCenterClick = false,
  dimBottomBar = false,
  onBottomBarMetricsChange,
  skipSegments,
  skipSettings,
  seekStepSeconds = 10,
  onBack,
  onHome,
  onTogglePlay,
  onSeek,
  onSeekDelta,
  onSeekStepChange,
  onVolumeChange,
  onRateChange,
  onToggleDanmaku,
  onToggleDanmakuDrawer,
  onToggleVideoProPanel,
  onToggleEpisodeDrawer,
  onToggleNetworkPopover,
  onTogglePlaybackInfo,
  onSelectAudioTrack,
  onSelectSubtitleTrack,
  onTogglePin,
  onMinimizeWindow,
  onCloseWindow,
  onToggleWindowMode,
  onToggleFullscreen,
  onMarkIntroEnd,
  onMarkOutroStart,
  onClearSkipSegment,
  onUpdateSkipSettings,
  onVideoClick,
  onVideoDoubleClick,
  onOsdHoverChange,
}) => {
  const [showAudioMenu, setShowAudioMenu] = useState(false);
  const [showSubtitleMenu, setShowSubtitleMenu] = useState(false);
  const [showRateMenu, setShowRateMenu] = useState(false);
  const [showSourceMenu, setShowSourceMenu] = useState(false);
  const [showSkipMenu, setShowSkipMenu] = useState(false);
  const [showSeekStepMenu, setShowSeekStepMenu] = useState(false);
  const [customSeekStepInput, setCustomSeekStepInput] = useState(String(seekStepSeconds));
  const [prevVolume, setPrevVolume] = useState(100);
  const bottomContentRef = useRef<HTMLDivElement | null>(null);
  const lastSafeSubPosRef = useRef<number | null>(null);
  const onBottomBarMetricsChangeRef = useRef(onBottomBarMetricsChange);
  onBottomBarMetricsChangeRef.current = onBottomBarMetricsChange;
  const topBarHoveredRef = useRef(false);
  const bottomBarHoveredRef = useRef(false);
  const onOsdHoverChangeRef = useRef(onOsdHoverChange);
  onOsdHoverChangeRef.current = onOsdHoverChange;
  const isAnyDropdownOpen =
    showAudioMenu ||
    showSubtitleMenu ||
    showRateMenu ||
    showSourceMenu ||
    showSkipMenu ||
    showSeekStepMenu;

  const closeAllDropdowns = () => {
    setShowRateMenu(false);
    setShowAudioMenu(false);
    setShowSubtitleMenu(false);
    setShowSourceMenu(false);
    setShowSkipMenu(false);
    setShowSeekStepMenu(false);
  };

  useEffect(() => {
    if (!visible) {
      topBarHoveredRef.current = false;
      bottomBarHoveredRef.current = false;
      closeAllDropdowns();
    }
    onOsdHoverChangeRef.current?.(
      visible && (topBarHoveredRef.current || bottomBarHoveredRef.current || isAnyDropdownOpen)
    );
  }, [visible, isAnyDropdownOpen]);

  useEffect(() => {
    return () => {
      onOsdHoverChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    const el = bottomContentRef.current;
    if (!el) return;

    const measure = () => {
      const vh = window.innerHeight;
      if (!vh || vh <= 0) return;
      const rect = el.getBoundingClientRect();
      const occupiedBottomPx = Math.max(0, vh - rect.top);
      const safeMax = computeSafeMaxSubPos(occupiedBottomPx, vh, 14);
      if (lastSafeSubPosRef.current !== safeMax) {
        lastSafeSubPosRef.current = safeMax;
        onBottomBarMetricsChangeRef.current?.(safeMax);
      }
    };

    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(el);
    }
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  // 实时时钟（仅在控制栏可见时轮询，隐藏态零空转唤醒）
  const formatClockNow = () => {
    const now = new Date();
    return `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
  };
  const [clockText, setClockText] = useState(formatClockNow);
  useLayoutEffect(() => {
    if (!visible) return;
    setClockText((prev) => {
      const next = formatClockNow();
      return prev === next ? prev : next;
    });
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    const timer = window.setInterval(() => {
      setClockText((prev) => {
        const next = formatClockNow();
        return prev === next ? prev : next;
      });
    }, 15000);
    return () => window.clearInterval(timer);
  }, [visible]);

  // 进度条拖拽防抖状态（含松手后短窗口收敛锁，防止异步 IPC / 引擎回弹导致进度条闪回原位）
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubTime, setScrubTime] = useState(0);
  const [pendingSeekTarget, setPendingSeekTarget] = useState<number | null>(null);
  const isScrubbingRef = useRef(false);
  const scrubTimeRef = useRef(0);
  const pendingSeekLockRef = useRef<{ target: number; origin: number; at: number } | null>(null);
  const pendingSeekTimerRef = useRef<number | null>(null);
  const currentTimeRef = useRef(currentTime);
  const onSeekRef = useRef(onSeek);
  currentTimeRef.current = currentTime;
  onSeekRef.current = onSeek;

  // Scrubber Hover Timestamp Preview
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverPosition, setHoverPosition] = useState<number>(0);
  const progressBarRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setCustomSeekStepInput(String(seekStepSeconds));
  }, [seekStepSeconds]);

  const commitCustomSeekStep = () => {
    const parsed = Math.round(Number(customSeekStepInput));
    if (!Number.isFinite(parsed) || parsed < 1) {
      setCustomSeekStepInput(String(seekStepSeconds));
      return;
    }
    const clamped = Math.max(1, Math.min(300, parsed));
    onSeekStepChange?.(clamped);
    setCustomSeekStepInput(String(clamped));
    setShowSeekStepMenu(false);
  };

  const seekStepPresets = [5, 10, 15, 30, 60];

  const handleMouseMoveProgress = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!progressBarRef.current || !duration) return;
    const rect = progressBarRef.current.getBoundingClientRect();
    const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setHoverPosition(pos * 100);
    setHoverTime(pos * duration);
  };

  const handleMouseLeaveProgress = () => {
    setHoverTime(null);
  };

  const clearPendingSeekLock = () => {
    if (pendingSeekTimerRef.current !== null) {
      window.clearTimeout(pendingSeekTimerRef.current);
      pendingSeekTimerRef.current = null;
    }
    pendingSeekLockRef.current = null;
    setPendingSeekTarget(null);
  };

  const commitScrub = () => {
    if (isScrubbingRef.current) {
      const target = scrubTimeRef.current;
      isScrubbingRef.current = false;
      setIsScrubbing(false);
      if (Math.abs(target - currentTimeRef.current) < 0.1) {
        clearPendingSeekLock();
        onSeekRef.current(target);
        return;
      }
      if (pendingSeekTimerRef.current !== null) {
        window.clearTimeout(pendingSeekTimerRef.current);
      }
      pendingSeekLockRef.current = {
        target,
        origin: currentTimeRef.current,
        at: Date.now(),
      };
      setPendingSeekTarget(target);
      pendingSeekTimerRef.current = window.setTimeout(() => {
        pendingSeekTimerRef.current = null;
        pendingSeekLockRef.current = null;
        setPendingSeekTarget(null);
      }, 650);
      onSeekRef.current(target);
    }
  };

  useEffect(() => {
    const lock = pendingSeekLockRef.current;
    if (!lock) return;
    if (
      hasSeekPositionConverged(lock.origin, lock.target, currentTime) ||
      Date.now() - lock.at >= 650
    ) {
      clearPendingSeekLock();
    }
  }, [currentTime, pendingSeekTarget]);

  useEffect(() => {
    clearPendingSeekLock();
  }, [duration]);

  useEffect(() => {
    isScrubbingRef.current = false;
    setIsScrubbing(false);
    clearPendingSeekLock();
  }, [title, subtitle]);

  useEffect(() => {
    if (!isScrubbing) return;
    const handleGlobalRelease = () => commitScrub();
    window.addEventListener('pointerup', handleGlobalRelease);
    window.addEventListener('pointercancel', handleGlobalRelease);
    return () => {
      window.removeEventListener('pointerup', handleGlobalRelease);
      window.removeEventListener('pointercancel', handleGlobalRelease);
    };
  }, [isScrubbing]);

  useEffect(() => {
    return () => {
      if (pendingSeekTimerRef.current !== null) {
        window.clearTimeout(pendingSeekTimerRef.current);
      }
    };
  }, []);

  const handleToggleMute = () => {
    if (volume > 0) {
      setPrevVolume(volume);
      onVolumeChange(0);
    } else {
      onVolumeChange(prevVolume || 80);
    }
  };

  const rates = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0];
  const displayTime = isScrubbing
    ? scrubTime
    : pendingSeekTarget !== null
    ? pendingSeekTarget
    : currentTime;
  const progressPercent =
    duration > 0 ? Math.min(100, Math.max(0, (displayTime / duration) * 100)) : 0;
  const maxVolume = engineType === 'mpv' ? 200 : 100;
  const clampedVolume = Math.max(0, Math.min(maxVolume, volume));
  const volumePercent = maxVolume > 0 ? (clampedVolume / maxVolume) * 100 : 0;
  const isVolumeBoosted = clampedVolume > 100;
  const hasSkipSegments = Boolean(
    skipSegments?.introEnd || skipSegments?.outroStart || skipSegments?.outroOffsetFromEnd
  );

  const bufferedPercent =
    duration > 0 && telemetry?.bufferedEnd && telemetry.bufferedEnd > displayTime
      ? Math.min(100, Math.max(progressPercent, (telemetry.bufferedEnd / duration) * 100))
      : 0;

  // 章节列表预处理（Memoize 避免 250ms 进度刷新及鼠标滑动时重复拷贝与排序）
  const sortedChapters = React.useMemo(
    () =>
      chapters
        .map((c) => ({
          time: ticksToSeconds(c.StartPositionTicks || 0),
          name: c.Name || '',
        }))
        .sort((a, b) => a.time - b.time),
    [chapters]
  );

  const chapterMarkers = React.useMemo(
    () =>
      duration > 0
        ? sortedChapters
            .filter((c) => c.time > 0 && c.time < duration)
            .map((c) => ({ time: c.time, name: c.name || '章节' }))
        : [],
    [sortedChapters, duration]
  );

  // 当前鼠标悬停时间点所在章节名
  let hoveredChapterName: string | null = null;
  if (hoverTime !== null && sortedChapters.length > 0) {
    for (let i = sortedChapters.length - 1; i >= 0; i--) {
      if (hoverTime >= sortedChapters[i].time) {
        hoveredChapterName = sortedChapters[i].name || null;
        break;
      }
    }
  }

  // 当前鼠标悬停位置命中的高能弹幕热词（允许 ±1 桶容差，更易命中热力波峰）
  let hoveredPeakPhrase: DanmakuPeakPhrase | null = null;
  if (showHeatmap && hoverTime !== null && duration > 0 && danmakuPeakPhrases.length > 0) {
    const bucketIdx = Math.min(
      danmakuPeakPhrases.length - 1,
      Math.max(0, Math.floor((hoverTime / duration) * danmakuPeakPhrases.length))
    );
    const direct = danmakuPeakPhrases[bucketIdx];
    const left = bucketIdx > 0 ? danmakuPeakPhrases[bucketIdx - 1] : null;
    const right =
      bucketIdx < danmakuPeakPhrases.length - 1 ? danmakuPeakPhrases[bucketIdx + 1] : null;
    if (direct) {
      hoveredPeakPhrase = direct;
    } else if (left?.isPeak && (!right?.isPeak || left.count >= right.count)) {
      hoveredPeakPhrase = left;
    } else if (right?.isPeak) {
      hoveredPeakPhrase = right;
    }
  }

  // 高能弹幕密度 SVG Path
  const heatmapPath = React.useMemo(() => {
    if (!showHeatmap || danmakuHeatmap.length < 2) return null;
    const w = 1000;
    const h = 24;
    const pts = danmakuHeatmap.map((val, i) => {
      const x = (i / (danmakuHeatmap.length - 1)) * w;
      const y = h - val * (h - 3);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    return `M0,${h} L${pts.join(' L')} L${w},${h} Z`;
  }, [showHeatmap, danmakuHeatmap]);

  const proxyBadge = getProxyShortBadge(proxyInfo);

  // A-B 循环区间百分比
  const abStartPct =
    duration > 0 && abLoopA !== null ? Math.min(100, Math.max(0, (abLoopA / duration) * 100)) : null;
  const abEndPct =
    duration > 0 && abLoopB !== null ? Math.min(100, Math.max(0, (abLoopB / duration) * 100)) : null;

  return (
    <div className="fixed inset-0 z-20 pointer-events-none flex flex-col justify-between overflow-hidden select-none">
      {/* 顶部沉浸无框栏（对齐 YouTube/Bilibili：轻渐变护底 + 纯图标文字 + 保留顶部拖拽区） */}
      <div
        data-tauri-drag-region={isFullscreen ? undefined : ''}
        onMouseEnter={() => {
          topBarHoveredRef.current = true;
          onOsdHoverChangeRef.current?.(true);
        }}
        onMouseLeave={() => {
          topBarHoveredRef.current = false;
          onOsdHoverChangeRef.current?.(bottomBarHoveredRef.current || isAnyDropdownOpen);
        }}
        onDoubleClick={(e) => {
          if (!isFullscreen && e.target === e.currentTarget) {
            onToggleWindowMode();
          }
        }}
        className={`preserve-dark fixed top-0 left-0 right-0 pt-3 pb-8 pr-5 ${
          isTauri && IS_MACOS && !isFullscreen ? 'pl-20' : 'pl-5'
        } player-osd-top-scrim flex items-center justify-between transition-[opacity,transform] duration-300 ${
          visible
            ? 'opacity-100 translate-y-0 pointer-events-auto'
            : 'opacity-0 -translate-y-2 pointer-events-none'
        }`}
      >
        {/* 左侧：返回、首页、标题与分集副标题（无边框无底盒） */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex items-center space-x-2 text-white max-w-[58vw] min-w-0 [text-shadow:0_1px_3px_rgba(0,0,0,0.85)]"
        >
          <button
            onClick={onBack}
            className="p-1.5 rounded-lg text-white/90 hover:text-white hover:bg-white/15 transition cursor-pointer shrink-0"
            title={isFullscreen ? '返回详情页' : '返回详情页 (Esc)'}
          >
            <ArrowLeft className="w-5 h-5" />
          </button>

          {onHome && (
            <button
              onClick={onHome}
              className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/15 transition cursor-pointer shrink-0"
              title="返回媒体库首页"
            >
              <Home className="w-4 h-4" />
            </button>
          )}

          <div className="truncate min-w-0 pl-0.5">
            <h1 className="text-sm font-semibold text-white tracking-wide truncate">{title}</h1>
            {subtitle && (
              <p className="text-xs text-white/75 font-medium truncate tabular-nums">
                {subtitle}
              </p>
            )}
          </div>
        </div>

        {/* 右侧：系统时钟、弹幕轻量指示、置顶与窗口控制（无边框无底盒） */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex items-center space-x-1.5 text-xs text-white/85 [text-shadow:0_1px_3px_rgba(0,0,0,0.85)] shrink-0"
        >
          {/* 系统时间 */}
          <span className="hidden sm:inline font-mono tabular-nums text-white/85 px-1.5 font-medium">
            {clockText}
          </span>

          {/* 弹幕载入轻量指示 */}
          <button
            onClick={onToggleDanmakuDrawer}
            className="cursor-pointer px-2 py-1 rounded-lg hover:bg-white/15 transition flex items-center space-x-1.5"
            title="点击打开弹幕控制中心"
          >
            {danmakuCount !== undefined && danmakuCount > 0 ? (
              <>
                <span
                  className={`w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0 ${
                    visible ? 'animate-pulse' : ''
                  }`}
                />
                <span className="tabular-nums font-medium text-emerald-300">
                  {danmakuCount.toLocaleString()} 弹幕
                </span>
              </>
            ) : (
              <>
                <span className="w-1.5 h-1.5 rounded-full bg-white/45 shrink-0" />
                <span className="text-white/75">{matchedTitle ? '已匹配' : '搜弹幕'}</span>
              </>
            )}
          </button>

          {/* 置顶 Pin */}
          {isTauri && !isFullscreen && onTogglePin && (
            <button
              onClick={onTogglePin}
              className={`p-1.5 rounded-lg transition cursor-pointer ${
                isPinned
                  ? 'bg-white/20 text-white'
                  : 'text-white/80 hover:text-white hover:bg-white/15'
              }`}
              title={isPinned ? '取消窗口置顶 (T)' : '置顶播放窗口 (T)'}
            >
              <Pin className="w-4 h-4" />
            </button>
          )}

          {/* Windows/Linux 窗口态下的最小化与关闭按钮 */}
          {isTauri && !IS_MACOS && !isFullscreen && onMinimizeWindow && onCloseWindow && (
            <>
              <button
                onClick={onMinimizeWindow}
                className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/15 transition cursor-pointer"
                title="最小化"
              >
                <Minus className="w-4 h-4" />
              </button>
              <button
                onClick={onCloseWindow}
                className="p-1.5 rounded-lg text-white/80 hover:bg-red-500/85 hover:text-white transition cursor-pointer"
                title="关闭窗口"
              >
                <X className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* 画面中间透明交互区 */}
      <div
        className={`flex-1 w-full ${
          disableCenterClick
            ? 'pointer-events-none'
            : visible
            ? 'pointer-events-auto cursor-pointer'
            : 'pointer-events-auto cursor-none'
        }`}
        onMouseEnter={() => {
          if (topBarHoveredRef.current || bottomBarHoveredRef.current) {
            topBarHoveredRef.current = false;
            bottomBarHoveredRef.current = false;
            onOsdHoverChangeRef.current?.(isAnyDropdownOpen);
          }
        }}
        onClick={
          disableCenterClick
            ? undefined
            : () => {
                closeAllDropdowns();
                onVideoClick?.();
              }
        }
        onDoubleClick={disableCenterClick ? undefined : onVideoDoubleClick}
      />

      {/* 底部沉浸无框控制栏（对齐 YouTube/Bilibili：轻渐变护底 + 贴底进度条 + 纯图标控制） */}
      <div
        onMouseEnter={() => {
          bottomBarHoveredRef.current = true;
          onOsdHoverChangeRef.current?.(true);
        }}
        onMouseLeave={() => {
          bottomBarHoveredRef.current = false;
          onOsdHoverChangeRef.current?.(topBarHoveredRef.current || isAnyDropdownOpen);
        }}
        className={`preserve-dark fixed bottom-0 left-0 right-0 pt-11 pb-2.5 px-5 player-osd-bottom-scrim z-20 transition-[opacity,transform] duration-300 ${
          !visible
            ? 'opacity-0 translate-y-2 pointer-events-none'
            : dimBottomBar
            ? 'opacity-[0.15] translate-y-0 pointer-events-none'
            : 'opacity-100 translate-y-0 pointer-events-auto'
        }`}
      >
        <div
          ref={bottomContentRef}
          onClick={(e) => e.stopPropagation()}
          className="w-full flex flex-col space-y-1.5"
        >
          {/* 高能多维智能进度条 */}
          <div
            ref={progressBarRef}
            onMouseMove={handleMouseMoveProgress}
            onMouseLeave={handleMouseLeaveProgress}
            className="group relative flex items-center cursor-pointer select-none pt-2 pb-1"
          >
            {/* Hover 预览气泡：高能弹幕热词 + 章节名 + 精准时间 */}
            {hoverTime !== null && (
              <div
                className="absolute bottom-6 -translate-x-1/2 px-2.5 py-1.5 rounded-lg bg-[#141416]/[0.95] border border-white/15 text-xs font-mono tabular-nums text-white pointer-events-none z-30 whitespace-nowrap flex flex-col items-center gap-0.5"
                style={{ left: `${Math.min(92, Math.max(8, hoverPosition))}%` }}
              >
                {hoveredPeakPhrase && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-sans text-amber-200 font-medium max-w-[240px] truncate">
                    <span className="text-amber-400">{hoveredPeakPhrase.isPeak ? '高能' : '热评'}</span>
                    <span className="truncate">「{hoveredPeakPhrase.text}」</span>
                    <span className="text-[10px] font-mono text-amber-300/85">
                      ×{hoveredPeakPhrase.count}
                    </span>
                  </span>
                )}
                {hoveredChapterName && (
                  <span className="text-[10px] font-sans text-white/70 font-medium max-w-[180px] truncate">
                    {hoveredChapterName}
                  </span>
                )}
                <span>{formatTime(hoverTime)}</span>
              </div>
            )}

            {/* 零内边距轨道锚定容器：保证圆点圆心与弹幕热力图严格对齐轨道中线/上沿 */}
            <div className="relative w-full flex items-center">
              {/* 高能弹幕密度 SVG 曲线（严格贴合轨道上沿） */}
              {heatmapPath && (
                <svg
                  viewBox="0 0 1000 24"
                  preserveAspectRatio="none"
                  className="absolute left-0 right-0 bottom-full h-5 w-full pointer-events-none opacity-45 group-hover:opacity-85 transition-opacity"
                >
                  <defs>
                    <linearGradient id="danmuHeatGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.45" />
                      <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.04" />
                    </linearGradient>
                  </defs>
                  <path d={heatmapPath} fill="url(#danmuHeatGrad)" />
                </svg>
              )}

              {/* 轨道容器 */}
              <div
                className={`relative w-full ${
                  isScrubbing ? 'h-2' : 'h-1 group-hover:h-2'
                } bg-white/25 rounded-full transition-[height] duration-150 overflow-hidden`}
              >
                {/* 前向缓冲条 */}
                {bufferedPercent > progressPercent && (
                  <div
                    className="absolute top-0 bottom-0 left-0 bg-white/40 pointer-events-none transition-[width] duration-300"
                    style={{ width: `${bufferedPercent}%` }}
                  />
                )}

                {/* Hover preview ghost */}
                {hoverTime !== null && (
                  <div
                    className="absolute top-0 bottom-0 left-0 bg-white/25 pointer-events-none"
                    style={{ width: `${hoverPosition}%` }}
                  />
                )}

                {/* A-B 循环区间高亮 */}
                {abStartPct !== null && abEndPct !== null && abEndPct > abStartPct && (
                  <div
                    className="absolute top-0 bottom-0 bg-amber-400/60 pointer-events-none"
                    style={{ left: `${abStartPct}%`, width: `${abEndPct - abStartPct}%` }}
                  />
                )}

                {/* Active progress fill */}
                <div
                  className="absolute top-0 bottom-0 left-0 bg-white rounded-full"
                  style={{ width: `${progressPercent}%` }}
                />

                {/* Emby 章节分隔刻度点 */}
                {chapterMarkers.map((c, idx) => (
                  <div
                    key={`${c.time}-${idx}`}
                    className="absolute top-0 bottom-0 w-0.5 bg-black/55 pointer-events-none"
                    style={{ left: `${(c.time / duration) * 100}%` }}
                  />
                ))}
              </div>

              {/* 拖拽手柄（圆心垂直锚定在轨道正中央） */}
              <div
                className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-full transition-[transform,width,height] duration-150 pointer-events-none ${
                  isScrubbing
                    ? 'w-3.5 h-3.5 scale-100'
                    : 'w-2.5 h-2.5 group-hover:w-3.5 group-hover:h-3.5 scale-100'
                }`}
                style={{ left: `${progressPercent}%` }}
              />
            </div>

            {/* 防抖 Drag & Seek 输入层 */}
            <input
              type="range"
              min={0}
              max={duration || 100}
              step={0.1}
              value={displayTime}
              onChange={(e) => {
                const val = parseFloat(e.target.value);
                if (pendingSeekLockRef.current !== null) {
                  clearPendingSeekLock();
                }
                isScrubbingRef.current = true;
                scrubTimeRef.current = val;
                setIsScrubbing(true);
                setScrubTime(val);
              }}
              onPointerUp={commitScrub}
              onTouchEnd={commitScrub}
              onKeyUp={commitScrub}
              onBlur={commitScrub}
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
            />
          </div>

          {/* Action Controls Row (YouTube/Bilibili 无边框图标风格) */}
          <div className="flex items-center justify-between text-white [text-shadow:0_1px_2px_rgba(0,0,0,0.8)] select-none gap-2">
            {/* Left Zone: Play/Pause, Next, Seek Back/Step/Forward, Volume, Time, Net/Proxy */}
            <div className="flex items-center space-x-1.5 min-w-0">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onTogglePlay();
                }}
                className="p-1.5 rounded-lg text-white/95 hover:text-white hover:bg-white/15 transition cursor-pointer shrink-0"
                title="播放/暂停 (空格)"
              >
                {paused ? (
                  <Play className="w-5 h-5 fill-current translate-x-0.5" />
                ) : (
                  <Pause className="w-5 h-5 fill-current" />
                )}
              </button>

              {(() => {
                const isNextEpisodeBusy = Boolean(
                  isSwitchingEpisode || (episodesLoading && isEpisodeItem && !hasNextEpisode)
                );
                const showNextEpisodeSlot = Boolean(
                  (hasNextEpisode && onNextEpisode) || isNextEpisodeBusy
                );
                if (!showNextEpisodeSlot) return null;
                return (
                  <button
                    type="button"
                    disabled={isNextEpisodeBusy}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!isNextEpisodeBusy) {
                        onNextEpisode?.();
                      }
                    }}
                    className={`p-1.5 rounded-lg transition flex items-center justify-center shrink-0 ${
                      isNextEpisodeBusy
                        ? 'text-white/75 opacity-50 cursor-wait'
                        : 'text-white/95 hover:text-white hover:bg-white/15 cursor-pointer'
                    }`}
                    title={
                      isSwitchingEpisode
                        ? '正在切换下一集...'
                        : isNextEpisodeBusy
                        ? '正在加载分集信息...'
                        : nextEpisodeLabel
                        ? `下一集：${nextEpisodeLabel} (快捷键 N)`
                        : '播放下一集 (快捷键 N)'
                    }
                  >
                    {isNextEpisodeBusy ? (
                      <Loader2
                        className={`w-4 h-4 shrink-0 ${visible ? 'animate-spin' : ''}`}
                      />
                    ) : (
                      <SkipForward className="w-4 h-4 shrink-0" />
                    )}
                  </button>
                );
              })()}

              {/* 快退 / 步长调节 / 快进 组合控件 */}
              {onSeekDelta && (
                <div className="relative flex items-center rounded-lg bg-white/[0.08] border border-white/[0.10] shrink-0">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      clearPendingSeekLock();
                      onSeekDelta(-seekStepSeconds);
                    }}
                    className="p-1.5 rounded-l-lg text-white/90 hover:text-white hover:bg-white/15 transition cursor-pointer"
                    title={`快退 ${seekStepSeconds} 秒`}
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                  <div className="h-3.5 w-px bg-white/15" />
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = !showSeekStepMenu;
                      closeAllDropdowns();
                      setShowSeekStepMenu(next);
                    }}
                    disabled={!onSeekStepChange}
                    className={`px-1.5 py-1 text-[11px] font-mono tabular-nums font-semibold transition cursor-pointer disabled:cursor-default ${
                      showSeekStepMenu
                        ? 'bg-white text-[#1D1D1F] [text-shadow:none]'
                        : 'text-white/85 hover:text-white hover:bg-white/15'
                    }`}
                    title="点击调整快进/快退步长（秒）"
                  >
                    {seekStepSeconds}s
                  </button>
                  <div className="h-3.5 w-px bg-white/15" />
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      clearPendingSeekLock();
                      onSeekDelta(seekStepSeconds);
                    }}
                    className="p-1.5 rounded-r-lg text-white/90 hover:text-white hover:bg-white/15 transition cursor-pointer"
                    title={`快进 ${seekStepSeconds} 秒`}
                  >
                    <RotateCw className="w-3.5 h-3.5" />
                  </button>

                  {showSeekStepMenu && onSeekStepChange && (
                    <div className="absolute bottom-full mb-3 left-0 w-48 rounded-xl bg-[#141416]/[0.95] border border-white/15 p-2.5 space-y-2 z-40 [text-shadow:none]">
                      <div className="flex items-center justify-between px-0.5">
                        <span className="text-[11px] font-semibold text-white">
                          快进/快退步长
                        </span>
                        <span className="text-[10px] font-mono text-white/55">
                          {seekStepSeconds} 秒
                        </span>
                      </div>
                      <div className="grid grid-cols-5 gap-1">
                        {seekStepPresets.map((sec) => {
                          const active = seekStepSeconds === sec;
                          return (
                            <button
                              key={sec}
                              onClick={(e) => {
                                e.stopPropagation();
                                onSeekStepChange(sec);
                                setShowSeekStepMenu(false);
                              }}
                              className={`py-1 rounded-lg text-[11px] font-mono tabular-nums transition cursor-pointer ${
                                active
                                  ? 'bg-white text-[#1D1D1F] font-bold'
                                  : 'bg-white/[0.08] hover:bg-white/[0.16] text-white/85'
                              }`}
                            >
                              {sec}s
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-1.5 pt-1 border-t border-white/10">
                        <input
                          type="number"
                          min={1}
                          max={300}
                          value={customSeekStepInput}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setCustomSeekStepInput(e.target.value)}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === 'Enter') {
                              commitCustomSeekStep();
                            }
                          }}
                          className="w-full min-w-0 px-2 py-1 rounded-lg bg-white/[0.08] border border-white/15 text-[11px] font-mono tabular-nums text-white focus:outline-none focus:border-white/40"
                          placeholder="自定义秒数"
                        />
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            commitCustomSeekStep();
                          }}
                          className="shrink-0 px-2 py-1 rounded-lg text-[11px] font-semibold bg-white text-[#1D1D1F] hover:opacity-90 transition cursor-pointer"
                        >
                          应用
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Volume slider (支持最高 200% 软件增益) */}
              <div className="flex items-center space-x-1 group/vol shrink-0">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleToggleMute();
                  }}
                  className="p-1.5 rounded-lg text-white/90 hover:text-white hover:bg-white/15 transition cursor-pointer"
                  title={volume === 0 ? '取消静音 (M)' : '静音 (M)'}
                >
                  {volume === 0 ? (
                    <VolumeX className="w-4 h-4 text-rose-400" />
                  ) : (
                    <Volume2 className={`w-4 h-4 ${volume > 100 ? 'text-amber-400' : ''}`} />
                  )}
                </button>
                <div
                  className="relative w-16 md:w-20 h-5 mx-1 flex items-center cursor-pointer opacity-90 group-hover/vol:opacity-100 transition-opacity"
                  title={`音量: ${volume}%`}
                >
                  {/* 视觉轨道（与上方播放进度条同源，避免浅色模式及原生 WebKit/Chromium 滑块外观导致颜色异常） */}
                  <div className="relative w-full h-1 bg-white/25 rounded-full overflow-hidden">
                    <div
                      className={`absolute top-0 bottom-0 left-0 rounded-full transition-colors ${
                        isVolumeBoosted ? 'bg-amber-400' : 'bg-white'
                      }`}
                      style={{ width: `${volumePercent}%` }}
                    />
                    {/* 100% 原始音量分界刻度（仅 MPV 200% 软件增益模式显示） */}
                    {maxVolume > 100 && (
                      <div
                        className={`absolute top-0 bottom-0 left-1/2 w-px pointer-events-none ${
                          isVolumeBoosted ? 'bg-black/35' : 'bg-white/40'
                        }`}
                      />
                    )}
                  </div>
                  {/* 圆形拖拽手柄 */}
                  <div
                    className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-2.5 h-2.5 group-hover/vol:w-3 group-hover/vol:h-3 rounded-full pointer-events-none transition-[width,height,background-color] duration-150 ${
                      isVolumeBoosted ? 'bg-amber-400' : 'bg-white'
                    }`}
                    style={{ left: `${volumePercent}%` }}
                  />
                  {/* 透明原生交互层（保留点击定位、拖拽与键盘可访问性） */}
                  <input
                    type="range"
                    min={0}
                    max={maxVolume}
                    value={clampedVolume}
                    onChange={(e) => onVolumeChange(parseInt(e.target.value, 10))}
                    onClick={(e) => e.stopPropagation()}
                    aria-label="音量"
                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
                    title={`音量: ${volume}%`}
                  />
                </div>
                {volume > 100 && (
                  <span className="hidden lg:inline text-[10px] font-mono font-bold text-amber-400 tabular-nums">
                    {volume}%
                  </span>
                )}
              </div>

              {/* Time readout (点击总时长可切换显示 -剩余时间) */}
              <div className="flex items-center text-xs font-mono font-medium tracking-wider text-white/85 px-1.5 shrink-0">
                <span className="tabular-nums text-white font-semibold">{formatTime(displayTime)}</span>
                <span className="mx-1 text-white/45">/</span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleRemainingTime?.();
                  }}
                  className="tabular-nums text-white/75 hover:text-white transition cursor-pointer"
                  title="点击切换 总时长 / 剩余时间"
                >
                  {showRemainingTime && duration > 0
                    ? `-${formatTime(Math.max(0, duration - displayTime))}`
                    : formatTime(duration)}
                </button>
              </div>

              {/* 实时网速 & 代理路由指示（无边框轻量文字点击打开 NetworkProxyPopover） */}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  closeAllDropdowns();
                  onToggleNetworkPopover?.();
                }}
                className={`hidden sm:flex items-center space-x-1.5 px-2 py-1 rounded-lg text-xs font-mono font-medium select-none transition cursor-pointer shrink-0 ${
                  isNetworkPopoverOpen
                    ? 'bg-white/20 text-white'
                    : 'text-white/75 hover:text-white hover:bg-white/10'
                }`}
                title="网络与代理"
              >
                <ArrowDown
                  className={`w-3 h-3 shrink-0 text-white/85 ${visible ? 'animate-pulse' : ''}`}
                />
                <span className="tabular-nums">
                  {(!networkSpeed || networkSpeed <= 0) && Boolean(telemetry?.isSeeking)
                    ? '定位中'
                    : formatNetworkSpeed(networkSpeed)}
                </span>
                <span className="hidden lg:inline text-white/35">·</span>
                <span className={`hidden lg:inline font-sans text-[11px] font-semibold ${proxyBadge.cls}`}>
                  {proxyBadge.text}
                </span>
              </button>
            </div>

            {/* Center Zone: 弹幕控制区 (无底盒轻图标) */}
            <div className="flex items-center space-x-1 shrink-0">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleDanmaku();
                }}
                className={`px-2 py-1.5 rounded-lg text-xs font-semibold transition flex items-center space-x-1.5 cursor-pointer ${
                  danmakuVisible
                    ? 'text-white hover:bg-white/15'
                    : 'text-white/45 hover:text-white/85 hover:bg-white/10'
                }`}
                title="一键开关弹幕 (快捷键 D)"
              >
                {danmakuVisible ? (
                  <MessageSquare className="w-4 h-4" />
                ) : (
                  <MessageSquareOff className="w-4 h-4" />
                )}
                <span className="hidden md:inline">{danmakuVisible ? '弹幕' : '已关'}</span>
              </button>

              <button
                onClick={(e) => {
                  e.stopPropagation();
                  closeAllDropdowns();
                  onToggleDanmakuDrawer();
                }}
                className={`p-1.5 rounded-lg transition cursor-pointer flex items-center space-x-1 text-xs font-medium ${
                  isDanmakuDrawerOpen
                    ? 'bg-white/20 text-white'
                    : 'text-white/85 hover:text-white hover:bg-white/15'
                }`}
                title="弹幕设置"
              >
                <Sliders className="w-4 h-4" />
                {danmakuOffset !== undefined && danmakuOffset !== 0 && (
                  <span className="px-1 rounded font-mono text-[10px] tabular-nums font-semibold bg-white/20 text-white">
                    {danmakuOffset > 0 ? `+${danmakuOffset}s` : `${danmakuOffset}s`}
                  </span>
                )}
              </button>
            </div>

            {/* Right Zone: 片头片尾标记, 版本源, 倍速, 音轨, 字幕, 画质调校, 选集, 信息, 窗口, 全屏 */}
            <div className="flex items-center space-x-1 text-sm shrink-0">
              {/* Intro / Outro Segment Marking */}
              <div className="relative">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    const next = !showSkipMenu;
                    closeAllDropdowns();
                    setShowSkipMenu(next);
                  }}
                  className={`relative p-1.5 rounded-lg transition cursor-pointer ${
                    showSkipMenu || hasSkipSegments
                      ? 'bg-white/20 text-white'
                      : 'text-white/85 hover:text-white hover:bg-white/15'
                  }`}
                  title="标记片头结束与片尾开始"
                >
                  <Crosshair className="w-4 h-4" />
                  {hasSkipSegments && (
                    <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  )}
                </button>

                {showSkipMenu && (
                  <div className="absolute bottom-full mb-3 right-0 w-72 rounded-xl bg-[#141416]/[0.95] border border-white/15 p-2.5 space-y-2 z-40 [text-shadow:none]">
                    <div className="flex items-center justify-between px-1">
                      <span className="text-xs font-semibold text-white">片头片尾标记</span>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setShowSkipMenu(false);
                        }}
                        className="p-1 rounded-lg text-white/60 hover:text-white hover:bg-white/10 transition cursor-pointer"
                        title="关闭"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <SkipSegmentRow
                      label="片头结束"
                      value={skipSegments?.introEnd}
                      onMark={onMarkIntroEnd}
                      onClear={() => onClearSkipSegment?.('introEnd')}
                      onSeek={onSeek}
                    >
                      {skipSettings && onUpdateSkipSettings && (
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <span className="text-[11px] font-medium text-white/90 block">
                              自动跳过片头
                            </span>
                            <span className="text-[10px] text-white/50 block">
                              与播放器全局设置保持同步
                            </span>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={skipSettings.skipIntroEnabled}
                            onClick={(e) => {
                              e.stopPropagation();
                              onUpdateSkipSettings({
                                skipIntroEnabled: !skipSettings.skipIntroEnabled,
                              });
                            }}
                            className={`relative w-9 h-5 shrink-0 rounded-full transition cursor-pointer ${
                              skipSettings.skipIntroEnabled ? 'bg-white' : 'bg-white/[0.18]'
                            }`}
                            title={skipSettings.skipIntroEnabled ? '已开启自动跳过片头' : '已关闭自动跳过片头'}
                          >
                            <span
                              className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full transition-transform ${
                                skipSettings.skipIntroEnabled
                                  ? 'translate-x-4 bg-[#141416]'
                                  : 'translate-x-0 bg-white'
                              }`}
                            />
                          </button>
                        </div>
                      )}
                    </SkipSegmentRow>
                    <SkipSegmentRow
                      label="片尾开始"
                      value={skipSegments?.outroStart}
                      hint={
                        skipSegments?.outroOffsetFromEnd
                          ? `距结尾 ${formatTime(skipSegments.outroOffsetFromEnd)}`
                          : undefined
                      }
                      onMark={onMarkOutroStart}
                      onClear={() => onClearSkipSegment?.('outroStart')}
                      onSeek={onSeek}
                    >
                      {skipSettings && onUpdateSkipSettings && (
                        <>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-medium text-white/90">
                              片尾跳过提示
                            </span>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={skipSettings.skipOutroEnabled}
                              onClick={(e) => {
                                e.stopPropagation();
                                onUpdateSkipSettings({
                                  skipOutroEnabled: !skipSettings.skipOutroEnabled,
                                });
                              }}
                              className={`relative w-9 h-5 shrink-0 rounded-full transition cursor-pointer ${
                                skipSettings.skipOutroEnabled ? 'bg-white' : 'bg-white/[0.18]'
                              }`}
                              title={skipSettings.skipOutroEnabled ? '已开启片尾跳过提示' : '已关闭片尾跳过提示'}
                            >
                              <span
                                className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full transition-transform ${
                                  skipSettings.skipOutroEnabled
                                    ? 'translate-x-4 bg-[#141416]'
                                    : 'translate-x-0 bg-white'
                                }`}
                              />
                            </button>
                          </div>
                          {skipSettings.skipOutroEnabled && (
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[10px] text-white/55">
                                倒计时结束后
                              </span>
                              <div className="inline-flex rounded-lg bg-white/[0.06] p-0.5 border border-white/10">
                                {(
                                  [
                                    { id: 'ask' as const, label: '仅提示' },
                                    { id: 'auto' as const, label: '自动跳过' },
                                  ]
                                ).map((opt) => (
                                  <button
                                    key={opt.id}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onUpdateSkipSettings({ skipOutroAction: opt.id });
                                    }}
                                    className={`px-2 py-0.5 rounded-md text-[10px] font-semibold transition cursor-pointer ${
                                      skipSettings.skipOutroAction === opt.id
                                        ? 'bg-white text-[#1D1D1F]'
                                        : 'text-white/60 hover:text-white'
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </SkipSegmentRow>
                  </div>
                )}
              </div>

              {/* 多版本原画源快捷菜单 */}
              {availableMediaSources.length > 1 && onSelectMediaSource && (
                <div className="relative">
                  {(() => {
                    const activeSource = availableMediaSources.find(
                      (ms) => ms.Id === activeMediaSourceId
                    );
                    const activeMeta = activeSource ? formatMediaSourceMeta(activeSource) : null;
                    const shortLabel = activeMeta?.resolutionLabel || '版本';
                    return (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          const next = !showSourceMenu;
                          closeAllDropdowns();
                          setShowSourceMenu(next);
                        }}
                        className={`px-2 py-1 rounded-lg text-xs font-medium transition cursor-pointer flex items-center space-x-1 ${
                          showSourceMenu
                            ? 'bg-white/20 text-white'
                            : 'text-white/90 hover:text-white hover:bg-white/15'
                        }`}
                        title={`切换多版本原画片源（共 ${availableMediaSources.length} 个版本）`}
                      >
                        <Layers className="w-3.5 h-3.5 shrink-0" />
                        <span className="font-mono text-[11px]">{shortLabel}</span>
                        <span className="text-[10px] font-mono px-1 rounded bg-white/15 text-white/90">
                          {availableMediaSources.length}
                        </span>
                      </button>
                    );
                  })()}
                  {showSourceMenu && (
                    <div className="absolute bottom-full mb-3 right-0 bg-[#141416]/[0.95] border border-white/15 rounded-xl p-2 w-72 space-y-1 max-h-64 overflow-y-auto z-30 [text-shadow:none]">
                      <span className="text-[11px] font-semibold text-white/60 px-2 block mb-1">
                        切换版本（共 {availableMediaSources.length} 个）
                      </span>
                      {availableMediaSources.map((ms) => {
                        const isActive = activeMediaSourceId === ms.Id;
                        const meta = formatMediaSourceMeta(ms);
                        const specLine = [
                          meta.resolutionLabel,
                          meta.hdrLabel,
                          meta.containerLabel,
                          meta.sizeLabel,
                        ]
                          .filter(Boolean)
                          .join(' · ');
                        return (
                          <button
                            key={`${ms.ItemId || ''}-${ms.Id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectMediaSource(ms);
                              setShowSourceMenu(false);
                            }}
                            className={`w-full text-left px-3 py-2 rounded-lg text-xs transition cursor-pointer flex items-center justify-between gap-2 ${
                              isActive
                                ? 'bg-white text-[#1D1D1F]'
                                : 'hover:bg-white/10 text-white/85'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="font-semibold truncate">
                                {ms.Name || meta.resolutionLabel || meta.containerLabel || '默认版本'}
                              </div>
                              {specLine && (
                                <div
                                  className={`text-[10px] font-mono truncate mt-0.5 ${
                                    isActive ? 'text-[#1D1D1F]/70' : 'text-white/55'
                                  }`}
                                >
                                  {specLine}
                                </div>
                              )}
                            </div>
                            {isActive && (
                              <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-black/15 text-[#1D1D1F] font-bold">
                                当前
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Playback Speed Menu */}
              <div className="relative">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    const next = !showRateMenu;
                    closeAllDropdowns();
                    setShowRateMenu(next);
                  }}
                  className={`px-2 py-1 rounded-lg text-xs font-mono font-semibold transition cursor-pointer ${
                    showRateMenu
                      ? 'bg-white/20 text-white'
                      : 'text-white/90 hover:text-white hover:bg-white/15'
                  }`}
                  title="倍速选择 ([ / ] / \)"
                >
                  {playbackRate}x
                </button>
                {showRateMenu && (
                  <div className="absolute bottom-full mb-3 right-0 bg-[#141416]/[0.95] border border-white/15 rounded-xl p-1.5 w-24 space-y-1 z-30">
                    {rates.map((r) => (
                      <button
                        key={r}
                        onClick={(e) => {
                          e.stopPropagation();
                          onRateChange(r);
                          setShowRateMenu(false);
                        }}
                        className={`w-full text-center py-1.5 rounded-lg text-xs font-mono transition cursor-pointer ${
                          playbackRate === r
                            ? 'bg-white text-[#1D1D1F] font-bold'
                            : 'hover:bg-white/10 text-white/85'
                        }`}
                      >
                        {r}x
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Audio Track Selector */}
              {audioTracks.length > 0 && (
                <div className="relative">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = !showAudioMenu;
                      closeAllDropdowns();
                      setShowAudioMenu(next);
                    }}
                    className={`p-1.5 rounded-lg transition cursor-pointer ${
                      showAudioMenu
                        ? 'bg-white/20 text-white'
                        : 'text-white/85 hover:text-white hover:bg-white/15'
                    }`}
                    title="音轨切换 (快捷键 A)"
                  >
                    <AudioLines className="w-4 h-4" />
                  </button>
                  {showAudioMenu && (
                    <div className="absolute bottom-full mb-3 right-0 bg-[#141416]/[0.95] border border-white/15 rounded-xl p-2 w-64 space-y-1 max-h-56 overflow-y-auto z-30">
                      <span className="text-[11px] font-semibold text-white/60 px-2 block mb-1">
                        音轨选择
                      </span>
                      {audioTracks.map((track) => (
                        <button
                          key={track.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectAudioTrack(track.id);
                            setShowAudioMenu(false);
                          }}
                          className={`w-full text-left px-3 py-2 rounded-lg text-xs transition truncate cursor-pointer ${
                            selectedAudioId === track.id
                              ? 'bg-white text-[#1D1D1F] font-semibold'
                              : 'hover:bg-white/10 text-white/85'
                          }`}
                        >
                          {track.title}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Subtitle Track Selector */}
              {subtitleTracks.length > 0 && (
                <div className="relative">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = !showSubtitleMenu;
                      closeAllDropdowns();
                      setShowSubtitleMenu(next);
                    }}
                    className={`p-1.5 rounded-lg transition cursor-pointer relative ${
                      showSubtitleMenu || selectedSubtitleId || selectedSecondarySubtitleId
                        ? 'bg-white/20 text-white'
                        : 'text-white/85 hover:text-white hover:bg-white/15'
                    }`}
                    title="字幕切换 (快捷键 C)"
                  >
                    <Subtitles className="w-4 h-4" />
                    {selectedSecondarySubtitleId && (
                      <span className="absolute -top-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-white text-[#1D1D1F] text-[9px] font-bold flex items-center justify-center">
                        2
                      </span>
                    )}
                  </button>
                  {showSubtitleMenu && (
                    <div className="absolute bottom-full mb-3 right-0 bg-[#141416]/[0.95] border border-white/15 rounded-xl p-2 w-64 space-y-1 max-h-60 overflow-y-auto z-30">
                      <span className="text-[11px] font-semibold text-white/60 px-2 block mb-1">
                        字幕选择
                      </span>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectSubtitleTrack(null);
                          setShowSubtitleMenu(false);
                        }}
                        className={`w-full text-left px-3 py-2 rounded-lg text-xs transition cursor-pointer ${
                          selectedSubtitleId === null
                            ? 'bg-white text-[#1D1D1F] font-semibold'
                            : 'hover:bg-white/10 text-white/85'
                        }`}
                      >
                        关闭字幕
                      </button>
                      {subtitleTracks.map((track) => {
                        const isActive = selectedSubtitleId === track.id;
                        const codecBadge = formatSubtitleCodecLabel(track.codec);
                        return (
                          <button
                            key={track.id}
                            title={track.title}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectSubtitleTrack(track.id);
                              setShowSubtitleMenu(false);
                            }}
                            className={`w-full text-left px-3 py-2 rounded-lg text-xs transition flex items-center justify-between gap-2 cursor-pointer ${
                              isActive
                                ? 'bg-white text-[#1D1D1F] font-semibold'
                                : 'hover:bg-white/10 text-white/85'
                            }`}
                          >
                            <span className="truncate min-w-0">{track.title}</span>
                            {(track.isExternal || codecBadge) && (
                              <span className="flex items-center gap-1 shrink-0">
                                {track.isExternal && (
                                  <span
                                    className={`px-1 py-0.5 rounded text-[10px] leading-none font-medium ${
                                      isActive
                                        ? 'bg-black/10 text-[#1D1D1F]/80'
                                        : 'bg-sky-400/20 text-sky-300'
                                    }`}
                                  >
                                    外挂
                                  </span>
                                )}
                                {codecBadge && (
                                  <span
                                    className={`px-1 py-0.5 rounded text-[10px] leading-none font-mono ${
                                      isActive
                                        ? 'bg-black/10 text-[#1D1D1F]/75'
                                        : 'bg-white/10 text-white/60'
                                    }`}
                                  >
                                    {codecBadge}
                                  </span>
                                )}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* 画质、硬解与音字幕 Pro 调校面板开关 */}
              {onToggleVideoProPanel && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    closeAllDropdowns();
                    onToggleVideoProPanel();
                  }}
                  className={`p-1.5 rounded-lg transition cursor-pointer ${
                    isVideoProPanelOpen
                      ? 'bg-white/20 text-amber-300'
                      : 'text-amber-300/90 hover:text-amber-200 hover:bg-white/15'
                  }`}
                  title="画面、音频与字幕设置"
                >
                  <Sparkles className="w-4 h-4" />
                </button>
              )}

              {/* Episode Drawer Shortcut */}
              {onToggleEpisodeDrawer && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    closeAllDropdowns();
                    onToggleEpisodeDrawer();
                  }}
                  className={`p-1.5 rounded-lg transition cursor-pointer ${
                    isEpisodeDrawerOpen
                      ? 'bg-white/20 text-white'
                      : 'text-white/85 hover:text-white hover:bg-white/15'
                  }`}
                  title="分集与片源版本"
                >
                  <ListVideo className="w-4 h-4" />
                </button>
              )}

              {/* Playback Info Modal Trigger */}
              {onTogglePlaybackInfo && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    closeAllDropdowns();
                    onTogglePlaybackInfo();
                  }}
                  className={`p-1.5 rounded-lg transition cursor-pointer ${
                    isPlaybackInfoOpen
                      ? 'bg-white/20 text-white'
                      : 'text-white/85 hover:text-white hover:bg-white/15'
                  }`}
                  title="播放详情 (I)"
                >
                  <Info className="w-4 h-4" />
                </button>
              )}

              {/* Window Mode Toggle */}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleWindowMode();
                }}
                className="p-1.5 rounded-lg text-white/85 hover:text-white hover:bg-white/15 transition cursor-pointer"
                title={
                  isFullscreen
                    ? '恢复窗口 (退出全屏)'
                    : isMaximized
                    ? '还原窗口'
                    : '最大化窗口'
                }
              >
                <AppWindow className="w-4 h-4" />
              </button>

              {/* Fullscreen Toggle */}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleFullscreen();
                }}
                className="p-1.5 rounded-lg text-white/85 hover:text-white hover:bg-white/15 transition cursor-pointer"
                title={isFullscreen ? '退出全屏 (F / Esc)' : '全屏 (F)'}
              >
                {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export const PlayerOsd = React.memo(PlayerOsdComponent);
export default PlayerOsd;
