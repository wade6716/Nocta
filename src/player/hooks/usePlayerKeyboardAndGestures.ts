import { useCallback, useEffect, useRef } from 'react';
import type React from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { EmbyItem } from '../../api/embyClient';
import { isTauriEnvironment } from '../../api/http';

export interface PlayerContextMenuState {
  visible: boolean;
  x: number;
  y: number;
}

export interface UsePlayerKeyboardAndGesturesOptions<TPanel extends string> {
  activePanel: TPanel;
  setActivePanel: React.Dispatch<React.SetStateAction<TPanel>>;
  isAnyPanelOpen: boolean;
  isProxyModalOpen: boolean;
  setIsProxyModalOpen: React.Dispatch<React.SetStateAction<boolean>>;
  isDanmuServerModalOpen: boolean;
  setIsDanmuServerModalOpen: React.Dispatch<React.SetStateAction<boolean>>;
  isServerUaModalOpen: boolean;
  setIsServerUaModalOpen: React.Dispatch<React.SetStateAction<boolean>>;
  pendingUaSwitch: string | null;
  setPendingUaSwitch: React.Dispatch<React.SetStateAction<string | null>>;
  contextMenu: PlayerContextMenuState;
  setContextMenu: React.Dispatch<React.SetStateAction<PlayerContextMenuState>>;
  setIsOsdVisible: React.Dispatch<React.SetStateAction<boolean>>;
  setFastForwardRate: React.Dispatch<React.SetStateAction<number | null>>;
  paused: boolean;
  volume: number;
  playbackRate: number;
  longPressSpeed: number;
  isLoadingVideo: boolean;
  videoError: string | null;
  engineType: 'mpv' | 'html5';
  isFullscreen: boolean;
  isPinned: boolean;
  nextEpisode: EmbyItem | null;
  prevEpisode: EmbyItem | null;
  handleTogglePlay: (fromKeyboard?: boolean) => void;
  handleSeekDelta: (delta: number) => void;
  handleVolumeChange: (val: number, showHud?: boolean) => void;
  handleRateChange: (rate: number, showHud?: boolean) => void;
  handleStepRate: (dir: 'up' | 'down' | 'reset') => void;
  handleFrameStep: (dir: 'forward' | 'backward') => void;
  handleToggleDanmakuWithHud: () => void;
  handleAdjustDanmakuOffset: (delta: number) => void;
  handleAdjustSubDelay: (delta: number) => void;
  handleCycleSubtitle: () => void;
  handleCycleAudio: () => void;
  handleSkipIntro: () => void;
  handleTogglePin: () => void;
  handleTakeScreenshot: () => void;
  handleToggleFullscreen: () => void;
  handleBack: () => void;
  switchToEpisode: (targetEp: EmbyItem) => void | Promise<void>;
}

/**
 * 播放器鼠标闲置自动隐藏 OSD、视频面点击/双击/滚轮/右键手势，
 * 以及全局键盘快捷键（含长按 → 临时倍速、弹窗屏蔽与 macOS 系统组合键放行）。
 */
export function usePlayerKeyboardAndGestures<TPanel extends string>(
  opts: UsePlayerKeyboardAndGesturesOptions<TPanel>
) {
  const {
    activePanel,
    setActivePanel,
    isAnyPanelOpen,
    isProxyModalOpen,
    setIsProxyModalOpen,
    isDanmuServerModalOpen,
    setIsDanmuServerModalOpen,
    isServerUaModalOpen,
    setIsServerUaModalOpen,
    pendingUaSwitch,
    setPendingUaSwitch,
    contextMenu,
    setContextMenu,
    setIsOsdVisible,
    setFastForwardRate,
    paused,
    volume,
    playbackRate,
    longPressSpeed,
    isLoadingVideo,
    videoError,
    engineType,
    isFullscreen,
    isPinned,
    nextEpisode,
    prevEpisode,
    handleTogglePlay,
    handleSeekDelta,
    handleVolumeChange,
    handleRateChange,
    handleStepRate,
    handleFrameStep,
    handleToggleDanmakuWithHud,
    handleAdjustDanmakuOffset,
    handleAdjustSubDelay,
    handleCycleSubtitle,
    handleCycleAudio,
    handleSkipIntro,
    handleTogglePin,
    handleTakeScreenshot,
    handleToggleFullscreen,
    handleBack,
    switchToEpisode,
  } = opts;

  const handlersRef = useRef({
    handleTogglePlay,
    handleSeekDelta,
    handleVolumeChange,
    handleRateChange,
    handleStepRate,
    handleFrameStep,
    handleToggleDanmakuWithHud,
    handleAdjustDanmakuOffset,
    handleAdjustSubDelay,
    handleCycleSubtitle,
    handleCycleAudio,
    handleSkipIntro,
    handleTogglePin,
    handleTakeScreenshot,
    handleToggleFullscreen,
    handleBack,
    switchToEpisode,
  });
  handlersRef.current = {
    handleTogglePlay,
    handleSeekDelta,
    handleVolumeChange,
    handleRateChange,
    handleStepRate,
    handleFrameStep,
    handleToggleDanmakuWithHud,
    handleAdjustDanmakuOffset,
    handleAdjustSubDelay,
    handleCycleSubtitle,
    handleCycleAudio,
    handleSkipIntro,
    handleTogglePin,
    handleTakeScreenshot,
    handleToggleFullscreen,
    handleBack,
    switchToEpisode,
  };

  const clickTimerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const isOsdHoveredRef = useRef(false);
  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);
  const lastNativeMousePosRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressActiveRef = useRef(false);
  const preLongPressRateRef = useRef(1.0);

  // Mouse inactivity auto-hide OSD (defer while pointer hovers interactive top/bottom OSD bars)
  const resetHideTimer = useCallback(() => {
    setIsOsdVisible(true);
    document.body.style.cursor = 'default';

    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }

    if (!isAnyPanelOpen && !paused && !isLoadingVideo && !videoError && !isOsdHoveredRef.current) {
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        setIsOsdVisible(false);
        document.body.style.cursor = 'none';
      }, 3500);
    }
  }, [isAnyPanelOpen, paused, isLoadingVideo, videoError, setIsOsdVisible]);

  const resetHideTimerRef = useRef(resetHideTimer);
  resetHideTimerRef.current = resetHideTimer;

  const setOsdHovered = useCallback(
    (hovered: boolean) => {
      if (isOsdHoveredRef.current === hovered) return;
      isOsdHoveredRef.current = hovered;
      if (hovered) {
        if (hideTimerRef.current) {
          window.clearTimeout(hideTimerRef.current);
          hideTimerRef.current = null;
        }
        setIsOsdVisible(true);
        document.body.style.cursor = 'default';
      } else {
        resetHideTimer();
      }
    },
    [resetHideTimer, setIsOsdVisible]
  );

  useEffect(() => {
    const handlePointerOrMouseMove = (e: MouseEvent | PointerEvent) => {
      const prev = lastMousePosRef.current;
      if (prev && prev.x === e.clientX && prev.y === e.clientY) {
        return;
      }
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };
      resetHideTimer();
    };
    const handleDocumentMouseLeave = () => {
      if (isOsdHoveredRef.current) {
        isOsdHoveredRef.current = false;
        resetHideTimer();
      }
    };
    window.addEventListener('mousemove', handlePointerOrMouseMove);
    window.addEventListener('pointermove', handlePointerOrMouseMove);
    document.addEventListener('mouseleave', handleDocumentMouseLeave);
    resetHideTimer();

    return () => {
      window.removeEventListener('mousemove', handlePointerOrMouseMove);
      window.removeEventListener('pointermove', handlePointerOrMouseMove);
      document.removeEventListener('mouseleave', handleDocumentMouseLeave);
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      document.body.style.cursor = 'default';
    };
  }, [resetHideTimer]);

  // macOS 透明 WKWebView 在 OSD 自动隐藏后视频区域 alpha=0，WindowServer 会跳过 mouseMoved 派发；
  // 订阅原生 NSEvent 鼠标移动桥接事件，确保移动鼠标立即可唤醒 OSD 与光标。
  useEffect(() => {
    const isMacDesktop =
      typeof navigator !== 'undefined' &&
      /macintosh|mac os x|macintel/i.test(`${navigator.platform || ''} ${navigator.userAgent || ''}`);
    if (!isTauriEnvironment() || !isMacDesktop) return;

    let cancelled = false;
    let unlisten: UnlistenFn | null = null;

    listen<{ x: number; y: number }>('nocta://player-mouse-move', (event) => {
      if (cancelled) return;
      const payload = event.payload;
      if (!payload || typeof payload.x !== 'number' || typeof payload.y !== 'number') {
        return;
      }
      const prev = lastNativeMousePosRef.current;
      if (prev && prev.x === payload.x && prev.y === payload.y) {
        return;
      }
      lastNativeMousePosRef.current = { x: payload.x, y: payload.y };
      resetHideTimerRef.current();
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      lastNativeMousePosRef.current = null;
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (clickTimerRef.current) {
        window.clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
      if (longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    };
  }, []);

  const handleVideoClick = () => {
    if (contextMenu.visible) {
      setContextMenu((prev) => ({ ...prev, visible: false }));
      return;
    }
    if (activePanel !== 'none') {
      setActivePanel('none' as TPanel);
      return;
    }
    if (clickTimerRef.current) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    } else {
      clickTimerRef.current = window.setTimeout(() => {
        handlersRef.current.handleTogglePlay();
        clickTimerRef.current = null;
      }, 240);
    }
  };

  const handleVideoDoubleClick = (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (activePanel !== 'none') {
      setActivePanel('none' as TPanel);
      return;
    }
    if (clickTimerRef.current) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    handlersRef.current.handleToggleFullscreen();
  };

  const handleVideoWheel = (e: React.WheelEvent) => {
    if (isAnyPanelOpen || isLoadingVideo || videoError) return;
    if (Math.abs(e.deltaY) < 2) return;
    const up = e.deltaY < 0;
    if (e.shiftKey) {
      handlersRef.current.handleSeekDelta(up ? 5 : -5);
    } else {
      handlersRef.current.handleVolumeChange(volume + (up ? 5 : -5), true);
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      visible: true,
      x: e.clientX,
      y: e.clientY,
    });
  };

  // Global Keyboard Shortcuts（支持无打扰 Mini HUD 与长按 → 临时倍速）
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const h = handlersRef.current;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement)?.tagName)) {
        return;
      }

      // 模态确认/配置弹窗开启时屏蔽所有播放器快捷键，避免 Space / 方向键 / F 等劫持弹窗按钮或误触发控制
      if (
        pendingUaSwitch !== null ||
        isServerUaModalOpen ||
        isProxyModalOpen ||
        isDanmuServerModalOpen
      ) {
        if (e.code === 'Escape') {
          e.preventDefault();
          if (pendingUaSwitch !== null) {
            setPendingUaSwitch(null);
          } else if (isDanmuServerModalOpen) {
            setIsDanmuServerModalOpen(false);
          } else if (isServerUaModalOpen) {
            setIsServerUaModalOpen(false);
          } else if (isProxyModalOpen) {
            setIsProxyModalOpen(false);
          }
        }
        return;
      }

      // 放行系统组合键（如 macOS Ctrl+←/→ 切换桌面、Cmd+H/Q/M 等），避免误触发快进或静音
      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }

      // 优先允许 ? 呼出/关闭快捷键清单
      if (e.key === '?' || (e.shiftKey && e.code === 'Slash')) {
        e.preventDefault();
        setActivePanel((prev) => (prev === 'shortcuts' ? ('none' as TPanel) : ('shortcuts' as TPanel)));
        return;
      }

      switch (e.code) {
        case 'Space':
          e.preventDefault();
          h.handleTogglePlay(true);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          h.handleSeekDelta(-5);
          break;
        case 'ArrowRight':
          e.preventDefault();
          if (e.repeat) break;
          if (!longPressActiveRef.current && !longPressTimerRef.current) {
            preLongPressRateRef.current = playbackRate;
            longPressTimerRef.current = window.setTimeout(() => {
              longPressTimerRef.current = null;
              longPressActiveRef.current = true;
              setFastForwardRate(longPressSpeed);
              handlersRef.current.handleRateChange(longPressSpeed, false);
            }, 280);
          }
          break;
        case 'ArrowUp':
          e.preventDefault();
          h.handleVolumeChange(volume + 5, true);
          break;
        case 'ArrowDown':
          e.preventDefault();
          h.handleVolumeChange(volume - 5, true);
          break;
        case 'KeyM':
          e.preventDefault();
          h.handleVolumeChange(volume > 0 ? 0 : 100, true);
          break;
        case 'BracketLeft':
          e.preventDefault();
          h.handleStepRate('down');
          break;
        case 'BracketRight':
          e.preventDefault();
          h.handleStepRate('up');
          break;
        case 'Backslash':
          e.preventDefault();
          h.handleStepRate('reset');
          break;
        case 'Period':
          if (!isLoadingVideo && engineType === 'mpv') {
            e.preventDefault();
            h.handleFrameStep('forward');
          }
          break;
        case 'Comma':
          if (!isLoadingVideo && engineType === 'mpv') {
            e.preventDefault();
            h.handleFrameStep('backward');
          }
          break;
        case 'KeyD':
          e.preventDefault();
          h.handleToggleDanmakuWithHud();
          break;
        case 'KeyG':
          e.preventDefault();
          h.handleAdjustDanmakuOffset(-0.5);
          break;
        case 'KeyH':
          e.preventDefault();
          h.handleAdjustDanmakuOffset(0.5);
          break;
        case 'KeyZ':
          e.preventDefault();
          h.handleAdjustSubDelay(-0.5);
          break;
        case 'KeyX':
          e.preventDefault();
          h.handleAdjustSubDelay(0.5);
          break;
        case 'KeyC':
          e.preventDefault();
          h.handleCycleSubtitle();
          break;
        case 'KeyA':
          e.preventDefault();
          h.handleCycleAudio();
          break;
        case 'KeyL':
          e.preventDefault();
          h.handleSkipIntro();
          break;
        case 'KeyN':
          if (nextEpisode) {
            e.preventDefault();
            void h.switchToEpisode(nextEpisode);
          }
          break;
        case 'KeyP':
          if (prevEpisode) {
            e.preventDefault();
            void h.switchToEpisode(prevEpisode);
          }
          break;
        case 'KeyT':
          e.preventDefault();
          h.handleTogglePin();
          break;
        case 'KeyS':
          e.preventDefault();
          h.handleTakeScreenshot();
          break;
        case 'KeyF':
          e.preventDefault();
          if (e.repeat) break;
          h.handleToggleFullscreen();
          break;
        case 'KeyI':
          e.preventDefault();
          setActivePanel((prev) => (prev === 'info' ? ('none' as TPanel) : ('info' as TPanel)));
          break;
        case 'Escape':
          if (pendingUaSwitch !== null) {
            setPendingUaSwitch(null);
          } else if (contextMenu.visible) {
            setContextMenu((prev) => ({ ...prev, visible: false }));
          } else if (isServerUaModalOpen) {
            setIsServerUaModalOpen(false);
          } else if (isProxyModalOpen) {
            setIsProxyModalOpen(false);
          } else if (activePanel !== 'none') {
            setActivePanel('none' as TPanel);
          } else if (isFullscreen) {
            h.handleToggleFullscreen();
          } else {
            h.handleBack();
          }
          break;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (
        (pendingUaSwitch !== null ||
          isServerUaModalOpen ||
          isProxyModalOpen ||
          isDanmuServerModalOpen) &&
        !longPressTimerRef.current &&
        !longPressActiveRef.current
      ) {
        return;
      }
      if (e.code === 'ArrowRight') {
        if (longPressTimerRef.current) {
          window.clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
          handlersRef.current.handleSeekDelta(5);
        } else if (longPressActiveRef.current) {
          longPressActiveRef.current = false;
          setFastForwardRate(null);
          handlersRef.current.handleRateChange(preLongPressRateRef.current, false);
        }
      }
    };

    const handleWindowBlur = () => {
      if (longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      if (longPressActiveRef.current) {
        longPressActiveRef.current = false;
        setFastForwardRate(null);
        handlersRef.current.handleRateChange(preLongPressRateRef.current, false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [
    paused,
    volume,
    playbackRate,
    longPressSpeed,
    nextEpisode,
    prevEpisode,
    isFullscreen,
    activePanel,
    isProxyModalOpen,
    isDanmuServerModalOpen,
    isServerUaModalOpen,
    pendingUaSwitch,
    contextMenu.visible,
    isLoadingVideo,
    videoError,
    engineType,
    isPinned,
    setActivePanel,
    setContextMenu,
    setFastForwardRate,
    setIsProxyModalOpen,
    setIsDanmuServerModalOpen,
    setIsServerUaModalOpen,
    setPendingUaSwitch,
  ]);

  return {
    resetHideTimer,
    setOsdHovered,
    handleVideoClick,
    handleVideoDoubleClick,
    handleVideoWheel,
    handleContextMenu,
  };
}
