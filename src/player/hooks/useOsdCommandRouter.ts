import { useRef } from 'react';
import type React from 'react';
import type { EmbyItem, EmbyMediaSource } from '../../api/embyClient';
import type { OsdCommand } from '../osdOverlaySync';
import type { StreamProxyOverride, VideoAspectPreset } from '../types';
import { useAuthStore } from '../../stores/useAuthStore';
import { useDanmuStore } from '../../stores/useDanmuStore';
import { usePlayerStore, type PlayerPreferences, type SkipSettings } from '../../stores/usePlayerStore';
import type { RawDanmuComment } from '../../api/danmuClient';

export interface UseOsdCommandRouterOptions {
  volume: number;
  playbackRate: number;
  playerPreferences: PlayerPreferences;
  proxyOverride: StreamProxyOverride;
  layoutKey: string;
  currentLayoutBottomAlign: boolean;
  episodes: EmbyItem[];
  nextEpisode: EmbyItem | null;
  prevEpisode: EmbyItem | null;
  availableMediaSources: EmbyMediaSource[];
  applyingOverlayPatchRef: React.MutableRefObject<boolean>;
  applyingOverlayDanmuPatchRef: React.MutableRefObject<boolean>;
  setFastForwardRate: React.Dispatch<React.SetStateAction<number | null>>;
  setOverlayOsdVisible: React.Dispatch<React.SetStateAction<boolean>>;
  setOsdSafeMaxSubPos: React.Dispatch<React.SetStateAction<number>>;
  setIsSubPosPreviewing: React.Dispatch<React.SetStateAction<boolean>>;
  setDurationAlert: React.Dispatch<React.SetStateAction<string | null>>;
  setCancelAutoNext: React.Dispatch<React.SetStateAction<boolean>>;
  setAutoNextCountdown: React.Dispatch<React.SetStateAction<number | null>>;
  handleTogglePlay: () => void;
  handleSeek: (seconds: number) => void;
  handleSeekDelta: (delta: number) => void;
  handleVolumeChange: (val: number, showHud?: boolean) => void;
  handleRateChange: (rate: number, showHud?: boolean) => void;
  handleStepRate: (dir: 'up' | 'down' | 'reset') => void;
  handleFrameStep: (dir: 'forward' | 'backward') => void;
  handleToggleDanmakuWithHud: () => void;
  handleAdjustDanmakuOffset: (delta: number) => void;
  handleApplyRecommendedDanmakuOffset: (offset: number, applyToSeries?: boolean) => void;
  handleSwitchBestBackupLine: () => void;
  handleDismissStallHint: () => void;
  handleApplyLedgerResume: () => void;
  handleDismissLedgerResume: () => void;
  handleQuickMkvSlice: () => void;
  handlePlayFromStart: () => void;
  handleStartRelay: () => void;
  handleAdjustSubDelay: (delta: number) => void;
  handleToggleFullscreen: () => void;
  handleToggleWindowMode: () => void;
  handleBack: () => void;
  handleHome: () => void;
  handleSelectAudioTrack: (id: string | null) => void;
  handleCycleAudio: () => void;
  handleSelectSubtitleTrack: (id: string | null) => void;
  handleCycleSubtitle: () => void;
  handleSelectSecondarySubtitleTrack: (id: string | null) => void;
  handleMarkIntroEnd: (seconds?: number) => void;
  handleMarkOutroStart: (seconds?: number) => void;
  handleClearSkipSegment: (field: 'introEnd' | 'outroStart') => void;
  updateSkipSettings: (patch: Partial<SkipSettings>) => void;
  updatePlayerPreferences: (patch: Partial<PlayerPreferences>) => void;
  handleSkipIntro: () => void;
  handleSkipOutro: () => void;
  handleCancelOutro: () => void;
  handleTakeScreenshot: () => void;
  handleSetAbLoop: (point: 'a' | 'b' | 'clear') => void;
  handleHotReloadStreamWithProxy: (mode: StreamProxyOverride) => void;
  handleCommentsLoaded: (
    comments: RawDanmuComment[],
    sourceDuration?: number,
    meta?: {
      animeTitle: string;
      episodeTitle: string;
      episodeId: number | string;
      sources?: import('../../api/danmuClient').DanmuCommentSourceBreakdown[];
      suggestedOffset?: number;
    }
  ) => void;
  handleToggleDanmuSource?: (platform: string) => void;
  triggerDanmakuLoad: (force?: boolean) => void;
  handleSelectSeasonInDrawer: (seasonId: string) => void;
  switchToEpisode: (targetEp: EmbyItem) => void | Promise<void>;
  switchMediaSource: (ms: EmbyMediaSource) => void | Promise<void>;
  setVideoLayout: (key: string, patch: { bottomAlign?: boolean; verticalOffset?: number }) => void;
}

/**
 * macOS 全屏独立透明 OSD 浮层指令路由器。
 * 所有持久化写入、引擎控制与 Emby API 调用均在此由主窗口统一执行。
 */
export function useOsdCommandRouter(opts: UseOsdCommandRouterOptions) {
  const preOverlayTempRateRef = useRef<number | null>(null);

  const handleOsdCommand = (cmd: OsdCommand) => {
    switch (cmd.type) {
      case 'toggle-play':
        opts.handleTogglePlay();
        break;
      case 'seek':
        opts.handleSeek(cmd.seconds);
        break;
      case 'seek-delta':
        opts.handleSeekDelta(cmd.delta);
        break;
      case 'volume':
        opts.handleVolumeChange(cmd.volume);
        break;
      case 'volume-delta':
        opts.handleVolumeChange(opts.volume + cmd.delta, true);
        break;
      case 'toggle-mute':
        opts.handleVolumeChange(opts.volume > 0 ? 0 : 100, true);
        break;
      case 'rate':
        opts.handleRateChange(cmd.rate);
        break;
      case 'rate-step':
        opts.handleStepRate(cmd.direction);
        break;
      case 'rate-temp':
        if (cmd.rate !== null) {
          if (preOverlayTempRateRef.current === null) {
            preOverlayTempRateRef.current = opts.playbackRate;
          }
          opts.setFastForwardRate(cmd.rate);
          opts.handleRateChange(cmd.rate, false);
        } else {
          opts.setFastForwardRate(null);
          if (preOverlayTempRateRef.current !== null) {
            const restore = preOverlayTempRateRef.current;
            preOverlayTempRateRef.current = null;
            opts.handleRateChange(restore, false);
          }
        }
        break;
      case 'frame-step':
        opts.handleFrameStep(cmd.direction);
        break;
      case 'toggle-danmaku':
        opts.handleToggleDanmakuWithHud();
        break;
      case 'toggle-danmu-source':
        opts.handleToggleDanmuSource?.(cmd.platform);
        break;
      case 'danmaku-offset-delta':
        opts.handleAdjustDanmakuOffset(cmd.delta);
        break;
      case 'apply-recommended-danmaku-offset':
        opts.handleApplyRecommendedDanmakuOffset(cmd.offset, cmd.applyToSeries);
        break;
      case 'sub-delay-delta':
        opts.handleAdjustSubDelay(cmd.delta);
        break;
      case 'osd-visibility':
        opts.setOverlayOsdVisible(cmd.visible);
        if (typeof cmd.safeMaxSubPos === 'number') {
          opts.setOsdSafeMaxSubPos(cmd.safeMaxSubPos);
        }
        break;
      case 'sub-pos-preview':
        opts.setIsSubPosPreviewing(Boolean(cmd.active));
        break;
      case 'toggle-fullscreen':
        opts.handleToggleFullscreen();
        break;
      case 'toggle-window-mode':
        opts.handleToggleWindowMode();
        break;
      case 'back':
        opts.handleBack();
        break;
      case 'home':
        opts.handleHome();
        break;
      case 'select-audio':
        opts.handleSelectAudioTrack(cmd.id);
        break;
      case 'cycle-audio':
        opts.handleCycleAudio();
        break;
      case 'select-subtitle':
        opts.handleSelectSubtitleTrack(cmd.id);
        break;
      case 'cycle-subtitle':
        opts.handleCycleSubtitle();
        break;
      case 'select-secondary-subtitle':
        opts.handleSelectSecondarySubtitleTrack(cmd.id);
        break;
      case 'mark-intro-end':
        opts.handleMarkIntroEnd(cmd.seconds);
        break;
      case 'mark-outro-start':
        opts.handleMarkOutroStart(cmd.seconds);
        break;
      case 'clear-skip':
        opts.handleClearSkipSegment(cmd.field);
        break;
      case 'update-skip-settings':
        opts.updateSkipSettings(cmd.patch);
        break;
      case 'set-seek-step':
        opts.updatePlayerPreferences({ seekStepSeconds: cmd.seconds });
        break;
      case 'skip-intro':
        opts.handleSkipIntro();
        break;
      case 'skip-outro':
        opts.handleSkipOutro();
        break;
      case 'cancel-outro':
        opts.handleCancelOutro();
        break;
      case 'screenshot':
        opts.handleTakeScreenshot();
        break;
      case 'toggle-remaining-time':
        opts.updatePlayerPreferences({
          showRemainingTime: !opts.playerPreferences.showRemainingTime,
        });
        break;
      case 'set-ab-loop':
        opts.handleSetAbLoop(cmd.point);
        break;
      case 'sync-player-store':
        opts.applyingOverlayPatchRef.current = true;
        try {
          usePlayerStore.getState().applyRemoteStoreSnapshot(cmd.patch, true);
        } finally {
          opts.applyingOverlayPatchRef.current = false;
        }
        break;
      case 'sync-danmu-store':
        opts.applyingOverlayDanmuPatchRef.current = true;
        try {
          useDanmuStore.getState().syncServersFromRemote(cmd.servers, cmd.activeServerId, true);
        } finally {
          opts.applyingOverlayDanmuPatchRef.current = false;
        }
        break;
      case 'sync-proxy-config':
        useAuthStore.getState().updateGlobalProxyConfig(cmd.config);
        opts.handleHotReloadStreamWithProxy(opts.proxyOverride);
        break;
      case 'comments-loaded':
        opts.handleCommentsLoaded(cmd.comments, cmd.sourceDuration, cmd.meta);
        break;
      case 're-auto-match':
        opts.triggerDanmakuLoad(true);
        break;
      case 'dismiss-duration-alert':
        opts.setDurationAlert(null);
        break;
      case 'select-season':
        opts.handleSelectSeasonInDrawer(cmd.seasonId);
        break;
      case 'select-episode': {
        const ep = opts.episodes.find((e) => e.Id === cmd.episodeId);
        if (ep) void opts.switchToEpisode(ep);
        break;
      }
      case 'next-episode':
        if (opts.nextEpisode) void opts.switchToEpisode(opts.nextEpisode);
        break;
      case 'prev-episode':
        if (opts.prevEpisode) void opts.switchToEpisode(opts.prevEpisode);
        break;
      case 'cancel-auto-next':
        opts.setCancelAutoNext(true);
        opts.setAutoNextCountdown(null);
        break;
      case 'select-media-source': {
        const ms = opts.availableMediaSources.find((m) => m.Id === cmd.mediaSourceId);
        if (ms) void opts.switchMediaSource(ms);
        break;
      }
      case 'change-proxy-override':
        opts.handleHotReloadStreamWithProxy(cmd.mode);
        break;
      case 'reload-stream':
        opts.handleHotReloadStreamWithProxy(opts.proxyOverride);
        break;
      case 'switch-best-backup-line':
        opts.handleSwitchBestBackupLine();
        break;
      case 'dismiss-stall-hint':
        opts.handleDismissStallHint();
        break;
      case 'apply-ledger-resume':
        opts.handleApplyLedgerResume();
        break;
      case 'dismiss-ledger-resume':
        opts.handleDismissLedgerResume();
        break;
      case 'quick-mkv-slice':
        opts.handleQuickMkvSlice();
        break;
      case 'play-from-start':
        opts.handlePlayFromStart();
        break;
      case 'start-relay':
        opts.handleStartRelay();
        break;
      case 'toggle-bottom-align':
        if (opts.layoutKey) {
          opts.setVideoLayout(opts.layoutKey, { bottomAlign: !opts.currentLayoutBottomAlign });
        }
        break;
      case 'cycle-aspect': {
        const order: VideoAspectPreset[] = ['auto', '16:9', '21:9', '4:3', 'fill'];
        const next = order[(order.indexOf(opts.playerPreferences.videoAspect) + 1) % order.length];
        opts.updatePlayerPreferences({ videoAspect: next });
        break;
      }
    }
  };

  const resetOverlayTempRate = () => {
    if (preOverlayTempRateRef.current !== null) {
      const restore = preOverlayTempRateRef.current;
      preOverlayTempRateRef.current = null;
      opts.setFastForwardRate(null);
      opts.handleRateChange(restore, false);
    }
  };

  return { handleOsdCommand, resetOverlayTempRate };
}
