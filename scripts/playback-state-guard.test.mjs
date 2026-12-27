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
  evaluateSeekTimePosGuard,
  hasSeekPositionConverged,
  isLikelyPostSeekPosition,
  resolveMpvSeekMode,
  shouldDanmakuRun,
  shouldExitInitialLoading,
  shouldProactivelySliceOnSeek,
  shouldReloadAudioOnResume,
  shouldUseKeyframeSeek,
} from '../src/player/playbackStateGuard.ts';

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
