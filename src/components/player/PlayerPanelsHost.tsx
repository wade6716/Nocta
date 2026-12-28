import React from 'react';
import { AlertCircle, RefreshCw, X } from 'lucide-react';
import {
  resolveEmbyClientName,
  type EmbyItem,
  type EmbyMediaSource,
  type MappedTrack,
} from '../../api/embyClient';
import type { DanmuCommentSourceBreakdown, RawDanmuComment } from '../../api/danmuClient';
import { usePlaybackTimeStore } from '../../stores/usePlaybackTimeStore';
import type { SavedServer } from '../../stores/useAuthStore';
import type { PlayerPreferences, SkipSettings } from '../../stores/usePlayerStore';
import type {
  NextEpisodePreloadStatus,
  PlayerTelemetry,
  ResolvedStreamProxyInfo,
  StreamProxyOverride,
  VideoAspectPreset,
} from '../../player/types';
import type { MkvCuesStatus } from '../../player/playbackStateGuard';
import type { DanmakuAlignmentSuggestion } from '../../player/danmakuWorkerCore';
import { OUTRO_TOAST_MS } from '../../player/hooks/useSkipSegmentsController';
import type { PlayerResumeSuggestion } from '../../services/watchHistoryLedger';
import type { MpvDanmakuBridge } from './MpvDanmakuBridge';
import type { MiniHudState } from './MiniActionHud';
import { formatTime } from './PlayerOsd';
import { PlayerContextMenu } from './PlayerContextMenu';
import { OutroSkipToast } from './OutroSkipToast';
import { SkipNoticeToast } from './SkipNoticeToast';
import { DanmakuDrawer } from './DanmakuDrawer';
import { VideoProPanel } from './VideoProPanel';
import { EpisodeDrawer } from './EpisodeDrawer';
import { NetworkProxyPopover } from './NetworkProxyPopover';
import { PlaybackInfoModal } from './PlaybackInfoModal';
import { ShortcutsModal } from './ShortcutsModal';
import { NetworkProxyModal } from '../settings/NetworkProxyModal';
import { EmbyServerModal } from '../settings/EmbyServerModal';
import { CustomUaRiskModal } from '../common/CustomUaRiskModal';

export type ActivePanelType =
  | 'none'
  | 'danmaku'
  | 'videoPro'
  | 'episodes'
  | 'network'
  | 'info'
  | 'shortcuts';

const DanmakuDrawerWithLiveTime: React.FC<
  Omit<React.ComponentProps<typeof DanmakuDrawer>, 'currentTime'>
> = React.memo((props) => {
  const currentTime = usePlaybackTimeStore((s) => (props.isOpen ? Math.floor(s.currentTime) : 0));
  return <DanmakuDrawer {...props} currentTime={currentTime} />;
});

const PlaybackInfoModalWithLiveTime: React.FC<
  Omit<React.ComponentProps<typeof PlaybackInfoModal>, 'currentTime'>
> = React.memo((props) => {
  const currentTime = usePlaybackTimeStore((s) => s.currentTime);
  return <PlaybackInfoModal {...props} currentTime={currentTime} />;
});

export interface PlayerPanelsHostProps {
  item: EmbyItem;
  currentServer: SavedServer | null;
  mediaSource: EmbyMediaSource | null;
  resolvedInfoStreamUrl: string | null;
  engineType: 'mpv' | 'html5';
  effectiveDuration: number;
  paused: boolean;
  volume: number;
  playbackRate: number;
  isFullscreen: boolean;
  isPinned: boolean;
  activePanel: ActivePanelType;
  setActivePanel: React.Dispatch<React.SetStateAction<ActivePanelType>>;
  contextMenu: { visible: boolean; x: number; y: number };
  onCloseContextMenu: () => void;
  isProxyModalOpen: boolean;
  setIsProxyModalOpen: React.Dispatch<React.SetStateAction<boolean>>;
  isDanmuServerModalOpen: boolean;
  setIsDanmuServerModalOpen: React.Dispatch<React.SetStateAction<boolean>>;
  isServerUaModalOpen: boolean;
  setIsServerUaModalOpen: React.Dispatch<React.SetStateAction<boolean>>;
  pendingUaSwitch: string | null;
  setPendingUaSwitch: React.Dispatch<React.SetStateAction<string | null>>;
  // Player state
  bridge: MpvDanmakuBridge;
  layoutKey: string;
  currentLayoutBottomAlign: boolean;
  videoAspectRatio: number | undefined;
  isWidescreen: boolean;
  playerPreferences: PlayerPreferences;
  danmakuVisible: boolean;
  skipSettings: SkipSettings;
  telemetry: PlayerTelemetry;
  proxyInfo: ResolvedStreamProxyInfo | null;
  proxyOverride: StreamProxyOverride;
  proxySummaryLabel: string;
  currentRedirectHosts: string[];
  currentUserAgent: string;
  networkSpeed: number;
  speedHistory: number[];
  audioTracks: MappedTrack[];
  subtitleTracks: MappedTrack[];
  selectedAudioId: string | null;
  selectedSubtitleId: string | null;
  selectedSecondarySubtitleId: string | null;
  abLoopA: number | null;
  abLoopB: number | null;
  nextPreloadStatus: NextEpisodePreloadStatus | null;
  effectiveMkvCues: boolean | null;
  effectiveMkvCuesStatus: MkvCuesStatus | null;
  effectiveMkvCuesCoverageSec: number | null;
  // Danmaku & Toast
  matchedTitle: string;
  rawComments: RawDanmuComment[];
  sourceDuration?: number;
  danmuSources?: DanmuCommentSourceBreakdown[];
  suggestedOffset?: number;
  disabledDanmuSources?: string[];
  onToggleDanmuSource?: (platform: string) => void;
  savedOffset?: number;
  danmuToast: string | null;
  durationAlert: string | null;
  setDurationAlert: React.Dispatch<React.SetStateAction<string | null>>;
  alignmentSuggestion?: DanmakuAlignmentSuggestion | null;
  onApplyRecommendedDanmakuOffset?: (offset: number, applyToSeries?: boolean) => void;
  stallSwitchHint?: { visible: boolean; reason: string; switching?: boolean } | null;
  onSwitchBestBackupLine?: () => void;
  onDismissStallHint?: () => void;
  outroToast: { totalMs: number } | null;
  outroRemainingMs: number;
  skipNotice: string | null;
  ledgerResumePrompt: {
    itemId: string;
    suggestion: PlayerResumeSuggestion;
    autoApplied?: boolean;
  } | null;
  onDismissLedgerResume: () => void;
  onApplyLedgerResume: () => void;
  // Episodes & Sources
  seasons: EmbyItem[];
  selectedSeasonId: string | null;
  episodes: EmbyItem[];
  episodesLoading: boolean;
  nextEpisode: EmbyItem | null;
  prevEpisode: EmbyItem | null;
  availableMediaSources: EmbyMediaSource[];
  // Handlers
  onTogglePlay: (fromKeyboard?: boolean) => void;
  onSeek: (sec: number) => void;
  onVolumeChange: (val: number, showHud?: boolean) => void;
  onRateChange: (rate: number, showHud?: boolean) => void;
  onSkipIntro: () => void;
  onSkipOutro: () => void;
  onCancelOutro: () => void;
  onToggleDanmakuWithHud: () => void;
  onToggleBottomAlign: () => void;
  onCycleAspect: (next: VideoAspectPreset) => void;
  onTogglePin: () => void;
  onTakeScreenshot: () => void;
  onSelectSubtitleTrack: (id: string | null) => void;
  onSelectSecondarySubtitleTrack: (id: string | null) => void;
  onSetAbLoop: (point: 'a' | 'b' | 'clear') => void;
  onSubPosPreviewChange: (active: boolean) => void;
  onSelectSeason: (seasonId: string) => void;
  onSelectEpisode: (ep: EmbyItem) => void;
  onSelectMediaSource: (ms: EmbyMediaSource) => void;
  onUpdatePlayerPreferences: (patch: Partial<PlayerPreferences>) => void;
  onHotReloadStreamWithProxy: (mode: StreamProxyOverride) => void;
  onCommentsLoaded: (
    comments: RawDanmuComment[],
    sourceDuration?: number,
    meta?: {
      animeTitle: string;
      episodeTitle: string;
      episodeId: number | string;
      sources?: DanmuCommentSourceBreakdown[];
      suggestedOffset?: number;
    }
  ) => void;
  onReAutoMatch: () => void;
  onRenegotiateAndRetry: () => Promise<void>;
  onApplyUaSwitchAndRetry: (nextUa: string) => Promise<void>;
  showMiniHud: (payload: Omit<MiniHudState, 'id'>, durationMs?: number) => void;
}

/**
 * 播放器右键菜单、轻量 Toast、右侧专注抽屉与弹窗宿主组件。
 * 将高频实时时间订阅隔离在 DanmakuDrawerWithLiveTime / PlaybackInfoModalWithLiveTime 内。
 */
export const PlayerPanelsHost: React.FC<PlayerPanelsHostProps> = ({
  item,
  currentServer,
  mediaSource,
  resolvedInfoStreamUrl,
  engineType,
  effectiveDuration,
  paused,
  volume,
  playbackRate,
  isFullscreen,
  isPinned,
  activePanel,
  setActivePanel,
  contextMenu,
  onCloseContextMenu,
  isProxyModalOpen,
  setIsProxyModalOpen,
  isDanmuServerModalOpen,
  setIsDanmuServerModalOpen,
  isServerUaModalOpen,
  setIsServerUaModalOpen,
  pendingUaSwitch,
  setPendingUaSwitch,
  bridge,
  layoutKey,
  currentLayoutBottomAlign,
  videoAspectRatio,
  isWidescreen,
  playerPreferences,
  danmakuVisible,
  skipSettings,
  telemetry,
  proxyInfo,
  proxyOverride,
  proxySummaryLabel,
  currentRedirectHosts,
  currentUserAgent,
  networkSpeed,
  speedHistory,
  audioTracks,
  subtitleTracks,
  selectedAudioId,
  selectedSubtitleId,
  selectedSecondarySubtitleId,
  abLoopA,
  abLoopB,
  nextPreloadStatus,
  effectiveMkvCues,
  effectiveMkvCuesStatus,
  effectiveMkvCuesCoverageSec,
  matchedTitle,
  rawComments,
  sourceDuration,
  danmuSources,
  suggestedOffset,
  disabledDanmuSources,
  onToggleDanmuSource,
  savedOffset,
  danmuToast,
  durationAlert,
  setDurationAlert,
  alignmentSuggestion,
  onApplyRecommendedDanmakuOffset,
  stallSwitchHint,
  onSwitchBestBackupLine,
  onDismissStallHint,
  outroToast,
  outroRemainingMs,
  skipNotice,
  ledgerResumePrompt,
  onDismissLedgerResume,
  onApplyLedgerResume,
  seasons,
  selectedSeasonId,
  episodes,
  episodesLoading,
  nextEpisode,
  prevEpisode,
  availableMediaSources,
  onTogglePlay,
  onSeek,
  onVolumeChange,
  onRateChange,
  onSkipIntro,
  onSkipOutro,
  onCancelOutro,
  onToggleDanmakuWithHud,
  onToggleBottomAlign,
  onCycleAspect,
  onTogglePin,
  onTakeScreenshot,
  onSelectSubtitleTrack,
  onSelectSecondarySubtitleTrack,
  onSetAbLoop,
  onSubPosPreviewChange,
  onSelectSeason,
  onSelectEpisode,
  onSelectMediaSource,
  onUpdatePlayerPreferences,
  onHotReloadStreamWithProxy,
  onCommentsLoaded,
  onReAutoMatch,
  onRenegotiateAndRetry,
  onApplyUaSwitchAndRetry,
  showMiniHud,
}) => {
  return (
    <>
      {/* 右键快捷菜单（按需挂载，减少空闲渲染） */}
      {contextMenu.visible && (
        <PlayerContextMenu
          visible={contextMenu.visible}
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={onCloseContextMenu}
          paused={paused}
          hasNextEpisode={!!nextEpisode}
          hasPrevEpisode={!!prevEpisode}
          playbackRate={playbackRate}
          danmakuVisible={danmakuVisible}
          isPinned={isPinned}
          isBottomAlign={currentLayoutBottomAlign}
          videoAspect={playerPreferences.videoAspect}
          proxySummary={proxySummaryLabel}
          showEpisodesEntry={episodes.length > 0 || availableMediaSources.length > 1}
          onTogglePlay={() => onTogglePlay(false)}
          onNextEpisode={() => nextEpisode && onSelectEpisode(nextEpisode)}
          onPrevEpisode={() => prevEpisode && onSelectEpisode(prevEpisode)}
          onSkipIntro={onSkipIntro}
          onRateChange={(r) => onRateChange(r, true)}
          onToggleDanmaku={onToggleDanmakuWithHud}
          onToggleBottomAlign={onToggleBottomAlign}
          onCycleAspect={() => {
            const order: VideoAspectPreset[] = ['auto', '16:9', '21:9', '4:3', 'fill'];
            const next = order[(order.indexOf(playerPreferences.videoAspect) + 1) % order.length];
            onCycleAspect(next);
          }}
          onOpenDanmakuDrawer={() => setActivePanel('danmaku')}
          onOpenVideoPro={() => setActivePanel('videoPro')}
          onOpenNetworkPopover={() => setActivePanel('network')}
          onOpenEpisodeDrawer={() => setActivePanel('episodes')}
          onTogglePin={!isFullscreen ? onTogglePin : undefined}
          onTakeScreenshot={onTakeScreenshot}
          onOpenPlaybackInfo={() => setActivePanel('info')}
          onOpenShortcuts={() => setActivePanel('shortcuts')}
        />
      )}

      <OutroSkipToast
        visible={Boolean(outroToast)}
        remainingMs={outroRemainingMs}
        totalMs={outroToast?.totalMs ?? OUTRO_TOAST_MS}
        defaultAction={skipSettings.skipOutroAction}
        hasNextEpisode={Boolean(nextEpisode)}
        onSkip={onSkipOutro}
        onCancel={onCancelOutro}
      />

      <SkipNoticeToast message={skipNotice} />

      {/* 本地观影账本续播轻量提示条（遵循 Windows 透明 WebView2 高不透明底无大阴影规范） */}
      {ledgerResumePrompt && ledgerResumePrompt.itemId === item.Id && (
        <div className="fixed bottom-24 left-6 z-40 max-w-md bg-white/[0.97] dark:bg-[#141416]/[0.95] border border-black/[0.12] dark:border-white/15 text-[#1D1D1F] dark:text-white text-xs px-3.5 py-2.5 rounded-xl flex items-center gap-2.5 animate-in fade-in slide-in-from-bottom-2">
          <RefreshCw className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <div className="min-w-0 leading-snug">
            {ledgerResumePrompt.autoApplied ? (
              <span className="text-[#3A3A3C] dark:text-white/90">
                已按「{ledgerResumePrompt.suggestion.record.sourceServerName}」进度续播至{' '}
                <strong className="font-mono text-[#1D1D1F] dark:text-white">
                  {formatTime(ledgerResumePrompt.suggestion.resumeSeconds)}
                </strong>
              </span>
            ) : (
              <span className="text-[#3A3A3C] dark:text-white/90">
                上次在「{ledgerResumePrompt.suggestion.record.sourceServerName}」看到{' '}
                <strong className="font-mono text-[#1D1D1F] dark:text-white mx-0.5">
                  {formatTime(ledgerResumePrompt.suggestion.resumeSeconds)}
                </strong>
              </span>
            )}
          </div>
          {!ledgerResumePrompt.autoApplied && (
            <button
              type="button"
              onClick={onApplyLedgerResume}
              className="px-2.5 py-1 rounded-lg bg-[#1D1D1F] text-white hover:bg-black dark:bg-white dark:text-[#1D1D1F] dark:hover:bg-white/90 font-semibold transition cursor-pointer shrink-0"
            >
              跳至进度
            </button>
          )}
          <button
            type="button"
            onClick={onDismissLedgerResume}
            title="忽略"
            className="p-1 rounded-md text-[#6E6E73] hover:text-[#1D1D1F] hover:bg-black/[0.06] dark:text-white/60 dark:hover:text-white dark:hover:bg-white/10 transition cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 右上角轻量通知堆栈（切线建议 / 弹幕提示 / 时长偏差统一流式排布，杜绝重叠遮挡，高不透明底无外阴影） */}
      {((stallSwitchHint?.visible && onSwitchBestBackupLine) || danmuToast || durationAlert) && (
        <div className="fixed top-20 right-6 z-40 flex flex-col items-end gap-2.5 pointer-events-none">
          {/* 播放缓冲拥堵：备用线路无感测速择优热切胶囊 */}
          {stallSwitchHint?.visible && onSwitchBestBackupLine && (
            <div className="pointer-events-auto max-w-sm bg-white/[0.97] dark:bg-[#141416]/[0.95] border border-black/[0.14] dark:border-sky-400/35 text-[#1D1D1F] dark:text-white text-xs p-3 rounded-xl flex items-start space-x-2.5 animate-in fade-in slide-in-from-top-2">
              <div className="flex-1 space-y-2">
                <div className="leading-relaxed text-[#1D1D1F] dark:text-white/90">
                  {stallSwitchHint.reason}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={stallSwitchHint.switching}
                    onClick={onSwitchBestBackupLine}
                    className="px-2.5 py-1 rounded-lg bg-[#1D1D1F] hover:bg-black text-white dark:bg-[#38BDF8] dark:hover:bg-[#0EA5E9] dark:text-slate-950 font-semibold transition cursor-pointer disabled:opacity-60"
                  >
                    {stallSwitchHint.switching ? '测速切线中...' : '测速择优切线'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onDismissStallHint?.()}
                    className="px-2 py-1 rounded-lg bg-black/[0.06] hover:bg-black/[0.12] text-[#3A3A3C] hover:text-[#1D1D1F] dark:bg-white/10 dark:hover:bg-white/15 dark:text-white/75 dark:hover:text-white transition cursor-pointer"
                  >
                    暂不切换
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 弹幕加载或绑定提示 Toast */}
          {danmuToast && (
            <div className="pointer-events-auto max-w-md bg-white/[0.95] dark:bg-[#141416]/[0.94] border border-black/[0.12] dark:border-white/[0.14] text-[#1D1D1F] dark:text-white text-xs px-4 py-2.5 rounded-xl flex items-center space-x-2.5 animate-in fade-in slide-in-from-top-2">
              <span className="w-2 h-2 rounded-full bg-[#1D1D1F] dark:bg-white animate-ping flex-shrink-0" />
              <span className="font-medium truncate">{danmuToast}</span>
            </div>
          )}

          {/* 时长偏差提示 Banner（支持智能一键校准） */}
          {durationAlert && (
            <div className="pointer-events-auto max-w-sm bg-white/[0.97] dark:bg-[#141416]/[0.95] border border-amber-500/40 dark:border-amber-400/35 text-amber-950 dark:text-amber-200 text-xs p-3 rounded-xl flex items-start space-x-2 animate-in fade-in slide-in-from-top-2">
              <AlertCircle className="w-4 h-4 flex-shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
              <div className="flex-1 space-y-2">
                <div className="leading-relaxed">{alignmentSuggestion?.reason || durationAlert}</div>
                {alignmentSuggestion &&
                  !alignmentSuggestion.likelyTailOnly &&
                  typeof alignmentSuggestion.recommendedOffsetSec === 'number' &&
                  alignmentSuggestion.recommendedOffsetSec !== 0 &&
                  onApplyRecommendedDanmakuOffset && (() => {
                    const offsetSec = alignmentSuggestion.recommendedOffsetSec;
                    return (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          onApplyRecommendedDanmakuOffset(offsetSec, false)
                        }
                        className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 border border-amber-700/20 text-white dark:bg-amber-500/25 dark:hover:bg-amber-500/40 dark:border-amber-400/40 dark:text-amber-100 font-semibold transition cursor-pointer"
                      >
                        一键对齐{' '}
                        {offsetSec > 0
                          ? `+${offsetSec}s`
                          : `${offsetSec}s`}
                      </button>
                      {item.SeriesId && (
                        <button
                          type="button"
                          onClick={() =>
                            onApplyRecommendedDanmakuOffset(offsetSec, true)
                          }
                          className="px-2 py-1 rounded-lg bg-black/[0.06] hover:bg-black/[0.12] text-[#1D1D1F] dark:bg-white/10 dark:hover:bg-white/15 dark:text-white/85 transition cursor-pointer"
                        >
                          应用整剧
                        </button>
                      )}
                    </div>
                    );
                  })()}
              </div>
              <button
                onClick={() => setDurationAlert(null)}
                className="text-[#6E6E73] hover:text-[#1D1D1F] dark:text-white/55 dark:hover:text-white ml-1 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* 右侧专注面板 1: 弹幕控制中心（保留搜索筛选本地状态，非打开态下仅传入 0 避免重绘） */}
      <DanmakuDrawerWithLiveTime
        isOpen={activePanel === 'danmaku'}
        onClose={() => setActivePanel('none')}
        isServerModalOpen={isDanmuServerModalOpen}
        onServerModalOpenChange={setIsDanmuServerModalOpen}
        bridge={bridge}
        itemId={item.Id}
        seriesId={item.SeriesId}
        seasonNumber={item.ParentIndexNumber}
        itemTitle={item.Name}
        seriesName={item.SeriesName}
        episodeNumber={item.IndexNumber}
        currentMatchedTitle={matchedTitle}
        sourceCommentCount={rawComments.length}
        sourceDuration={sourceDuration}
        videoDuration={effectiveDuration}
        danmuSources={danmuSources}
        suggestedOffset={suggestedOffset}
        alignmentSuggestion={alignmentSuggestion}
        disabledDanmuSources={disabledDanmuSources}
        onToggleDanmuSource={onToggleDanmuSource}
        rawComments={rawComments}
        onSeekToTime={(sec) => {
          onSeek(sec);
          showMiniHud({ icon: 'seek-forward', label: `跳转至 ${formatTime(sec)}` });
        }}
        onCommentsLoaded={onCommentsLoaded}
        onReAutoMatch={onReAutoMatch}
      />

      {/* 右侧专注面板 2: 画质、硬解与音字幕 Pro 调校 */}
      {activePanel === 'videoPro' && (
        <VideoProPanel
          isOpen
          onClose={() => setActivePanel('none')}
          layoutKey={layoutKey}
          seriesName={item.SeriesName}
          videoAspectRatio={videoAspectRatio}
          isWidescreen={isWidescreen}
          telemetry={telemetry}
          subtitleTracks={subtitleTracks}
          selectedSubtitleId={selectedSubtitleId}
          selectedSecondarySubtitleId={selectedSecondarySubtitleId}
          onSelectSubtitleTrack={onSelectSubtitleTrack}
          onSelectSecondarySubtitleTrack={onSelectSecondarySubtitleTrack}
          abLoopA={abLoopA}
          abLoopB={abLoopB}
          onSetAbLoop={onSetAbLoop}
          onTakeScreenshot={onTakeScreenshot}
          volume={volume}
          onVolumeChange={(v) => onVolumeChange(v, false)}
          hasNextEpisode={!!nextEpisode}
          nextPreloadStatus={nextPreloadStatus}
          onSubPosPreviewChange={onSubPosPreviewChange}
        />
      )}

      {/* 右侧专注面板 3: 分集列表与多版本原画源 */}
      {activePanel === 'episodes' && (
        <EpisodeDrawer
          isOpen
          onClose={() => setActivePanel('none')}
          currentItemId={item.Id}
          seasons={seasons}
          selectedSeasonId={selectedSeasonId}
          onSelectSeason={onSelectSeason}
          episodes={episodes}
          episodesLoading={episodesLoading}
          serverUrl={currentServer?.url}
          onSelectEpisode={onSelectEpisode}
          availableMediaSources={availableMediaSources}
          activeMediaSourceId={mediaSource?.Id}
          onSelectMediaSource={onSelectMediaSource}
          autoPlayNext={playerPreferences.autoPlayNext}
          onToggleAutoPlayNext={(val) => onUpdatePlayerPreferences({ autoPlayNext: val })}
        />
      )}

      {/* 浮动面板 4: 网络缓冲监控与代理快切 */}
      {activePanel === 'network' && (
        <NetworkProxyPopover
          isOpen
          onClose={() => setActivePanel('none')}
          networkSpeed={networkSpeed}
          speedHistory={speedHistory}
          telemetry={telemetry}
          proxyInfo={proxyInfo}
          proxyOverride={proxyOverride}
          redirectHosts={currentRedirectHosts}
          onChangeProxyOverride={onHotReloadStreamWithProxy}
          onReloadStream={() => onHotReloadStreamWithProxy(proxyOverride)}
          onOpenProxySettings={() => setIsProxyModalOpen(true)}
        />
      )}

      {/* 居中浮层 5: 实时硬解与媒体技术信息 HUD */}
      {activePanel === 'info' && (
        <PlaybackInfoModalWithLiveTime
          isOpen
          onClose={() => setActivePanel('none')}
          item={item}
          mediaSource={mediaSource}
          streamUrl={resolvedInfoStreamUrl}
          engineType={engineType}
          duration={effectiveDuration}
          playbackRate={playbackRate}
          audioTracks={audioTracks}
          subtitleTracks={subtitleTracks}
          selectedAudioId={selectedAudioId}
          selectedSubtitleId={selectedSubtitleId}
          currentServerName={currentServer?.name}
          danmakuMatchedTitle={matchedTitle}
          danmakuCount={rawComments.length}
          danmakuOffset={savedOffset}
          networkSpeed={networkSpeed}
          telemetry={telemetry}
          proxyInfo={proxyInfo}
          userAgent={currentUserAgent}
          nextPreloadStatus={nextPreloadStatus}
          mkvCuesStatus={effectiveMkvCues}
          mkvCuesStatusDetail={effectiveMkvCuesStatus}
          mkvCuesCoverageSec={effectiveMkvCuesCoverageSec}
        />
      )}

      {/* 居中浮层 6: 快捷键与手势指南 */}
      {activePanel === 'shortcuts' && (
        <ShortcutsModal isOpen onClose={() => setActivePanel('none')} />
      )}

      {/* 详细网络与代理配置弹窗（保存后原地热重载视频流） */}
      {isProxyModalOpen && (
        <NetworkProxyModal
          isOpen
          onClose={() => setIsProxyModalOpen(false)}
          onSaved={() => onHotReloadStreamWithProxy(proxyOverride)}
        />
      )}

      {/* 当前服务器 User-Agent 与连接配置弹窗（保存后立即重试播放） */}
      {isServerUaModalOpen && currentServer && (
        <EmbyServerModal
          isOpen
          onClose={() => setIsServerUaModalOpen(false)}
          initialEditId={currentServer.id}
          onSaved={() => {
            setIsServerUaModalOpen(false);
            void onRenegotiateAndRetry();
          }}
        />
      )}

      {/* 播放页快捷切换非默认 UA 前的 5 秒强制风险确认弹窗 */}
      <CustomUaRiskModal
        isOpen={pendingUaSwitch !== null}
        targetUserAgent={pendingUaSwitch || ''}
        targetClientName={resolveEmbyClientName(pendingUaSwitch || undefined)}
        onCancel={() => setPendingUaSwitch(null)}
        onConfirm={() => {
          const next = pendingUaSwitch;
          setPendingUaSwitch(null);
          if (next !== null) {
            void onApplyUaSwitchAndRetry(next);
          }
        }}
      />
    </>
  );
};
