import {
  init,
  observeProperties,
  listenEvents,
  command,
  setProperty,
  getProperty,
  MpvConfig,
  MpvObservableProperty,
} from 'tauri-plugin-libmpv-api';
import { UnlistenFn } from '@tauri-apps/api/event';
import { proxyCommands, windowCommands } from '../bridge/tauriCommands';
import {
  BufferConfigOptions,
  HwdecMode,
  IPlayerEngine,
  PlayerLoadOptions,
  PlayerState,
  PlayerTelemetry,
  ResolvedStreamProxyInfo,
  StreamProxyOverride,
  SubtitleStyleOptions,
  ToneMappingMode,
  VideoAspectPreset,
} from './types';
import {
  clampSubtitleBackOpacity,
  clampSubtitleBorderSize,
  clampSubtitleOpacity,
  DEFAULT_SUBTITLE_COLOR,
  formatMpvArgbColor,
  normalizeHexColor,
} from './subtitleStyleUtils';
import { DEFAULT_EMBY_USER_AGENT, MappedTrack } from '../api/embyClient';
import {
  getCurrentPlaybackProxyPolicy,
  getGlobalProxyConfig,
  isLoopbackUrl,
  isTauriEnvironment,
  ProxyConfig,
  resolveEffectiveProxyDetailed,
  shouldBypassProxy,
} from '../api/http';
import {
  computeStreamPosSpeed,
  createSeekTimePosGuard,
  decideAudioRouteReloadAction,
  evaluateSeekTimePosGuard,
  isLikelyPostSeekPosition,
  resolveMpvSeekMode,
  SeekTimePosGuardState,
  shouldExitInitialLoading,
  shouldReloadAudioOnResume,
} from './playbackStateGuard';
import {
  formatMpvTrackIdPropertyValue,
  isExternalSubtitleSource,
  normalizeSubtitlePathKey,
} from './subtitleTrackUtils';

const IS_MACOS = /Macintosh|Mac OS X/i.test(navigator.userAgent);
const MPV_EMBED_WINDOW_TITLE = 'Nocta Video Surface';

const OBSERVED_PROPERTIES = [
  ['pause', 'flag'],
  ['time-pos', 'double', 'none'],
  ['duration', 'double', 'none'],
  ['paused-for-cache', 'flag'],
  ['seeking', 'flag', 'none'],
  ['speed', 'double'],
  ['volume', 'double'],
  ['dwidth', 'int64', 'none'],
  ['dheight', 'int64', 'none'],
  ['track-list', 'node', 'none'],
  ['cache-speed', 'int64', 'none'],
  ['demuxer-cache-state', 'node', 'none'],
  // 真实硬件解码状态与缓冲/帧率/寻址/首帧标量遥测（全部通过事件推送，严禁调用 getProperty(..., 'node')）
  ['hwdec-current', 'string', 'none'],
  ['video-codec', 'string', 'none'],
  ['estimated-vf-fps', 'double', 'none'],
  ['frame-drop-count', 'int64', 'none'],
  ['demuxer-cache-duration', 'double', 'none'],
  ['demuxer-cache-time', 'double', 'none'],
  ['vo-configured', 'flag', 'none'],
  ['seekable', 'flag', 'none'],
  ['partially-seekable', 'flag', 'none'],
  ['stream-pos', 'int64', 'none'],
  ['file-size', 'int64', 'none'],
  ['current-demuxer', 'string', 'none'],
  ['demuxer-via-network', 'flag', 'none'],
  ['current-ao', 'string', 'none'],
] as const satisfies readonly MpvObservableProperty[];

const AUDIO_RELOAD_DEBOUNCE_MS = 250;
const AUDIO_RELOAD_RETRY_DELAYS_MS = [700, 1500] as const;

export interface ResolveMpvProxyOptions {
  directPlayback?: boolean;
  forceProxy?: boolean;
  serverProxyConfig?: ProxyConfig;
}

export async function resolveMpvProxyDetailed(
  targetUrl?: string,
  override: StreamProxyOverride = 'follow',
  options?: ResolveMpvProxyOptions
): Promise<ResolvedStreamProxyInfo> {
  if (override === 'direct') {
    return { mode: 'direct', effectiveProxy: '', overrideMode: 'direct' };
  }

  try {
    const policy = getCurrentPlaybackProxyPolicy();
    const serverDirectPlayback = options?.directPlayback ?? Boolean(policy?.directPlayback);
    const routeForceProxy = options?.forceProxy ?? Boolean(policy?.forceProxy);
    if (override === 'follow' && serverDirectPlayback && !routeForceProxy) {
      return { mode: 'server_direct', effectiveProxy: '', overrideMode: 'follow' };
    }

    const baseProxyConfig =
      options?.serverProxyConfig ?? policy?.proxyConfig ?? getGlobalProxyConfig();
    const detail = await resolveEffectiveProxyDetailed(baseProxyConfig);

    if (override === 'follow' && !routeForceProxy && Boolean(detail.url) && targetUrl && shouldBypassProxy(targetUrl, detail.bypass)) {
      return { mode: 'lan_bypass', effectiveProxy: '', overrideMode: 'follow' };
    }

    if (!detail.url) {
      return {
        mode: 'direct',
        effectiveProxy: '',
        overrideMode: override,
        notice:
          override === 'proxy' || routeForceProxy
            ? '当前未检测到可用系统或手动代理，已回退直连'
            : undefined,
      };
    }

    const trimmed = detail.url.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      return {
        mode: detail.source === 'system' ? 'system_http' : 'manual_http',
        effectiveProxy: trimmed,
        rustProxy: trimmed,
        configuredProxy: trimmed,
        overrideMode: override,
      };
    }

    if (/^socks/i.test(trimmed)) {
      if (isTauriEnvironment()) {
        try {
          const bridgeUrl = await proxyCommands.ensureSocks5HttpBridge(trimmed);
          return {
            mode: 'socks5_bridge',
            effectiveProxy: bridgeUrl,
            rustProxy: trimmed,
            configuredProxy: trimmed,
            overrideMode: override,
          };
        } catch (bridgeErr) {
          console.warn('[MpvEngine SOCKS5 Bridge Fallback]', bridgeErr);
        }
      }

      return {
        mode: 'socks5_fallback_direct',
        effectiveProxy: '',
        rustProxy: trimmed,
        configuredProxy: trimmed,
        overrideMode: override,
        notice:
          'SOCKS5 代理连接失败，已自动直连；建议使用 HTTP 代理端口或检查代理设置。',
      };
    }

    return {
      mode: 'direct',
      effectiveProxy: '',
      configuredProxy: trimmed,
      overrideMode: override,
    };
  } catch (e) {
    console.warn('[MpvEngine Resolve Proxy Warning]', e);
    return { mode: 'direct', effectiveProxy: '', overrideMode: override };
  }
}

function formatMpvEndFileError(errorCode?: number): string {
  switch (errorCode) {
    case -13:
      return '视频加载失败，服务器拒绝了访问或网络连接异常';
    case -14:
      return '音频设备初始化失败，请检查系统声音输出';
    case -15:
      return '画面渲染初始化失败，请尝试切换解码方式';
    case -16:
      return '该文件未包含可播放的音视频内容';
    case -17:
      return '无法识别的视频格式';
    case -18:
      return '暂不支持此视频来源或格式';
    default:
      return '视频播放异常中断，请重试';
  }
}

function computeMpvBufferProperties(config: BufferConfigOptions) {
  const durationSec = Math.max(60, Math.min(1800, Math.round(config.bufferDurationSeconds || 300)));
  const capMB = Math.max(256, Math.min(4096, Math.round(config.cacheMemoryCapMB || 1024)));
  const capBytes = capMB * 1024 * 1024;
  const bitrateBps =
    config.mediaBitrateBps && config.mediaBitrateBps > 0
      ? config.mediaBitrateBps
      : 16 * 1000 * 1000; // 未提供码率时按 16 Mbps 保底估算
  const estForwardBytes = Math.ceil((bitrateBps / 8) * durationSec * 1.25);
  const maxForwardBytes = Math.max(128 * 1024 * 1024, Math.min(capBytes, estForwardBytes));
  const maxBackBytes = Math.max(
    64 * 1024 * 1024,
    Math.min(256 * 1024 * 1024, Math.round(maxForwardBytes * 0.25))
  );
  return { durationSec, maxForwardBytes, maxBackBytes };
}

export class MpvPlayerEngine implements IPlayerEngine {
  // 全局串行队列：防止跨页面停止旧播放与初始化新实例在底层 'main' 窗口发生并发冲突
  private static lifecycleQueue: Promise<void> = Promise.resolve();
  // 进程级 'main' 窗口 mpv 实例存活标记：避免调用 tauri-plugin-libmpv 的 destroy() 触发底层 event_userdata Use-After-Free
  private static mpvInstanceCreated = false;

  private unlisten: UnlistenFn | null = null;
  private unlistenEvents: UnlistenFn | null = null;
  private isInitialized = false;
  private isDestroyed = false;
  private initPromise: Promise<void> | null = null;
  private pendingSeekTime: number | null = null;
  private pendingAlignment: { verticalOffsetPercent: number; bottomAlign: boolean } | null = null;
  private bufferConfig: BufferConfigOptions = {
    bufferDurationSeconds: 300,
    cacheMemoryCapMB: 1024,
  };
  private loadEpoch = 0;
  private loadfileDispatchedEpoch = 0;
  private awaitingFileLoaded = false;
  private macWindowAttachPromise: Promise<void> | null = null;
  private initialTargetTime = 0;
  private _voConfigured = false;
  private _hasPlaybackRestarted = false;
  private _firstFrameReady = false;
  private _seekable: boolean | undefined = undefined;
  private _partiallySeekable = false;
  private _lastTimePos: number | null = null;
  private _timeAdvanced = false;
  private _lastStreamPosSample: { pos: number; at: number } | null = null;
  private _lastCacheSpeedAt = 0;
  private _currentAo: string | null = null;
  private _hasAudioTrack = false;
  private pendingAudioReload = false;
  private pauseIntentPending = false;
  private audioReloadInFlight = false;
  private audioReloadDebounceTimer: number | null = null;
  private audioReloadRetryTimer: number | null = null;
  private audioReloadSeq = 0;

  private _state: PlayerState = 'idle';
  private _currentTime = 0;
  private _duration = 0;
  private _volume = 100;
  private _playbackRate = 1.0;
  private _paused = true;
  private _pausedForCache = false;
  private _isSeeking = false;
  private _isSeekBuffering = false;
  private seekBufferTimer: number | null = null;
  private seekSeq = 0;
  private seekCommandDispatched = true;
  private seekGuard: SeekTimePosGuardState | null = null;
  private pendingLandedTimePos: number | null = null;
  private bufferingFreezeTimePos: number | null = null;
  private _videoWidth = 0;
  private _videoHeight = 0;
  private _networkSpeed = 0;
  private lastSpeedUpdateAt = 0;
  private _telemetry: PlayerTelemetry = {};
  private _lastProxyInfo: ResolvedStreamProxyInfo | null = null;
  private telemetryTimer: number | null = null;
  private telemetryDirty = false;
  private subColor = DEFAULT_SUBTITLE_COLOR;
  private subOpacity = 100;
  /** 记录本片源已通过 sub-add 挂载的外挂字幕路径/URL -> mpv sid，避免反复切换时重复挂载 */
  private externalSubSidMap: Map<string, number> = new Map();

  private timeUpdateListeners: Set<(currentTime: number, duration: number) => void> = new Set();
  private stateChangeListeners: Set<(state: PlayerState) => void> = new Set();
  private errorListeners: Set<(errorMsg: string) => void> = new Set();
  private videoDimensionsListeners: Set<(width: number, height: number) => void> = new Set();
  private tracksLoadedListeners: Set<(audio: MappedTrack[], subtitles: MappedTrack[]) => void> = new Set();
  private networkSpeedListeners: Set<(speed: number) => void> = new Set();
  private telemetryListeners: Set<(telemetry: PlayerTelemetry) => void> = new Set();
  private proxyResolvedListeners: Set<(info: ResolvedStreamProxyInfo) => void> = new Set();
  private speedPollTimer: number | null = null;

  get state(): PlayerState {
    return this._state;
  }
  get currentTime(): number {
    return this._currentTime;
  }
  get duration(): number {
    return this._duration;
  }
  get volume(): number {
    return this._volume;
  }
  get playbackRate(): number {
    return this._playbackRate;
  }
  get paused(): boolean {
    return this._paused;
  }

  async init(_container: HTMLElement | null): Promise<void> {
    if (this.isInitialized) return;
    if (this.initPromise) return this.initPromise;

    const task = MpvPlayerEngine.lifecycleQueue.then(async () => {
      await this.initInternal();
    });

    // 确保队列本身不会因异常中断后续生命周期任务
    MpvPlayerEngine.lifecycleQueue = task.catch(() => {});
    this.initPromise = task;

    try {
      await task;
    } finally {
      this.initPromise = null;
    }
  }

  private async initInternal(): Promise<void> {
    if (this.isDestroyed || this.isInitialized) return;

    const proxyInfo = await resolveMpvProxyDetailed();
    const effectiveProxy = proxyInfo.effectiveProxy;

    if (!MpvPlayerEngine.mpvInstanceCreated) {
      // initialOptions 仅保留跨平台 100% 兼容的核心参数，避免因个别平台不识别辅助选项导致 mpv_wrapper_create 返回 NULL
      const initialOptions: Record<string, string | boolean | number> = {
        vo: 'gpu-next,gpu',
        hwdec: 'auto-safe',
        'keep-open': 'yes',
        'force-window': 'yes',
      };
      if (IS_MACOS) {
        initialOptions.title = MPV_EMBED_WINDOW_TITLE;
        initialOptions.border = false;
        initialOptions['title-bar'] = false;
        initialOptions['auto-window-resize'] = false;
        initialOptions['focus-on'] = 'never';
        initialOptions['input-cursor-passthrough'] = true;
      }

      const mpvConfig: MpvConfig = {
        initialOptions,
        observedProperties: OBSERVED_PROPERTIES,
      };

      try {
        await init(mpvConfig);
        MpvPlayerEngine.mpvInstanceCreated = true;
      } catch (err: any) {
        const msg = String(err?.message || err || '');
        if (msg.toLowerCase().includes('already exists')) {
          MpvPlayerEngine.mpvInstanceCreated = true;
        } else {
          // 若因特定平台显卡驱动不接受 vo=gpu-next,gpu 导致创建失败，使用极简兼容参数重试一次
          try {
            await init({
              initialOptions: {
                'keep-open': 'yes',
                'force-window': 'yes',
                ...(IS_MACOS
                  ? {
                      title: MPV_EMBED_WINDOW_TITLE,
                      border: false,
                      'title-bar': false,
                      'auto-window-resize': false,
                      'focus-on': 'never',
                      'input-cursor-passthrough': true,
                    }
                  : {}),
              },
              observedProperties: OBSERVED_PROPERTIES,
            });
            MpvPlayerEngine.mpvInstanceCreated = true;
          } catch (retryErr: any) {
            const retryMsg = String(retryErr?.message || retryErr || '');
            if (retryMsg.toLowerCase().includes('already exists')) {
              MpvPlayerEngine.mpvInstanceCreated = true;
            } else {
              console.error('[MpvEngine Init Error]', err);
              throw new Error('播放器初始化失败，请重启应用或切换兼容模式');
            }
          }
        }
      }
    }

    if (this.isDestroyed) {
      await command('stop').catch(() => {});
      return;
    }

    // 辅助运行参数在实例就绪后通过 setProperty 安全注入，即使单个属性在特定平台不支持也不会阻断内核启动
    await setProperty('osc', 'no').catch(() => {});
    await setProperty('osd-level', '0').catch(() => {});
    await setProperty('input-default-bindings', 'no').catch(() => {});
    await setProperty('input-vo-keyboard', 'no').catch(() => {});
    await setProperty('panscan', 0.0).catch(() => {});
    await setProperty('volume-max', 200).catch(() => {});
    // 跟随系统默认输出并在设备热拔插/蓝牙断开时跌落至 null AO 保活音频管线，避免 libmpv 永久关闭音频输出
    await setProperty('audio-device', 'auto').catch(() => {});
    await setProperty('audio-fallback-to-null', 'yes').catch(() => {});
    await setProperty('screenshot-format', 'png').catch(() => {});
    await setProperty('screenshot-high-bit-depth', 'yes').catch(() => {});
    await setProperty('target-peak', 'auto').catch(() => {});
    await setProperty('user-agent', DEFAULT_EMBY_USER_AGENT).catch(() => {});
    await setProperty('tls-verify', 'no').catch(() => {});
    if (effectiveProxy) {
      await setProperty('http-proxy', effectiveProxy).catch(() => {});
    }

    // 网络流与远端 MKV/MP4 寻址与重连参数配置（严禁强制开启 force-seekable，避免非 Range 流从头线性读取整文件）
    await setProperty('force-seekable', 'no').catch(() => {});
    await setProperty('cache', 'yes').catch(() => {});
    await setProperty('demuxer-seekable-cache', 'yes').catch(() => {});
    await this.applyBufferConfigToMpv();
    await setProperty('hr-seek', 'no').catch(() => {});
    await setProperty('hr-seek-framedrop', 'yes').catch(() => {}); // 4K 60fps HEVC HDR 跳转避免解码器拥塞黑屏
    await setProperty('demuxer-mkv-subtitle-preroll', 'no').catch(() => {}); // 杜绝 MKV 内嵌字幕反向扫描拖垮网络流
    await setProperty('demuxer-mkv-probe-start-time', 'no').catch(() => {}); // 避免开播探测首帧时间触发额外跨流 Seek
    await setProperty('demuxer-mkv-probe-video-duration', 'no').catch(() => {}); // 避免点播起播额外探测尾端时长
    await setProperty('network-timeout', 15).catch(() => {});
    await setProperty(
      'stream-lavf-o',
      'reconnect=1,reconnect_on_network_error=1,reconnect_delay_max=5,rw_timeout=15000000'
    ).catch(() => {});
    if (IS_MACOS) {
      await setProperty('title', MPV_EMBED_WINDOW_TITLE).catch(() => {});
    }

    if (this.isDestroyed) {
      await command('stop').catch(() => {});
      return;
    }

    this.isInitialized = true;
    await this.bindMpvEvents();

    if (this.isDestroyed) {
      return;
    }

    if (this.pendingAlignment) {
      const { verticalOffsetPercent, bottomAlign } = this.pendingAlignment;
      await this.applyVideoAlignment(verticalOffsetPercent, bottomAlign);
    }
  }

  private async bindMpvEvents() {
    if (this.isDestroyed) return;
    if (this.unlisten) {
      try {
        this.unlisten();
      } catch {}
      this.unlisten = null;
    }
    if (this.unlistenEvents) {
      try {
        this.unlistenEvents();
      } catch {}
      this.unlistenEvents = null;
    }

    try {
      const unlistenProps = await observeProperties(OBSERVED_PROPERTIES, ({ name, data }) => {
        if (this.isDestroyed) return;
        switch (name) {
          case 'pause': {
            const isPaused = Boolean(data);
            this._paused = isPaused;
            if (this._state !== 'loading' && !this.awaitingFileLoaded) {
              this.updateCurrentState();
            }
            break;
          }
          case 'paused-for-cache': {
            this._pausedForCache = Boolean(data);
            this.bufferingFreezeTimePos = this._pausedForCache ? this._currentTime : null;
            this._telemetry.pausedForCache = this._pausedForCache;
            this.emitTelemetryThrottled();
            if (this._state !== 'loading' && !this.awaitingFileLoaded) {
              this.updateCurrentState();
            }
            break;
          }
          case 'seeking': {
            this._isSeeking = Boolean(data);
            this._telemetry.isSeeking = this._isSeeking;
            this.emitTelemetryThrottled();
            if (this._isSeeking) {
              if (this.seekCommandDispatched && this.seekGuard && !this.seekGuard.sawSeeking) {
                this.seekGuard = { ...this.seekGuard, sawSeeking: true };
              }
              if (
                this._state !== 'loading' &&
                !this.awaitingFileLoaded &&
                !this._isSeekBuffering &&
                this.seekBufferTimer === null
              ) {
                this.seekBufferTimer = window.setTimeout(() => {
                  this.seekBufferTimer = null;
                  if (
                    !this.isDestroyed &&
                    this._isSeeking &&
                    this._state !== 'loading' &&
                    !this.awaitingFileLoaded
                  ) {
                    this._isSeekBuffering = true;
                    this.updateCurrentState();
                  }
                }, 250);
              }
            } else {
              this.clearSeekBufferTimer();
              this._isSeekBuffering = false;
              let landedTime: number | null = null;
              if (this.seekCommandDispatched && this.seekGuard) {
                if (this.pendingLandedTimePos !== null) {
                  landedTime = this.pendingLandedTimePos;
                  this.pendingLandedTimePos = null;
                  this._currentTime = landedTime;
                  this._lastTimePos = landedTime;
                  this.seekGuard = { ...this.seekGuard, settled: true };
                } else if (this.seekGuard.sawSeeking) {
                  this.seekGuard = { ...this.seekGuard, settled: true };
                }
              }
              if (this._state !== 'loading' && !this.awaitingFileLoaded) {
                this.updateCurrentState();
                if (landedTime !== null && this._firstFrameReady) {
                  this.timeUpdateListeners.forEach((cb) => cb(this._currentTime, this._duration));
                }
              } else if (this._state === 'loading' && !this.awaitingFileLoaded) {
                this.tryExitInitialLoading();
              }
            }
            break;
          }
          case 'time-pos': {
            if (this.awaitingFileLoaded) {
              break;
            }
            if (typeof data === 'number' && !Number.isNaN(data)) {
              const effectiveSeeking = this.seekCommandDispatched && this._isSeeking;
              const guardEval = evaluateSeekTimePosGuard({
                guard: this.seekGuard,
                timePos: data,
                now: Date.now(),
                isSeeking: effectiveSeeking,
              });
              this.seekGuard = guardEval.nextGuard;
              if (!guardEval.accept) {
                if (
                  effectiveSeeking &&
                  this.seekGuard &&
                  isLikelyPostSeekPosition(this.seekGuard.originSec, this.seekGuard.targetSec, data)
                ) {
                  this.pendingLandedTimePos = data;
                }
                break;
              }
              this.pendingLandedTimePos = null;

              if (
                this._lastTimePos !== null &&
                data - this._lastTimePos > 0.05 &&
                data - this._lastTimePos < 3.0
              ) {
                this._timeAdvanced = true;
              }
              this._lastTimePos = data;
              this._currentTime = data;
              if (
                this._pausedForCache &&
                !this._isSeeking &&
                !this._paused &&
                this.bufferingFreezeTimePos !== null &&
                data - this.bufferingFreezeTimePos > 0.15 &&
                data - this.bufferingFreezeTimePos < 3.0
              ) {
                this._pausedForCache = false;
                this.bufferingFreezeTimePos = null;
                this._telemetry.pausedForCache = false;
                this.emitTelemetryThrottled();
                if (this._state !== 'loading') {
                  this.updateCurrentState();
                }
              } else if (this._state === 'loading') {
                this.tryExitInitialLoading();
              }
              if (this._firstFrameReady || this._state !== 'loading') {
                this.timeUpdateListeners.forEach((cb) => cb(this._currentTime, this._duration));
              }
            }
            break;
          }
          case 'duration': {
            if (this.awaitingFileLoaded) {
              break;
            }
            if (typeof data === 'number' && !Number.isNaN(data) && data > 0) {
              this._duration = data;
              if (this._firstFrameReady || this._state !== 'loading') {
                this.timeUpdateListeners.forEach((cb) => cb(this._currentTime, this._duration));
              }
            }
            break;
          }
          case 'speed': {
            if (typeof data === 'number') {
              this._playbackRate = data;
            }
            break;
          }
          case 'volume': {
            if (typeof data === 'number') {
              this._volume = data;
            }
            break;
          }
          case 'dwidth': {
            if (typeof data === 'number' && data > 0) {
              this._videoWidth = data;
              if (this._videoHeight > 0) {
                this.videoDimensionsListeners.forEach((cb) => cb(this._videoWidth, this._videoHeight));
              }
            }
            break;
          }
          case 'dheight': {
            if (typeof data === 'number' && data > 0) {
              this._videoHeight = data;
              if (this._videoWidth > 0) {
                this.videoDimensionsListeners.forEach((cb) => cb(this._videoWidth, this._videoHeight));
              }
            }
            break;
          }
          case 'track-list': {
            if (this.loadfileDispatchedEpoch !== this.loadEpoch) break;
            if (Array.isArray(data)) {
              this.handleTrackList(data);
            }
            break;
          }
          case 'cache-speed': {
            if (typeof data === 'number' && !Number.isNaN(data) && data >= 0) {
              const now = Date.now();
              if (data > 0) {
                this._lastCacheSpeedAt = now;
                this.lastSpeedUpdateAt = now;
                if (this._networkSpeed !== data) {
                  this._networkSpeed = data;
                  this.networkSpeedListeners.forEach((cb) => cb(this._networkSpeed));
                }
              } else if (
                (!this._firstFrameReady || this._isSeeking) &&
                now - this.lastSpeedUpdateAt < 1500
              ) {
                // 正在开播扫流或寻址且 stream-pos 刚有推进时，避免 0 cache-speed 立即覆盖真实网速
              } else {
                this.lastSpeedUpdateAt = now;
                if (this._networkSpeed !== 0) {
                  this._networkSpeed = 0;
                  this.networkSpeedListeners.forEach((cb) => cb(0));
                }
              }
            }
            break;
          }
          case 'demuxer-cache-state': {
            if (data && typeof data === 'object') {
              const rawRate = (data as any)['raw-input-rate'];
              if (typeof rawRate === 'number' && !Number.isNaN(rawRate) && rawRate >= 0) {
                const now = Date.now();
                if (rawRate > 0) {
                  this._lastCacheSpeedAt = now;
                  this.lastSpeedUpdateAt = now;
                  if (this._networkSpeed !== rawRate) {
                    this._networkSpeed = rawRate;
                    this.networkSpeedListeners.forEach((cb) => cb(this._networkSpeed));
                  }
                } else if (
                  (!this._firstFrameReady || this._isSeeking) &&
                  now - this.lastSpeedUpdateAt < 1500
                ) {
                  // 保留 stream-pos 估算速率
                } else {
                  this.lastSpeedUpdateAt = now;
                  if (this._networkSpeed !== 0) {
                    this._networkSpeed = 0;
                    this.networkSpeedListeners.forEach((cb) => cb(0));
                  }
                }
              }
              const fwBytes = (data as any)['fw-bytes'];
              if (typeof fwBytes === 'number' && !Number.isNaN(fwBytes) && fwBytes >= 0) {
                this._telemetry.cacheForwardBytes = fwBytes;
                this.emitTelemetryThrottled();
              }
            }
            break;
          }
          case 'hwdec-current': {
            this._telemetry.hwdecCurrent = typeof data === 'string' && data ? data : 'no';
            this.emitTelemetryThrottled();
            break;
          }
          case 'video-codec': {
            if (typeof data === 'string' && data) {
              this._telemetry.videoCodec = data;
              this.emitTelemetryThrottled();
            }
            break;
          }
          case 'estimated-vf-fps': {
            if (typeof data === 'number' && !Number.isNaN(data) && data >= 0) {
              this._telemetry.fps = data;
              this.emitTelemetryThrottled();
            }
            break;
          }
          case 'frame-drop-count': {
            if (typeof data === 'number' && !Number.isNaN(data) && data >= 0) {
              this._telemetry.droppedFrames = data;
              this.emitTelemetryThrottled();
            }
            break;
          }
          case 'demuxer-cache-duration': {
            if (typeof data === 'number' && !Number.isNaN(data) && data >= 0) {
              this._telemetry.cacheDuration = data;
              this.emitTelemetryThrottled();
            }
            break;
          }
          case 'demuxer-cache-time': {
            if (typeof data === 'number' && !Number.isNaN(data) && data >= 0) {
              this._telemetry.bufferedEnd = data;
              this.emitTelemetryThrottled();
            }
            break;
          }
          case 'vo-configured': {
            this._voConfigured = Boolean(data);
            this._telemetry.voConfigured = this._voConfigured;
            if (this._voConfigured && !this.awaitingFileLoaded && this._state === 'loading') {
              this.tryExitInitialLoading();
            }
            this.emitTelemetryThrottled();
            break;
          }
          case 'seekable': {
            if (typeof data === 'boolean') {
              this._seekable = data;
              this._telemetry.seekable = data;
              this.emitTelemetryThrottled();
            }
            break;
          }
          case 'partially-seekable': {
            this._partiallySeekable = Boolean(data);
            this._telemetry.partiallySeekable = this._partiallySeekable;
            this.emitTelemetryThrottled();
            break;
          }
          case 'current-demuxer': {
            if (typeof data === 'string' && data) {
              this._telemetry.currentDemuxer = data;
              this.emitTelemetryThrottled();
            }
            break;
          }
          case 'file-size': {
            if (typeof data === 'number' && !Number.isNaN(data) && data > 0) {
              this._telemetry.fileSize = data;
              this.emitTelemetryThrottled();
            }
            break;
          }
          case 'stream-pos': {
            if (typeof data === 'number' && !Number.isNaN(data) && data >= 0) {
              this._telemetry.streamPos = data;
              this.emitTelemetryThrottled();
              const now = Date.now();
              if (!this._lastStreamPosSample) {
                this._lastStreamPosSample = { pos: data, at: now };
              } else if (now - this._lastStreamPosSample.at >= 250) {
                const derivedSpeed = computeStreamPosSpeed(
                  this._lastStreamPosSample.pos,
                  this._lastStreamPosSample.at,
                  data,
                  now
                );
                this._lastStreamPosSample = { pos: data, at: now };
                if (derivedSpeed !== null && now - this._lastCacheSpeedAt > 1500) {
                  this.lastSpeedUpdateAt = now;
                  if (this._networkSpeed !== derivedSpeed) {
                    this._networkSpeed = derivedSpeed;
                    this.networkSpeedListeners.forEach((cb) => cb(this._networkSpeed));
                  }
                }
              }
            }
            break;
          }
          case 'current-ao': {
            const ao = typeof data === 'string' ? data.trim() : '';
            this._currentAo = ao;
            if (ao && ao.toLowerCase() !== 'null' && this.audioReloadRetryTimer !== null) {
              window.clearTimeout(this.audioReloadRetryTimer);
              this.audioReloadRetryTimer = null;
            }
            break;
          }
        }
      });

      if (this.isDestroyed) {
        try {
          unlistenProps();
        } catch {}
        return;
      }
      this.unlisten = unlistenProps;

      const unlistenEvs = await listenEvents(async (ev) => {
        if (this.isDestroyed) return;
        const evName = ev.event;

        if (evName === 'file-loaded') {
          if (this.loadfileDispatchedEpoch !== this.loadEpoch) {
            return;
          }
          this.awaitingFileLoaded = false;
          // 不在 file-loaded 中无条件二次 seek，避免打断 start 预设的首次 Range 请求并触发从头扫流
          this.attachMacWindow();
        } else if (evName === 'playback-restart') {
          if (this.loadfileDispatchedEpoch !== this.loadEpoch) {
            return;
          }
          this.awaitingFileLoaded = false;
          this._hasPlaybackRestarted = true;

          // 仅当 start 属性未生效且流支持分段寻址时，才以关键帧模式兜底纠偏一次
          if (this.pendingSeekTime && this.pendingSeekTime > 0) {
            const targetSeek = this.pendingSeekTime;
            this.pendingSeekTime = null;
            if (
              !this._partiallySeekable &&
              this._seekable !== false &&
              Math.abs(this._currentTime - targetSeek) > 3
            ) {
              command('seek', [targetSeek, 'absolute+keyframes']).catch((seekErr) => {
                console.warn('[MpvEngine Deferred Seek Warning]', seekErr);
              });
              return;
            }
          }

          // 首帧或定点跳转后音视频解码恢复就绪，重置 start 属性以免影响后续切片
          setProperty('start', 'none').catch(() => {});
          this._pausedForCache = false;
          this._isSeeking = false;
          this._isSeekBuffering = false;
          this.bufferingFreezeTimePos = null;
          this.clearSeekBufferTimer();
          let shouldEmitRestartTime = true;
          if (this.seekGuard) {
            if (
              this.seekCommandDispatched &&
              (this.seekGuard.sawSeeking || this.pendingLandedTimePos !== null)
            ) {
              if (this.pendingLandedTimePos !== null) {
                this._currentTime = this.pendingLandedTimePos;
                this._lastTimePos = this.pendingLandedTimePos;
                this.pendingLandedTimePos = null;
              }
              this.seekGuard = null;
            } else {
              // 若为旧 Seek 的迟到 playback-restart 或新 Seek 尚未派发完毕，不清除新守卫也不回写旧时间
              shouldEmitRestartTime = false;
            }
          }
          this._firstFrameReady = true;
          this._telemetry.firstFrameReady = true;
          this._telemetry.isSeeking = false;
          this._telemetry.pausedForCache = false;
          this.emitTelemetryImmediate();
          this.updateCurrentState();
          this.flushPendingAudioReloadIfReady('deferred-after-restart');
          if (shouldEmitRestartTime) {
            this.timeUpdateListeners.forEach((cb) => cb(this._currentTime, this._duration));
          }
          this.attachMacWindow();
        } else if (evName === 'end-file') {
          const reason = (ev as any).reason;
          if (reason === 'error') {
            if (this.loadfileDispatchedEpoch !== this.loadEpoch) {
              return;
            }
            this.awaitingFileLoaded = false;
            const errorCode =
              typeof (ev as any).error === 'number' ? (ev as any).error : undefined;
            console.error('[MpvEngine End-File Error]', ev);
            this.setState('idle');
            const errText = formatMpvEndFileError(errorCode);
            this.errorListeners.forEach((cb) => cb(errText));
          } else if (reason === 'eof') {
            // 切换新流期间被 replace 中止或处于 awaitingFileLoaded 时忽略旧流的 EOF 事件
            if (!this.awaitingFileLoaded && this.loadfileDispatchedEpoch === this.loadEpoch) {
              this.setState('ended');
            }
          }
        }
      });

      if (this.isDestroyed) {
        try {
          unlistenEvs();
        } catch {}
        if (this.unlisten) {
          try {
            this.unlisten();
          } catch {}
          this.unlisten = null;
        }
        return;
      }
      this.unlistenEvents = unlistenEvs;

      this.startSpeedPolling();
    } catch (err) {
      console.warn('[MpvEngine Observe Error]', err);
    }
  }

  private attachMacWindow() {
    if (!IS_MACOS || this.isDestroyed || this.macWindowAttachPromise) return;

    const epoch = this.loadEpoch;
    this.macWindowAttachPromise = (async () => {
      for (let attempt = 0; attempt < 50; attempt++) {
        if (this.isDestroyed || epoch !== this.loadEpoch) return;
        try {
          if (await windowCommands.attachMpvWindow()) return;
        } catch (err) {
          console.warn('[MpvEngine Attach Window Warning]', err);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      }
      if (!this.isDestroyed && epoch === this.loadEpoch) {
        console.warn('[MpvEngine] macOS mpv 窗口嵌入超时，未找到 Nocta Video Surface 窗口');
      }
    })().finally(() => {
      this.macWindowAttachPromise = null;
    });
  }

  /**
   * 重要避坑：绝对禁止调用 getProperty(..., 'node')！
   * nini22P/libmpv-wrapper 的 get_property_node 在栈上仅分配 8 字节指针 (*mut mpv_node)，
   * 而 libmpv 的 mpv_get_property(..., MPV_FORMAT_NODE) 会直接向该地址写入 16 字节的 mpv_node 结构体并触发非法释放，
   * 导致 Windows/macOS 下 100% 发生栈缓冲区溢出崩溃 (STATUS_ACCESS_VIOLATION / CrashSender.exe)。
   * 因此实时网速完全通过 observeProperties 事件推送获取，此处仅用纯 JS 定时器做闲置归零衰减。
   */
  private pollingStreamPos = false;

  private startSpeedPolling() {
    if (this.isDestroyed || this.speedPollTimer !== null) return;
    this.speedPollTimer = window.setInterval(() => {
      if (!this.isInitialized || this.isDestroyed || this._state === 'idle' || this._state === 'ended') {
        if (this._networkSpeed !== 0) {
          this._networkSpeed = 0;
          this.networkSpeedListeners.forEach((cb) => cb(0));
        }
        return;
      }

      // 在开播解复用前或 Seek/缓冲期间，libmpv 的 observeProperties 可能不推 stream-pos 且 cache-speed 为 0；
      // 此处仅用安全标量 'int64' 轮询 stream-pos / file-size（严禁使用 'node'）补齐真实读取速率。
      const now = Date.now();
      const needsStreamPosFallback =
        (this._state === 'loading' || this._isSeeking || this._pausedForCache) &&
        now - this._lastCacheSpeedAt > 1500;
      if (needsStreamPosFallback && !this.pollingStreamPos) {
        this.pollingStreamPos = true;
        void (async () => {
          try {
            const posRaw = await getProperty('stream-pos', 'int64').catch(() => null);
            const pos = posRaw !== null && posRaw !== undefined ? Number(posRaw) : NaN;
            if (!this.isDestroyed && Number.isFinite(pos) && pos > 0) {
              this._telemetry.streamPos = pos;
              const sampledAt = Date.now();
              if (!this._lastStreamPosSample) {
                this._lastStreamPosSample = { pos, at: sampledAt };
              } else if (sampledAt - this._lastStreamPosSample.at >= 250) {
                const derivedSpeed = computeStreamPosSpeed(
                  this._lastStreamPosSample.pos,
                  this._lastStreamPosSample.at,
                  pos,
                  sampledAt
                );
                this._lastStreamPosSample = { pos, at: sampledAt };
                if (derivedSpeed !== null) {
                  this.lastSpeedUpdateAt = sampledAt;
                  if (this._networkSpeed !== derivedSpeed) {
                    this._networkSpeed = derivedSpeed;
                    this.networkSpeedListeners.forEach((cb) => cb(this._networkSpeed));
                  }
                }
              }
              if (!this._telemetry.fileSize) {
                const fzRaw = await getProperty('file-size', 'int64').catch(() => null);
                const fz = fzRaw !== null && fzRaw !== undefined ? Number(fzRaw) : NaN;
                if (!this.isDestroyed && Number.isFinite(fz) && fz > 0) {
                  this._telemetry.fileSize = fz;
                }
              }
              this.emitTelemetryThrottled();
            }
          } finally {
            this.pollingStreamPos = false;
          }
        })();
      }

      // 当缓冲填满暂停拉流、超过 2.5 秒未收到新的速率更新事件时，自动平滑归零
      if (this._networkSpeed > 0 && Date.now() - this.lastSpeedUpdateAt > 2500) {
        this._networkSpeed = 0;
        this.networkSpeedListeners.forEach((cb) => cb(0));
      }
    }, 1000);
  }

  private stopSpeedPolling() {
    if (this.speedPollTimer !== null) {
      window.clearInterval(this.speedPollTimer);
      this.speedPollTimer = null;
    }
  }

  private clearSeekBufferTimer() {
    if (this.seekBufferTimer !== null) {
      window.clearTimeout(this.seekBufferTimer);
      this.seekBufferTimer = null;
    }
  }

  private clearAudioReloadTimers(): boolean {
    let hadPendingTimer = false;
    if (this.audioReloadDebounceTimer !== null) {
      window.clearTimeout(this.audioReloadDebounceTimer);
      this.audioReloadDebounceTimer = null;
      hadPendingTimer = true;
    }
    if (this.audioReloadRetryTimer !== null) {
      window.clearTimeout(this.audioReloadRetryTimer);
      this.audioReloadRetryTimer = null;
      hadPendingTimer = true;
    }
    return hadPendingTimer;
  }

  private flushPendingAudioReloadIfReady(reason: string) {
    if (
      this.pendingAudioReload &&
      !this.isDestroyed &&
      this.isInitialized &&
      !this._paused &&
      !this.pauseIntentPending
    ) {
      this.pendingAudioReload = false;
      this.scheduleAudioOutputReload(reason);
    }
  }

  private scheduleAudioOutputReload(reason: string, delayMs = AUDIO_RELOAD_DEBOUNCE_MS) {
    this.clearAudioReloadTimers();
    this.audioReloadSeq += 1;
    const seq = this.audioReloadSeq;
    this.audioReloadDebounceTimer = window.setTimeout(() => {
      this.audioReloadDebounceTimer = null;
      if (this.isDestroyed || !this.isInitialized || seq !== this.audioReloadSeq) {
        return;
      }
      if (this._paused || this.pauseIntentPending) {
        this.pendingAudioReload = true;
        return;
      }
      void this.performAudioOutputReload(0, reason, seq);
    }, delayMs);
  }

  private async performAudioOutputReload(
    retryAttempt: number,
    reason: string,
    expectedSeq?: number
  ): Promise<void> {
    if (this.isDestroyed || !this.isInitialized) return;
    if (this._paused || this.pauseIntentPending) {
      this.pendingAudioReload = true;
      return;
    }
    const seq = expectedSeq ?? ++this.audioReloadSeq;
    if (seq !== this.audioReloadSeq) return;

    this.audioReloadInFlight = true;
    try {
      await setProperty('audio-device', 'auto').catch(() => {});
      if (this.isDestroyed || !this.isInitialized || seq !== this.audioReloadSeq) {
        if (!this.isDestroyed && (this._paused || this.pauseIntentPending)) {
          this.pendingAudioReload = true;
        }
        return;
      }
      if (this._paused || this.pauseIntentPending) {
        this.pendingAudioReload = true;
        return;
      }
      this.pendingAudioReload = false;
      await command('ao-reload');
      if (this.isDestroyed || !this.isInitialized || seq !== this.audioReloadSeq) return;
      await setProperty('volume', this._volume).catch(() => {});
    } catch (err) {
      console.warn('[MpvEngine AO Reload Error]', reason, err);
    } finally {
      this.audioReloadInFlight = false;
    }

    if (
      this.isDestroyed ||
      !this.isInitialized ||
      this._paused ||
      this.pauseIntentPending ||
      seq !== this.audioReloadSeq ||
      retryAttempt >= AUDIO_RELOAD_RETRY_DELAYS_MS.length
    ) {
      return;
    }

    // 蓝牙重连后 HFP -> A2DP 协商可能滞后 0.5~1.5s，若重试窗口内仍跌落至 null/空 AO 则补一次 ao-reload
    const retryDelay = AUDIO_RELOAD_RETRY_DELAYS_MS[retryAttempt];
    if (this.audioReloadRetryTimer !== null) {
      window.clearTimeout(this.audioReloadRetryTimer);
    }
    this.audioReloadRetryTimer = window.setTimeout(() => {
      this.audioReloadRetryTimer = null;
      if (
        this.isDestroyed ||
        !this.isInitialized ||
        this._paused ||
        this.pauseIntentPending ||
        seq !== this.audioReloadSeq
      ) {
        return;
      }
      if (this._currentAo === null) return;
      const ao = this._currentAo.trim().toLowerCase();
      if (this._hasAudioTrack && (ao === '' || ao === 'null')) {
        void this.performAudioOutputReload(retryAttempt + 1, `${reason}:retry-${retryAttempt + 1}`, seq);
      }
    }, retryDelay);
  }

  private handleTrackList(tracks: any[]) {
    const audio: MappedTrack[] = [];
    const subtitles: MappedTrack[] = [];

    for (const t of tracks) {
      if (t.type === 'audio') {
        audio.push({
          id: `audio-${t.id}`,
          type: 'audio',
          mpvId: t.id,
          title: t.title || t.lang || `音频音轨 ${t.id}`,
          language: t.lang,
          codec: t.codec,
          isExternal: Boolean(t.external),
          isDefault: Boolean(t.default),
          isSelected: Boolean(t.selected),
          originalIndex: t.id,
        });
      } else if (t.type === 'sub') {
        const externalFilename =
          typeof t['external-filename'] === 'string' && t['external-filename']
            ? t['external-filename']
            : undefined;
        if (t.external && externalFilename && typeof t.id === 'number') {
          this.externalSubSidMap.set(normalizeSubtitlePathKey(externalFilename), t.id);
        }
        subtitles.push({
          id: `sub-${t.id}`,
          type: 'subtitle',
          mpvId: t.id,
          title: t.title || t.lang || `字幕 ${t.id}`,
          language: t.lang,
          codec: t.codec,
          isExternal: Boolean(t.external),
          isDefault: Boolean(t.default),
          isSelected: Boolean(t.selected),
          originalIndex: t.id,
          externalFilename,
        });
      }
    }

    this._hasAudioTrack = audio.length > 0;
    if (audio.length > 0 || subtitles.length > 0) {
      this.tracksLoadedListeners.forEach((cb) => cb(audio, subtitles));
    }
  }

  private tryExitInitialLoading() {
    if (this._state !== 'loading' || this.awaitingFileLoaded) return;
    if (
      shouldExitInitialLoading({
        hasPlaybackRestarted: this._hasPlaybackRestarted,
        voConfigured: this._voConfigured,
        isSeeking: this._isSeeking,
        pausedForCache: this._pausedForCache,
        currentTime: this._currentTime,
        targetInitialTime: this.initialTargetTime,
        timeAdvanced: this._timeAdvanced,
      })
    ) {
      this._firstFrameReady = true;
      this._telemetry.firstFrameReady = true;
      this.emitTelemetryImmediate();
      this.updateCurrentState();
      this.flushPendingAudioReloadIfReady('deferred-after-load');
    }
  }

  private updateCurrentState() {
    if (this._isSeekBuffering) {
      this.setState('buffering');
    } else if (this._paused) {
      this.setState('paused');
    } else if (this._pausedForCache) {
      this.setState('buffering');
    } else {
      this.setState('playing');
    }
  }

  async load(options: PlayerLoadOptions): Promise<void> {
    if (this.isDestroyed) return;
    const currentEpoch = ++this.loadEpoch;
    const isStale = () => this.isDestroyed || currentEpoch !== this.loadEpoch;

    // 在异步探测代理/初始化之前即刻置位，彻底阻断旧流遗留的 time-pos/end-file 污染新剧集状态
    this.awaitingFileLoaded = true;
    this._currentTime = 0;
    this._duration = 0;
    this.initialTargetTime = options.initialTime && options.initialTime > 0 ? options.initialTime : 0;
    this._voConfigured = false;
    this._hasPlaybackRestarted = false;
    this._firstFrameReady = false;
    this._seekable = undefined;
    this._partiallySeekable = false;
    this._lastTimePos = null;
    this._timeAdvanced = false;
    this._lastStreamPosSample = null;
    this._lastCacheSpeedAt = 0;
    this.clearAudioReloadTimers();
    this.audioReloadSeq += 1;
    this.pendingAudioReload = false;
    this.pauseIntentPending = false;
    this.audioReloadInFlight = false;
    this._hasAudioTrack = false;
    this._currentAo = null;
    this.externalSubSidMap.clear();
    this.setState('loading');

    // 先在队列外异步解析代理路由，避免慢速代理探测阻塞队列；解析完立即校验 epoch 丢弃过期负载
    let resolvedProxyInfo: ResolvedStreamProxyInfo = {
      mode: 'direct',
      effectiveProxy: '',
      overrideMode: options.proxyOverride ?? 'follow',
    };
    let mpvEffectiveProxy = '';
    try {
      const proxyTargetUrl = options.upstreamUrl || options.url;
      resolvedProxyInfo = await resolveMpvProxyDetailed(
        proxyTargetUrl,
        options.proxyOverride ?? 'follow',
        {
          directPlayback: options.directPlayback,
          forceProxy: options.forceProxy,
          serverProxyConfig: options.serverProxyConfig,
        }
      );
      if (isStale()) return;
      const isInternalLocalRelay = Boolean(options.upstreamUrl && isLoopbackUrl(options.url));
      mpvEffectiveProxy = isInternalLocalRelay ? '' : resolvedProxyInfo.effectiveProxy;
    } catch (e) {
      if (isStale()) return;
      console.warn('[MpvEngine Sync Proxy Warning]', e);
    }

    // 串行化共享 'main' libmpv 实例上的属性配置、请求头注入与 loadfile，彻底杜绝并发切换导致旧加载覆盖新流状态
    const task = MpvPlayerEngine.lifecycleQueue.then(async () => {
      if (isStale()) return;

      try {
        if (!this.isInitialized) {
          await this.initInternal();
        }
      } catch (initErr: any) {
        if (isStale()) return;
        this.awaitingFileLoaded = false;
        this.setState('idle');
        this.errorListeners.forEach((cb) =>
          cb(initErr?.message || '播放器初始化失败，请重启应用或切换兼容模式')
        );
        return;
      }

      if (isStale()) return;

      // 切流/切换中转或 FFmpeg 解复用器前先显式中止上一个卡滞流，防止旧的扫流或锁死状态阻塞新流加载
      if (currentEpoch > 1) {
        await command('stop').catch(() => {});
        if (isStale()) return;
      }

      if (options.bufferConfig) {
        this.bufferConfig = { ...options.bufferConfig };
      }
      await this.applyBufferConfigToMpv();
      if (isStale()) return;

      this._lastProxyInfo = resolvedProxyInfo;
      this.proxyResolvedListeners.forEach((cb) => cb(resolvedProxyInfo));
      await setProperty('http-proxy', mpvEffectiveProxy).catch((e) =>
        console.warn('[MpvEngine Sync Proxy Warning]', e)
      );
      if (isStale()) return;

      // 重置流级别遥测数据（含 hwdecCurrent，避免新流首帧前误显示上一集的硬解徽章）
      this._telemetry = {
        hwdecCurrent: undefined,
        droppedFrames: 0,
        cacheDuration: 0,
        bufferedEnd: 0,
        cacheForwardBytes: 0,
        voConfigured: false,
        isSeeking: false,
        pausedForCache: false,
        firstFrameReady: false,
        streamPos: 0,
      };
      this.emitTelemetryImmediate();

      // 每次加载媒体流时，按当前策略配置寻址模式、A-B 循环清除与网络重连参数
      await setProperty('ab-loop-a', 'no').catch(() => {});
      await setProperty('ab-loop-b', 'no').catch(() => {});
      await setProperty('force-seekable', 'no').catch(() => {});
      await setProperty('hr-seek', 'no').catch(() => {});
      await setProperty('hr-seek-framedrop', 'yes').catch(() => {});
      await setProperty('demuxer-mkv-subtitle-preroll', 'no').catch(() => {});
      await setProperty('demuxer-mkv-probe-start-time', 'no').catch(() => {});
      await setProperty('demuxer-mkv-probe-video-duration', 'no').catch(() => {});
      if (isStale()) return;

      // 'main' mpv 实例跨片源进程级复用：每次加载新片源前必须恢复字幕默认可见与自动选轨，
      // 防止上一部视频关闭字幕（sid='no'）状态泄漏导致新片源选轨/默认字幕不显示。
      await setProperty('sid', 'auto').catch(() => {});
      await setProperty('secondary-sid', 'no').catch(() => {});
      await setProperty('sub-visibility', 'yes').catch(() => {});
      await setProperty('secondary-sub-visibility', 'yes').catch(() => {});
      await setProperty('audio-device', 'auto').catch(() => {});
      await setProperty('audio-fallback-to-null', 'yes').catch(() => {});
      await setProperty(
        'rebase-start-time',
        options.preserveStreamTimestamps ? 'no' : 'yes'
      ).catch(() => {});
      await setProperty('network-timeout', 15).catch(() => {});
      const lavfReconnectOpts = options.isLive
        ? 'reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=5,rw_timeout=15000000'
        : 'reconnect=1,reconnect_on_network_error=1,reconnect_delay_max=5,rw_timeout=15000000';
      await setProperty('stream-lavf-o', lavfReconnectOpts).catch(() => {});
      if (isStale()) return;

      await this.applyNetworkHeadersToMpv(options.userAgent, options.headers, isStale);
      if (isStale()) return;

      this._pausedForCache = false;
      this._isSeeking = false;
      this._isSeekBuffering = false;
      this.seekSeq += 1;
      this.seekCommandDispatched = true;
      this.seekGuard = null;
      this.pendingLandedTimePos = null;
      this.bufferingFreezeTimePos = null;
      this.clearSeekBufferTimer();
      this.setState('loading');
      this.pendingSeekTime =
        !options.preserveStreamTimestamps && this.initialTargetTime > 0
          ? this.initialTargetTime
          : null;
      this._currentTime = 0;
      this._duration = 0;

      try {
        // 关键修复：切勿在 loadfile 后同步或 file-loaded 时无条件调用 command('seek')，
        // 必须通过 mpv 原生 start 属性预设起播秒数一次到位；仅在 playback-restart 确认位置仍偏差 > 3s 且支持 Range 时才兜底。
        if (this.pendingSeekTime && this.pendingSeekTime > 0) {
          await setProperty('start', `+${Math.floor(this.pendingSeekTime)}`).catch(() => {});
        } else {
          await setProperty('start', 'none').catch(() => {});
        }

        if (isStale()) return;
        this.loadfileDispatchedEpoch = currentEpoch;

        try {
          await command('loadfile', [options.url, 'replace']);
        } catch (loadErr: any) {
          if (isStale()) return;
          const errMsg = String(loadErr?.message || loadErr || '');
          if (errMsg.toLowerCase().includes('not found')) {
            console.warn('[MpvEngine] mpv instance lost, re-initializing and retrying loadfile...');
            this.isInitialized = false;
            MpvPlayerEngine.mpvInstanceCreated = false;
            await this.initInternal();
            if (isStale()) return;
            await this.applyBufferConfigToMpv();
            await setProperty('ab-loop-a', 'no').catch(() => {});
            await setProperty('ab-loop-b', 'no').catch(() => {});
            await setProperty('http-proxy', mpvEffectiveProxy).catch(() => {});
            await setProperty('demuxer-mkv-probe-video-duration', 'no').catch(() => {});
            await setProperty(
              'rebase-start-time',
              options.preserveStreamTimestamps ? 'no' : 'yes'
            ).catch(() => {});
            await setProperty('network-timeout', 15).catch(() => {});
            await setProperty('stream-lavf-o', lavfReconnectOpts).catch(() => {});
            await this.applyNetworkHeadersToMpv(options.userAgent, options.headers, isStale);
            if (isStale()) return;
            if (this.pendingSeekTime && this.pendingSeekTime > 0) {
              await setProperty('start', `+${Math.floor(this.pendingSeekTime)}`).catch(() => {});
            } else {
              await setProperty('start', 'none').catch(() => {});
            }
            if (isStale()) return;
            this.loadfileDispatchedEpoch = currentEpoch;
            await command('loadfile', [options.url, 'replace']);
          } else {
            throw loadErr;
          }
        }
        if (isStale()) return;
        this.attachMacWindow();

        await setProperty('pause', false);
        if (isStale()) return;
        this._paused = false;
      } catch (err: any) {
        if (isStale()) return;
        this.awaitingFileLoaded = false;
        console.error('[MpvEngine Load Error]', err);
        this.setState('idle');
        this.errorListeners.forEach((cb) => cb(err?.message || String(err) || '加载视频失败'));
      }
    });

    MpvPlayerEngine.lifecycleQueue = task.catch(() => {});
    await task;
  }

  async play(): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    this.pauseIntentPending = false;
    const needsAudioReloadBeforePlay = shouldReloadAudioOnResume({
      pendingAudioReload: this.pendingAudioReload,
      hasAudioTrack: this._hasAudioTrack,
      hasFirstFrame: this._firstFrameReady,
      currentAo: this._currentAo,
    });
    try {
      await setProperty('pause', false);
      if (this.isDestroyed) return;
      this._paused = false;
      this.updateCurrentState();
      const needsAudioReload =
        needsAudioReloadBeforePlay ||
        shouldReloadAudioOnResume({
          pendingAudioReload: this.pendingAudioReload,
          hasAudioTrack: this._hasAudioTrack,
          hasFirstFrame: this._firstFrameReady,
          currentAo: this._currentAo,
        });
      if (needsAudioReload && !this._paused && !this.pauseIntentPending) {
        this.clearAudioReloadTimers();
        await this.performAudioOutputReload(0, 'resume');
      }
    } catch (err) {
      console.warn('[MpvEngine Play Error]', err);
    }
  }

  async pause(): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    this.pauseIntentPending = true;
    const hadPendingReload = this.clearAudioReloadTimers();
    if (hadPendingReload || this.audioReloadInFlight) {
      this.pendingAudioReload = true;
    }
    this.audioReloadSeq += 1;
    try {
      await setProperty('pause', true);
      if (this.isDestroyed) return;
      if (this.pauseIntentPending) {
        this._paused = true;
        this.updateCurrentState();
      }
    } catch (err) {
      console.warn('[MpvEngine Pause Error]', err);
    } finally {
      this.pauseIntentPending = false;
    }
  }

  async reloadAudioOutput(reason = 'audio_route_changed'): Promise<void> {
    const action = decideAudioRouteReloadAction({
      isInitialized: this.isInitialized,
      isDestroyed: this.isDestroyed,
      paused: this._paused || this.pauseIntentPending,
      isLoading: this._state === 'loading',
      awaitingFileLoaded: this.awaitingFileLoaded,
    });
    if (action === 'ignore') return;
    if (action === 'defer_until_resume') {
      this.pendingAudioReload = true;
      this.clearAudioReloadTimers();
      this.audioReloadSeq += 1;
      return;
    }
    this.scheduleAudioOutputReload(reason);
  }

  async togglePlay(): Promise<void> {
    if (this.paused) {
      await this.play();
    } else {
      await this.pause();
    }
  }

  async seek(targetSeconds: number): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    const seq = ++this.seekSeq;
    const prevCurrentTime = this._currentTime;
    const confirmedTime = this._lastTimePos ?? prevCurrentTime;
    const originSec = this.seekGuard ? this.seekGuard.originSec : confirmedTime;
    const prevBufferingFreezeTimePos = this.bufferingFreezeTimePos;
    try {
      const effectiveBufferedEnd = Math.max(
        this._telemetry.bufferedEnd ?? 0,
        this._telemetry.cacheDuration && this._telemetry.cacheDuration > 0
          ? confirmedTime + this._telemetry.cacheDuration
          : 0
      );
      const seekMode = resolveMpvSeekMode({
        currentTime: confirmedTime,
        targetSeconds,
        bufferedEnd:
          !this._isSeeking && effectiveBufferedEnd > 0 ? effectiveBufferedEnd : undefined,
      });
      this.seekCommandDispatched = false;
      this.seekGuard = createSeekTimePosGuard(originSec, targetSeconds, Date.now());
      this.pendingLandedTimePos = null;
      this._currentTime = targetSeconds;
      await command('seek', [targetSeconds, seekMode]);
      if (this.isDestroyed || seq !== this.seekSeq) return;
      this.seekCommandDispatched = true;
      if (
        targetSeconds < confirmedTime ||
        (effectiveBufferedEnd > 0 && targetSeconds > effectiveBufferedEnd)
      ) {
        this._telemetry.bufferedEnd = 0;
        this._telemetry.cacheDuration = 0;
      }
      if (this._pausedForCache) {
        this.bufferingFreezeTimePos = targetSeconds;
      }
      // 若下发时底层已处于 seeking=true（连续跳转被合并进同一次 seeking 状态），补标 sawSeeking 以正确响应后续 seeking:false
      if (this._isSeeking && this.seekGuard && !this.seekGuard.sawSeeking) {
        this.seekGuard = { ...this.seekGuard, sawSeeking: true };
      }
    } catch (err) {
      if (seq === this.seekSeq) {
        this.seekCommandDispatched = true;
        this.seekGuard = null;
        this.pendingLandedTimePos = null;
        this._currentTime = this._lastTimePos ?? prevCurrentTime;
        this.bufferingFreezeTimePos = prevBufferingFreezeTimePos;
      }
      console.warn('[MpvEngine Seek Error]', err);
    }
  }

  async setVolume(volume: number): Promise<void> {
    this._volume = Math.max(0, Math.min(200, volume));
    if (!this.isInitialized || this.isDestroyed) return;
    try {
      await setProperty('volume', this._volume);
    } catch (err) {
      console.warn('[MpvEngine SetVolume Error]', err);
    }
  }

  async setPlaybackRate(rate: number): Promise<void> {
    this._playbackRate = rate;
    if (!this.isInitialized || this.isDestroyed) return;
    try {
      await setProperty('speed', rate);
    } catch (err) {
      console.warn('[MpvEngine SetSpeed Error]', err);
    }
  }

  async selectAudioTrack(trackId: string): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    try {
      await setProperty('aid', formatMpvTrackIdPropertyValue(trackId));
    } catch (err) {
      console.warn('[MpvEngine SelectAudioTrack Error]', err);
    }
  }

  async selectSubtitleTrack(trackId: string | null): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    try {
      if (!trackId) {
        await setProperty('sid', 'no');
        return;
      }
      await setProperty('sub-visibility', 'yes').catch(() => {});
      if (isExternalSubtitleSource(trackId)) {
        const cachedSid = this.externalSubSidMap.get(normalizeSubtitlePathKey(trackId));
        if (cachedSid !== undefined) {
          await setProperty('sid', formatMpvTrackIdPropertyValue(cachedSid));
          return;
        }
        await command('sub-add', [trackId, 'select']);
        return;
      }
      await setProperty('sid', formatMpvTrackIdPropertyValue(trackId));
    } catch (err) {
      console.warn('[MpvEngine SelectSubtitleTrack Error]', err);
      throw err;
    }
  }

  /**
   * 宽银幕底对齐设置
   * mpv 的 video-align-y 属性范围为 -1.0 (顶部) ~ 0.0 (居中) ~ 1.0 (底部)
   * 当 bottomAlign 开启时，verticalOffsetPercent: 50 -> 0.0 (居中), 100 -> 1.0 (完全贴底)
   */
  async setVideoAlignment(verticalOffsetPercent: number, bottomAlign: boolean): Promise<void> {
    this.pendingAlignment = { verticalOffsetPercent, bottomAlign };
    if (!this.isInitialized || this.isDestroyed) return;
    await this.applyVideoAlignment(verticalOffsetPercent, bottomAlign);
  }

  private async applyVideoAlignment(verticalOffsetPercent: number, bottomAlign: boolean): Promise<void> {
    try {
      if (!bottomAlign) {
        await setProperty('video-align-y', 0.0);
      } else {
        const alignY = Math.max(0.0, Math.min(1.0, (verticalOffsetPercent - 50) / 50));
        await setProperty('video-align-y', alignY);
      }
    } catch (err) {
      console.warn('[MpvEngine SetVideoAlignment Error]', err);
    }
  }

  // ==================== Pro 硬解 / 画质 / 音字幕调校接口 ====================

  private async applyNetworkHeadersToMpv(
    userAgent?: string,
    headers?: Record<string, string>,
    isStale?: () => boolean
  ): Promise<void> {
    if (isStale?.()) return;
    let effectiveUa = (userAgent || DEFAULT_EMBY_USER_AGENT).trim() || DEFAULT_EMBY_USER_AGENT;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) {
        if (k.trim().toLowerCase() === 'user-agent' && v && v.trim()) {
          effectiveUa = v.trim();
        }
      }
    }

    await setProperty('user-agent', effectiveUa).catch((e) =>
      console.warn('[MpvEngine Set UA Warning]', e)
    );
    if (isStale?.()) return;

    // 必须使用 change-list clr + append 逐条注入请求头：X-Emby-Authorization 内含逗号，
    // 若直接 setProperty('http-header-fields', ...) 会被 mpv 按逗号拆分成多个非法头导致 HTTP 400
    await command('change-list', ['http-header-fields', 'clr', '']).catch(() =>
      setProperty('http-header-fields', '').catch(() => {})
    );
    if (isStale?.()) return;

    if (headers) {
      for (const [rawKey, rawVal] of Object.entries(headers)) {
        if (isStale?.()) return;
        const key = rawKey.trim();
        const val = rawVal?.trim();
        if (!key || !val || key.toLowerCase() === 'user-agent') continue;
        await command('change-list', ['http-header-fields', 'append', `${key}: ${val}`]).catch(
          (e) => console.warn('[MpvEngine Set Header Warning]', key, e)
        );
      }
    }
  }

  private async applyBufferConfigToMpv(): Promise<void> {
    const { durationSec, maxForwardBytes, maxBackBytes } = computeMpvBufferProperties(
      this.bufferConfig
    );
    await setProperty('demuxer-max-bytes', String(maxForwardBytes)).catch(() => {});
    await setProperty('demuxer-max-back-bytes', String(maxBackBytes)).catch(() => {});
    await setProperty('demuxer-readahead-secs', durationSec).catch(() => {});
  }

  async setBufferConfig(config: BufferConfigOptions): Promise<void> {
    this.bufferConfig = { ...config };
    if (!this.isInitialized || this.isDestroyed) return;
    await this.applyBufferConfigToMpv();
  }

  async setHwdecMode(mode: HwdecMode): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    await setProperty('hwdec', mode).catch(() => {});
  }

  async setVideoAspect(preset: VideoAspectPreset): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    if (preset === 'fill') {
      await setProperty('video-aspect-override', '-1').catch(() => {});
      await setProperty('panscan', 1.0).catch(() => {});
    } else if (preset === 'auto') {
      await setProperty('video-aspect-override', '-1').catch(() => {});
      await setProperty('panscan', 0.0).catch(() => {});
    } else {
      await setProperty('video-aspect-override', preset).catch(() => {});
      await setProperty('panscan', 0.0).catch(() => {});
    }
  }

  async setVideoEnhancement(opts: {
    toneMapping?: ToneMappingMode;
    deband?: boolean;
    brightness?: number;
    contrast?: number;
    saturation?: number;
    gamma?: number;
  }): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    if (opts.toneMapping !== undefined) {
      await setProperty('tone-mapping', opts.toneMapping).catch(() => {});
    }
    if (opts.deband !== undefined) {
      await setProperty('deband', opts.deband ? 'yes' : 'no').catch(() => {});
    }
    if (opts.brightness !== undefined) {
      await setProperty('brightness', opts.brightness).catch(() => {});
    }
    if (opts.contrast !== undefined) {
      await setProperty('contrast', opts.contrast).catch(() => {});
    }
    if (opts.saturation !== undefined) {
      await setProperty('saturation', opts.saturation).catch(() => {});
    }
    if (opts.gamma !== undefined) {
      await setProperty('gamma', opts.gamma).catch(() => {});
    }
  }

  async setAudioEnhancement(opts: {
    audioDelay?: number;
    nightMode?: boolean;
    volumeMax?: number;
  }): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    if (opts.volumeMax !== undefined) {
      await setProperty('volume-max', opts.volumeMax).catch(() => {});
    }
    if (opts.audioDelay !== undefined) {
      await setProperty('audio-delay', opts.audioDelay).catch(() => {});
    }
    if (opts.nightMode !== undefined) {
      await setProperty('af', opts.nightMode ? 'lavfi=[dynaudnorm=f=150:g=15]' : '').catch(() => {});
    }
  }

  async setSubtitleStyle(opts: SubtitleStyleOptions): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    if (opts.delay !== undefined) {
      await setProperty('sub-delay', opts.delay).catch(() => {});
    }
    if (opts.scale !== undefined) {
      await setProperty('sub-scale', opts.scale).catch(() => {});
    }
    if (opts.pos !== undefined) {
      await setProperty('sub-pos', opts.pos).catch(() => {});
    }
    if (opts.color !== undefined || opts.opacity !== undefined) {
      if (opts.color !== undefined) {
        this.subColor = normalizeHexColor(opts.color, this.subColor);
      }
      if (opts.opacity !== undefined) {
        this.subOpacity = clampSubtitleOpacity(opts.opacity, this.subOpacity);
      }
      await setProperty('sub-color', formatMpvArgbColor(this.subColor, this.subOpacity)).catch(() => {});
      await setProperty('sub-border-color', formatMpvArgbColor('#000000', this.subOpacity)).catch(() => {});
    }
    if (opts.borderSize !== undefined) {
      await setProperty('sub-border-size', clampSubtitleBorderSize(opts.borderSize)).catch(() => {});
    }
    if (opts.backOpacity !== undefined) {
      const backPct = clampSubtitleBackOpacity(opts.backOpacity);
      if (backPct <= 0) {
        await setProperty('sub-border-style', 'outline-and-shadow').catch(() => {});
        await setProperty('sub-back-color', '#00000000').catch(() => {});
        await setProperty('sub-shadow-offset', 1).catch(() => {});
      } else {
        await setProperty('sub-border-style', 'background-box').catch(() => {});
        await setProperty('sub-back-color', formatMpvArgbColor('#000000', backPct)).catch(() => {});
        await setProperty('sub-shadow-offset', 0).catch(() => {});
      }
    }
    if (opts.bold !== undefined) {
      await setProperty('sub-bold', opts.bold ? 'yes' : 'no').catch(() => {});
    }
    if (opts.overrideAssStyle !== undefined) {
      await setProperty('sub-ass-override', opts.overrideAssStyle ? 'force' : 'yes').catch(() => {});
    }
  }

  async selectSecondarySubtitleTrack(trackId: string | null): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    try {
      if (!trackId) {
        await setProperty('secondary-sid', 'no');
        return;
      }
      await setProperty('secondary-sub-visibility', 'yes').catch(() => {});
      if (isExternalSubtitleSource(trackId)) {
        const cachedSid = this.externalSubSidMap.get(normalizeSubtitlePathKey(trackId));
        if (cachedSid !== undefined) {
          await setProperty('secondary-sid', formatMpvTrackIdPropertyValue(cachedSid));
          return;
        }
        return;
      }
      await setProperty('secondary-sid', formatMpvTrackIdPropertyValue(trackId));
    } catch (err) {
      console.warn('[MpvEngine SelectSecondarySubtitleTrack Error]', err);
    }
  }

  async addExternalSubtitle(pathOrUrl: string): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    await setProperty('sub-visibility', 'yes').catch(() => {});
    await command('sub-add', [pathOrUrl, 'select']);
  }

  async frameStep(direction: 'forward' | 'backward'): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    try {
      await command(direction === 'forward' ? 'frame-step' : 'frame-back-step');
    } catch (err) {
      console.warn('[MpvEngine FrameStep Error]', err);
    }
  }

  async setAbLoop(point: 'a' | 'b' | 'clear', seconds?: number): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    if (point === 'clear') {
      await setProperty('ab-loop-a', 'no').catch(() => {});
      await setProperty('ab-loop-b', 'no').catch(() => {});
      return;
    }
    const target = seconds ?? this._currentTime;
    await setProperty(point === 'a' ? 'ab-loop-a' : 'ab-loop-b', target).catch(() => {});
  }

  async takeScreenshot(directory: string, mode: 'subtitles' | 'video' = 'subtitles'): Promise<void> {
    if (!this.isInitialized || this.isDestroyed) return;
    await setProperty('screenshot-directory', directory).catch(() => {});
    await command('screenshot', [mode]);
  }

  private emitTelemetryThrottled() {
    this.telemetryDirty = true;
    if (this.telemetryTimer !== null) return;
    this.telemetryTimer = window.setTimeout(() => {
      this.telemetryTimer = null;
      if (this.isDestroyed || !this.telemetryDirty) return;
      this.telemetryDirty = false;
      const snapshot = { ...this._telemetry };
      this.telemetryListeners.forEach((cb) => cb(snapshot));
    }, 400);
  }

  private emitTelemetryImmediate() {
    if (this.telemetryTimer !== null) {
      window.clearTimeout(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    this.telemetryDirty = false;
    if (this.isDestroyed) return;
    const snapshot = { ...this._telemetry };
    this.telemetryListeners.forEach((cb) => cb(snapshot));
  }

  async destroy(): Promise<void> {
    this.isDestroyed = true;
    this.loadEpoch++;
    if (IS_MACOS) {
      windowCommands.detachMpvWindow().catch(() => {});
    }

    if (this.unlisten) {
      try {
        this.unlisten();
      } catch {}
      this.unlisten = null;
    }
    if (this.unlistenEvents) {
      try {
        this.unlistenEvents();
      } catch {}
      this.unlistenEvents = null;
    }
    if (this.telemetryTimer !== null) {
      window.clearTimeout(this.telemetryTimer);
      this.telemetryTimer = null;
    }

    this.stopSpeedPolling();
    this.pollingStreamPos = false;
    this.clearSeekBufferTimer();
    this.clearAudioReloadTimers();
    this.audioReloadSeq += 1;
    this.pendingAudioReload = false;
    this.pauseIntentPending = false;
    this.audioReloadInFlight = false;
    this._hasAudioTrack = false;
    this._currentAo = null;
    this.seekSeq += 1;
    this.seekCommandDispatched = true;
    this.seekGuard = null;
    this.pendingLandedTimePos = null;
    this._pausedForCache = false;
    this._isSeeking = false;
    this._isSeekBuffering = false;
    this._voConfigured = false;
    this._hasPlaybackRestarted = false;
    this._firstFrameReady = false;
    this._seekable = undefined;
    this._partiallySeekable = false;
    this._lastTimePos = null;
    this._timeAdvanced = false;
    this._lastStreamPosSample = null;
    this._lastCacheSpeedAt = 0;
    this.initialTargetTime = 0;
    this.bufferingFreezeTimePos = null;
    this.timeUpdateListeners.clear();
    this.stateChangeListeners.clear();
    this.errorListeners.clear();
    this.videoDimensionsListeners.clear();
    this.tracksLoadedListeners.clear();
    this.networkSpeedListeners.clear();
    this.telemetryListeners.clear();
    this.proxyResolvedListeners.clear();
    this._networkSpeed = 0;
    this._state = 'idle';

    const task = MpvPlayerEngine.lifecycleQueue.then(async () => {
      if (this.isInitialized) {
        this.isInitialized = false;
        try {
          // 仅停止当前播放流并进入空闲状态，不调用 tauri-plugin-libmpv 的 destroy()，
          // 规避插件底层销毁时释放 event_userdata 与后台事件线程产生 Use-After-Free 崩溃。
          await setProperty('ab-loop-a', 'no').catch(() => {});
          await setProperty('ab-loop-b', 'no').catch(() => {});
          await setProperty('pause', true).catch(() => {});
          await command('stop').catch(() => {});
        } catch (e) {
          console.warn('[MpvEngine Stop Error]', e);
        }
      }
    });

    MpvPlayerEngine.lifecycleQueue = task.catch(() => {});
    await MpvPlayerEngine.lifecycleQueue;
  }

  private setState(nextState: PlayerState) {
    if (this._state === nextState) return;
    this._state = nextState;
    this.stateChangeListeners.forEach((cb) => cb(nextState));
  }

  onTimeUpdate(cb: (currentTime: number, duration: number) => void): () => void {
    this.timeUpdateListeners.add(cb);
    return () => this.timeUpdateListeners.delete(cb);
  }

  onStateChange(cb: (state: PlayerState) => void): () => void {
    this.stateChangeListeners.add(cb);
    return () => this.stateChangeListeners.delete(cb);
  }

  onError(cb: (errorMsg: string) => void): () => void {
    this.errorListeners.add(cb);
    return () => this.errorListeners.delete(cb);
  }

  onVideoDimensions(cb: (width: number, height: number) => void): () => void {
    this.videoDimensionsListeners.add(cb);
    return () => this.videoDimensionsListeners.delete(cb);
  }

  onTracksLoaded(cb: (audio: MappedTrack[], subtitles: MappedTrack[]) => void): () => void {
    this.tracksLoadedListeners.add(cb);
    return () => this.tracksLoadedListeners.delete(cb);
  }

  onNetworkSpeed(cb: (speedBytesPerSec: number) => void): () => void {
    this.networkSpeedListeners.add(cb);
    cb(this._networkSpeed);
    return () => this.networkSpeedListeners.delete(cb);
  }

  onTelemetry(cb: (telemetry: PlayerTelemetry) => void): () => void {
    this.telemetryListeners.add(cb);
    if (Object.keys(this._telemetry).length > 0) {
      cb({ ...this._telemetry });
    }
    return () => this.telemetryListeners.delete(cb);
  }

  onProxyResolved(cb: (info: ResolvedStreamProxyInfo) => void): () => void {
    this.proxyResolvedListeners.add(cb);
    if (this._lastProxyInfo) {
      cb(this._lastProxyInfo);
    }
    return () => this.proxyResolvedListeners.delete(cb);
  }
}
