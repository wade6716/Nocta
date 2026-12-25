import { speedtestCommands } from '../bridge/tauriCommands';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import {
  EmbyItem,
  EmbyPlaybackInfoResponse,
  buildEmbyHeaders,
  buildEmbyStreamHeaders,
  buildNativeDirectStreamUrl,
  normalizeServerUrl,
  resolveEmbyUserAgent,
} from '../api/embyClient';
import { ProxyConfig, httpClient, isTauriEnvironment } from '../api/http';
import { resolveMpvProxyDetailed } from '../player/MpvPlayerEngine';
import { selectBestMediaSource } from '../player/playbackSessionService';
import { useAuthStore } from '../stores/useAuthStore';
import { useMediaStore } from '../stores/useMediaStore';
import {
  RouteProxyMode,
  StreamSpeedTestConfig,
  getServerAllLines,
  normalizeStreamSpeedTestConfig,
  resolveLineProxyPolicy,
  resolveServerPlaybackProxyOptions,
} from '../utils/serverLines';

export interface StreamSpeedTestTarget {
  serverId?: string;
  lineId: string;
  lineUrl: string;
  proxyMode: RouteProxyMode;
  userId: string;
  accessToken: string;
  userAgent?: string;
  directLibrary?: boolean;
  directPlayback?: boolean;
  serverProxyConfig?: ProxyConfig;
}

export interface StreamSpeedTestProgressEvent {
  testId: string;
  phase: 'resolving' | 'connecting' | 'downloading';
  downloadedBytes: number;
  elapsedMs: number;
  durationLimitMs: number;
  currentBytesPerSec: number;
  maxBytesPerSec: number;
  avgBytesPerSec: number;
  progress: number;
  sampleTitle?: string;
}

export interface StreamSpeedTestOutcome {
  testId: string;
  ok: boolean;
  cancelled: boolean;
  ttfbMs: number;
  transferMs: number;
  downloadedBytes: number;
  avgBytesPerSec: number;
  maxBytesPerSec: number;
  sampleTitle?: string;
  finalHost?: string;
  redirected: boolean;
  statusCode?: number;
  error?: string;
}

interface RustStreamSpeedTestResult {
  testId: string;
  ok: boolean;
  cancelled: boolean;
  ttfbMs: number;
  transferMs: number;
  downloadedBytes: number;
  avgBytesPerSec: number;
  maxBytesPerSec: number;
  finalHost?: string | null;
  redirected: boolean;
  statusCode?: number | null;
  error?: string | null;
}

const activeAbortControllers = new Map<string, AbortController>();
const cancelledTestIds = new Set<string>();

export async function cancelStreamSpeedTestById(testId: string): Promise<void> {
  if (!testId) return;
  cancelledTestIds.add(testId);
  const controller = activeAbortControllers.get(testId);
  if (controller) {
    controller.abort();
  }
  if (isTauriEnvironment()) {
    try {
      await speedtestCommands.cancel(testId);
    } catch {
      // ignore if already finished
    }
  }
}

function isPlayableVideoCandidate(item: EmbyItem | undefined | null): item is EmbyItem {
  if (!item || !item.Id) return false;
  const t = (item.Type || '').toLowerCase();
  return t === 'movie' || t === 'episode' || t === 'video';
}

function scoreCandidateForLongSpeedTest(item: EmbyItem): number {
  const maxSourceSize = (item.MediaSources || []).reduce(
    (max, ms) => Math.max(max, ms.Size || 0),
    0
  );
  const maxBitrate = (item.MediaSources || []).reduce(
    (max, ms) => Math.max(max, ms.Bitrate || 0),
    0
  );
  const runtimeBonus = item.RunTimeTicks ? Math.min(item.RunTimeTicks / 1e10, 200) : 0;
  const movieBonus = (item.Type || '').toLowerCase() === 'movie' ? 100 : 0;
  // 优先大文件、高码率电影，减少 60 秒长测速期间触发 EOF 续测的次数
  return maxSourceSize / (1024 * 1024) + maxBitrate / 1_000_000 + runtimeBonus + movieBonus;
}

async function fetchVideoCandidatesFromEmby(
  baseUrl: string,
  userId: string,
  accessToken: string,
  proxyConfig: ProxyConfig | undefined,
  userAgent: string | undefined,
  signal?: AbortSignal
): Promise<EmbyItem[]> {
  const headers = buildEmbyHeaders(userId, accessToken, { userAgent, serverUrl: baseUrl });

  // 1. 直接按最新视频条目查询（单次轻量请求）
  try {
    const queryUrl = `${baseUrl}/emby/Users/${encodeURIComponent(
      userId
    )}/Items?Recursive=true&IncludeItemTypes=Movie,Episode,Video&MediaTypes=Video&SortBy=DateCreated,SortName&SortOrder=Descending&Limit=10&Fields=MediaSources,RunTimeTicks`;
    const res = await httpClient(queryUrl, {
      method: 'GET',
      headers,
      proxy: proxyConfig,
      signal,
    });
    if (res.ok) {
      const data = await res.json();
      const items: EmbyItem[] = Array.isArray(data?.Items) ? data.Items : [];
      const videos = items.filter(isPlayableVideoCandidate);
      if (videos.length > 0) {
        return videos;
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  // 2. 若服务器将媒体库排除于全局搜索外，穿透遍历前 2 个影视视图
  try {
    const viewsUrl = `${baseUrl}/emby/Users/${encodeURIComponent(userId)}/Views`;
    const viewsRes = await httpClient(viewsUrl, {
      method: 'GET',
      headers,
      proxy: proxyConfig,
      signal,
    });
    if (!viewsRes.ok) return [];
    const viewsData = await viewsRes.json();
    const views: EmbyItem[] = Array.isArray(viewsData?.Items) ? viewsData.Items : [];
    const videoViews = views
      .filter((v) => {
        const ct = (v.CollectionType || '').toLowerCase();
        return ct !== 'music' && ct !== 'photos' && ct !== 'books' && ct !== 'playlists';
      })
      .slice(0, 2);

    const collected: EmbyItem[] = [];
    for (const view of videoViews) {
      if (signal?.aborted) break;
      const itemUrl = `${baseUrl}/emby/Users/${encodeURIComponent(
        userId
      )}/Items?ParentId=${encodeURIComponent(
        view.Id
      )}&Recursive=true&IncludeItemTypes=Movie,Episode,Video&MediaTypes=Video&SortBy=DateCreated,SortName&SortOrder=Descending&Limit=6&Fields=MediaSources,RunTimeTicks`;
      const res = await httpClient(itemUrl, {
        method: 'GET',
        headers,
        proxy: proxyConfig,
        signal,
      });
      if (res.ok) {
        const data = await res.json();
        const items: EmbyItem[] = Array.isArray(data?.Items) ? data.Items : [];
        collected.push(...items.filter(isPlayableVideoCandidate));
        if (collected.length >= 3) break;
      }
    }
    return collected;
  } catch (err) {
    if (signal?.aborted) throw err;
    return [];
  }
}

async function fetchPlaybackInfoForLine(
  baseUrl: string,
  userId: string,
  itemId: string,
  accessToken: string,
  proxyConfig: ProxyConfig | undefined,
  userAgent: string | undefined,
  signal?: AbortSignal
): Promise<EmbyPlaybackInfoResponse> {
  const url = `${baseUrl}/emby/Items/${encodeURIComponent(itemId)}/PlaybackInfo?UserId=${encodeURIComponent(
    userId
  )}`;
  const res = await httpClient(url, {
    method: 'POST',
    headers: buildEmbyHeaders(userId, accessToken, { userAgent, serverUrl: baseUrl }),
    proxy: proxyConfig,
    signal,
    body: JSON.stringify({
      DeviceProfile: {
        MaxStreamingBitrate: 200000000,
        DirectPlayProfiles: [
          {
            Type: 'Video',
            Container: 'mp4,m4v,mkv,webm,mov,ts,m2ts,avi,flv,wmv,asf,rmvb,mpg,mpeg,ogv',
          },
          { Type: 'Audio' },
        ],
        TranscodingProfiles: [],
        SubtitleProfiles: [],
      },
    }),
  });
  if (!res.ok) {
    throw new Error(`获取媒体播放信息失败 (HTTP ${res.status})`);
  }
  return res.json();
}

async function resolveStreamSample(
  target: StreamSpeedTestTarget,
  libraryProxyConfig: ProxyConfig | undefined,
  signal?: AbortSignal
): Promise<{ streamUrl: string; sampleTitle: string }> {
  const baseUrl = normalizeServerUrl(target.lineUrl);
  if (!baseUrl) {
    throw new Error('测速线路地址无效');
  }
  if (!target.userId || !target.accessToken || target.userId === 'pending-auth') {
    throw new Error('该服务器尚未登录鉴权，请先保存或测试登录');
  }

  let candidates: EmbyItem[] = [];

  // 优先复用当前活跃服务器已缓存的首页视频条目（零额外列表请求）
  const authState = useAuthStore.getState();
  const mediaState = useMediaStore.getState();
  if (
    target.serverId &&
    target.serverId === authState.currentServerId &&
    mediaState.isLoaded &&
    mediaState.serverId === target.serverId
  ) {
    const cachedPool: EmbyItem[] = [
      ...mediaState.resumeItems,
      ...mediaState.recentlyPlayedItems,
      ...Object.values(mediaState.latestMap).flat(),
    ];
    const seen = new Set<string>();
    for (const it of cachedPool) {
      if (isPlayableVideoCandidate(it) && !seen.has(it.Id)) {
        seen.add(it.Id);
        candidates.push(it);
      }
    }
  }

  const hasLargeOrMovieCandidate = candidates.some((it) => {
    if ((it.Type || '').toLowerCase() === 'movie') return true;
    return (it.MediaSources || []).some((ms) => (ms.Size || 0) >= 100 * 1024 * 1024);
  });

  if (candidates.length === 0 || !hasLargeOrMovieCandidate) {
    const remoteCandidates = await fetchVideoCandidatesFromEmby(
      baseUrl,
      target.userId,
      target.accessToken,
      libraryProxyConfig,
      target.userAgent,
      signal
    );
    if (remoteCandidates.length > 0) {
      const seen = new Set(candidates.map((it) => it.Id));
      for (const it of remoteCandidates) {
        if (!seen.has(it.Id)) {
          seen.add(it.Id);
          candidates.push(it);
        }
      }
    }
  }

  if (candidates.length === 0) {
    throw new Error('未在该服务器媒体库中找到可用于测速的视频条目');
  }

  // 优先选择大体积影片/高码率条目，适合长时间稳态测速
  const sortedCandidates = [...candidates]
    .sort((a, b) => scoreCandidateForLongSpeedTest(b) - scoreCandidateForLongSpeedTest(a))
    .slice(0, 3);

  let lastErr: unknown = null;
  for (const candidate of sortedCandidates) {
    if (signal?.aborted) {
      throw new DOMException('已取消测速', 'AbortError');
    }
    try {
      const pb = await fetchPlaybackInfoForLine(
        baseUrl,
        target.userId,
        candidate.Id,
        target.accessToken,
        libraryProxyConfig,
        target.userAgent,
        signal
      );
      const bestSource = selectBestMediaSource(pb.MediaSources || []);
      if (!bestSource) continue;
      const targetServer = target.serverId
        ? authState.servers.find((s) => s.id === target.serverId)
        : undefined;
      const knownLineUrls = targetServer
        ? getServerAllLines(targetServer).map((l) => l.url)
        : [baseUrl];
      const streamUrl = buildNativeDirectStreamUrl(
        baseUrl,
        candidate.Id,
        bestSource,
        pb.PlaySessionId || '',
        target.accessToken,
        knownLineUrls
      );
      if (streamUrl) {
        const title = candidate.SeriesName
          ? `${candidate.SeriesName} · ${candidate.Name}`
          : candidate.Name || '视频样本';
        return { streamUrl, sampleTitle: title };
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error('无法解析可用于测速的原画流地址');
}

async function runBrowserFallbackSpeedTest(
  testId: string,
  streamUrl: string,
  headers: Record<string, string>,
  durationLimitMs: number,
  maxBytes: number | null,
  sampleTitle: string,
  signal: AbortSignal,
  onProgress?: (event: StreamSpeedTestProgressEvent) => void
): Promise<StreamSpeedTestOutcome> {
  const connectStart = performance.now();
  let transferStart: number | null = null;
  let ttfbMs = 0;
  let downloadedBytes = 0;
  let maxBps = 0;
  const samples: Array<{ t: number; bytes: number }> = [];

  try {
    const res = await fetch(streamUrl, {
      method: 'GET',
      headers: {
        ...headers,
        Range: maxBytes ? `bytes=0-${maxBytes - 1}` : 'bytes=0-',
      },
      signal,
    });
    if (!res.ok || !res.body) {
      return {
        testId,
        ok: false,
        cancelled: false,
        ttfbMs: Math.round(performance.now() - connectStart),
        transferMs: 0,
        downloadedBytes: 0,
        avgBytesPerSec: 0,
        maxBytesPerSec: 0,
        sampleTitle,
        redirected: res.redirected,
        statusCode: res.status,
        error: `媒体流返回 HTTP ${res.status}`,
      };
    }

    const reader = res.body.getReader();
    let lastEmit = performance.now();
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const now = performance.now();
      if (transferStart === null) {
        transferStart = now;
        ttfbMs = Math.round(now - connectStart);
        samples.push({ t: now, bytes: 0 });
        lastEmit = now;
      }

      downloadedBytes += value.byteLength;
      samples.push({ t: now, bytes: downloadedBytes });
      while (samples.length > 2 && now - samples[1].t >= 1000) {
        samples.shift();
      }
      const spanSec = (now - samples[0].t) / 1000;
      const curBps = spanSec > 0.05 ? (downloadedBytes - samples[0].bytes) / spanSec : 0;
      if (spanSec >= 0.5 && curBps > maxBps) {
        maxBps = curBps;
      }

      const elapsedMs = Math.round(now - transferStart);
      const hitCap =
        elapsedMs >= durationLimitMs || (maxBytes !== null && downloadedBytes >= maxBytes);

      if (hitCap || now - lastEmit >= 250) {
        lastEmit = now;
        const avgBps = elapsedMs > 1 ? downloadedBytes / (elapsedMs / 1000) : 0;
        const effectiveMax = maxBps > 0 ? Math.max(maxBps, avgBps) : avgBps;
        onProgress?.({
          testId,
          phase: 'downloading',
          downloadedBytes,
          elapsedMs,
          durationLimitMs,
          currentBytesPerSec: curBps,
          maxBytesPerSec: effectiveMax,
          avgBytesPerSec: avgBps,
          progress: Math.min(1, elapsedMs / durationLimitMs),
          sampleTitle,
        });
      }

      if (hitCap) {
        await reader.cancel().catch(() => {});
        break;
      }
    }

    const transferMs = transferStart ? Math.round(performance.now() - transferStart) : 0;
    const avgBps = transferMs > 1 ? downloadedBytes / (transferMs / 1000) : 0;
    const finalMax = maxBps > 0 ? Math.max(maxBps, avgBps) : avgBps;

    return {
      testId,
      ok: downloadedBytes > 0 && (!signal.aborted || transferMs >= 500),
      cancelled: signal.aborted,
      ttfbMs,
      transferMs,
      downloadedBytes,
      avgBytesPerSec: avgBps,
      maxBytesPerSec: finalMax,
      sampleTitle,
      redirected: res.redirected,
      statusCode: res.status,
    };
  } catch (err: any) {
    const cancelled = signal.aborted || err?.name === 'AbortError';
    const transferMs = transferStart ? Math.round(performance.now() - transferStart) : 0;
    const avgBps = transferMs > 1 ? downloadedBytes / (transferMs / 1000) : 0;
    const finalMax = maxBps > 0 ? Math.max(maxBps, avgBps) : avgBps;
    return {
      testId,
      ok: cancelled && downloadedBytes > 0 && transferMs >= 500,
      cancelled,
      ttfbMs,
      transferMs,
      downloadedBytes,
      avgBytesPerSec: avgBps,
      maxBytesPerSec: finalMax,
      sampleTitle,
      redirected: false,
      error: cancelled
        ? undefined
        : '浏览器预览模式受 CORS 限制，请在桌面客户端中执行流媒体网速测试',
    };
  }
}

export async function runStreamSpeedTestForLine(
  target: StreamSpeedTestTarget,
  options?: {
    testId?: string;
    config?: Partial<StreamSpeedTestConfig>;
    onProgress?: (event: StreamSpeedTestProgressEvent) => void;
  }
): Promise<StreamSpeedTestOutcome> {
  const testId =
    options?.testId ||
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `st-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

  const authState = useAuthStore.getState();
  const effectiveConfig = normalizeStreamSpeedTestConfig({
    ...authState.streamSpeedTestConfig,
    ...(options?.config || {}),
  });
  const durationLimitMs = effectiveConfig.durationSec * 1000;
  const maxBytes =
    effectiveConfig.maxTrafficMB > 0 ? effectiveConfig.maxTrafficMB * 1024 * 1024 : null;

  const controller = new AbortController();
  activeAbortControllers.set(testId, controller);
  cancelledTestIds.delete(testId);

  let unlisten: UnlistenFn | null = null;
  let resolvedSampleTitle: string | undefined;

  try {
    options?.onProgress?.({
      testId,
      phase: 'resolving',
      downloadedBytes: 0,
      elapsedMs: 0,
      durationLimitMs,
      currentBytesPerSec: 0,
      maxBytesPerSec: 0,
      avgBytesPerSec: 0,
      progress: 0,
    });

    const libraryPolicy = resolveLineProxyPolicy(
      target.proxyMode,
      {
        directLibrary: target.directLibrary,
        proxyConfig: target.serverProxyConfig,
      },
      authState.globalProxyConfig,
      'library'
    );

    const { streamUrl, sampleTitle } = await resolveStreamSample(
      target,
      libraryPolicy.proxyConfig,
      controller.signal
    );
    resolvedSampleTitle = sampleTitle;

    if (cancelledTestIds.has(testId) || controller.signal.aborted) {
      return {
        testId,
        ok: false,
        cancelled: true,
        ttfbMs: 0,
        transferMs: 0,
        downloadedBytes: 0,
        avgBytesPerSec: 0,
        maxBytesPerSec: 0,
        sampleTitle,
        redirected: false,
      };
    }

    // 严格复用与真实 MPV 播放一致的线路代理策略解析
    const playbackProxyOpts = resolveServerPlaybackProxyOptions(
      {
        url: target.lineUrl,
        primaryUrl: target.lineUrl,
        primaryProxyMode: target.proxyMode,
        directPlayback: target.directPlayback,
        proxyConfig: target.serverProxyConfig,
      },
      authState.globalProxyConfig
    );

    const proxyInfo = await resolveMpvProxyDetailed(streamUrl, 'follow', playbackProxyOpts);

    const streamHeaders = buildEmbyStreamHeaders(target.userId, target.accessToken, {
      userAgent: target.userAgent,
      serverUrl: target.lineUrl,
    });
    // 严格遵守 AGENTS.md §二.1：仅 Tauri 桌面环境注入 User-Agent，避免浏览器模式触发多余 CORS 预检
    const fullHeaders: Record<string, string> = {
      ...(isTauriEnvironment()
        ? { 'User-Agent': resolveEmbyUserAgent(target.userAgent, target.lineUrl) }
        : {}),
      ...streamHeaders,
    };

    if (!isTauriEnvironment()) {
      return await runBrowserFallbackSpeedTest(
        testId,
        streamUrl,
        fullHeaders,
        durationLimitMs,
        maxBytes,
        sampleTitle,
        controller.signal,
        options?.onProgress
      );
    }

    unlisten = await listen<Omit<StreamSpeedTestProgressEvent, 'sampleTitle'>>(
      'stream-speed-test-progress',
      (evt) => {
        if (!evt.payload || evt.payload.testId !== testId) return;
        options?.onProgress?.({
          ...evt.payload,
          sampleTitle,
        });
      }
    );

    if (cancelledTestIds.has(testId) || controller.signal.aborted) {
      return {
        testId,
        ok: false,
        cancelled: true,
        ttfbMs: 0,
        transferMs: 0,
        downloadedBytes: 0,
        avgBytesPerSec: 0,
        maxBytesPerSec: 0,
        sampleTitle,
        redirected: false,
      };
    }

    const res = await speedtestCommands.run({
      testId,
      url: streamUrl,
      proxyUrl: (proxyInfo.rustProxy ?? proxyInfo.effectiveProxy) || null,
      headers: fullHeaders,
      maxDurationMs: durationLimitMs,
      maxBytes,
    });

    return {
      testId: res.testId,
      ok: res.ok,
      cancelled: res.cancelled,
      ttfbMs: res.ttfbMs,
      transferMs: res.transferMs,
      downloadedBytes: res.downloadedBytes,
      avgBytesPerSec: res.avgBytesPerSec,
      maxBytesPerSec: res.maxBytesPerSec,
      sampleTitle,
      finalHost: res.finalHost || undefined,
      redirected: res.redirected,
      statusCode: res.statusCode ?? undefined,
      error: res.error || undefined,
    };
  } catch (err: any) {
    const cancelled =
      cancelledTestIds.has(testId) || controller.signal.aborted || err?.name === 'AbortError';
    return {
      testId,
      ok: false,
      cancelled,
      ttfbMs: 0,
      transferMs: 0,
      downloadedBytes: 0,
      avgBytesPerSec: 0,
      maxBytesPerSec: 0,
      sampleTitle: resolvedSampleTitle,
      redirected: false,
      error: cancelled ? undefined : err?.message || '流媒体测速失败',
    };
  } finally {
    if (unlisten) {
      unlisten();
    }
    activeAbortControllers.delete(testId);
    cancelledTestIds.delete(testId);
  }
}
