import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeClampedBridgeElapsed,
  computeNextDeltaSeekState,
  computeStreamPosSpeed,
  createInitialDeltaSeekState,
  createSeekTimePosGuard,
  decideAudioRouteReloadAction,
  decideMidSeekRecoveryAction,
  decideStallRecoveryAction,
  evaluateBufferStallEpisode,
  evaluateSeekTimePosGuard,
  hasSeekPositionConverged,
  isLikelyPostSeekPosition,
  isSeekOrFastForwardBuffering,
  resolveMpvSeekMode,
  shouldDanmakuRun,
  shouldExitInitialLoading,
  shouldProactivelySliceOnSeek,
  shouldReloadAudioOnResume,
  shouldUseKeyframeSeek,
} from '../src/player/playbackStateGuard.ts';
import { AudioRouteReloadController } from '../src/player/audioRouteReloadController.ts';

test('decideAudioRouteReloadAction defers reload while paused/loading and reloads immediately while playing', () => {
  assert.equal(
    decideAudioRouteReloadAction({
      isInitialized: false,
      isDestroyed: false,
      paused: false,
      isLoading: false,
      awaitingFileLoaded: false,
    }),
    'ignore'
  );
  assert.equal(
    decideAudioRouteReloadAction({
      isInitialized: true,
      isDestroyed: false,
      paused: true,
      isLoading: false,
      awaitingFileLoaded: false,
    }),
    'defer_until_resume'
  );
  assert.equal(
    decideAudioRouteReloadAction({
      isInitialized: true,
      isDestroyed: false,
      paused: false,
      isLoading: true,
      awaitingFileLoaded: false,
    }),
    'defer_until_resume'
  );
  assert.equal(
    decideAudioRouteReloadAction({
      isInitialized: true,
      isDestroyed: false,
      paused: false,
      isLoading: false,
      awaitingFileLoaded: false,
    }),
    'reload_now'
  );
});

test('shouldReloadAudioOnResume triggers ao-reload after paused route change or null AO fallback', () => {
  // 暂停期间蓝牙断开再重连 -> 恢复播放必须触发 ao-reload
  assert.equal(
    shouldReloadAudioOnResume({
      pendingAudioReload: true,
      hasAudioTrack: true,
      hasFirstFrame: true,
      currentAo: 'coreaudio',
    }),
    true
  );

  // 未标记路由变更，但 current-ao 已跌落至 null/空 -> 恢复播放自动自愈
  assert.equal(
    shouldReloadAudioOnResume({
      pendingAudioReload: false,
      hasAudioTrack: true,
      hasFirstFrame: true,
      currentAo: 'null',
    }),
    true
  );
  assert.equal(
    shouldReloadAudioOnResume({
      pendingAudioReload: false,
      hasAudioTrack: true,
      hasFirstFrame: true,
      currentAo: '',
    }),
    true
  );

  // 正常暂停/恢复且 AO 活跃 -> 不做多余重载
  assert.equal(
    shouldReloadAudioOnResume({
      pendingAudioReload: false,
      hasAudioTrack: true,
      hasFirstFrame: true,
      currentAo: 'coreaudio',
    }),
    false
  );

  // 无音轨或首帧未就绪时，不误判空 current-ao
  assert.equal(
    shouldReloadAudioOnResume({
      pendingAudioReload: false,
      hasAudioTrack: false,
      hasFirstFrame: true,
      currentAo: '',
    }),
    false
  );
});

test('shouldDanmakuRun freezes danmaku during loading, buffering, unready first frame, pause, or error', () => {
  assert.equal(
    shouldDanmakuRun({
      paused: false,
      isLoadingVideo: false,
      isBuffering: false,
      hasFirstFrame: true,
      hasError: false,
    }),
    true
  );

  assert.equal(
    shouldDanmakuRun({
      paused: false,
      isLoadingVideo: true,
      isBuffering: false,
      hasFirstFrame: false,
      hasError: false,
    }),
    false
  );

  assert.equal(
    shouldDanmakuRun({
      paused: false,
      isLoadingVideo: false,
      isBuffering: true,
      hasFirstFrame: true,
      hasError: false,
    }),
    false
  );

  assert.equal(
    shouldDanmakuRun({
      paused: false,
      isLoadingVideo: false,
      isBuffering: false,
      hasFirstFrame: false,
      hasError: false,
    }),
    false
  );

  assert.equal(
    shouldDanmakuRun({
      paused: true,
      isLoadingVideo: false,
      isBuffering: false,
      hasFirstFrame: true,
      hasError: false,
    }),
    false
  );
});

test('shouldExitInitialLoading prevents exiting loading on static file-loaded time-pos (e.g. 22:30 or 00:00)', () => {
  assert.equal(
    shouldExitInitialLoading({
      hasPlaybackRestarted: false,
      voConfigured: false,
      isSeeking: false,
      pausedForCache: false,
      currentTime: 1350,
      targetInitialTime: 1350,
      timeAdvanced: false,
    }),
    false
  );

  assert.equal(
    shouldExitInitialLoading({
      hasPlaybackRestarted: true,
      voConfigured: false,
      isSeeking: true,
      pausedForCache: false,
      currentTime: 1350,
      targetInitialTime: 1350,
      timeAdvanced: false,
    }),
    false
  );

  assert.equal(
    shouldExitInitialLoading({
      hasPlaybackRestarted: true,
      voConfigured: true,
      isSeeking: false,
      pausedForCache: false,
      currentTime: 1350,
      targetInitialTime: 1350,
      timeAdvanced: false,
    }),
    true
  );

  assert.equal(
    shouldExitInitialLoading({
      hasPlaybackRestarted: false,
      voConfigured: true,
      isSeeking: false,
      pausedForCache: false,
      currentTime: 0.2,
      targetInitialTime: 0,
      timeAdvanced: false,
    }),
    true
  );
});

test('shouldUseKeyframeSeek uses keyframe seek for initial resume and >= 10s jumps, exact for short steps and <=30s buffered forward steps', () => {
  assert.equal(shouldUseKeyframeSeek({ currentTime: 0, targetSeconds: 5, isInitialSeek: true }), true);
  assert.equal(shouldUseKeyframeSeek({ currentTime: 100, targetSeconds: 105 }), false);
  assert.equal(shouldUseKeyframeSeek({ currentTime: 100, targetSeconds: 110 }), true);
  assert.equal(shouldUseKeyframeSeek({ currentTime: 500, targetSeconds: 100 }), true);
  // Forward jump within local forward cache (<= 30s) stays exact so long-GOP videos never snap backward
  assert.equal(
    shouldUseKeyframeSeek({ currentTime: 100, targetSeconds: 115, bufferedEnd: 130 }),
    false
  );
  assert.equal(
    shouldUseKeyframeSeek({ currentTime: 100, targetSeconds: 130, bufferedEnd: 130 }),
    false
  );
  // Beyond 30s or beyond bufferedEnd falls back to keyframe seek
  assert.equal(
    shouldUseKeyframeSeek({ currentTime: 100, targetSeconds: 135, bufferedEnd: 160 }),
    true
  );
  assert.equal(
    shouldUseKeyframeSeek({ currentTime: 100, targetSeconds: 115, bufferedEnd: 110 }),
    true
  );
  // Initial resume stays keyframe even if bufferedEnd is somehow set
  assert.equal(
    shouldUseKeyframeSeek({ currentTime: 0, targetSeconds: 15, isInitialSeek: true, bufferedEnd: 60 }),
    true
  );
});

test('resolveMpvSeekMode always emits explicit absolute+exact for non-keyframe seeks under hr-seek=no', () => {
  assert.equal(resolveMpvSeekMode({ currentTime: 101.2, targetSeconds: 106.2 }), 'absolute+exact');
  assert.equal(
    resolveMpvSeekMode({ currentTime: 101.2, targetSeconds: 116.2, bufferedEnd: 140 }),
    'absolute+exact'
  );
  assert.equal(
    resolveMpvSeekMode({ currentTime: 101.2, targetSeconds: 180, bufferedEnd: 140 }),
    'absolute+keyframes'
  );
  assert.equal(
    resolveMpvSeekMode({ currentTime: 0, targetSeconds: 5, isInitialSeek: true }),
    'absolute+keyframes'
  );
});

test('computeNextDeltaSeekState accumulates rapid taps on anchor target despite stale/snapped time-pos', () => {
  let state = createInitialDeltaSeekState();

  // Tap 1 at t=1000ms while playing at 101.2s
  const tap1 = computeNextDeltaSeekState({
    prev: state,
    delta: 5,
    liveTime: 101.2,
    duration: 3600,
    now: 1000,
  });
  assert.equal(tap1.target, 106.2);
  assert.equal(tap1.totalDelta, 5);
  state = tap1.nextState;

  // Tap 2 at t=1100ms (still queued before 140ms flush), liveTime is still 101.3s
  const tap2 = computeNextDeltaSeekState({
    prev: state,
    delta: 5,
    liveTime: 101.3,
    duration: 3600,
    now: 1100,
  });
  assert.equal(tap2.target, 111.2);
  assert.equal(tap2.totalDelta, 10);
  state = tap2.nextState;

  // Simulate flush at t=1240ms (queuedTarget cleared, anchorTarget retained = 111.2)
  state = { ...state, queuedTarget: null };

  // Tap 3 at t=1400ms while mpv is still seeking or pushed stale 100.0s keyframe time-pos
  const tap3 = computeNextDeltaSeekState({
    prev: state,
    delta: 5,
    liveTime: 100.0,
    duration: 3600,
    now: 1400,
    isSeeking: false,
  });
  assert.equal(tap3.target, 116.2);
  assert.equal(tap3.totalDelta, 15);
  state = { ...tap3.nextState, queuedTarget: null };

  // Tap 4 at t=1700ms after mpv cleanly converged to 116.5s (within 1.5s of 116.2) -> tracks liveTime
  const tap4 = computeNextDeltaSeekState({
    prev: state,
    delta: 5,
    liveTime: 116.5,
    duration: 3600,
    now: 1700,
    isSeeking: false,
  });
  assert.equal(tap4.target, 121.5);
  assert.equal(tap4.totalDelta, 20);
  state = tap4.nextState;

  // Direction reversal (-5s) inside queue undoes cleanly and resets HUD accumDelta sign
  const tapReverse = computeNextDeltaSeekState({
    prev: state,
    delta: -5,
    liveTime: 116.6,
    duration: 3600,
    now: 1780,
  });
  assert.equal(tapReverse.target, 116.5);
  assert.equal(tapReverse.totalDelta, -5);
  state = { ...tapReverse.nextState, queuedTarget: null };

  // After session expires (> 800ms) and not seeking, starts fresh from liveTime and clamps to [0, duration]
  const tapExpired = computeNextDeltaSeekState({
    prev: state,
    delta: 5,
    liveTime: 3598,
    duration: 3600,
    now: 3000,
    isSeeking: false,
  });
  assert.equal(tapExpired.target, 3600);
  assert.equal(tapExpired.totalDelta, 5);

  // Within seekingWindowMs (5000ms) while still seeking, recent anchorTarget is still honored
  const recentAnchorState = {
    queuedTarget: null,
    anchorTarget: 105,
    lastTapAt: 10_000,
    accumDelta: 5,
  };
  const tapStillSeeking = computeNextDeltaSeekState({
    prev: recentAnchorState,
    delta: 5,
    liveTime: 100.5,
    duration: 3600,
    now: 12_000,
    isSeeking: true,
  });
  assert.equal(tapStillSeeking.target, 110);

  // Beyond seekingWindowMs (e.g. 13 minutes later during unrelated frame-step / A-B loop seek),
  // stale anchorTarget MUST NOT pull playback backward
  const tapUnrelatedSeek = computeNextDeltaSeekState({
    prev: recentAnchorState,
    delta: 5,
    liveTime: 900,
    duration: 3600,
    now: 800_000,
    isSeeking: true,
  });
  assert.equal(tapUnrelatedSeek.target, 905);
  assert.equal(tapUnrelatedSeek.totalDelta, 5);
});

test('computeClampedBridgeElapsed caps runaway extrapolation without time-pos heartbeats', () => {
  assert.equal(computeClampedBridgeElapsed(-1), 0);
  assert.equal(computeClampedBridgeElapsed(Number.NaN), 0);
  assert.equal(computeClampedBridgeElapsed(0.4, 1.5), 0.4);
  assert.equal(computeClampedBridgeElapsed(18.5, 1.5), 1.5);
});

test('computeStreamPosSpeed reports 20 MB/s sequential reads while ignoring Range seek jumps', () => {
  const spd = computeStreamPosSpeed(0, 1000, 20 * 1024 * 1024, 2000);
  assert.equal(spd, 20 * 1024 * 1024);

  assert.equal(computeStreamPosSpeed(1024, 1000, 1_200_000_000, 1500), null);
  assert.equal(computeStreamPosSpeed(0, 1000, 100_000, 1050), null);
});

test('decideStallRecoveryAction supports relay fallback, non-Range mid-file, and manual prompt', () => {
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 5000,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: false,
      relayAlreadyAttempted: false,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      targetInitialTime: 1350,
    }),
    'none'
  );

  // Reachable 206 -> try_relay -> show_manual_prompt
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: false,
      relayAlreadyAttempted: false,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      midRangeSupported: true,
      targetInitialTime: 1350,
    }),
    'try_relay'
  );

  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: true,
      relayAlreadyAttempted: true,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      targetInitialTime: 1350,
    }),
    'show_manual_prompt'
  );

  // HTTP 206 on 0-0 but HTTP 200 on mid-file Range -> show_non_range_prompt
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: false,
      relayAlreadyAttempted: false,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      midRangeSupported: false,
      targetInitialTime: 1350,
    }),
    'show_non_range_prompt'
  );

  // Container already opened & actively seeking on direct stream -> DO NOT interrupt with try_relay
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: false,
      relayAlreadyAttempted: false,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      midRangeSupported: true,
      demuxerOpened: true,
      seekable: true,
      isSeeking: true,
      targetInitialTime: 110,
    }),
    'show_seeking_prompt'
  );

  // Actively downloading at high speed -> DO NOT interrupt with try_relay
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: false,
      relayAlreadyAttempted: false,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      midRangeSupported: true,
      activeDownloadSpeed: 4 * 1024 * 1024,
      targetInitialTime: 110,
    }),
    'show_seeking_prompt'
  );

  // Mode B: Cue-less MKV with deep resume (> 180s, e.g. 28:00) -> auto try_mkv_slice
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: false,
      relayAlreadyAttempted: false,
      sliceAlreadyAttempted: false,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      midRangeSupported: true,
      hasMkvCues: false,
      demuxerOpened: true,
      seekable: true,
      isSeeking: true,
      targetInitialTime: 1680,
    }),
    'try_mkv_slice'
  );

  // Mode B: Cue-less MKV with short skip (<= 180s, e.g. 01:50 intro skip) -> keep natural scan (show_seeking_prompt)
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: false,
      relayAlreadyAttempted: false,
      sliceAlreadyAttempted: false,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      midRangeSupported: true,
      hasMkvCues: false,
      demuxerOpened: true,
      seekable: true,
      isSeeking: true,
      targetInitialTime: 110,
    }),
    'show_seeking_prompt'
  );

  // Already attempted slice -> do NOT loop try_mkv_slice
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: true,
      relayAlreadyAttempted: true,
      sliceAlreadyAttempted: true,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      midRangeSupported: true,
      hasMkvCues: false,
      demuxerOpened: true,
      seekable: true,
      isSeeking: true,
      targetInitialTime: 1680,
    }),
    'show_seeking_prompt'
  );

  // Stalled deep MKV seek (0 KB/s) even if Cues was not flagged false -> try_mkv_slice
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: false,
      relayAlreadyAttempted: false,
      sliceAlreadyAttempted: false,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      midRangeSupported: true,
      isMkvMedia: true,
      demuxerOpened: true,
      seekable: true,
      isSeeking: true,
      activeDownloadSpeed: 0,
      targetInitialTime: 1492,
    }),
    'try_mkv_slice'
  );

  // Partial Cues exceeded on startup resume -> try_mkv_slice
  assert.equal(
    decideStallRecoveryAction({
      elapsedMs: 8500,
      hasFirstFrame: false,
      cacheDuration: 0,
      isMpv: true,
      hasError: false,
      usingRelay: false,
      relayAlreadyAttempted: false,
      sliceAlreadyAttempted: false,
      diagnosticReachable: true,
      diagnosticFinalStatus: 206,
      midRangeSupported: true,
      isMkvMedia: true,
      mkvCuesStatus: 'partial',
      mkvCuesCoverageSec: 600,
      targetInitialTime: 1492,
    }),
    'try_mkv_slice'
  );
});

test('shouldProactivelySliceOnSeek handles slice exit, out-of-range re-slice, partial Cues, and missing/broken Cues', () => {
  // Already sliced & user seeks back < 30s -> exit_slice_to_direct
  assert.equal(
    shouldProactivelySliceOnSeek({
      isTauri: true,
      engineType: 'mpv',
      isMkvMedia: true,
      activeSliceStartSec: 1485,
      targetSeconds: 20,
      currentSeconds: 1500,
      bufferedEndSeconds: 1560,
    }),
    'exit_slice_to_direct'
  );

  // Already sliced & user seeks back before slice start (>= 30s) -> slice
  assert.equal(
    shouldProactivelySliceOnSeek({
      isTauri: true,
      engineType: 'mpv',
      isMkvMedia: true,
      activeSliceStartSec: 1485,
      targetSeconds: 600,
      currentSeconds: 1500,
      bufferedEndSeconds: 1560,
    }),
    'slice'
  );

  // Normal stream, broken/missing Cues, jump beyond buffer -> proactive slice
  assert.equal(
    shouldProactivelySliceOnSeek({
      isTauri: true,
      engineType: 'mpv',
      isMkvMedia: true,
      activeSliceStartSec: null,
      targetSeconds: 1492,
      currentSeconds: 15,
      bufferedEndSeconds: 120,
      midRangeSupported: true,
      hasMkvCues: false,
      mkvCuesStatus: 'broken',
    }),
    'slice'
  );

  // Partial Cues covering 0..600s: jump to 300s stays normal, jump to 1492s slices
  assert.equal(
    shouldProactivelySliceOnSeek({
      isTauri: true,
      engineType: 'mpv',
      isMkvMedia: true,
      activeSliceStartSec: null,
      targetSeconds: 300,
      currentSeconds: 10,
      bufferedEndSeconds: 40,
      midRangeSupported: true,
      hasMkvCues: false,
      mkvCuesStatus: 'partial',
      mkvCuesCoverageSec: 600,
    }),
    'normal'
  );
  assert.equal(
    shouldProactivelySliceOnSeek({
      isTauri: true,
      engineType: 'mpv',
      isMkvMedia: true,
      activeSliceStartSec: null,
      targetSeconds: 1492,
      currentSeconds: 10,
      bufferedEndSeconds: 40,
      midRangeSupported: true,
      hasMkvCues: false,
      mkvCuesStatus: 'partial',
      mkvCuesCoverageSec: 600,
    }),
    'slice'
  );
});

test('decideMidSeekRecoveryAction catches 0 KB/s mid-playback seeks and slow sequential scans', () => {
  // Exact scenario reported: MKV, Cues misreported valid, 0 KB/s for 8s at 24:52 (1492s) -> try_mkv_slice
  assert.equal(
    decideMidSeekRecoveryAction({
      elapsedMs: 8200,
      isMpv: true,
      hasFirstFrame: true,
      hasError: false,
      isSeeking: true,
      isBuffering: true,
      cacheDuration: 0,
      activeDownloadSpeed: 0,
      targetSeconds: 1492,
      isMkvMedia: true,
      midRangeSupported: true,
      hasMkvCues: true,
      mkvCuesStatus: 'valid',
      usingRelay: false,
      sliceAlreadyAttempted: false,
      relayAlreadyAttempted: false,
    }),
    'try_mkv_slice'
  );

  // Fast download at 8.5s -> wait until 15s, then slice
  assert.equal(
    decideMidSeekRecoveryAction({
      elapsedMs: 8500,
      isMpv: true,
      hasFirstFrame: true,
      hasError: false,
      isSeeking: true,
      isBuffering: true,
      cacheDuration: 0,
      activeDownloadSpeed: 2 * 1024 * 1024,
      targetSeconds: 1492,
      isMkvMedia: true,
      midRangeSupported: true,
      hasMkvCues: true,
      usingRelay: false,
      sliceAlreadyAttempted: false,
      relayAlreadyAttempted: false,
    }),
    'none'
  );
  assert.equal(
    decideMidSeekRecoveryAction({
      elapsedMs: 15200,
      isMpv: true,
      hasFirstFrame: true,
      hasError: false,
      isSeeking: true,
      isBuffering: true,
      cacheDuration: 0,
      activeDownloadSpeed: 2 * 1024 * 1024,
      targetSeconds: 1492,
      isMkvMedia: true,
      midRangeSupported: true,
      hasMkvCues: true,
      usingRelay: false,
      sliceAlreadyAttempted: false,
      relayAlreadyAttempted: false,
    }),
    'try_mkv_slice'
  );

  // Non-MKV or < 30s stalled -> try_relay
  assert.equal(
    decideMidSeekRecoveryAction({
      elapsedMs: 8500,
      isMpv: true,
      hasFirstFrame: true,
      hasError: false,
      isSeeking: true,
      isBuffering: true,
      cacheDuration: 0,
      activeDownloadSpeed: 0,
      targetSeconds: 20,
      isMkvMedia: true,
      midRangeSupported: true,
      usingRelay: false,
      sliceAlreadyAttempted: false,
      relayAlreadyAttempted: false,
    }),
    'try_relay'
  );
});

test('hasSeekPositionConverged and isLikelyPostSeekPosition handle backward, forward, GOP snap, boundary, and non-finite inputs', () => {
  // Non-finite inputs always return false
  assert.equal(hasSeekPositionConverged(NaN, 40, 40), false);
  assert.equal(hasSeekPositionConverged(120, Infinity, 40), false);
  assert.equal(hasSeekPositionConverged(120, 40, NaN), false);
  assert.equal(isLikelyPostSeekPosition(120, 40, NaN), false);

  // Tiny seek (< 0.3s)
  assert.equal(hasSeekPositionConverged(120, 119.8, 120.0), true);
  assert.equal(hasSeekPositionConverged(120, 120.2, 120.5), true);
  assert.equal(hasSeekPositionConverged(120, 120.2, 121.0), false);

  // Boundary 0.3s..1.0s (backward & forward, including 3x playback tick overshoot)
  assert.equal(hasSeekPositionConverged(120, 119.7, 120.1), false);
  assert.equal(hasSeekPositionConverged(120, 119.7, 119.7), true);
  assert.equal(hasSeekPositionConverged(120, 119.5, 119.2), true);
  assert.equal(hasSeekPositionConverged(120, 120.5, 120.1), false);
  assert.equal(hasSeekPositionConverged(120, 120.5, 120.8), true); // 3x tick right after forward seek

  // Short exact seek (1.0s..10s, backward & forward)
  assert.equal(hasSeekPositionConverged(120, 119.0, 120.1), false);
  assert.equal(hasSeekPositionConverged(120, 119.0, 118.9), true);
  assert.equal(hasSeekPositionConverged(120, 115, 120.1), false);
  assert.equal(hasSeekPositionConverged(120, 115, 115.2), true);
  assert.equal(hasSeekPositionConverged(120, 125, 120.2), false);
  assert.equal(hasSeekPositionConverged(120, 125, 125.6), true);

  // Standard 10s-12s GOP keyframe snap on 10s..15s backward jump (e.g. 120 -> 108 landing at 99s or 95s)
  assert.equal(hasSeekPositionConverged(120, 110, 120.1), false);
  assert.equal(hasSeekPositionConverged(120, 108, 120.1), false);
  assert.equal(hasSeekPositionConverged(120, 108, 99.0), true);
  assert.equal(hasSeekPositionConverged(120, 108, 95.0), true);
  assert.equal(isLikelyPostSeekPosition(120, 108, 86.0), true); // extra-long 22s GOP overshoot while seeking

  // Large backward seek (120s -> 40s) and backward seek to 0s
  assert.equal(hasSeekPositionConverged(120, 40, 120.2), false);
  assert.equal(hasSeekPositionConverged(120, 40, 118.0), false);
  assert.equal(hasSeekPositionConverged(120, 40, 40.0), true);
  assert.equal(hasSeekPositionConverged(120, 40, 34.5), true);
  assert.equal(hasSeekPositionConverged(120, 0, 120.1), false);
  assert.equal(hasSeekPositionConverged(120, 0, 0.2), true);

  // Forward keyframe seek (>= 10s): stale origin tick rejected, landed keyframe accepted
  assert.equal(hasSeekPositionConverged(100, 125, 100.3), false);
  assert.equal(hasSeekPositionConverged(100, 125, 102.1), false); // 3x drift within 700ms
  assert.equal(hasSeekPositionConverged(100, 125, 115.0), true); // keyframe 10s before target
  assert.equal(hasSeekPositionConverged(100, 125, 126.5), true);
  assert.equal(isLikelyPostSeekPosition(100, 125, 101.0), false);
  assert.equal(isLikelyPostSeekPosition(100, 125, 114.0), true);
});

test('evaluateSeekTimePosGuard suppresses stale rebound and handles null, settled, rapid consecutive, and expired guards', () => {
  // 0) Null guard always accepts immediately
  assert.deepEqual(
    evaluateSeekTimePosGuard({ guard: null, timePos: 42.5, now: 100, isSeeking: false }),
    { accept: true, nextGuard: null }
  );

  // 1) Seek backward from 120s to 40s at t=1000ms
  let guard = createSeekTimePosGuard(120, 40, 1000);

  // In-flight pre-seek time-pos before seeking=true arrives -> suppressed, guard retained
  let res = evaluateSeekTimePosGuard({
    guard,
    timePos: 120.2,
    now: 1020,
    isSeeking: false,
  });
  assert.equal(res.accept, false);
  assert.ok(res.nextGuard);
  guard = res.nextGuard;

  // Engine enters seeking=true -> suppressed, sawSeeking marked true
  res = evaluateSeekTimePosGuard({
    guard,
    timePos: 120.3,
    now: 1050,
    isSeeking: true,
  });
  assert.equal(res.accept, false);
  assert.equal(res.nextGuard?.sawSeeking, true);
  guard = res.nextGuard;

  // Engine finishes seeking (seeking=false) and reports landed keyframe 36.8s -> accepted and guard cleared
  res = evaluateSeekTimePosGuard({
    guard,
    timePos: 36.8,
    now: 1350,
    isSeeking: false,
  });
  assert.equal(res.accept, true);
  assert.equal(res.nextGuard, null);

  // 2) Explicitly settled guard immediately accepts next post-seek tick even outside tolerance
  const settledGuard = { ...createSeekTimePosGuard(120, 108, 1500), settled: true };
  res = evaluateSeekTimePosGuard({
    guard: settledGuard,
    timePos: 85.0,
    now: 1550,
    isSeeking: false,
  });
  assert.equal(res.accept, true);
  assert.equal(res.nextGuard, null);

  // 3) Fast cached seek without seeking=true: stale tick suppressed, converged tick accepted immediately
  let fastGuard = createSeekTimePosGuard(120, 95, 2000);
  res = evaluateSeekTimePosGuard({
    guard: fastGuard,
    timePos: 120.1,
    now: 2015,
    isSeeking: false,
  });
  assert.equal(res.accept, false);
  fastGuard = res.nextGuard;

  res = evaluateSeekTimePosGuard({
    guard: fastGuard,
    timePos: 95.1,
    now: 2040,
    isSeeking: false,
  });
  assert.equal(res.accept, true);
  assert.equal(res.nextGuard, null);

  // 4) Rapid consecutive seek (120 -> 40 replaced by -> 200 preserving origin=120):
  // stale tick from first seek (38.2) is rejected until second seek converges near 200
  let rapidGuard = createSeekTimePosGuard(120, 200, 2500);
  res = evaluateSeekTimePosGuard({
    guard: rapidGuard,
    timePos: 38.2,
    now: 2540,
    isSeeking: false,
  });
  assert.equal(res.accept, false);
  rapidGuard = res.nextGuard;

  res = evaluateSeekTimePosGuard({
    guard: rapidGuard,
    timePos: 196.4,
    now: 2620,
    isSeeking: false,
  });
  assert.equal(res.accept, true);
  assert.equal(res.nextGuard, null);

  // 5) Non-seekable stream ignoring seek: releases after graceMs so progress does not freeze
  const ignoredGuard = createSeekTimePosGuard(120, 40, 3000);
  res = evaluateSeekTimePosGuard({
    guard: ignoredGuard,
    timePos: 120.8,
    now: 3750,
    isSeeking: false,
    graceMs: 700,
  });
  assert.equal(res.accept, true);
  assert.equal(res.nextGuard, null);
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeTimerHarness() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();

  const setTimeoutFn = (cb, ms) => {
    const id = nextId++;
    tasks.set(id, { cb, runAt: now + Math.max(0, ms) });
    return id;
  };

  const clearTimeoutFn = (id) => {
    tasks.delete(id);
  };

  const flushMicrotasks = async (turns = 6) => {
    for (let i = 0; i < turns; i++) {
      await Promise.resolve();
    }
  };

  const advanceBy = async (deltaMs) => {
    const target = now + deltaMs;
    while (true) {
      let earliestId = null;
      let earliestAt = Infinity;
      for (const [id, task] of tasks.entries()) {
        if (task.runAt <= target && task.runAt < earliestAt) {
          earliestAt = task.runAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const task = tasks.get(earliestId);
      tasks.delete(earliestId);
      now = task.runAt;
      task.cb();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };

  return {
    setTimeoutFn,
    clearTimeoutFn,
    advanceBy,
    flushMicrotasks,
    pendingCount: () => tasks.size,
  };
}

test('AudioRouteReloadController: overlapping seq reload does not clobber newer inFlight flag on pause', async () => {
  const timers = createFakeTimerHarness();
  const state = {
    isInitialized: true,
    isDestroyed: false,
    paused: false,
    isLoading: false,
    awaitingFileLoaded: false,
    hasAudioTrack: true,
    hasFirstFrame: true,
  };
  const reloadGates = [createDeferred(), createDeferred()];
  let reloadCalls = 0;

  const ctrl = new AudioRouteReloadController({
    getState: () => state,
    setAudioDeviceAuto: async () => {},
    reloadAudioOutputCommand: async () => {
      const gate = reloadGates[reloadCalls++];
      if (gate) await gate.promise;
    },
    restoreVolume: async () => {},
    queryCurrentAo: async () => 'coreaudio',
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Trigger reload #1 and advance past 250ms debounce so it enters reloadAudioOutputCommand
  ctrl.handleAudioRouteChanged('route-1');
  await timers.advanceBy(250);
  assert.equal(reloadCalls, 1);
  assert.equal(ctrl.isInFlight, true);

  // While reload #1 is still suspended, trigger reload #2 and advance past 250ms debounce
  ctrl.handleAudioRouteChanged('route-2');
  await timers.advanceBy(250);
  assert.equal(reloadCalls, 2);
  assert.equal(ctrl.isInFlight, true);

  // Stale reload #1 settles while reload #2 is still in flight -> must NOT clear inFlight
  reloadGates[0].resolve();
  await timers.flushMicrotasks();
  assert.equal(ctrl.isInFlight, true);

  // Pausing while reload #2 is in flight must preserve pendingAudioReload for next resume
  ctrl.onPauseRequested();
  state.paused = true;
  ctrl.onPauseSettled();
  assert.equal(ctrl.hasPendingAudioReload, true);

  // Reload #2 finally settles -> stays pending, does not clear pendingAudioReload
  reloadGates[1].resolve();
  await timers.flushMicrotasks();
  assert.equal(ctrl.hasPendingAudioReload, true);
  assert.equal(ctrl.isInFlight, false);
});

test('AudioRouteReloadController: pause mid-reload preserves pendingAudioReload and suppresses retries', async () => {
  const timers = createFakeTimerHarness();
  const state = {
    isInitialized: true,
    isDestroyed: false,
    paused: false,
    isLoading: false,
    awaitingFileLoaded: false,
    hasAudioTrack: true,
    hasFirstFrame: true,
  };
  const setDevGate = createDeferred();
  let reloadCalls = 0;

  const ctrl = new AudioRouteReloadController({
    getState: () => state,
    setAudioDeviceAuto: async () => {
      await setDevGate.promise;
    },
    reloadAudioOutputCommand: async () => {
      reloadCalls += 1;
    },
    restoreVolume: async () => {},
    queryCurrentAo: async () => 'null',
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.handleAudioRouteChanged('bt-reconnect');
  await timers.advanceBy(250);
  assert.equal(ctrl.isInFlight, true);

  // User pauses before setAudioDeviceAuto completes
  ctrl.onPauseRequested();
  state.paused = true;
  ctrl.onPauseSettled();

  setDevGate.resolve();
  await timers.flushMicrotasks();

  assert.equal(reloadCalls, 0);
  assert.equal(ctrl.hasPendingAudioReload, true);
  assert.equal(timers.pendingCount(), 0);
});

test('AudioRouteReloadController: transient ao-reload error preserves pendingAudioReload and runs bounded [700, 1500]ms retries', async () => {
  const timers = createFakeTimerHarness();
  const state = {
    isInitialized: true,
    isDestroyed: false,
    paused: false,
    isLoading: false,
    awaitingFileLoaded: false,
    hasAudioTrack: true,
    hasFirstFrame: true,
  };
  let reloadCalls = 0;
  let volumeCalls = 0;
  const errors = [];

  const ctrl = new AudioRouteReloadController({
    getState: () => state,
    setAudioDeviceAuto: async () => {},
    reloadAudioOutputCommand: async () => {
      reloadCalls += 1;
      // Fail first two attempts, succeed on 3rd (retry-2 at +1500ms)
      if (reloadCalls <= 2) {
        throw new Error(`transient-${reloadCalls}`);
      }
    },
    restoreVolume: async () => {
      volumeCalls += 1;
    },
    queryCurrentAo: async () => 'coreaudio',
    onError: (reason) => errors.push(reason),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Even if current-ao is still stale 'coreaudio', error retries must still run
  ctrl.onCurrentAoObserved('coreaudio');
  ctrl.handleAudioRouteChanged('bt-reconnect');

  await timers.advanceBy(250);
  assert.equal(reloadCalls, 1);
  assert.equal(ctrl.hasPendingAudioReload, true);
  assert.deepEqual(errors, ['bt-reconnect']);

  // Stale healthy current-ao observation must not cancel an error-triggered retry
  ctrl.onCurrentAoObserved('coreaudio');

  await timers.advanceBy(699);
  assert.equal(reloadCalls, 1);
  await timers.advanceBy(1);
  assert.equal(reloadCalls, 2);
  assert.equal(ctrl.hasPendingAudioReload, true);
  assert.deepEqual(errors, ['bt-reconnect', 'bt-reconnect:retry-1']);

  await timers.advanceBy(1499);
  assert.equal(reloadCalls, 2);
  await timers.advanceBy(1);
  assert.equal(reloadCalls, 3);
  assert.equal(ctrl.hasPendingAudioReload, false);
  assert.equal(volumeCalls, 1);

  // No further retries beyond bounded [700, 1500]ms
  await timers.advanceBy(5000);
  assert.equal(reloadCalls, 3);
});

test('AudioRouteReloadController: refreshes null _currentAo via scalar query on resume and retry after episode reset', async () => {
  const timers = createFakeTimerHarness();
  const state = {
    isInitialized: true,
    isDestroyed: false,
    paused: true,
    isLoading: false,
    awaitingFileLoaded: false,
    hasAudioTrack: true,
    hasFirstFrame: true,
  };
  let queriedAo = 'null';
  let queryCalls = 0;
  let reloadCalls = 0;

  const ctrl = new AudioRouteReloadController({
    getState: () => state,
    setAudioDeviceAuto: async () => {},
    reloadAudioOutputCommand: async () => {
      reloadCalls += 1;
    },
    restoreVolume: async () => {},
    queryCurrentAo: async () => {
      queryCalls += 1;
      return queriedAo;
    },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Simulate episode switch reset leaving currentAo === null without a new observe event
  ctrl.reset();
  assert.equal(ctrl.currentAoValue, null);

  // 1) Resume queries scalar current-ao ('null') -> triggers ao-reload
  const res1 = await ctrl.prepareResumeBeforeUnpause();
  state.paused = false;
  await ctrl.onResumeUnpaused(res1.triggered);
  ctrl.onResumeSettled();

  assert.equal(res1.triggered, true);
  assert.equal(res1.timedOut, false);
  assert.equal(queryCalls, 1);
  assert.equal(reloadCalls, 1);

  // 2) After another reset where currentAo is null and reload succeeded without observe event,
  // retry timer also refreshes via scalar queryCurrentAo()
  ctrl.reset();
  state.paused = false;
  queriedAo = 'null';
  ctrl.handleAudioRouteChanged('episode-switch');
  await timers.advanceBy(250);
  assert.equal(reloadCalls, 2);
  assert.equal(ctrl.currentAoValue, null);

  await timers.advanceBy(700);
  assert.equal(queryCalls, 2);
  assert.equal(reloadCalls, 3);

  // Once driver recovers to coreaudio, retry-2 sees healthy AO and stops
  ctrl.onCurrentAoObserved('coreaudio');
  await timers.advanceBy(1500);
  assert.equal(reloadCalls, 3);

  // 3) If scalar query returns healthy 'coreaudio' on resume, no redundant ao-reload runs
  ctrl.reset();
  state.paused = true;
  queriedAo = 'coreaudio';
  const res2 = await ctrl.prepareResumeBeforeUnpause();
  state.paused = false;
  await ctrl.onResumeUnpaused(res2.triggered);
  ctrl.onResumeSettled();

  assert.equal(res2.triggered, false);
  assert.equal(queryCalls, 3);
  assert.equal(reloadCalls, 3);
});

test('AudioRouteReloadController: bounded <=350ms resume await finishes fast rebinds before unpause and caps slow BT handoffs', async () => {
  const timers = createFakeTimerHarness();
  const state = {
    isInitialized: true,
    isDestroyed: false,
    paused: true,
    isLoading: false,
    awaitingFileLoaded: false,
    hasAudioTrack: true,
    hasFirstFrame: true,
  };
  let activeGate = createDeferred();
  let reloadCalls = 0;

  const ctrl = new AudioRouteReloadController({
    getState: () => state,
    setAudioDeviceAuto: async () => {},
    reloadAudioOutputCommand: async () => {
      reloadCalls += 1;
      await activeGate.promise;
    },
    restoreVolume: async () => {},
    queryCurrentAo: async () => 'coreaudio',
    resumeTimeoutMs: 350,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Case A: Fast rebind (20ms) finishes before 350ms cap
  ctrl.handleAudioRouteChanged('bt-reconnected');
  assert.equal(ctrl.hasPendingAudioReload, true);

  let fastResult = null;
  const fastPromise = ctrl.prepareResumeBeforeUnpause().then((r) => {
    fastResult = r;
  });
  await timers.flushMicrotasks();
  assert.equal(reloadCalls, 1);
  assert.equal(fastResult, null);

  activeGate.resolve();
  await fastPromise;
  state.paused = false;
  ctrl.onResumeSettled(fastResult.token);
  assert.equal(fastResult.triggered, true);
  assert.equal(fastResult.timedOut, false);
  assert.ok(fastResult.token > 0);
  assert.equal(ctrl.hasPendingAudioReload, false);

  // Case B: Slow BT handoff (> 350ms) times out at 350ms so video unpauses without stalling,
  // while the background ao-reload still completes cleanly
  const pauseToken = ctrl.onPauseRequested();
  state.paused = true;
  ctrl.onPauseSettled(pauseToken);
  ctrl.handleAudioRouteChanged('slow-bt');
  activeGate = createDeferred();

  let slowResult = null;
  const slowPromise = ctrl.prepareResumeBeforeUnpause().then((r) => {
    slowResult = r;
  });
  await timers.flushMicrotasks();
  assert.equal(reloadCalls, 2);

  await timers.advanceBy(349);
  assert.equal(slowResult, null);

  await timers.advanceBy(1);
  await slowPromise;
  assert.equal(slowResult.triggered, true);
  assert.equal(slowResult.timedOut, true);
  assert.ok(slowResult.token > fastResult.token);
  assert.equal(ctrl.isInFlight, true);

  // Video unpauses while reload continues in background -> onResumeUnpaused must not duplicate ao-reload
  state.paused = false;
  await ctrl.onResumeUnpaused(slowResult.triggered);
  ctrl.onResumeSettled(slowResult.token);
  assert.equal(reloadCalls, 2);

  // Background reload completes later and clears pendingAudioReload
  activeGate.resolve();
  await timers.flushMicrotasks();
  assert.equal(ctrl.isInFlight, false);
  assert.equal(ctrl.hasPendingAudioReload, false);
});

test('AudioRouteReloadController: deferred route change during loading is flushed via flushPendingIfReady after load unpause', async () => {
  const timers = createFakeTimerHarness();
  const state = {
    isInitialized: true,
    isDestroyed: false,
    paused: true,
    isLoading: true,
    awaitingFileLoaded: true,
    hasAudioTrack: true,
    hasFirstFrame: false,
  };
  let reloadCalls = 0;

  const ctrl = new AudioRouteReloadController({
    getState: () => state,
    setAudioDeviceAuto: async () => {},
    reloadAudioOutputCommand: async () => {
      reloadCalls += 1;
    },
    restoreVolume: async () => {},
    queryCurrentAo: async () => 'coreaudio',
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Route change while loading + awaitingFileLoaded is deferred
  ctrl.handleAudioRouteChanged('route-during-load');
  assert.equal(ctrl.hasPendingAudioReload, true);
  await timers.advanceBy(1000);
  assert.equal(reloadCalls, 0);

  // Even if file-loaded/vo-configured completes before load() sets paused=false, flush waits for unpause
  state.isLoading = false;
  state.awaitingFileLoaded = false;
  state.hasFirstFrame = true;
  ctrl.flushPendingIfReady('deferred-after-load');
  await timers.advanceBy(500);
  assert.equal(reloadCalls, 0);
  assert.equal(ctrl.hasPendingAudioReload, true);

  // Once load() clears paused=false and calls flushPendingIfReady('after-load-unpause'), reload runs
  state.paused = false;
  ctrl.flushPendingIfReady('after-load-unpause');
  await timers.advanceBy(250);
  assert.equal(reloadCalls, 1);
  assert.equal(ctrl.hasPendingAudioReload, false);
});

test('AudioRouteReloadController: overlapping play() and concurrent play()/pause() enforce monotonic intentSeq tokens', async () => {
  const timers = createFakeTimerHarness();
  const state = {
    isInitialized: true,
    isDestroyed: false,
    paused: true,
    isLoading: false,
    awaitingFileLoaded: false,
    hasAudioTrack: true,
    hasFirstFrame: true,
  };
  let gate = createDeferred();
  let reloadCalls = 0;

  const ctrl = new AudioRouteReloadController({
    getState: () => state,
    setAudioDeviceAuto: async () => {},
    reloadAudioOutputCommand: async () => {
      reloadCalls += 1;
      await gate.promise;
    },
    restoreVolume: async () => {},
    queryCurrentAo: async () => 'coreaudio',
    resumeTimeoutMs: 350,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // 1) Overlapping play() calls: play #2 supersedes play #1
  ctrl.handleAudioRouteChanged('bt-switch');
  const play1Promise = ctrl.prepareResumeBeforeUnpause();
  await timers.flushMicrotasks();
  assert.equal(reloadCalls, 1);

  const prevGate = gate;
  gate = createDeferred();
  const play2Promise = ctrl.prepareResumeBeforeUnpause();
  await timers.flushMicrotasks();

  // play #1 wakes up because its resume race was cancelled by play #2
  const res1 = await play1Promise;
  assert.equal(ctrl.isResumeTokenCurrent(res1.token), false);

  // Stale play #1 settling must NOT clear play #2's active resume intent
  ctrl.onResumeSettled(res1.token);

  prevGate.resolve();
  gate.resolve();
  const res2 = await play2Promise;
  assert.ok(res2.token > res1.token);
  assert.equal(ctrl.isResumeTokenCurrent(res2.token), true);
  ctrl.onResumeSettled(res2.token);
  assert.equal(ctrl.isResumeTokenCurrent(res2.token), false);

  // 2) Concurrent play() interrupted by pause()
  state.paused = true;
  ctrl.handleAudioRouteChanged('bt-switch-2');
  gate = createDeferred();
  const play3Promise = ctrl.prepareResumeBeforeUnpause();
  await timers.flushMicrotasks();

  const pauseToken = ctrl.onPauseRequested();
  assert.equal(ctrl.isPauseIntentPending(), true);

  const res3 = await play3Promise;
  assert.equal(ctrl.isResumeTokenCurrent(res3.token), false);

  // Stale play #3 finally block must NOT clear active pause intent
  ctrl.onResumeSettled(res3.token);
  assert.equal(ctrl.isPauseIntentPending(), true);

  // Overlapping pause #2 supersedes pause #1; settling pause #1 must NOT clear pause #2
  const pauseToken2 = ctrl.onPauseRequested();
  assert.ok(pauseToken2 > pauseToken);
  ctrl.onPauseSettled(pauseToken);
  assert.equal(ctrl.isPauseIntentPending(), true);
  ctrl.onPauseSettled(pauseToken2);
  assert.equal(ctrl.isPauseIntentPending(), false);

  gate.resolve();
  await timers.flushMicrotasks();
});

test('AudioRouteReloadController: onResumeUnpaused(false) triggers resume-post-unpause reload when AO drops during unpause', async () => {
  const timers = createFakeTimerHarness();
  const state = {
    isInitialized: true,
    isDestroyed: false,
    paused: true,
    isLoading: false,
    awaitingFileLoaded: false,
    hasAudioTrack: true,
    hasFirstFrame: true,
  };
  let reloadCalls = 0;
  const errorReasons = [];

  const ctrl = new AudioRouteReloadController({
    getState: () => state,
    setAudioDeviceAuto: async () => {},
    reloadAudioOutputCommand: async () => {
      reloadCalls += 1;
      if (reloadCalls === 1) {
        throw new Error('probe-reason');
      }
    },
    restoreVolume: async () => {},
    queryCurrentAo: async () => 'coreaudio',
    onError: (reason) => errorReasons.push(reason),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.onCurrentAoObserved('coreaudio');

  // Before unpause, AO looks healthy -> prepareResumeBeforeUnpause does not trigger reload
  const res = await ctrl.prepareResumeBeforeUnpause();
  assert.equal(res.triggered, false);
  assert.equal(ctrl.isResumeTokenCurrent(res.token), true);
  assert.equal(reloadCalls, 0);

  // During setProperty('pause', false), AO falls back to 'null'
  state.paused = false;
  ctrl.onCurrentAoObserved('null');

  // onResumeUnpaused(false) catches the null AO and triggers 'resume-post-unpause' reload
  await ctrl.onResumeUnpaused(res.triggered);
  ctrl.onResumeSettled(res.token);

  assert.equal(reloadCalls, 1);
  assert.deepEqual(errorReasons, ['resume-post-unpause']);
});

test('evaluateBufferStallEpisode ignores repeated fast-forwards, post-seek refills, and temporary 2.5x fast-forward', () => {
  let stallTimes = [];

  // 连续 5 次按快进/拖拽进度条触发新 Range 缓冲：每次都不应计入卡顿次数，也不应启动慢缓冲切线计时器
  for (let i = 0; i < 5; i++) {
    const seekAt = 10_000 + i * 3000;
    const res = evaluateBufferStallEpisode({
      now: seekAt + 350,
      isBuffering: true,
      hasFirstFrame: true,
      paused: false,
      isLoadingVideo: false,
      hasError: false,
      isSeeking: i % 2 === 0,
      hasQueuedDeltaSeek: false,
      hasPendingSeek: false,
      fastForwardActive: false,
      lastSeekIssuedAt: seekAt,
      lastSeekCompletedAt: 0,
      prevStallTimestamps: stallTimes,
    });
    stallTimes = res.nextStallTimestamps;
    assert.equal(res.ignoreForLineSwitch, true);
    assert.equal(res.shouldPromptImmediateCongestion, false);
    assert.equal(res.shouldScheduleLongStallTimer, false);
  }
  assert.equal(stallTimes.length, 0);

  // 底层 seeking 刚结束 1.2s 内发生解复用器首轮重填（paused-for-cache 闪动）同样豁免
  const postSeekRes = evaluateBufferStallEpisode({
    now: 40_000,
    isBuffering: true,
    hasFirstFrame: true,
    paused: false,
    isLoadingVideo: false,
    hasError: false,
    isSeeking: false,
    hasQueuedDeltaSeek: false,
    hasPendingSeek: false,
    fastForwardActive: false,
    lastSeekIssuedAt: 32_000,
    lastSeekCompletedAt: 38_800,
    prevStallTimestamps: stallTimes,
  });
  assert.equal(postSeekRes.ignoreForLineSwitch, true);
  assert.equal(postSeekRes.nextStallTimestamps.length, 0);

  // 长按右方向键 2.5x 倍速及松手后 1.5s 宽限期内豁免
  assert.equal(
    isSeekOrFastForwardBuffering({
      now: 50_000,
      isBuffering: true,
      hasFirstFrame: true,
      paused: false,
      isLoadingVideo: false,
      hasError: false,
      isSeeking: false,
      hasQueuedDeltaSeek: false,
      hasPendingSeek: false,
      fastForwardActive: false,
      lastSeekIssuedAt: 0,
      lastSeekCompletedAt: 0,
      lastFastForwardEndedAt: 49_000,
    }),
    true
  );
});

test('evaluateBufferStallEpisode deduplicates sub-second flickers and prompts after 3 genuine mid-playback stalls', () => {
  const baseParams = {
    isBuffering: true,
    hasFirstFrame: true,
    paused: false,
    isLoadingVideo: false,
    hasError: false,
    isSeeking: false,
    hasQueuedDeltaSeek: false,
    hasPendingSeek: false,
    fastForwardActive: false,
    lastSeekIssuedAt: 10_000,
    lastSeekCompletedAt: 11_000,
  };

  // 正常播放至 25s（早已过上次 Seek 宽限期）发生第 1 次真实断流卡顿 -> 记 1 次并启动 6.5s 长缓冲计时器
  const s1 = evaluateBufferStallEpisode({
    ...baseParams,
    now: 25_000,
    prevStallTimestamps: [],
  });
  assert.equal(s1.ignoreForLineSwitch, false);
  assert.equal(s1.nextStallTimestamps.length, 1);
  assert.equal(s1.shouldPromptImmediateCongestion, false);
  assert.equal(s1.shouldScheduleLongStallTimer, true);

  // 500ms 内同一卡顿微抖动 -> 去重不重复累加
  const s1Flicker = evaluateBufferStallEpisode({
    ...baseParams,
    now: 25_500,
    prevStallTimestamps: s1.nextStallTimestamps,
  });
  assert.equal(s1Flicker.nextStallTimestamps.length, 1);
  assert.equal(s1Flicker.shouldPromptImmediateCongestion, false);

  // 第 2 次真实卡顿（t=34s）-> 记 2 次，仍不立即弹拥堵
  const s2 = evaluateBufferStallEpisode({
    ...baseParams,
    now: 34_000,
    prevStallTimestamps: s1Flicker.nextStallTimestamps,
  });
  assert.equal(s2.nextStallTimestamps.length, 2);
  assert.equal(s2.shouldPromptImmediateCongestion, false);
  assert.equal(s2.shouldScheduleLongStallTimer, true);

  // 中途用户按了一次快进（t=40s）引起缓冲 -> 既不清空前两次真实记录，也绝不把这次快进凑成第 3 次！
  const seekMidway = evaluateBufferStallEpisode({
    ...baseParams,
    now: 40_300,
    lastSeekIssuedAt: 40_000,
    isSeeking: true,
    prevStallTimestamps: s2.nextStallTimestamps,
  });
  assert.equal(seekMidway.ignoreForLineSwitch, true);
  assert.equal(seekMidway.nextStallTimestamps.length, 2);
  assert.equal(seekMidway.shouldPromptImmediateCongestion, false);

  // 快进落地恢复正常播放后，在 t=52s（35s 窗口内）发生第 3 次真实断流卡顿 -> 准确触发连续拥堵切线提醒
  const s3 = evaluateBufferStallEpisode({
    ...baseParams,
    now: 52_000,
    lastSeekIssuedAt: 40_000,
    lastSeekCompletedAt: 41_000,
    prevStallTimestamps: seekMidway.nextStallTimestamps,
  });
  assert.equal(s3.ignoreForLineSwitch, false);
  assert.equal(s3.nextStallTimestamps.length, 3);
  assert.equal(s3.shouldPromptImmediateCongestion, true);
  assert.equal(s3.shouldScheduleLongStallTimer, false);
});
