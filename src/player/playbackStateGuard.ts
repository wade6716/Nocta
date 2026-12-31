export interface DanmakuRunState {
  paused: boolean;
  isLoadingVideo: boolean;
  isBuffering: boolean;
  hasFirstFrame: boolean;
  hasError: boolean;
}

export interface InitialLoadingExitState {
  hasPlaybackRestarted: boolean;
  voConfigured: boolean;
  isSeeking: boolean;
  pausedForCache: boolean;
  currentTime: number;
  targetInitialTime: number;
  timeAdvanced: boolean;
}

export interface KeyframeSeekParams {
  currentTime: number;
  targetSeconds: number;
  isInitialSeek?: boolean;
  bufferedEnd?: number;
}

export type MpvSeekMode = 'absolute+keyframes' | 'absolute+exact';

export interface DeltaSeekSessionState {
  queuedTarget: number | null;
  anchorTarget: number | null;
  lastTapAt: number;
  accumDelta: number;
}

export interface ComputeDeltaSeekParams {
  prev: DeltaSeekSessionState;
  delta: number;
  liveTime: number;
  duration: number;
  now: number;
  isSeeking?: boolean;
  sessionWindowMs?: number;
  seekingWindowMs?: number;
}

export interface ComputeDeltaSeekResult {
  target: number;
  totalDelta: number;
  nextState: DeltaSeekSessionState;
}

export type MkvCuesStatus = 'valid' | 'partial' | 'missing' | 'broken';

export interface StallRecoveryParams {
  elapsedMs: number;
  hasFirstFrame: boolean;
  cacheDuration: number;
  isMpv: boolean;
  hasError: boolean;
  usingRelay: boolean;
  relayAlreadyAttempted: boolean;
  sliceAlreadyAttempted?: boolean;
  diagnosticReachable?: boolean;
  diagnosticFinalStatus?: number | null;
  midRangeSupported?: boolean | null;
  hasMkvCues?: boolean | null;
  isMkvMedia?: boolean;
  mkvCuesStatus?: MkvCuesStatus | null;
  mkvCuesCoverageSec?: number | null;
  demuxerOpened?: boolean;
  seekable?: boolean;
  isSeeking?: boolean;
  activeDownloadSpeed?: number;
  targetInitialTime: number;
}

export type StallRecoveryAction =
  | 'none'
  | 'try_relay'
  | 'try_mkv_slice'
  | 'show_seeking_prompt'
  | 'show_non_range_prompt'
  | 'show_manual_prompt';

export interface ProactiveSeekSliceParams {
  isTauri: boolean;
  engineType: 'mpv' | 'html5';
  isMkvMedia: boolean;
  activeSliceStartSec: number | null;
  targetSeconds: number;
  currentSeconds: number;
  bufferedEndSeconds?: number;
  midRangeSupported?: boolean | null;
  hasMkvCues?: boolean | null;
  mkvCuesStatus?: MkvCuesStatus | null;
  mkvCuesCoverageSec?: number | null;
}

export type ProactiveSeekSliceDecision = 'normal' | 'slice' | 'exit_slice_to_direct';

export interface MidSeekRecoveryParams {
  elapsedMs: number;
  isMpv: boolean;
  hasFirstFrame: boolean;
  hasError: boolean;
  isSeeking: boolean;
  isBuffering: boolean;
  cacheDuration: number;
  activeDownloadSpeed: number;
  targetSeconds: number;
  isMkvMedia: boolean;
  midRangeSupported?: boolean | null;
  hasMkvCues?: boolean | null;
  mkvCuesStatus?: MkvCuesStatus | null;
  mkvCuesCoverageSec?: number | null;
  usingRelay: boolean;
  sliceAlreadyAttempted: boolean;
  relayAlreadyAttempted: boolean;
}

export type MidSeekRecoveryAction =
  | 'none'
  | 'try_mkv_slice'
  | 'try_relay'
  | 'show_non_range_hint'
  | 'show_manual_hint';

const MAX_STREAM_POS_SPEED_BYTES_PER_SEC = 300 * 1024 * 1024;

/**
 * 仅当播放非暂停、非起播加载、非缓冲、首帧已就绪且无错误时才允许弹幕前进。
 */
export function shouldDanmakuRun(state: DanmakuRunState): boolean {
  return (
    !state.paused &&
    !state.isLoadingVideo &&
    !state.isBuffering &&
    state.hasFirstFrame &&
    !state.hasError
  );
}

/**
 * 首帧与加载遮罩退出判定：
 * 禁止仅凭 file-loaded 的静态目标 time-pos 撤掉 Loading，必须确认真实出帧或时间推进且未处于 Seek/缺缓冲状态。
 */
export function shouldExitInitialLoading(state: InitialLoadingExitState): boolean {
  if (state.isSeeking || state.pausedForCache) {
    return false;
  }
  if (state.targetInitialTime > 0 && state.currentTime < 1) {
    return false;
  }
  return state.hasPlaybackRestarted || state.voConfigured || state.timeAdvanced;
}

/**
 * 起播续播与大跨度（>= 10s）跳转优先走关键帧快速寻址，避免 4K HDR10 长 GOP 逐帧解码阻塞黑屏；
 * 若前向目标已位于本地前向缓存内且跨度 <= 30s，仍允许精确跳转以免长 GOP 向前吸附导致快进卡死。
 */
export function shouldUseKeyframeSeek(params: KeyframeSeekParams): boolean {
  if (params.isInitialSeek) {
    return true;
  }
  const delta = params.targetSeconds - params.currentTime;
  const absDelta = Math.abs(delta);
  if (absDelta < 10) {
    return false;
  }
  if (
    delta > 0 &&
    absDelta <= 30 &&
    typeof params.bufferedEnd === 'number' &&
    Number.isFinite(params.bufferedEnd) &&
    params.targetSeconds <= params.bufferedEnd
  ) {
    return false;
  }
  return true;
}

/**
 * 解析发往 libmpv `seek` 命令的模式标志：
 * 全局开启 `hr-seek=no` 时，裸 `'absolute'` 会退化为向前吸附关键帧，
 * 因此非关键帧跳转必须显式传 `'absolute+exact'` 才能精准落点。
 */
export function resolveMpvSeekMode(params: KeyframeSeekParams): MpvSeekMode {
  return shouldUseKeyframeSeek(params) ? 'absolute+keyframes' : 'absolute+exact';
}

export function createInitialDeltaSeekState(): DeltaSeekSessionState {
  return {
    queuedTarget: null,
    anchorTarget: null,
    lastTapAt: 0,
    accumDelta: 0,
  };
}

/**
 * 连续步进快进/快退（方向键/滚轮 ±5s）的锚点累加状态机：
 * - 防抖队列未下发时直接基于 queuedTarget 累加；
 * - 已下发但底层仍处于 seeking，或短期内 time-pos 尚未收敛到上次目标（被在途旧事件/关键帧回弹覆盖）时，
 *   继续基于 anchorTarget 累加，彻底避免连按在当前画面反复跳回重播。
 */
export function computeNextDeltaSeekState(
  params: ComputeDeltaSeekParams
): ComputeDeltaSeekResult {
  const { prev, delta, liveTime, duration, now, isSeeking = false } = params;
  const windowMs = params.sessionWindowMs ?? 800;
  const seekingWindowMs = params.seekingWindowMs ?? 5000;
  const safeLive = Number.isFinite(liveTime) && liveTime >= 0 ? liveTime : 0;
  const clamp = (sec: number) =>
    Math.max(0, duration > 0 && Number.isFinite(duration) ? Math.min(duration, sec) : sec);

  const withinWindow = prev.lastTapAt > 0 && now - prev.lastTapAt < windowMs;
  const withinSeekingWindow = prev.lastTapAt > 0 && now - prev.lastTapAt < seekingWindowMs;

  let baseTime: number;
  if (prev.queuedTarget !== null) {
    baseTime = prev.queuedTarget;
  } else if (
    prev.anchorTarget !== null &&
    ((isSeeking && withinSeekingWindow) ||
      (withinWindow && Math.abs(safeLive - prev.anchorTarget) > 1.5))
  ) {
    baseTime = prev.anchorTarget;
  } else {
    baseTime = safeLive;
  }

  const target = clamp(baseTime + delta);
  const sameDirection =
    withinWindow && prev.accumDelta !== 0 && Math.sign(prev.accumDelta) === Math.sign(delta);
  const totalDelta = sameDirection ? prev.accumDelta + delta : delta;

  return {
    target,
    totalDelta,
    nextState: {
      queuedTarget: target,
      anchorTarget: target,
      lastTapAt: now,
      accumDelta: totalDelta,
    },
  };
}

/**
 * 限制 MpvDanmakuBridge 在失去底层 time-pos 心跳后的最大自由外推时间，防止画面卡死时弹幕独自滚完。
 */
export function computeClampedBridgeElapsed(
  rawElapsedSec: number,
  maxExtrapolationSec = 1.5
): number {
  if (!Number.isFinite(rawElapsedSec) || rawElapsedSec <= 0) {
    return 0;
  }
  if (!Number.isFinite(maxExtrapolationSec) || maxExtrapolationSec <= 0) {
    return 0;
  }
  return Math.min(rawElapsedSec, maxExtrapolationSec);
}

/**
 * 根据底层 stream-pos 增量估算网络读取速率；自动过滤 HTTP Range 瞬间跳转（> 300 MB/s）和过短采样间隔。
 */
export function computeStreamPosSpeed(
  prevPos: number,
  prevAtMs: number,
  nextPos: number,
  nextAtMs: number
): number | null {
  const dtMs = nextAtMs - prevAtMs;
  if (!Number.isFinite(dtMs) || dtMs < 200) {
    return null;
  }
  const deltaBytes = nextPos - prevPos;
  if (!Number.isFinite(deltaBytes) || deltaBytes <= 0) {
    return null;
  }
  const speed = (deltaBytes * 1000) / dtMs;
  if (!Number.isFinite(speed) || speed <= 0 || speed > MAX_STREAM_POS_SPEED_BYTES_PER_SEC) {
    return null;
  }
  return Math.round(speed);
}

/**
 * 8 秒 0 首帧卡滞看门狗的恢复决策：
 * - 上游中段不支持 Range：禁止反复重启打断，直接提示从 00:00 播放；
 * - 已打开容器且正在寻址（demuxerOpened && seekable && isSeeking）或正在高速拉流：
 *   证明链路已连通，禁止切中转掐断已下载数据重扫，仅给出温和定位提示；
 * - 常规 302/握手卡滞：优先切换内置中转。
 */
export function decideStallRecoveryAction(
  params: StallRecoveryParams
): StallRecoveryAction {
  if (
    !params.isMpv ||
    params.hasFirstFrame ||
    params.hasError ||
    params.elapsedMs < 8000 ||
    params.cacheDuration > 0.1
  ) {
    return 'none';
  }

  if (
    (params.diagnosticFinalStatus === 200 || params.midRangeSupported === false) &&
    params.targetInitialTime > 15
  ) {
    return 'show_non_range_prompt';
  }

  // 方式 B：实锤无/坏/残缺 Cues MKV（或 0 KB/s 停滞深跳 MKV）且支持中段 Range -> 自动按需 Cluster 切片直跳
  const partialExceeded =
    params.mkvCuesStatus === 'partial' &&
    typeof params.mkvCuesCoverageSec === 'number' &&
    params.targetInitialTime > params.mkvCuesCoverageSec + 5 &&
    params.targetInitialTime >= 30;
  const stalledDeepMkvSeek =
    Boolean(params.isMkvMedia) &&
    params.targetInitialTime > 180 &&
    params.activeDownloadSpeed !== undefined &&
    params.activeDownloadSpeed < 256 * 1024;
  if (
    params.midRangeSupported !== false &&
    !params.sliceAlreadyAttempted &&
    ((params.hasMkvCues === false && params.targetInitialTime > 180) ||
      partialExceeded ||
      stalledDeepMkvSeek)
  ) {
    return 'try_mkv_slice';
  }

  const activelySeekingOpenedStream =
    Boolean(params.demuxerOpened) &&
    params.seekable !== false &&
    Boolean(params.isSeeking);
  const activelyDownloading =
    Boolean(params.activeDownloadSpeed && params.activeDownloadSpeed >= 256 * 1024);

  if (params.targetInitialTime > 15 && (activelySeekingOpenedStream || activelyDownloading)) {
    return 'show_seeking_prompt';
  }

  if (
    !params.usingRelay &&
    !params.relayAlreadyAttempted &&
    params.diagnosticReachable &&
    params.diagnosticFinalStatus !== 200
  ) {
    return 'try_relay';
  }

  return 'show_manual_prompt';
}

/**
 * 播放中拖动进度条（handleSeek）的主动切片决策：
 * - 切片模式下回拖至 < 30s 自动退出切片模式，重载原流定位；
 * - 已确认缺失/损坏 Cues（或超出残缺 Cues 覆盖范围）且跨度超出缓冲时，主动直切 MKV Cluster，免除从头扫流或卡死。
 */
export function shouldProactivelySliceOnSeek(
  params: ProactiveSeekSliceParams
): ProactiveSeekSliceDecision {
  if (!params.isTauri || params.engineType !== 'mpv') {
    return 'normal';
  }

  const bufferedFar = Math.max(params.currentSeconds, params.bufferedEndSeconds || 0);
  if (params.activeSliceStartSec !== null) {
    if (params.targetSeconds < 30) {
      return 'exit_slice_to_direct';
    }
    if (
      params.targetSeconds < params.activeSliceStartSec - 2 ||
      params.targetSeconds > bufferedFar + 60
    ) {
      return 'slice';
    }
    return 'normal';
  }

  if (!params.isMkvMedia || params.midRangeSupported === false || params.targetSeconds < 30) {
    return 'normal';
  }

  if (
    params.targetSeconds >= params.currentSeconds - 5 &&
    params.targetSeconds <= bufferedFar + 15
  ) {
    return 'normal';
  }

  if (
    params.mkvCuesStatus === 'partial' &&
    typeof params.mkvCuesCoverageSec === 'number'
  ) {
    return params.targetSeconds > params.mkvCuesCoverageSec + 5 ? 'slice' : 'normal';
  }

  const cuesDeficient =
    params.mkvCuesStatus === 'missing' ||
    params.mkvCuesStatus === 'broken' ||
    params.hasMkvCues === false;
  if (
    cuesDeficient &&
    (params.targetSeconds > bufferedFar + 60 || params.targetSeconds < params.currentSeconds - 60)
  ) {
    return 'slice';
  }

  return 'normal';
}

/**
 * 播放中拖动进度条卡滞看门狗（8s / 15s）的恢复决策：
 * 即使片源曾被误判或发生代理半开连接假死，8s 停滞 (< 256 KB/s) 或 15s 慢扫未出帧即切入 Rust 切片或透明中转。
 */
export function decideMidSeekRecoveryAction(
  params: MidSeekRecoveryParams
): MidSeekRecoveryAction {
  if (
    !params.isMpv ||
    !params.hasFirstFrame ||
    params.hasError ||
    params.cacheDuration > 0.2 ||
    (!params.isSeeking && !params.isBuffering) ||
    params.elapsedMs < 8000
  ) {
    return 'none';
  }

  if (params.midRangeSupported === false) {
    return 'show_non_range_hint';
  }

  const isStalled = params.activeDownloadSpeed < 256 * 1024;
  const cuesDeficient =
    params.hasMkvCues === false ||
    params.mkvCuesStatus === 'missing' ||
    params.mkvCuesStatus === 'broken' ||
    (params.mkvCuesStatus === 'partial' &&
      typeof params.mkvCuesCoverageSec === 'number' &&
      params.targetSeconds > params.mkvCuesCoverageSec + 5);

  if (
    params.isMkvMedia &&
    params.targetSeconds >= 30 &&
    !params.sliceAlreadyAttempted &&
    (cuesDeficient || isStalled || params.elapsedMs >= 15000)
  ) {
    return 'try_mkv_slice';
  }

  if (!params.usingRelay && !params.relayAlreadyAttempted && isStalled) {
    return 'try_relay';
  }

  if (
    params.elapsedMs >= 15000 &&
    (params.sliceAlreadyAttempted || params.relayAlreadyAttempted || !params.isMkvMedia)
  ) {
    return 'show_manual_hint';
  }

  return 'none';
}

export interface SeekTimePosGuardState {
  targetSec: number;
  originSec: number;
  issuedAt: number;
  sawSeeking: boolean;
  settled: boolean;
}

export interface EvaluateSeekTimePosParams {
  guard: SeekTimePosGuardState | null;
  timePos: number;
  now: number;
  isSeeking?: boolean;
  graceMs?: number;
}

export interface EvaluateSeekTimePosResult {
  accept: boolean;
  nextGuard: SeekTimePosGuardState | null;
}

export function createSeekTimePosGuard(
  originSec: number,
  targetSec: number,
  issuedAt: number
): SeekTimePosGuardState {
  return {
    targetSec,
    originSec,
    issuedAt,
    sawSeeking: false,
    settled: false,
  };
}

/**
 * 判断底层上报的 `time-pos` 是否已从 `originSec` 收敛到 `targetSec` 附近（兼容长 GOP 关键帧落点偏移），
 * 用于区分真正完成定位后的新时间点与 Seek 指令在途期间的旧位置心跳。
 */
export function hasSeekPositionConverged(
  originSec: number,
  targetSec: number,
  timePos: number
): boolean {
  if (!Number.isFinite(timePos) || !Number.isFinite(targetSec) || !Number.isFinite(originSec)) {
    return false;
  }
  const jumpDist = Math.abs(targetSec - originSec);
  const distToTarget = Math.abs(timePos - targetSec);
  const distToOrigin = Math.abs(timePos - originSec);

  if (jumpDist < 0.25) {
    return distToTarget <= 0.6;
  }

  const movedPastTargetAwayFromOrigin =
    (targetSec < originSec && timePos <= targetSec) ||
    (targetSec > originSec && timePos >= targetSec);

  if (jumpDist < 1.0 - 1e-6) {
    if (movedPastTargetAwayFromOrigin) {
      return distToTarget <= 0.6;
    }
    return distToTarget <= Math.min(0.6, jumpDist * 0.6) && distToTarget < distToOrigin;
  }

  if (jumpDist < 10 - 1e-6) {
    if (movedPastTargetAwayFromOrigin) {
      return distToTarget <= Math.min(2.5, Math.max(1.0, jumpDist * 0.5));
    }
    return distToTarget <= Math.max(0.8, jumpDist * 0.35) && distToTarget < distToOrigin;
  }

  const keyframeTolerance = Math.min(20, Math.max(14, jumpDist * 0.5));
  if (movedPastTargetAwayFromOrigin) {
    return distToTarget <= keyframeTolerance;
  }
  return distToTarget <= keyframeTolerance && distToOrigin >= 3.0 && distToTarget < distToOrigin;
}

/**
 * 判断在 `seeking=true` 期间收到的 `time-pos` 是否属于已落地的目标位置（而非 Seek 前在途旧心跳），
 * 用于暂停态或长 GOP 关键帧偏移较大时缓存真实落地秒数，在 `seeking: false` / `playback-restart` 时平滑同步。
 */
export function isLikelyPostSeekPosition(
  originSec: number,
  targetSec: number,
  timePos: number
): boolean {
  if (!Number.isFinite(timePos) || !Number.isFinite(targetSec) || !Number.isFinite(originSec)) {
    return false;
  }
  if (hasSeekPositionConverged(originSec, targetSec, timePos)) {
    return true;
  }
  const jumpDist = Math.abs(targetSec - originSec);
  if (jumpDist < 10 - 1e-6) {
    return false;
  }
  const movedPastTargetAwayFromOrigin =
    (targetSec < originSec && timePos <= targetSec) ||
    (targetSec > originSec && timePos >= targetSec);
  if (movedPastTargetAwayFromOrigin) {
    return true;
  }
  const distToOrigin = Math.abs(timePos - originSec);
  const distToTarget = Math.abs(timePos - targetSec);
  return distToOrigin >= 3.0 && distToTarget < distToOrigin;
}

/**
 * 进度条/Seek 后对底层 `time-pos` 的防回弹守卫：
 * - 底层仍处于 `seeking` 时抑制在途旧位置（避免先跳到目标 -> 弹回原位 -> 再跳回目标的闪现）；
 * - 收到 `seeking: true -> false` 或 `playback-restart` 结算标记后立即放行；
 * - 极快本地缓存跳转（未观测到 `seeking: true`）且已收敛到目标附近时立即放行；
 * - 超出宽限窗（默认 700ms）后强制放行，确保不可寻址流被忽略跳转时不锁死进度条。
 */
export function evaluateSeekTimePosGuard(
  params: EvaluateSeekTimePosParams
): EvaluateSeekTimePosResult {
  const { guard, timePos, now, isSeeking = false } = params;
  const graceMs = params.graceMs ?? 700;

  if (!guard) {
    return { accept: true, nextGuard: null };
  }

  if (isSeeking) {
    return {
      accept: false,
      nextGuard: guard.sawSeeking ? guard : { ...guard, sawSeeking: true },
    };
  }

  if (guard.settled || guard.sawSeeking) {
    return { accept: true, nextGuard: null };
  }

  if (hasSeekPositionConverged(guard.originSec, guard.targetSec, timePos)) {
    return { accept: true, nextGuard: null };
  }

  if (now - guard.issuedAt >= graceMs) {
    return { accept: true, nextGuard: null };
  }

  return { accept: false, nextGuard: guard };
}

export type AudioRouteReloadAction = 'defer_until_resume' | 'reload_now' | 'ignore';

/**
 * 决策系统音频路由变化（蓝牙断开/重连、插拔耳机、HFP/A2DP 切换）后 `libmpv` 的 AO 重载策略：
 * - 未初始化或已销毁时忽略；
 * - 当前处于暂停态、加载中或等待 `file-loaded` 时延迟到恢复播放（`play()`）时再执行 `ao-reload`，
 *   避免在蓝牙尚未完成 A2DP 握手或暂停挂起期重载后再次进入无声状态；
 * - 当前正在播放时立即执行防抖后的 `ao-reload`，无缝切换到新默认输出设备。
 */
export function decideAudioRouteReloadAction(params: {
  isInitialized: boolean;
  isDestroyed: boolean;
  paused: boolean;
  isLoading: boolean;
  awaitingFileLoaded: boolean;
}): AudioRouteReloadAction {
  if (!params.isInitialized || params.isDestroyed) {
    return 'ignore';
  }
  if (params.paused || params.isLoading || params.awaitingFileLoaded) {
    return 'defer_until_resume';
  }
  return 'reload_now';
}

/**
 * 决策在 `play()` 恢复播放时是否需要执行 `ao-reload` 重建音频输出管线：
 * - 暂停期间曾发生过音频路由切换（`pendingAudioReload`）→ 必须重载；
 * - 或当前已有音轨且首帧已就绪，但 `current-ao` 掉回空/`null`（蓝牙断开期间跌落至 null AO）→ 必须重载。
 */
export function shouldReloadAudioOnResume(params: {
  pendingAudioReload: boolean;
  hasAudioTrack: boolean;
  hasFirstFrame: boolean;
  currentAo: string | null;
}): boolean {
  if (params.pendingAudioReload) {
    return true;
  }
  if (!params.hasAudioTrack || !params.hasFirstFrame || params.currentAo === null) {
    return false;
  }
  const normalized = params.currentAo.trim().toLowerCase();
  return normalized === '' || normalized === 'null';
}

export interface BufferStallGuardParams {
  now: number;
  isBuffering: boolean;
  hasFirstFrame: boolean;
  paused: boolean;
  isLoadingVideo: boolean;
  hasError: boolean;
  isSeeking: boolean;
  hasQueuedDeltaSeek: boolean;
  hasPendingSeek: boolean;
  fastForwardActive: boolean;
  lastSeekIssuedAt: number;
  lastSeekCompletedAt: number;
  lastFastForwardEndedAt?: number;
  seekIssueGraceMs?: number;
  seekSettleGraceMs?: number;
  fastForwardGraceMs?: number;
}

export interface EvaluateBufferStallEpisodeParams extends BufferStallGuardParams {
  prevStallTimestamps: readonly number[];
  windowMs?: number;
  minStallIntervalMs?: number;
  congestedThreshold?: number;
}

export interface EvaluateBufferStallEpisodeResult {
  ignoreForLineSwitch: boolean;
  nextStallTimestamps: number[];
  shouldPromptImmediateCongestion: boolean;
  shouldScheduleLongStallTimer: boolean;
}

/**
 * 判断当前 `isBuffering` 是否由用户主动快进/快退/拖拽进度条/临时长按倍速及其落地后的短暂重填缓冲引起：
 * - 处于底层 `seeking`、方向键步进防抖未落盘、`pendingSeek` 寻址监控或长按临时倍速期间一律视为用户跳转操作；
 * - 距最近一次发起 Seek `<= 4.5s` 或距底层 `seeking` 刚结束 `<= 2.5s`（新 Range 解复用器首轮填队列期）同样豁免，
 *   防止多次快进跳出已缓存区间时误判为“线路连续缓冲拥堵”。
 */
export function isSeekOrFastForwardBuffering(params: BufferStallGuardParams): boolean {
  const seekIssueGraceMs = params.seekIssueGraceMs ?? 4500;
  const seekSettleGraceMs = params.seekSettleGraceMs ?? 2500;
  const fastForwardGraceMs = params.fastForwardGraceMs ?? 1500;

  if (
    params.isSeeking ||
    params.hasQueuedDeltaSeek ||
    params.hasPendingSeek ||
    params.fastForwardActive
  ) {
    return true;
  }
  if (params.lastSeekIssuedAt > 0 && params.now - params.lastSeekIssuedAt <= seekIssueGraceMs) {
    return true;
  }
  if (
    params.lastSeekCompletedAt > 0 &&
    params.now - params.lastSeekCompletedAt <= seekSettleGraceMs
  ) {
    return true;
  }
  const ffEndedAt = params.lastFastForwardEndedAt ?? 0;
  if (ffEndedAt > 0 && params.now - ffEndedAt <= fastForwardGraceMs) {
    return true;
  }
  return false;
}

/**
 * 评估播放途中自然网络缓冲卡顿（用于多备用线路择优切换提醒）：
 * - 严格过滤所有 Seek / 快进 / 临时倍速引起的正常分段重拉流缓冲，绝不写入卡顿计数或启动慢缓冲计时器；
 * - 对同一卡顿事件内的亚秒级状态抖动按 `minStallIntervalMs`（默认 1.5s）去重；
 * - 仅当正常连续观影途中在 `windowMs`（默认 35s）内发生 `>= 3` 次独立断流卡顿时提示“连续缓冲拥堵”，
 *   否则交由外层 `6.5s` 单次长卡顿定时器兜底并在触发前二次复核非 Seek 状态。
 */
export function evaluateBufferStallEpisode(
  params: EvaluateBufferStallEpisodeParams
): EvaluateBufferStallEpisodeResult {
  const windowMs = params.windowMs ?? 35_000;
  const minStallIntervalMs = params.minStallIntervalMs ?? 1500;
  const congestedThreshold = params.congestedThreshold ?? 3;
  const pruned = params.prevStallTimestamps.filter((t) => params.now - t <= windowMs);

  if (
    !params.isBuffering ||
    !params.hasFirstFrame ||
    params.paused ||
    params.isLoadingVideo ||
    params.hasError ||
    isSeekOrFastForwardBuffering(params)
  ) {
    return {
      ignoreForLineSwitch: true,
      nextStallTimestamps: pruned,
      shouldPromptImmediateCongestion: false,
      shouldScheduleLongStallTimer: false,
    };
  }

  const lastStallAt = pruned.length > 0 ? pruned[pruned.length - 1] : 0;
  const isDistinctEpisode = lastStallAt <= 0 || params.now - lastStallAt >= minStallIntervalMs;
  const nextStallTimestamps = isDistinctEpisode ? [...pruned, params.now] : pruned;

  if (nextStallTimestamps.length >= congestedThreshold) {
    return {
      ignoreForLineSwitch: false,
      nextStallTimestamps,
      shouldPromptImmediateCongestion: true,
      shouldScheduleLongStallTimer: false,
    };
  }

  return {
    ignoreForLineSwitch: false,
    nextStallTimestamps,
    shouldPromptImmediateCongestion: false,
    shouldScheduleLongStallTimer: true,
  };
}
