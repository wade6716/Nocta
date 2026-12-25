import type { EmbyChapter, EmbyItem, EmbyMediaSource, MappedTrack } from '../api/embyClient';
import type { FormattedDanmakuItem, RawDanmuComment } from '../api/danmuClient';
import type { DanmakuAlignmentSuggestion, DanmakuPeakPhrase } from './danmakuWorkerCore';
import type { ProxyConfig } from '../api/http';
import type { SavedServer } from '../stores/useAuthStore';
import type { DanmuServerEntry } from '../stores/useDanmuStore';
import type { PlayerOverlayStorePatch, SkipSegments, SkipSettings } from '../stores/usePlayerStore';
import type { ResolvedTheme } from '../stores/useThemeStore';
import type { PlayerResumeSuggestion } from '../services/watchHistoryLedger';
import type {
  NextEpisodePreloadStatus,
  PlayerTelemetry,
  ResolvedStreamProxyInfo,
  StreamProxyOverride,
} from './types';
import type { MiniHudIconType } from '../components/player/MiniActionHud';
import type { MkvCuesStatus } from './playbackStateGuard';

export const OSD_OVERLAY_SYNC_EVENT = 'osd:sync';
export const OSD_OVERLAY_TICK_EVENT = 'osd:tick';
export const OSD_OVERLAY_COMMENTS_EVENT = 'osd:comments';
export const OSD_OVERLAY_RAW_COMMENTS_EVENT = 'osd:raw-comments';
export const OSD_OVERLAY_READY_EVENT = 'osd:ready';
export const OSD_OVERLAY_COMMAND_EVENT = 'osd:command';

export interface OsdTickPayload {
  currentTime: number;
  duration: number;
  paused: boolean;
  playbackRate: number;
  networkSpeed: number;
  speedHistory: number[];
  isLoading: boolean;
  isBuffering: boolean;
  hasFirstFrame: boolean;
  telemetry: {
    isSeeking?: boolean;
    bufferedEnd?: number;
    cacheDuration?: number;
    cacheForwardBytes?: number;
    fps?: number;
    droppedFrames?: number;
    streamPos?: number;
    fileSize?: number;
    seekable?: boolean;
    partiallySeekable?: boolean;
    currentDemuxer?: string;
  };
  showSkipIntro: boolean;
  autoNextCountdown: number | null;
  outroToast?: {
    visible: boolean;
    remainingMs: number;
    totalMs: number;
  };
}

export interface OsdDanmakuStyle {
  speed: number;
  opacity: number;
  area: number;
  maxLines: number;
  bottomMargin: number;
}

export interface OsdMiniHudPayload {
  id: number;
  icon: MiniHudIconType;
  label: string;
  subLabel?: string;
  progress?: number;
  progressWarn?: boolean;
}

export type OverlayStoreSnapshot = Required<PlayerOverlayStorePatch> & {
  revision: number;
};

export interface OverlayDanmuStoreSnapshot {
  revision: number;
  servers: DanmuServerEntry[];
  activeServerId: string;
}

export interface OverlayAuthStoreSnapshot {
  revision: number;
  servers: SavedServer[];
  currentServerId: string | null;
  globalProxyConfig: ProxyConfig;
}

export interface OverlayLedgerResumePrompt {
  itemId: string;
  suggestion: PlayerResumeSuggestion;
  autoApplied?: boolean;
}

export interface OsdSyncPayload {
  title: string;
  subtitle?: string;
  paused: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  playbackRate: number;
  networkSpeed: number;
  engineType?: 'mpv' | 'html5';
  videoSpecLabel?: string;
  telemetry?: PlayerTelemetry;
  proxyInfo?: ResolvedStreamProxyInfo | null;
  chapters?: EmbyChapter[];
  danmakuHeatmap?: number[];
  danmakuPeakPhrases?: Array<DanmakuPeakPhrase | null>;
  showHeatmap?: boolean;
  showRemainingTime?: boolean;
  abLoopA?: number | null;
  abLoopB?: number | null;
  longPressSpeed?: number;
  miniHud?: OsdMiniHudPayload | null;
  fastForwardRate?: number | null;
  danmakuVisible: boolean;
  danmakuCount: number;
  danmakuOffset: number;
  matchedTitle?: string;
  audioTracks: MappedTrack[];
  subtitleTracks: MappedTrack[];
  selectedAudioId: string | null;
  selectedSubtitleId: string | null;
  selectedSecondarySubtitleId?: string | null;
  danmakuStyle: OsdDanmakuStyle;
  isLoading: boolean;
  isBuffering?: boolean;
  hasFirstFrame?: boolean;
  skipSegments?: SkipSegments | null;
  outroToast?: {
    visible: boolean;
    remainingMs: number;
    totalMs: number;
  };
  skipNotice?: string | null;
  skipOutroAction?: 'ask' | 'auto';
  // 全功能面板/右键菜单/追番同步字段（保证全屏态与窗口态 100% 一致）
  item?: EmbyItem | null;
  mediaSource?: EmbyMediaSource | null;
  availableMediaSources?: EmbyMediaSource[];
  streamUrl?: string | null;
  currentServerName?: string;
  currentServerUrl?: string;
  userAgent?: string;
  seasons?: EmbyItem[];
  selectedSeasonId?: string | null;
  episodes?: EmbyItem[];
  episodesLoading?: boolean;
  hasNextEpisode?: boolean;
  hasPrevEpisode?: boolean;
  nextEpisode?: EmbyItem | null;
  nextPreloadStatus?: NextEpisodePreloadStatus | null;
  mkvCuesStatus?: boolean | null;
  mkvCuesStatusDetail?: MkvCuesStatus | null;
  mkvCuesCoverageSec?: number | null;
  showSkipIntro?: boolean;
  autoNextCountdown?: number | null;
  speedHistory?: number[];
  proxyOverride?: StreamProxyOverride;
  proxySummaryLabel?: string;
  layoutKey?: string;
  videoAspectRatio?: number;
  isWidescreen?: boolean;
  sourceDuration?: number;
  danmuSources?: import('../api/danmuClient').DanmuCommentSourceBreakdown[];
  suggestedOffset?: number;
  disabledDanmuSources?: string[];
  danmuToast?: string | null;
  durationAlert?: string | null;
  alignmentSuggestion?: DanmakuAlignmentSuggestion | null;
  stallSwitchHint?: {
    visible: boolean;
    reason: string;
    switching?: boolean;
  } | null;
  stallNotice?: string | null;
  canQuickMkvSlice?: boolean;
  initialTimeSeconds?: number;
  redirectHosts?: string[];
  ledgerResumePrompt?: OverlayLedgerResumePrompt | null;
  osdSeekSyncTick?: number;
  resolvedTheme?: ResolvedTheme;
  storeSnapshot?: OverlayStoreSnapshot;
  danmuStoreSnapshot?: OverlayDanmuStoreSnapshot;
  authStoreSnapshot?: OverlayAuthStoreSnapshot;
}

export type OsdCommand =
  | { type: 'toggle-play' }
  | { type: 'seek'; seconds: number }
  | { type: 'seek-delta'; delta: number }
  | { type: 'volume'; volume: number }
  | { type: 'volume-delta'; delta: number }
  | { type: 'toggle-mute' }
  | { type: 'rate'; rate: number }
  | { type: 'rate-step'; direction: 'up' | 'down' | 'reset' }
  | { type: 'rate-temp'; rate: number | null }
  | { type: 'frame-step'; direction: 'forward' | 'backward' }
  | { type: 'toggle-danmaku' }
  | { type: 'toggle-danmu-source'; platform: string }
  | { type: 'danmaku-offset-delta'; delta: number }
  | { type: 'apply-recommended-danmaku-offset'; offset: number; applyToSeries?: boolean }
  | { type: 'sub-delay-delta'; delta: number }
  | { type: 'osd-visibility'; visible: boolean; safeMaxSubPos?: number }
  | { type: 'sub-pos-preview'; active: boolean }
  | { type: 'toggle-fullscreen' }
  | { type: 'toggle-window-mode' }
  | { type: 'back' }
  | { type: 'home' }
  | { type: 'select-audio'; id: string | null }
  | { type: 'cycle-audio' }
  | { type: 'select-subtitle'; id: string | null }
  | { type: 'cycle-subtitle' }
  | { type: 'select-secondary-subtitle'; id: string | null }
  | { type: 'mark-intro-end'; seconds: number }
  | { type: 'mark-outro-start'; seconds: number }
  | { type: 'clear-skip'; field: 'introEnd' | 'outroStart' }
  | { type: 'update-skip-settings'; patch: Partial<SkipSettings> }
  | { type: 'set-seek-step'; seconds: number }
  | { type: 'skip-intro' }
  | { type: 'skip-outro' }
  | { type: 'cancel-outro' }
  | { type: 'screenshot' }
  | { type: 'toggle-remaining-time' }
  | { type: 'set-ab-loop'; point: 'a' | 'b' | 'clear' }
  | { type: 'sync-player-store'; patch: PlayerOverlayStorePatch }
  | { type: 'sync-danmu-store'; servers: DanmuServerEntry[]; activeServerId: string }
  | { type: 'sync-proxy-config'; config: ProxyConfig }
  | {
      type: 'comments-loaded';
      comments: RawDanmuComment[];
      sourceDuration?: number;
      meta?: {
        animeTitle: string;
        episodeTitle: string;
        episodeId: number | string;
        sources?: import('../api/danmuClient').DanmuCommentSourceBreakdown[];
        suggestedOffset?: number;
      };
    }
  | { type: 're-auto-match' }
  | { type: 'dismiss-duration-alert' }
  | { type: 'select-season'; seasonId: string }
  | { type: 'select-episode'; episodeId: string }
  | { type: 'next-episode' }
  | { type: 'prev-episode' }
  | { type: 'cancel-auto-next' }
  | { type: 'select-media-source'; mediaSourceId: string }
  | { type: 'change-proxy-override'; mode: StreamProxyOverride }
  | { type: 'reload-stream' }
  | { type: 'switch-best-backup-line' }
  | { type: 'dismiss-stall-hint' }
  | { type: 'apply-ledger-resume' }
  | { type: 'dismiss-ledger-resume' }
  | { type: 'quick-mkv-slice' }
  | { type: 'play-from-start' }
  | { type: 'start-relay' }
  | { type: 'toggle-bottom-align' }
  | { type: 'cycle-aspect' };

export type OsdCommentsPayload = FormattedDanmakuItem[];
export type OsdRawCommentsPayload = RawDanmuComment[];
