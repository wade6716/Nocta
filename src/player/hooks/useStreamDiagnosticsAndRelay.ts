import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { streamCommands } from '../../bridge/tauriCommands';
import {
  buildEmbyStreamHeaders,
  formatFileSize,
  isCustomClientUserAgent,
  resolveEmbyFallbackStreamCandidates,
  resolveEmbyUserAgent,
  type EmbyChapter,
  type EmbyItem,
  type EmbyMediaSource,
} from '../../api/embyClient';
import { isTauriEnvironment } from '../../api/http';
import { extractHostFromUrl } from '../../services/embyHostCollector';
import { useAuthStore, type SavedServer } from '../../stores/useAuthStore';
import { usePlayerStore } from '../../stores/usePlayerStore';
import { getServerAllLines, resolveServerPlaybackProxyOptions } from '../../utils/serverLines';
import { resolveMpvProxyDetailed } from '../MpvPlayerEngine';
import { buildStreamUrlForEngine, fetchAndPreparePlaybackSession } from '../playbackSessionService';
import {
  decideMidSeekRecoveryAction,
  decideStallRecoveryAction,
  type MkvCuesStatus,
} from '../playbackStateGuard';
import type {
  IPlayerEngine,
  PlayerTelemetry,
  ResolvedStreamProxyInfo,
  StreamProxyOverride,
} from '../types';
import { formatTime } from '../../components/player/PlayerOsd';
import type { MiniHudState } from '../../components/player/MiniActionHud';

export interface DiagnosticHop {
  hop: number;
  url: string;
  status?: number | null;
  statusText?: string | null;
  location?: string | null;
  server?: string | null;
  contentType?: string | null;
  contentRange?: string | null;
  acceptRanges?: string | null;
  cfRay?: string | null;
  cfMitigated?: string | null;
  bodySnippet?: string | null;
  error?: string | null;
}

export interface StreamDiagnosticReport {
  reachable: boolean;
  finalStatus?: number | null;
  userAgent: string;
  summary: string;
  hops: DiagnosticHop[];
  midRangeSupported?: boolean | null;
  totalSize?: number | null;
  isMkv?: boolean;
  hasMkvCues?: boolean | null;
  mkvCuesStatus?: MkvCuesStatus | null;
  mkvCuesCoverageSec?: number | null;
}

export interface StreamTransferStats {
  token: string;
  bytesSent: number;
  requestCount: number;
  recentRequests: string[];
}

export interface ProbedMkvCuesCacheEntry {
  hasMkvCues: boolean;
  status: MkvCuesStatus;
  coverageSec: number | null;
  midRangeSupported: boolean | null;
}

export interface PendingSeekEntry {
  targetSec: number;
  startedAt: number;
  seq: number;
  sliceAttempted: boolean;
  relayAttempted: boolean;
}

export function redactUrlForReport(raw?: string | null): string {
  if (!raw) return '-';
  try {
    const u = new URL(raw);
    const secretKeys = new Set([
      'api_key',
      'x-emby-token',
      'token',
      'auth',
      'signature',
      'sig',
      'sign',
      'x-amz-signature',
    ]);
    u.searchParams.forEach((_, k) => {
      if (secretKeys.has(k.toLowerCase())) {
        u.searchParams.set(k, '***');
      }
    });
    return u.toString();
  } catch {
    return raw;
  }
}

export interface UseStreamDiagnosticsAndRelayOptions {
  currentServer: SavedServer | null;
  item: EmbyItem | null;
  mediaSource: EmbyMediaSource | null;
  playSessionId: string | null;
  engineType: 'mpv' | 'html5';
  effectiveDuration: number;
  currentStreamUrl: string | null;
  setCurrentStreamUrl: React.Dispatch<React.SetStateAction<string | null>>;
  reloadToken: number;
  setReloadToken: React.Dispatch<React.SetStateAction<number>>;
  hasFirstFrame: boolean;
  isLoadingVideo: boolean;
  isBuffering: boolean;
  videoError: string | null;
  telemetry: PlayerTelemetry;
  proxyInfo: ResolvedStreamProxyInfo | null;
  proxySummaryLabel: string;
  pendingSeekSeq: number;
  setPendingSeekSeq: React.Dispatch<React.SetStateAction<number>>;
  setProxyOverride: React.Dispatch<React.SetStateAction<StreamProxyOverride>>;
  setPaused: (paused: boolean) => void;
  setEngineType: (engine: 'mpv' | 'html5') => void;
  setPendingUaSwitch: React.Dispatch<React.SetStateAction<string | null>>;
  setNetworkSpeed: React.Dispatch<React.SetStateAction<number>>;
  setChapters: React.Dispatch<React.SetStateAction<EmbyChapter[]>>;
  setPlaybackContext: (session: Awaited<ReturnType<typeof fetchAndPreparePlaybackSession>>) => void;
  updateTime: (time: number, duration?: number) => void;
  beginLoadState: () => void;
  startRelayState: () => void;
  setLoadingState: (loading: boolean) => void;
  setFirstFrameState: (ready: boolean) => void;
  updateBuffering: (next: boolean) => void;
  setVideoErrorState: (err: string | null) => void;
  syncBridgePlaybackState: () => void;
  resetDeltaSeekSession: () => void;
  resetOutroForNewStream: () => void;
  resolveInitialPlaybackTime: (raw: number) => { seconds: number; skipped: boolean };
  showMiniHud: (payload: Omit<MiniHudState, 'id'>, durationMs?: number) => void;
  // Shared refs with PlayerPage / engine lifecycle
  isMountedRef: React.MutableRefObject<boolean>;
  engineRef: React.MutableRefObject<IPlayerEngine | null>;
  telemetryRef: React.MutableRefObject<PlayerTelemetry>;
  pausedRef: React.MutableRefObject<boolean>;
  hasFirstFrameRef: React.MutableRefObject<boolean>;
  isLoadingVideoRef: React.MutableRefObject<boolean>;
  isBufferingRef: React.MutableRefObject<boolean>;
  videoErrorRef: React.MutableRefObject<string | null>;
  networkSpeedRef: React.MutableRefObject<number>;
  lastMpvNonZeroSpeedAtRef: React.MutableRefObject<number>;
  upstreamStreamUrlRef: React.MutableRefObject<string | null>;
  proxyOverrideRef: React.MutableRefObject<StreamProxyOverride>;
  initialTimeRef: React.MutableRefObject<number>;
  lastValidTimeRef: React.MutableRefObject<number>;
  hasInitialSeekedRef: React.MutableRefObject<boolean>;
  preserveInitialTimeOnceRef: React.MutableRefObject<boolean>;
  skipInitialIntroOnceRef: React.MutableRefObject<boolean>;
  pendingSeekRef: React.MutableRefObject<PendingSeekEntry | null>;
  probedMkvCuesByKeyRef: React.MutableRefObject<Map<string, ProbedMkvCuesCacheEntry>>;
  diagReqIdRef: React.MutableRefObject<number>;
  relayStartReqIdRef: React.MutableRefObject<number>;
  activeRelayTokenRef: React.MutableRefObject<string | null>;
  transferSampleRef: React.MutableRefObject<{ token: string; bytes: number; at: number } | null>;
  relayFallbackAttemptedRef: React.MutableRefObject<boolean>;
  altCandidateFallbackAttemptedRef: React.MutableRefObject<boolean>;
  sliceAttemptedRef: React.MutableRefObject<boolean>;
  activeSliceStartSecRef: React.MutableRefObject<number | null>;
  preserveStreamTimestampsRef: React.MutableRefObject<boolean>;
  handleVideoErrorRef: React.MutableRefObject<(errMsg?: string) => void>;
  runStreamDiagnosticRef: React.MutableRefObject<(autoRelay: boolean) => void>;
  isMkvMediaRef: React.MutableRefObject<boolean>;
  effectiveMkvCuesRef: React.MutableRefObject<boolean | null>;
  effectiveMkvCuesStatusRef: React.MutableRefObject<MkvCuesStatus | null>;
  effectiveMkvCuesCoverageSecRef: React.MutableRefObject<number | null>;
  effectiveMidRangeSupportedRef: React.MutableRefObject<boolean | null>;
}

/**
 * 播放流错误诊断、内置透明中转、MKV Cues 校验与按需 Cluster 切片、
 * 8s 首帧卡滞看门狗、播放中拖动进度条卡滞看门狗与 UA 切换重试控制器。
 *
 * 严格约束：诊断/中转/备选直连全程复用当前服务器唯一 UA，严禁自动切换或试探 UA；
 * 仅在用户主动切换非默认模拟 UA 时拉起 5 秒强制风险确认弹窗。
 */
export function useStreamDiagnosticsAndRelay(opts: UseStreamDiagnosticsAndRelayOptions) {
  const {
    currentServer,
    item,
    mediaSource,
    playSessionId,
    engineType,
    effectiveDuration,
    currentStreamUrl,
    setCurrentStreamUrl,
    reloadToken,
    setReloadToken,
    hasFirstFrame,
    isLoadingVideo,
    isBuffering,
    videoError,
    telemetry,
    proxyInfo,
    proxySummaryLabel,
    pendingSeekSeq,
    setPendingSeekSeq,
    setProxyOverride,
    setPaused,
    setEngineType,
    setPendingUaSwitch,
    setNetworkSpeed,
    setChapters,
    setPlaybackContext,
    updateTime,
    beginLoadState,
    startRelayState,
    setLoadingState,
    setFirstFrameState,
    updateBuffering,
    setVideoErrorState,
    syncBridgePlaybackState,
    resetDeltaSeekSession,
    resetOutroForNewStream,
    resolveInitialPlaybackTime,
    showMiniHud,
    isMountedRef,
    engineRef,
    telemetryRef,
    pausedRef,
    hasFirstFrameRef,
    isLoadingVideoRef,
    isBufferingRef,
    videoErrorRef,
    networkSpeedRef,
    lastMpvNonZeroSpeedAtRef,
    upstreamStreamUrlRef,
    proxyOverrideRef,
    initialTimeRef,
    lastValidTimeRef,
    hasInitialSeekedRef,
    preserveInitialTimeOnceRef,
    skipInitialIntroOnceRef,
    pendingSeekRef,
    probedMkvCuesByKeyRef,
    diagReqIdRef,
    relayStartReqIdRef,
    activeRelayTokenRef,
    transferSampleRef,
    relayFallbackAttemptedRef,
    altCandidateFallbackAttemptedRef,
    sliceAttemptedRef,
    activeSliceStartSecRef,
    preserveStreamTimestampsRef,
    handleVideoErrorRef,
    runStreamDiagnosticRef,
    isMkvMediaRef,
    effectiveMkvCuesRef,
    effectiveMkvCuesStatusRef,
    effectiveMkvCuesCoverageSecRef,
    effectiveMidRangeSupportedRef,
  } = opts;

  const [stallNotice, setStallNotice] = useState<string | null>(null);
  const [stallReport, setStallReport] = useState<StreamDiagnosticReport | null>(null);
  const [showErrorDiagnostics, setShowErrorDiagnostics] = useState(false);
  const [diagnosticReport, setDiagnosticReport] = useState<StreamDiagnosticReport | null>(null);
  const [diagnosingStream, setDiagnosingStream] = useState(false);
  const [diagnosticCopied, setDiagnosticCopied] = useState(false);
  const [usingRelayStream, setUsingRelayStream] = useState(false);
  const [transferStats, setTransferStats] = useState<StreamTransferStats | null>(null);
  const [currentRedirectHosts, setCurrentRedirectHosts] = useState<string[]>([]);
  const [probedMkvCues, setProbedMkvCues] = useState<boolean | null>(null);
  const [probedMkvCuesDetail, setProbedMkvCuesDetail] = useState<{
    status: MkvCuesStatus;
    coverageSec: number | null;
  } | null>(null);
  const [probedMidRangeSupported, setProbedMidRangeSupported] = useState<boolean | null>(null);

  const stopActiveRelay = useCallback(() => {
    relayStartReqIdRef.current += 1;
    if (isTauriEnvironment() && activeRelayTokenRef.current) {
      streamCommands.stopStreamRelay(activeRelayTokenRef.current).catch(() => {});
      activeRelayTokenRef.current = null;
    }
    transferSampleRef.current = null;
    activeSliceStartSecRef.current = null;
    preserveStreamTimestampsRef.current = false;
    setTransferStats(null);
    setUsingRelayStream(false);
  }, [activeRelayTokenRef, activeSliceStartSecRef, preserveStreamTimestampsRef, relayStartReqIdRef, transferSampleRef]);

  // 零转码原画直连策略下的错误处理
  const handleVideoError = useCallback(
    (errMsg?: string) => {
      console.warn('[Video Error Event] engine:', engineType, 'err:', errMsg);

      setLoadingState(false);
      setFirstFrameState(false);
      updateBuffering(false);
      pausedRef.current = true;
      setPaused(true);

      if (!currentServer || !item || !mediaSource || !playSessionId) {
        const msg = '未获取到影片播放信息';
        setVideoErrorState(msg);
        syncBridgePlaybackState();
        return;
      }

      if (engineType === 'html5') {
        const msg = '当前视频格式暂不支持兼容模式播放，请切换为原生播放器。';
        setVideoErrorState(msg);
        syncBridgePlaybackState();
        return;
      }

      if (
        errMsg &&
        (errMsg.includes('播放器初始化失败') ||
          errMsg.includes('初始化 libmpv') ||
          errMsg.includes('FFI error'))
      ) {
        setVideoErrorState(errMsg);
        syncBridgePlaybackState();
        return;
      }

      const msg = errMsg
        ? '视频播放中断，请检查网络连接或稍后重试。'
        : '无法加载该视频，请检查网络连接或代理设置。';
      setVideoErrorState(msg);
      syncBridgePlaybackState();

      if (isTauriEnvironment()) {
        runStreamDiagnosticRef.current(true);
      }
    },
    [
      currentServer,
      item,
      mediaSource,
      playSessionId,
      engineType,
      pausedRef,
      runStreamDiagnosticRef,
      setFirstFrameState,
      setLoadingState,
      setPaused,
      setVideoErrorState,
      syncBridgePlaybackState,
      updateBuffering,
    ]
  );

  useEffect(() => {
    handleVideoErrorRef.current = handleVideoError;
  }, [handleVideoError, handleVideoErrorRef]);

  useEffect(() => {
    if (!videoError) {
      setShowErrorDiagnostics(false);
    }
  }, [videoError]);

  const currentUserAgent = resolveEmbyUserAgent(currentServer?.userAgent, currentServer?.url);

  const fallbackStreamCandidates =
    currentServer && item && mediaSource && playSessionId
      ? resolveEmbyFallbackStreamCandidates(
          currentServer.url,
          item.Id,
          mediaSource,
          playSessionId,
          currentServer.accessToken,
          upstreamStreamUrlRef.current || currentStreamUrl,
          getServerAllLines(currentServer).map((l) => l.url)
        )
      : [];
  const directStreamCandidate = fallbackStreamCandidates[0] || null;
  const canRetryDirectStreamCandidate = Boolean(directStreamCandidate);

  const startRelayPlayback = useCallback(
    async (
      targetUrl?: string,
      opts?: { sliceTargetSec?: number; allowAfterFirstFrame?: boolean; requireSlice?: boolean }
    ): Promise<boolean> => {
      const liveServer = useAuthStore.getState().getCurrentServer();
      const target =
        targetUrl ||
        upstreamStreamUrlRef.current ||
        (currentStreamUrl && !/\/relay\//.test(currentStreamUrl) ? currentStreamUrl : null);
      if (!liveServer || !target || !isTauriEnvironment()) return false;

      const reqId = ++relayStartReqIdRef.current;
      const ua = resolveEmbyUserAgent(liveServer.userAgent, liveServer.url);
      const streamHeaders = buildEmbyStreamHeaders(liveServer.userId, liveServer.accessToken, {
        userAgent: liveServer.userAgent,
        serverUrl: liveServer.url,
      });
      const resolvedProxy = await resolveMpvProxyDetailed(
        target,
        proxyOverrideRef.current,
        resolveServerPlaybackProxyOptions(liveServer, useAuthStore.getState().globalProxyConfig)
      );
      const started = await streamCommands.startStreamRelay({
          url: target,
          proxyUrl: (resolvedProxy.rustProxy ?? resolvedProxy.effectiveProxy) || null,
          headers: {
            'User-Agent': ua,
            ...streamHeaders,
          },
          sliceTargetSec: opts?.sliceTargetSec ?? null,
          durationSec: effectiveDuration > 0 ? effectiveDuration : null,
      });

      if (
        !isMountedRef.current ||
        reqId !== relayStartReqIdRef.current ||
        (!opts?.allowAfterFirstFrame && hasFirstFrameRef.current)
      ) {
        streamCommands.stopStreamRelay(started.token).catch(() => {});
        return false;
      }

      if (opts?.requireSlice && !started.sliced) {
        streamCommands.stopStreamRelay(started.token).catch(() => {});
        return false;
      }

      const prevToken = activeRelayTokenRef.current;
      if (prevToken && prevToken !== started.token) {
        streamCommands.stopStreamRelay(prevToken).catch(() => {});
      }

      activeRelayTokenRef.current = started.token;
      setUsingRelayStream(true);
      setDiagnosticReport(null);
      setDiagnosticCopied(false);
      setStallNotice(null);
      setStallReport(null);
      startRelayState();
      hasInitialSeekedRef.current = false;
      resetOutroForNewStream();
      if (started.sliced) {
        const sliceStart =
          typeof started.sliceStartSec === 'number' && Number.isFinite(started.sliceStartSec)
            ? started.sliceStartSec
            : opts?.sliceTargetSec ?? initialTimeRef.current;
        activeSliceStartSecRef.current = sliceStart;
        preserveStreamTimestampsRef.current = true;
        initialTimeRef.current = sliceStart;
      } else {
        activeSliceStartSecRef.current = null;
        preserveStreamTimestampsRef.current = false;
        preserveInitialTimeOnceRef.current = Boolean(opts?.allowAfterFirstFrame);
        const resolvedInit = opts?.allowAfterFirstFrame
          ? { seconds: initialTimeRef.current, skipped: false }
          : skipInitialIntroOnceRef.current
          ? { seconds: 0, skipped: false }
          : resolveInitialPlaybackTime(initialTimeRef.current);
        initialTimeRef.current = resolvedInit.seconds;
      }
      resetDeltaSeekSession();
      pendingSeekRef.current = null;
      setPendingSeekSeq(0);
      syncBridgePlaybackState();
      setCurrentStreamUrl(started.localUrl);
      setReloadToken((t) => t + 1);
      return true;
    },
    [
      activeRelayTokenRef,
      activeSliceStartSecRef,
      currentStreamUrl,
      effectiveDuration,
      hasFirstFrameRef,
      hasInitialSeekedRef,
      initialTimeRef,
      isMountedRef,
      pendingSeekRef,
      preserveInitialTimeOnceRef,
      preserveStreamTimestampsRef,
      proxyOverrideRef,
      relayStartReqIdRef,
      resetDeltaSeekSession,
      resetOutroForNewStream,
      resolveInitialPlaybackTime,
      setCurrentStreamUrl,
      startRelayState,
      setPendingSeekSeq,
      setReloadToken,
      skipInitialIntroOnceRef,
      syncBridgePlaybackState,
      upstreamStreamUrlRef,
    ]
  );

  const handlePlayFromStart = useCallback(() => {
    resetDeltaSeekSession();
    skipInitialIntroOnceRef.current = true;
    preserveInitialTimeOnceRef.current = false;
    relayFallbackAttemptedRef.current = false;
    sliceAttemptedRef.current = false;
    pendingSeekRef.current = null;
    setPendingSeekSeq(0);
    stopActiveRelay();
    initialTimeRef.current = 0;
    hasInitialSeekedRef.current = true;
    lastValidTimeRef.current = 0;
    updateTime(0);
    beginLoadState();
    setStallNotice(null);
    setStallReport(null);
    syncBridgePlaybackState();
    if (upstreamStreamUrlRef.current && upstreamStreamUrlRef.current !== currentStreamUrl) {
      setCurrentStreamUrl(upstreamStreamUrlRef.current);
    } else {
      setReloadToken((t) => t + 1);
    }
    showMiniHud({
      icon: 'info',
      label: '已重置为从 00:00 重新起播',
    });
  }, [
    currentStreamUrl,
    hasInitialSeekedRef,
    initialTimeRef,
    lastValidTimeRef,
    pendingSeekRef,
    preserveInitialTimeOnceRef,
    relayFallbackAttemptedRef,
    resetDeltaSeekSession,
    setCurrentStreamUrl,
    beginLoadState,
    setPendingSeekSeq,
    setReloadToken,
    showMiniHud,
    skipInitialIntroOnceRef,
    sliceAttemptedRef,
    stopActiveRelay,
    syncBridgePlaybackState,
    updateTime,
    upstreamStreamUrlRef,
  ]);

  // 诊断、中转与备选直连探测全程严格复用当前服务器唯一 UA，严禁自动切换或试探其他 UA
  const runStreamDiagnostic = useCallback(
    async (autoRelayIfReachable: boolean) => {
      const liveServer = useAuthStore.getState().getCurrentServer();
      const target =
        upstreamStreamUrlRef.current ||
        (currentStreamUrl && !/\/relay\//.test(currentStreamUrl) ? currentStreamUrl : null);
      if (!liveServer || !target || !isTauriEnvironment()) return;

      const reqId = ++diagReqIdRef.current;
      setDiagnosingStream(true);
      try {
        const ua = resolveEmbyUserAgent(liveServer.userAgent, liveServer.url);
        const streamHeaders = buildEmbyStreamHeaders(liveServer.userId, liveServer.accessToken, {
          userAgent: liveServer.userAgent,
          serverUrl: liveServer.url,
        });
        const resolvedProxy = await resolveMpvProxyDetailed(
          target,
          proxyOverrideRef.current,
          resolveServerPlaybackProxyOptions(liveServer, useAuthStore.getState().globalProxyConfig)
        );
        const report = (await streamCommands.diagnoseStreamUrl({
          url: target,
          proxyUrl: (resolvedProxy.rustProxy ?? resolvedProxy.effectiveProxy) || null,
          headers: {
            'User-Agent': ua,
            ...streamHeaders,
          },
        })) as StreamDiagnosticReport;
        if (reqId !== diagReqIdRef.current) return;
        if (typeof report.midRangeSupported === 'boolean') {
          setProbedMidRangeSupported(report.midRangeSupported);
        }
        if (typeof report.hasMkvCues === 'boolean') {
          const detailStatus: MkvCuesStatus =
            report.mkvCuesStatus ?? (report.hasMkvCues ? 'valid' : 'missing');
          const detailCov =
            typeof report.mkvCuesCoverageSec === 'number' ? report.mkvCuesCoverageSec : null;
          setProbedMkvCues(report.hasMkvCues);
          setProbedMkvCuesDetail({ status: detailStatus, coverageSec: detailCov });
        }

        if (autoRelayIfReachable && report.reachable && !relayFallbackAttemptedRef.current) {
          relayFallbackAttemptedRef.current = true;
          try {
            const ok = await startRelayPlayback(target);
            if (ok) {
              return;
            }
            if (reqId !== diagReqIdRef.current) return;
          } catch (relayErr) {
            console.warn('[Auto Relay Fallback Failed]', relayErr);
          }
        }

        if (
          !report.reachable &&
          autoRelayIfReachable &&
          !altCandidateFallbackAttemptedRef.current &&
          item &&
          mediaSource &&
          playSessionId
        ) {
          const candidates = resolveEmbyFallbackStreamCandidates(
            liveServer.url,
            item.Id,
            mediaSource,
            playSessionId,
            liveServer.accessToken,
            target,
            getServerAllLines(liveServer).map((l) => l.url)
          ).slice(0, 2);

          for (const candidateUrl of candidates) {
            const candidateProxy = await resolveMpvProxyDetailed(
              candidateUrl,
              proxyOverrideRef.current,
              resolveServerPlaybackProxyOptions(liveServer, useAuthStore.getState().globalProxyConfig)
            );
            const altReport = (await streamCommands.diagnoseStreamUrl({
              url: candidateUrl,
              proxyUrl: (candidateProxy.rustProxy ?? candidateProxy.effectiveProxy) || null,
              headers: {
                'User-Agent': ua,
                ...streamHeaders,
              },
            })) as StreamDiagnosticReport;
            if (reqId !== diagReqIdRef.current) return;

            if (altReport.reachable) {
              altCandidateFallbackAttemptedRef.current = true;
              relayFallbackAttemptedRef.current = false;
              stopActiveRelay();
              setDiagnosticReport(null);
              setDiagnosticCopied(false);
              setStallNotice(null);
              setStallReport(null);
              beginLoadState();
              hasInitialSeekedRef.current = false;
              resetOutroForNewStream();
              upstreamStreamUrlRef.current = candidateUrl;
              setCurrentStreamUrl(candidateUrl);
              setReloadToken((t) => t + 1);
              syncBridgePlaybackState();
              return;
            }
          }
        }

        setDiagnosticReport(report);
      } catch (diagErr) {
        console.warn('[Stream Diagnostic Error]', diagErr);
      } finally {
        if (reqId === diagReqIdRef.current) {
          setDiagnosingStream(false);
        }
      }
    },
    [
      altCandidateFallbackAttemptedRef,
      currentStreamUrl,
      diagReqIdRef,
      hasInitialSeekedRef,
      item,
      mediaSource,
      playSessionId,
      proxyOverrideRef,
      relayFallbackAttemptedRef,
      resetOutroForNewStream,
      setCurrentStreamUrl,
      beginLoadState,
      setReloadToken,
      startRelayPlayback,
      stopActiveRelay,
      syncBridgePlaybackState,
      upstreamStreamUrlRef,
    ]
  );

  useEffect(() => {
    runStreamDiagnosticRef.current = runStreamDiagnostic;
  }, [runStreamDiagnostic, runStreamDiagnosticRef]);

  // 本地透明中转 (/relay/) 或预加载流 (/stream/) 活跃且尚未稳定出画/寻址/缓冲期间，
  // 轻量轮询 Rust 传输字节计数，补齐 libmpv 解复用/寻址期 cache-speed=0 的真实网速与 Range 轨迹。
  useEffect(() => {
    const tokenMatch = currentStreamUrl?.match(
      /^https?:\/\/127\.0\.0\.1:\d+\/(?:relay|stream)\/([^/?#]+)/
    );
    const localToken = tokenMatch?.[1] || null;
    if (!isTauriEnvironment() || !localToken) {
      transferSampleRef.current = null;
      setTransferStats(null);
      return;
    }

    const needsSpeedFallback =
      !hasFirstFrame || isLoadingVideo || isBuffering || Boolean(telemetry.isSeeking);
    if (!needsSpeedFallback) {
      return;
    }

    let cancelled = false;
    const poll = async () => {
      if (cancelled) return;
      try {
        const stats = await streamCommands.getStreamTransferStats(localToken);
        if (cancelled || !stats) return;
        setTransferStats(stats);
        const now = Date.now();
        const prev = transferSampleRef.current;
        if (!prev || prev.token !== localToken) {
          transferSampleRef.current = { token: localToken, bytes: stats.bytesSent, at: now };
        } else if (now - prev.at >= 250) {
          const dt = now - prev.at;
          const delta = stats.bytesSent - prev.bytes;
          transferSampleRef.current = { token: localToken, bytes: stats.bytesSent, at: now };
          if (now - lastMpvNonZeroSpeedAtRef.current > 1500) {
            const spd = delta > 0 ? Math.round((delta * 1000) / dt) : 0;
            networkSpeedRef.current = spd;
            setNetworkSpeed(spd);
          }
        }
      } catch {
        // 忽略瞬时统计查询异常
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), 500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    currentStreamUrl,
    hasFirstFrame,
    isLoadingVideo,
    isBuffering,
    telemetry.isSeeking,
    lastMpvNonZeroSpeedAtRef,
    networkSpeedRef,
    setNetworkSpeed,
    transferSampleRef,
  ]);

  // 8 秒 0 首帧卡滞看门狗：探测链路可用性与 Range 支持（严禁自动更换 UA），必要时切入内置中转并提供从头播放与诊断日志复制
  useEffect(() => {
    if (
      engineType !== 'mpv' ||
      !isTauriEnvironment() ||
      hasFirstFrame ||
      Boolean(videoError) ||
      (!isLoadingVideo && !isBuffering) ||
      !currentStreamUrl
    ) {
      return;
    }

    let cancelled = false;
    const startedAt = Date.now();
    const timer = window.setTimeout(async () => {
      if (cancelled || hasFirstFrameRef.current || videoErrorRef.current) return;
      const cacheDur = telemetryRef.current.cacheDuration ?? 0;
      if (cacheDur > 0.1) return;

      const liveServer = useAuthStore.getState().getCurrentServer();
      const target =
        upstreamStreamUrlRef.current ||
        (currentStreamUrl && !/\/relay\//.test(currentStreamUrl) ? currentStreamUrl : null);

      let report: StreamDiagnosticReport | null = null;
      if (liveServer && target) {
        const reqId = ++diagReqIdRef.current;
        try {
          const ua = resolveEmbyUserAgent(liveServer.userAgent, liveServer.url);
          const streamHeaders = buildEmbyStreamHeaders(liveServer.userId, liveServer.accessToken, {
            userAgent: liveServer.userAgent,
            serverUrl: liveServer.url,
          });
          const resolvedProxy = await resolveMpvProxyDetailed(
            target,
            proxyOverrideRef.current,
            resolveServerPlaybackProxyOptions(liveServer, useAuthStore.getState().globalProxyConfig)
          );
          const probed = (await streamCommands.diagnoseStreamUrl({
            url: target,
            proxyUrl: (resolvedProxy.rustProxy ?? resolvedProxy.effectiveProxy) || null,
            headers: {
              'User-Agent': ua,
              ...streamHeaders,
            },
          })) as StreamDiagnosticReport;
          if (cancelled || reqId !== diagReqIdRef.current || hasFirstFrameRef.current) return;
          report = probed;
          if (typeof probed.midRangeSupported === 'boolean') {
            setProbedMidRangeSupported(probed.midRangeSupported);
          }
          if (typeof probed.hasMkvCues === 'boolean') {
            const detailStatus: MkvCuesStatus =
              probed.mkvCuesStatus ?? (probed.hasMkvCues ? 'valid' : 'missing');
            const detailCov =
              typeof probed.mkvCuesCoverageSec === 'number' ? probed.mkvCuesCoverageSec : null;
            setProbedMkvCues(probed.hasMkvCues);
            setProbedMkvCuesDetail({ status: detailStatus, coverageSec: detailCov });
            const probeKey = `${liveServer.id}::${item?.Id || ''}::${mediaSource?.Id || target}`;
            probedMkvCuesByKeyRef.current.set(probeKey, {
              hasMkvCues: probed.hasMkvCues,
              status: detailStatus,
              coverageSec: detailCov,
              midRangeSupported: probed.midRangeSupported ?? null,
            });
          }

          const serverHost = extractHostFromUrl(liveServer.url)?.host;
          const foundRedirectHosts: string[] = [];
          for (const hop of probed.hops || []) {
            for (const candidate of [hop.url, hop.location]) {
              if (!candidate) continue;
              const parsed = extractHostFromUrl(candidate);
              if (
                parsed &&
                parsed.host &&
                parsed.host !== serverHost &&
                !foundRedirectHosts.includes(parsed.host)
              ) {
                foundRedirectHosts.push(parsed.host);
              }
            }
          }
          if (foundRedirectHosts.length > 0) {
            setCurrentRedirectHosts(foundRedirectHosts);
          }
        } catch {
          // 忽略探测异常，继续后续降级判定
        }
      }

      if (cancelled || hasFirstFrameRef.current || videoErrorRef.current) return;

      const action = decideStallRecoveryAction({
        elapsedMs: Date.now() - startedAt,
        hasFirstFrame: hasFirstFrameRef.current,
        cacheDuration: telemetryRef.current.cacheDuration ?? 0,
        isMpv: true,
        hasError: Boolean(videoErrorRef.current),
        usingRelay: usingRelayStream,
        relayAlreadyAttempted: relayFallbackAttemptedRef.current,
        sliceAlreadyAttempted: sliceAttemptedRef.current,
        diagnosticReachable: report?.reachable,
        diagnosticFinalStatus: report?.finalStatus ?? null,
        midRangeSupported: report?.midRangeSupported ?? null,
        hasMkvCues: report?.hasMkvCues ?? null,
        isMkvMedia: Boolean(report?.isMkv) || isMkvMediaRef.current,
        mkvCuesStatus: report?.mkvCuesStatus ?? null,
        mkvCuesCoverageSec: report?.mkvCuesCoverageSec ?? null,
        demuxerOpened: Boolean(telemetryRef.current.currentDemuxer),
        seekable: telemetryRef.current.seekable,
        isSeeking: Boolean(telemetryRef.current.isSeeking),
        activeDownloadSpeed: networkSpeedRef.current,
        targetInitialTime: initialTimeRef.current,
      });

      if (action === 'try_mkv_slice' && target) {
        sliceAttemptedRef.current = true;
        try {
          const ok = await startRelayPlayback(target, {
            sliceTargetSec: initialTimeRef.current,
            requireSlice: true,
          });
          if (ok) {
            return;
          }
        } catch (sliceErr) {
          console.warn('[Stall Watchdog MKV Slice Failed]', sliceErr);
        }
      }

      if (action === 'try_relay' && target) {
        relayFallbackAttemptedRef.current = true;
        try {
          const ok = await startRelayPlayback(target);
          if (ok) return;
        } catch (relayErr) {
          console.warn('[Stall Watchdog Relay Failed]', relayErr);
        }
      }

      if (cancelled || hasFirstFrameRef.current || videoErrorRef.current) return;

      if (report) {
        setDiagnosticReport(report);
        setStallReport(report);
      }

      if (action === 'show_non_range_prompt') {
        setStallNotice('当前线路暂不支持续播跳转，建议从头播放。');
      } else if (action === 'show_seeking_prompt' || action === 'try_mkv_slice') {
        setStallNotice('定位耗时较长，可稍候或从头播放。');
      } else if (action === 'show_manual_prompt' || action === 'try_relay') {
        setStallNotice(
          initialTimeRef.current > 15
            ? '加载耗时较长，可尝试从头播放或重新加载。'
            : '加载耗时较长，可尝试重新加载。'
        );
      }
    }, 8000);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    engineType,
    hasFirstFrame,
    videoError,
    isLoadingVideo,
    isBuffering,
    currentStreamUrl,
    reloadToken,
    usingRelayStream,
    startRelayPlayback,
    diagReqIdRef,
    hasFirstFrameRef,
    initialTimeRef,
    isMkvMediaRef,
    item?.Id,
    mediaSource?.Id,
    networkSpeedRef,
    probedMkvCuesByKeyRef,
    proxyOverrideRef,
    relayFallbackAttemptedRef,
    sliceAttemptedRef,
    telemetryRef,
    upstreamStreamUrlRef,
    videoErrorRef,
  ]);

  // 播放中拖动进度条卡滞看门狗（8s 停滞自动切片/中转，15s 慢扫自动切片直跳），全程非阻塞轻量提示
  useEffect(() => {
    const pending = pendingSeekRef.current;
    if (
      engineType !== 'mpv' ||
      !isTauriEnvironment() ||
      !hasFirstFrame ||
      isLoadingVideo ||
      Boolean(videoError) ||
      !pending ||
      pendingSeekSeq <= 0 ||
      (!isBuffering && !telemetry.isSeeking)
    ) {
      return;
    }

    let cancelled = false;
    const seq = pending.seq;

    const runCheck = async () => {
      const curPending = pendingSeekRef.current;
      if (
        cancelled ||
        !curPending ||
        curPending.seq !== seq ||
        !hasFirstFrameRef.current ||
        isLoadingVideoRef.current ||
        Boolean(videoErrorRef.current) ||
        (!isBufferingRef.current && !telemetryRef.current.isSeeking)
      ) {
        return;
      }

      const elapsedMs = Date.now() - curPending.startedAt;
      const action = decideMidSeekRecoveryAction({
        elapsedMs,
        isMpv: true,
        hasFirstFrame: hasFirstFrameRef.current,
        hasError: Boolean(videoErrorRef.current),
        isSeeking: Boolean(telemetryRef.current.isSeeking),
        isBuffering: isBufferingRef.current,
        cacheDuration: telemetryRef.current.cacheDuration ?? 0,
        activeDownloadSpeed: networkSpeedRef.current,
        targetSeconds: curPending.targetSec,
        isMkvMedia: isMkvMediaRef.current,
        midRangeSupported: effectiveMidRangeSupportedRef.current,
        hasMkvCues: effectiveMkvCuesRef.current,
        mkvCuesStatus: effectiveMkvCuesStatusRef.current,
        mkvCuesCoverageSec: effectiveMkvCuesCoverageSecRef.current,
        usingRelay: usingRelayStream,
        sliceAlreadyAttempted: curPending.sliceAttempted,
        relayAlreadyAttempted: curPending.relayAttempted,
      });

      if (action === 'none') return;

      if (action === 'show_non_range_hint') {
        showMiniHud({
          icon: 'info',
          label: '当前视频暂不支持跳转进度',
          subLabel: '建议从头播放或切换线路',
          progressWarn: true,
        });
        return;
      }

      if (action === 'try_mkv_slice') {
        curPending.sliceAttempted = true;
        initialTimeRef.current = curPending.targetSec;
        showMiniHud({
          icon: 'info',
          label: `正在定位至 ${formatTime(curPending.targetSec)}`,
        });
        try {
          const ok = await startRelayPlayback(undefined, {
            sliceTargetSec: curPending.targetSec,
            allowAfterFirstFrame: true,
            requireSlice: true,
          });
          if (ok || cancelled) return;
        } catch (err) {
          console.warn('[Mid-Seek MKV Slice Failed]', err);
        }

        if (!cancelled && !usingRelayStream && !curPending.relayAttempted) {
          curPending.relayAttempted = true;
          initialTimeRef.current = curPending.targetSec;
          try {
            const okRelay = await startRelayPlayback(undefined, {
              allowAfterFirstFrame: true,
            });
            if (okRelay || cancelled) return;
          } catch (relayErr) {
            console.warn('[Mid-Seek Relay Fallback Failed]', relayErr);
          }
        }
        return;
      }

      if (action === 'try_relay') {
        curPending.relayAttempted = true;
        initialTimeRef.current = curPending.targetSec;
        showMiniHud({
          icon: 'info',
          label: `正在定位至 ${formatTime(curPending.targetSec)}`,
        });
        try {
          await startRelayPlayback(undefined, {
            allowAfterFirstFrame: true,
          });
        } catch (relayErr) {
          console.warn('[Mid-Seek Relay Failed]', relayErr);
        }
        return;
      }

      if (action === 'show_manual_hint') {
        showMiniHud({
          icon: 'info',
          label: `正在努力定位至 ${formatTime(curPending.targetSec)}`,
          subLabel: '若长时间无响应可尝试切换代理或重播',
          progressWarn: true,
        });
      }
    };

    const elapsedNow = Date.now() - pending.startedAt;
    const t8 = window.setTimeout(() => void runCheck(), Math.max(200, 8000 - elapsedNow));
    const t15 = window.setTimeout(() => void runCheck(), Math.max(400, 15000 - elapsedNow));

    return () => {
      cancelled = true;
      window.clearTimeout(t8);
      window.clearTimeout(t15);
    };
  }, [
    engineType,
    hasFirstFrame,
    isLoadingVideo,
    videoError,
    pendingSeekSeq,
    isBuffering,
    telemetry.isSeeking,
    usingRelayStream,
    startRelayPlayback,
    showMiniHud,
    effectiveMidRangeSupportedRef,
    effectiveMkvCuesCoverageSecRef,
    effectiveMkvCuesRef,
    effectiveMkvCuesStatusRef,
    hasFirstFrameRef,
    initialTimeRef,
    isBufferingRef,
    isLoadingVideoRef,
    isMkvMediaRef,
    networkSpeedRef,
    pendingSeekRef,
    telemetryRef,
    videoErrorRef,
  ]);

  const handleRetryDirect = (overrideMode?: StreamProxyOverride) => {
    if (!currentServer || !item || !mediaSource || !playSessionId) return;
    if (overrideMode) {
      setProxyOverride(overrideMode);
      proxyOverrideRef.current = overrideMode;
    }
    diagReqIdRef.current += 1;
    relayFallbackAttemptedRef.current = false;
    altCandidateFallbackAttemptedRef.current = false;
    sliceAttemptedRef.current = false;
    preserveInitialTimeOnceRef.current = false;
    pendingSeekRef.current = null;
    setPendingSeekSeq(0);
    stopActiveRelay();
    setDiagnosticReport(null);
    setDiagnosticCopied(false);
    setStallNotice(null);
    setStallReport(null);
    beginLoadState();
    hasInitialSeekedRef.current = false;
    resetOutroForNewStream();
    syncBridgePlaybackState();
    const resolved = skipInitialIntroOnceRef.current
      ? { seconds: 0, skipped: false }
      : resolveInitialPlaybackTime(initialTimeRef.current);
    initialTimeRef.current = resolved.seconds;
    const directUrl = buildStreamUrlForEngine(
      currentServer.url,
      item.Id,
      mediaSource,
      playSessionId,
      currentServer.accessToken,
      engineType,
      getServerAllLines(currentServer).map((l) => l.url)
    );
    upstreamStreamUrlRef.current = directUrl;
    setCurrentStreamUrl(directUrl);
    setReloadToken((t) => t + 1);
  };

  const handleRetryWithUrl = (targetUrl: string) => {
    diagReqIdRef.current += 1;
    relayFallbackAttemptedRef.current = false;
    altCandidateFallbackAttemptedRef.current = false;
    sliceAttemptedRef.current = false;
    preserveInitialTimeOnceRef.current = false;
    pendingSeekRef.current = null;
    setPendingSeekSeq(0);
    stopActiveRelay();
    setDiagnosticReport(null);
    setDiagnosticCopied(false);
    setStallNotice(null);
    setStallReport(null);
    beginLoadState();
    hasInitialSeekedRef.current = false;
    resetOutroForNewStream();
    syncBridgePlaybackState();
    upstreamStreamUrlRef.current = targetUrl;
    setCurrentStreamUrl(targetUrl);
    setReloadToken((t) => t + 1);
  };

  const renegotiateReqIdRef = useRef(0);
  const renegotiateAndRetryPlayback = async () => {
    const liveServer = useAuthStore.getState().getCurrentServer();
    if (!liveServer || !item) {
      handleRetryDirect();
      return;
    }
    const targetItemId = item.Id;
    const reqId = ++renegotiateReqIdRef.current;
    diagReqIdRef.current += 1;
    relayFallbackAttemptedRef.current = false;
    altCandidateFallbackAttemptedRef.current = false;
    sliceAttemptedRef.current = false;
    preserveInitialTimeOnceRef.current = false;
    pendingSeekRef.current = null;
    setPendingSeekSeq(0);
    stopActiveRelay();
    setDiagnosticReport(null);
    setDiagnosticCopied(false);
    setStallNotice(null);
    setStallReport(null);
    beginLoadState();
    hasInitialSeekedRef.current = false;
    resetOutroForNewStream();
    syncBridgePlaybackState();

    try {
      const session = await fetchAndPreparePlaybackSession(
        liveServer,
        targetItemId,
        engineType,
        item
      );
      if (
        reqId !== renegotiateReqIdRef.current ||
        usePlayerStore.getState().item?.Id !== targetItemId
      ) {
        return;
      }
      const preserveSec = Math.max(
        0,
        lastValidTimeRef.current || initialTimeRef.current || session.initialTime || 0
      );
      upstreamStreamUrlRef.current = session.streamUrl;
      preserveInitialTimeOnceRef.current = true;
      initialTimeRef.current = preserveSec;
      hasInitialSeekedRef.current = preserveSec <= 0;
      setChapters(session.item.Chapters || []);
      setPlaybackContext({
        ...session,
        initialTime: preserveSec,
      });
      setCurrentStreamUrl(session.streamUrl);
      setReloadToken((t) => t + 1);
    } catch (err) {
      if (
        reqId !== renegotiateReqIdRef.current ||
        usePlayerStore.getState().item?.Id !== targetItemId
      ) {
        return;
      }
      console.warn('[Renegotiate PlaybackInfo Failed, falling back to retry]', err);
      handleRetryDirect();
    }
  };

  const applyUaSwitchAndRetry = async (nextUa: string) => {
    if (!currentServer) return;
    const normalized = nextUa.trim() || undefined;
    useAuthStore.getState().updateServer(currentServer.id, { userAgent: normalized });
    await renegotiateAndRetryPlayback();
  };

  const handleQuickSwitchUa = async (nextUa: string) => {
    if (!currentServer) return;
    const normalized = nextUa.trim();
    const currentNormalized = (currentServer.userAgent || '').trim();
    if (normalized === currentNormalized) return;

    if (isCustomClientUserAgent(normalized)) {
      setPendingUaSwitch(normalized);
      return;
    }

    await applyUaSwitchAndRetry(normalized);
  };

  const handleCopyDiagnostic = async () => {
    const activeReport = diagnosticReport || stallReport;
    const lines = [
      `【Nocta 媒体流错误诊断】`,
      `错误描述: ${videoError || stallNotice || '-'}`,
      `播放内核: ${engineType} (${usingRelayStream ? '内置透明中转' : '直连'} · demuxer=${telemetry.currentDemuxer || 'auto'})`,
      `服务器: ${currentServer?.name || '-'} (${currentServer?.url || '-'})`,
      `代理路线: ${proxyInfo?.configuredProxy || proxyInfo?.effectiveProxy || proxySummaryLabel}`,
      `User-Agent: ${activeReport?.userAgent || currentUserAgent}`,
      `媒体源 Container: ${mediaSource?.Container || '-'} · IsRemote: ${String(Boolean(mediaSource?.IsRemote))}`,
      `DirectStreamUrl: ${redactUrlForReport(mediaSource?.DirectStreamUrl)}`,
      `探测结论: ${activeReport?.summary || (diagnosingStream ? '探测中' : '未探测')}`,
      `中段 Range / MKV Cues: midRangeSupported=${String(activeReport?.midRangeSupported ?? 'unknown')} · isMkv=${String(Boolean(activeReport?.isMkv))} · hasMkvCues=${String(activeReport?.hasMkvCues ?? 'unknown')} · cuesStatus=${activeReport?.mkvCuesStatus ?? effectiveMkvCuesStatusRef.current ?? 'unknown'}${activeReport?.mkvCuesCoverageSec != null ? ` (${formatTime(activeReport.mkvCuesCoverageSec)})` : ''}`,
      `MPV 遥测快照: state=${engineRef.current?.state || '-'} · vo=${String(telemetry.voConfigured ?? '-')} · seekable=${String(telemetry.seekable ?? '-')} · partial=${String(telemetry.partiallySeekable ?? '-')} · seeking=${String(telemetry.isSeeking ?? '-')} · cacheDur=${(telemetry.cacheDuration ?? 0).toFixed(2)}s · streamPos=${telemetry.streamPos ?? 0} · initialTime=${Math.floor(initialTimeRef.current)}s`,
      ...(transferStats
        ? [
            `中转传输: sent=${formatFileSize(transferStats.bytesSent)} (${transferStats.bytesSent}B) · reqs=${transferStats.requestCount}`,
            ...transferStats.recentRequests.map((entry, idx) => `  [Relay ${idx + 1}] ${entry}`),
          ]
        : []),
      ...(activeReport?.hops || []).map((hop) =>
        [
          `[Hop ${hop.hop}] status=${hop.status ?? 'ERR'} ${hop.statusText || ''}`.trim(),
          `  url=${hop.url}`,
          hop.location ? `  location=${hop.location}` : null,
          hop.server ? `  server=${hop.server}` : null,
          hop.cfRay || hop.cfMitigated
            ? `  cf-ray=${hop.cfRay || '-'} cf-mitigated=${hop.cfMitigated || '-'}`
            : null,
          hop.contentType ? `  content-type=${hop.contentType}` : null,
          hop.contentRange ? `  content-range=${hop.contentRange}` : null,
          hop.acceptRanges ? `  accept-ranges=${hop.acceptRanges}` : null,
          hop.error ? `  error=${hop.error}` : null,
          hop.bodySnippet ? `  body=${hop.bodySnippet}` : null,
        ]
          .filter(Boolean)
          .join('\n')
      ),
    ];

    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setDiagnosticCopied(true);
      window.setTimeout(() => setDiagnosticCopied(false), 2000);
    } catch (e) {
      console.warn('复制诊断日志失败', e);
    }
  };

  const handleSwitchToMpv = () => {
    beginLoadState();
    setStallNotice(null);
    setStallReport(null);
    hasInitialSeekedRef.current = false;
    syncBridgePlaybackState();
    setEngineType('mpv');
  };

  const containerLowerForCues = (mediaSource?.Container || '').toLowerCase();
  const isMkvMedia =
    telemetry.currentDemuxer === 'mkv' ||
    containerLowerForCues.includes('mkv') ||
    containerLowerForCues.includes('matroska') ||
    Boolean(mediaSource?.Path && /\.mkv(\?|$)/i.test(mediaSource.Path)) ||
    Boolean(diagnosticReport?.isMkv) ||
    Boolean(stallReport?.isMkv);

  const effectiveMkvCues =
    probedMkvCues ?? diagnosticReport?.hasMkvCues ?? stallReport?.hasMkvCues ?? null;
  const effectiveMkvCuesStatus: MkvCuesStatus | null =
    probedMkvCuesDetail?.status ??
    diagnosticReport?.mkvCuesStatus ??
    stallReport?.mkvCuesStatus ??
    (effectiveMkvCues === true ? 'valid' : effectiveMkvCues === false ? 'missing' : null);
  const effectiveMkvCuesCoverageSec: number | null =
    probedMkvCuesDetail?.coverageSec ??
    diagnosticReport?.mkvCuesCoverageSec ??
    stallReport?.mkvCuesCoverageSec ??
    null;
  const effectiveMidRangeSupported: boolean | null =
    probedMidRangeSupported ??
    diagnosticReport?.midRangeSupported ??
    stallReport?.midRangeSupported ??
    null;

  isMkvMediaRef.current = isMkvMedia;
  effectiveMkvCuesRef.current = effectiveMkvCues;
  effectiveMkvCuesStatusRef.current = effectiveMkvCuesStatus;
  effectiveMkvCuesCoverageSecRef.current = effectiveMkvCuesCoverageSec;
  effectiveMidRangeSupportedRef.current = effectiveMidRangeSupported;

  return {
    stallNotice,
    setStallNotice,
    stallReport,
    setStallReport,
    showErrorDiagnostics,
    setShowErrorDiagnostics,
    diagnosticReport,
    setDiagnosticReport,
    diagnosingStream,
    diagnosticCopied,
    setDiagnosticCopied,
    usingRelayStream,
    transferStats,
    currentRedirectHosts,
    setCurrentRedirectHosts,
    probedMkvCues,
    setProbedMkvCues,
    probedMkvCuesDetail,
    setProbedMkvCuesDetail,
    probedMidRangeSupported,
    setProbedMidRangeSupported,
    currentUserAgent,
    directStreamCandidate,
    canRetryDirectStreamCandidate,
    effectiveMkvCues,
    effectiveMkvCuesStatus,
    effectiveMkvCuesCoverageSec,
    effectiveMidRangeSupported,
    stopActiveRelay,
    handleVideoError,
    startRelayPlayback,
    handlePlayFromStart,
    runStreamDiagnostic,
    handleRetryDirect,
    handleRetryWithUrl,
    renegotiateAndRetryPlayback,
    applyUaSwitchAndRetry,
    handleQuickSwitchUa,
    handleCopyDiagnostic,
    handleSwitchToMpv,
  };
}
