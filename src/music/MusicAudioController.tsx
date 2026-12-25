import React, { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { mediaSessionCommands, streamCommands } from '../bridge/tauriCommands';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { useAuthStore } from '../stores/useAuthStore';
import { useMusicPlayerStore } from '../stores/useMusicPlayerStore';
import { useMusicTimeStore } from '../stores/useMusicTimeStore';
import { usePlayerStore } from '../stores/usePlayerStore';
import {
  buildAudioStreamCandidates,
  formatTrackArtists,
} from '../api/embyMusicClient';
import {
  buildEmbyStreamHeaders,
  reportPlaybackProgress,
  reportPlaybackStart,
  reportPlaybackStopped,
  resolveEmbyUserAgent,
} from '../api/embyClient';
import { isTauriEnvironment } from '../api/http';
import { resolveServerPlaybackProxyOptions } from '../utils/serverLines';
import { resolveMpvProxyDetailed } from '../player/MpvPlayerEngine';

interface MediaControlEventPayload {
  action: 'play' | 'pause' | 'toggle' | 'stop' | 'next' | 'previous';
  source: string;
}

interface AudioOutputChangedPayload {
  reason: string;
  shouldPause: boolean;
}

const CROSSFADE_DURATION_MS = 1400;

export const MusicAudioController: React.FC = () => {
  const location = useLocation();
  const isVideoPlayerRoute = location.pathname.startsWith('/player');
  const isTauri = isTauriEnvironment();

  // 双槽 <audio> 支持 1.4s 平滑 Crossfade 切歌
  const slotARef = useRef<HTMLAudioElement | null>(null);
  const slotBRef = useRef<HTMLAudioElement | null>(null);
  const activeSlotRef = useRef<'A' | 'B'>('A');
  const preloadRef = useRef<HTMLAudioElement | null>(null);
  const fadeRafRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const lastPersistedSecRef = useRef(0);

  const servers = useAuthStore((s) => s.servers);
  const currentTrack = useMusicPlayerStore((s) => s.currentTrack);
  const currentIndex = useMusicPlayerStore((s) => s.currentIndex);
  const queue = useMusicPlayerStore((s) => s.queue);
  const sourceServer = useMusicPlayerStore((s) => s.sourceServer);
  const isPlaying = useMusicPlayerStore((s) => s.isPlaying);
  const volume = useMusicPlayerStore((s) => s.volume);
  const muted = useMusicPlayerStore((s) => s.muted);
  const playMode = useMusicPlayerStore((s) => s.playMode);
  const seekRequest = useMusicPlayerStore((s) => s.seekRequest);
  const trackPlayNonce = useMusicPlayerStore((s) => s.trackPlayNonce);
  const duration = useMusicPlayerStore((s) => s.duration);
  const hydratePersistedQueue = useMusicPlayerStore((s) => s.hydratePersistedQueue);

  const candidatesRef = useRef<string[]>([]);
  const candidateIndexRef = useRef(0);
  const playSessionIdRef = useRef<string>('');
  const preloadedTrackIdRef = useRef<string | null>(null);
  const preloadedEntryRef = useRef<{ trackId: string; rawUrl: string; localUrl: string } | null>(
    null
  );
  const activeReportRef = useRef<{
    serverUrl: string;
    userId: string;
    accessToken: string;
    itemId: string;
    mediaSourceId: string;
    playSessionId: string;
  } | null>(null);

  const isTrackSwitchingRef = useRef(false);
  const prevLoadedTrackIdRef = useRef<string | null>(null);
  const suppressPauseCountRef = useRef<Record<'A' | 'B', number>>({ A: 0, B: 0 });

  const getSlotAudio = (slot: 'A' | 'B') =>
    slot === 'A' ? slotARef.current : slotBRef.current;
  const getActiveAudio = () => getSlotAudio(activeSlotRef.current);
  const getInactiveSlot = (): 'A' | 'B' => (activeSlotRef.current === 'A' ? 'B' : 'A');
  const getInactiveAudio = () => getSlotAudio(getInactiveSlot());

  const pauseSlotSilently = (slot: 'A' | 'B', clearSrc: boolean) => {
    const el = getSlotAudio(slot);
    if (!el) return;
    if (!el.paused) {
      suppressPauseCountRef.current[slot] += 1;
      el.pause();
    }
    if (clearSrc) {
      el.removeAttribute('src');
    }
  };

  const stopActiveFade = () => {
    if (fadeRafRef.current !== null) {
      window.cancelAnimationFrame(fadeRafRef.current);
      fadeRafRef.current = null;
    }
  };

  // 启动时静默恢复上次持久化的播放队列（暂停待命，不自动发声）
  useEffect(() => {
    if (servers.length === 0) return;
    hydratePersistedQueue(
      servers.map((s) => ({
        id: s.id,
        name: s.name,
        url: s.url,
        userId: s.userId,
        accessToken: s.accessToken,
      }))
    );
  }, [servers, hydratePersistedQueue]);

  // 订阅 useAuthStore 服务器 URL / Token 变更（切备用线路或 401 重登后立即同步 sourceServer）
  useEffect(() => {
    if (!sourceServer) return;
    const matched = servers.find((s) => s.id === sourceServer.id);
    if (!matched) return;
    if (
      matched.url !== sourceServer.url ||
      matched.accessToken !== sourceServer.accessToken ||
      matched.userId !== sourceServer.userId ||
      matched.name !== sourceServer.name
    ) {
      useMusicPlayerStore.getState().syncSourceServer({
        id: matched.id,
        name: matched.name,
        url: matched.url,
        userId: matched.userId,
        accessToken: matched.accessToken,
      });
      if (activeReportRef.current) {
        activeReportRef.current = {
          ...activeReportRef.current,
          serverUrl: matched.url,
          userId: matched.userId,
          accessToken: matched.accessToken,
        };
      }
      // 线路切换后作废旧线路预加载条目
      preloadedTrackIdRef.current = null;
      preloadedEntryRef.current = null;
      if (preloadRef.current) {
        preloadRef.current.removeAttribute('src');
        preloadRef.current.load();
      }
    }
  }, [servers, sourceServer]);

  // 卸载前清理淡入淡出动画帧
  useEffect(() => {
    return () => {
      stopActiveFade();
    };
  }, []);

  /**
   * 在 Tauri 环境下把音频流 URL 经 Rust 本地 `/audio/<token>` 代理包装，
   * 使 `<audio>` 完整遵循单服线路播放代理策略（含 directPlayback）、SOCKS5H、自定义 UA 与自签 TLS 容忍。
   */
  const resolvePlayableAudioUrl = async (
    rawUrl: string,
    srv: { id?: string; url: string; userId: string; accessToken: string }
  ): Promise<string> => {
    if (!isTauri || !rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      return rawUrl;
    }
    try {
      const authState = useAuthStore.getState();
      const fullServer = srv.id
        ? authState.servers.find((s) => s.id === srv.id)
        : authState.servers.find((s) => s.url === srv.url);
      const effectiveUa = resolveEmbyUserAgent(fullServer?.userAgent, srv.url);
      const streamHeaders = buildEmbyStreamHeaders(srv.userId, srv.accessToken, {
        userAgent: fullServer?.userAgent,
        serverUrl: srv.url,
      });

      const resolvedProxy = fullServer
        ? await resolveMpvProxyDetailed(
            rawUrl,
            'follow',
            resolveServerPlaybackProxyOptions(fullServer, authState.globalProxyConfig)
          )
        : null;
      const proxyUrl = resolvedProxy
        ? (resolvedProxy.rustProxy ?? resolvedProxy.effectiveProxy) || null
        : null;
      const direct = resolvedProxy ? proxyUrl === null : false;

      const registered = await streamCommands.registerAudioProxy({
        url: rawUrl,
        proxyUrl,
        direct,
        headers: {
          'User-Agent': effectiveUa,
          ...streamHeaders,
        },
      });
      return registered.localUrl;
    } catch (err) {
      console.warn('[MusicAudioController] registerAudioProxy fallback to direct:', err);
      return rawUrl;
    }
  };

  // 1. 进入视频播放页时自动暂停音乐
  useEffect(() => {
    if (isVideoPlayerRoute && useMusicPlayerStore.getState().isPlaying) {
      useMusicPlayerStore.getState().pause();
    }
  }, [isVideoPlayerRoute]);

  // 2. 同步音量与静音状态（若正在 Crossfade 或切歌过渡，保留双槽状态并同步静音态，避免中断淡出）
  useEffect(() => {
    const active = getActiveAudio();
    const inactive = getInactiveAudio();
    if (fadeRafRef.current !== null || isTrackSwitchingRef.current) {
      if (active) active.muted = muted;
      if (inactive) inactive.muted = muted;
      return;
    }
    if (active) {
      active.volume = muted ? 0 : volume;
      active.muted = muted;
    }
    if (inactive && !inactive.paused) {
      pauseSlotSilently(getInactiveSlot(), true);
    }
  }, [volume, muted]);

  // 3. 响应进度拖拽 Seek 请求
  useEffect(() => {
    if (!seekRequest) return;
    const audio = getActiveAudio();
    if (!audio) return;
    try {
      audio.currentTime = seekRequest.time;
      if (useMusicPlayerStore.getState().isPlaying && audio.paused && audio.src) {
        audio.play().catch((err) => {
          console.warn('[MusicAudioController] seek resume play error:', err);
        });
      }
      const rep = activeReportRef.current;
      if (rep) {
        reportPlaybackProgress(
          rep.serverUrl,
          {
            itemId: rep.itemId,
            mediaSourceId: rep.mediaSourceId,
            playSessionId: rep.playSessionId,
            seconds: seekRequest.time,
            isPaused: !useMusicPlayerStore.getState().isPlaying,
            eventName: 'Seek',
            userId: rep.userId,
          },
          rep.accessToken
        ).catch(() => {});
      }
    } catch {
      // ignore seek errors before metadata loaded
    }
  }, [seekRequest]);

  // 4. 切换歌曲并加载音频流 + Crossfade + Emby 上报
  useEffect(() => {
    const seq = ++loadSeqRef.current;
    stopActiveFade();

    const prevSlot = activeSlotRef.current;
    const prevInactiveSlot = getInactiveSlot();
    const prevAudio = getSlotAudio(prevSlot);
    const prevInactive = getSlotAudio(prevInactiveSlot);
    const prevReport = activeReportRef.current;
    if (prevReport && prevAudio) {
      const lastSec = Number.isFinite(prevAudio.currentTime) ? prevAudio.currentTime : 0;
      reportPlaybackStopped(
        prevReport.serverUrl,
        {
          itemId: prevReport.itemId,
          mediaSourceId: prevReport.mediaSourceId,
          playSessionId: prevReport.playSessionId,
          seconds: lastSec,
          userId: prevReport.userId,
        },
        prevReport.accessToken
      ).catch(() => {});
      activeReportRef.current = null;
    }

    if (!currentTrack || !sourceServer) {
      prevLoadedTrackIdRef.current = null;
      isTrackSwitchingRef.current = false;
      preloadedTrackIdRef.current = null;
      preloadedEntryRef.current = null;
      if (preloadRef.current) {
        preloadRef.current.removeAttribute('src');
        preloadRef.current.load();
      }
      for (const slot of ['A', 'B'] as const) {
        const el = getSlotAudio(slot);
        if (!el) continue;
        pauseSlotSilently(slot, true);
        el.load();
      }
      return;
    }

    const prevTrackId = prevLoadedTrackIdRef.current;
    prevLoadedTrackIdRef.current = currentTrack.Id;

    isTrackSwitchingRef.current = true;
    const store = useMusicPlayerStore.getState();
    const shouldCrossfade =
      store.crossfadeEnabled &&
      store.isPlaying &&
      prevTrackId !== currentTrack.Id &&
      Boolean(prevAudio && !prevAudio.paused && prevAudio.src);

    let nextSlot: 'A' | 'B';
    let fadingOutSlot: 'A' | 'B' | null = null;
    let nextAudio: HTMLAudioElement | null;
    let fadingOutAudio: HTMLAudioElement | null = null;

    if (shouldCrossfade && prevInactive) {
      // 立即静音清空即将复用的槽位，避免在异步解析代理 URL 期间旧曲触发 onTimeUpdate / onEnded / onPause 劫持新曲
      pauseSlotSilently(prevInactiveSlot, true);
      fadingOutSlot = prevSlot;
      fadingOutAudio = prevAudio;
      nextSlot = prevInactiveSlot;
      activeSlotRef.current = nextSlot;
      nextAudio = prevInactive;
    } else {
      pauseSlotSilently(prevInactiveSlot, true);
      pauseSlotSilently(prevSlot, true);
      nextSlot = prevSlot;
      nextAudio = prevAudio;
    }

    if (!nextAudio) {
      isTrackSwitchingRef.current = false;
      return;
    }

    const candidates = buildAudioStreamCandidates(
      sourceServer.url,
      sourceServer.userId,
      currentTrack,
      sourceServer.accessToken
    );
    candidatesRef.current = candidates;
    candidateIndexRef.current = 0;
    const reusablePreload =
      preloadedEntryRef.current &&
      preloadedEntryRef.current.trackId === currentTrack.Id &&
      preloadedEntryRef.current.rawUrl === (candidates[0] || '')
        ? preloadedEntryRef.current.localUrl
        : null;
    preloadedTrackIdRef.current = null;
    preloadedEntryRef.current = null;
    if (preloadRef.current && (reusablePreload || preloadRef.current.getAttribute('src'))) {
      preloadRef.current.removeAttribute('src');
      preloadRef.current.load();
    }

    const sessionId = `nocta-music-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    playSessionIdRef.current = sessionId;
    const mediaSourceId = currentTrack.MediaSources?.[0]?.Id || currentTrack.Id;

    activeReportRef.current = {
      serverUrl: sourceServer.url,
      userId: sourceServer.userId,
      accessToken: sourceServer.accessToken,
      itemId: currentTrack.Id,
      mediaSourceId,
      playSessionId: sessionId,
    };

    const targetVol = store.muted ? 0 : store.volume;
    nextAudio.muted = store.muted;
    nextAudio.volume = shouldCrossfade ? 0 : targetVol;

    if (store.isPlaying) {
      store.setLoading(true);
    }
    store.setError(null);

    const startCrossfadeRamp = (
      incoming: HTMLAudioElement,
      outgoing: HTMLAudioElement,
      incomingSlot: 'A' | 'B',
      outgoingSlot: 'A' | 'B'
    ) => {
      const startVolOut = outgoing.volume;
      const startedAt = performance.now();
      const step = (now: number) => {
        if (seq !== loadSeqRef.current) return;
        const t = Math.min(1, (now - startedAt) / CROSSFADE_DURATION_MS);
        const latest = useMusicPlayerStore.getState();
        if (!latest.isPlaying) {
          fadeRafRef.current = null;
          pauseSlotSilently(incomingSlot, false);
          pauseSlotSilently(outgoingSlot, true);
          return;
        }
        const dstVol = latest.muted ? 0 : latest.volume;
        incoming.muted = latest.muted;
        outgoing.muted = latest.muted;
        incoming.volume = Math.max(0, Math.min(1, dstVol * t));
        outgoing.volume = Math.max(0, Math.min(1, startVolOut * (1 - t)));
        if (t < 1) {
          fadeRafRef.current = window.requestAnimationFrame(step);
        } else {
          fadeRafRef.current = null;
          pauseSlotSilently(outgoingSlot, true);
        }
      };
      fadeRafRef.current = window.requestAnimationFrame(step);
    };

    void (async () => {
      const firstRaw = candidates[0] || '';
      const playableUrl =
        reusablePreload || (await resolvePlayableAudioUrl(firstRaw, sourceServer));
      if (seq !== loadSeqRef.current) return;

      nextAudio.src = playableUrl;
      nextAudio.load();

      const latestState = useMusicPlayerStore.getState();
      if (latestState.isPlaying) {
        nextAudio
          .play()
          .then(() => {
            // 严禁在 seq 已过期时触碰双槽位，防止误杀已被新曲复用的音频槽
            if (seq !== loadSeqRef.current) return;
            isTrackSwitchingRef.current = false;
            const afterPlayState = useMusicPlayerStore.getState();
            if (!afterPlayState.isPlaying) {
              pauseSlotSilently(nextSlot, false);
              if (fadingOutSlot) {
                pauseSlotSilently(fadingOutSlot, true);
              }
              return;
            }
            if (shouldCrossfade && fadingOutAudio && fadingOutSlot && !fadingOutAudio.paused) {
              startCrossfadeRamp(nextAudio, fadingOutAudio, nextSlot, fadingOutSlot);
            } else {
              nextAudio.muted = afterPlayState.muted;
              nextAudio.volume = afterPlayState.muted ? 0 : afterPlayState.volume;
              if (fadingOutSlot) {
                pauseSlotSilently(fadingOutSlot, true);
              }
            }
          })
          .catch((err) => {
            if (seq !== loadSeqRef.current) return;
            isTrackSwitchingRef.current = false;
            console.warn('[MusicAudioController] play rejected:', err);
            if (fadingOutSlot) {
              pauseSlotSilently(fadingOutSlot, true);
            }
          });

        reportPlaybackStart(
          sourceServer.url,
          {
            itemId: currentTrack.Id,
            mediaSourceId,
            playSessionId: sessionId,
            seconds: 0,
            userId: sourceServer.userId,
          },
          sourceServer.accessToken
        ).catch(() => {});
      } else {
        isTrackSwitchingRef.current = false;
        if (fadingOutSlot) {
          pauseSlotSilently(fadingOutSlot, true);
        }
      }
    })();
  }, [currentTrack?.Id, sourceServer?.id, trackPlayNonce]);

  // 5. 同步播放 / 暂停控制
  useEffect(() => {
    const audio = getActiveAudio();
    if (!audio || !currentTrack) return;
    if (isPlaying) {
      if (audio.paused && audio.src) {
        audio.volume = muted ? 0 : volume;
        audio.play().catch((err) => {
          console.warn('[MusicAudioController] resume play error:', err);
        });
      }
    } else {
      stopActiveFade();
      pauseSlotSilently('A', false);
      pauseSlotSilently('B', false);
      useMusicPlayerStore.getState().persistQueueSnapshot();
    }

    const rep = activeReportRef.current;
    if (rep) {
      reportPlaybackProgress(
        rep.serverUrl,
        {
          itemId: rep.itemId,
          mediaSourceId: rep.mediaSourceId,
          playSessionId: rep.playSessionId,
          seconds: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
          isPaused: !isPlaying,
          eventName: isPlaying ? 'Unpause' : 'Pause',
          userId: rep.userId,
        },
        rep.accessToken
      ).catch(() => {});
    }
  }, [isPlaying, currentTrack?.Id]);

  // 6. 每 10 秒 Emby 播放心跳上报
  useEffect(() => {
    if (!isPlaying || !currentTrack) return;
    const timer = window.setInterval(() => {
      const rep = activeReportRef.current;
      const audio = getActiveAudio();
      if (!rep || !audio) return;
      reportPlaybackProgress(
        rep.serverUrl,
        {
          itemId: rep.itemId,
          mediaSourceId: rep.mediaSourceId,
          playSessionId: rep.playSessionId,
          seconds: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
          isPaused: audio.paused,
          eventName: 'TimeUpdate',
          userId: rep.userId,
        },
        rep.accessToken
      ).catch(() => {});
    }, 10000);
    return () => window.clearInterval(timer);
  }, [isPlaying, currentTrack?.Id]);

  // 7. 非视频页时同步系统媒体会话（SMTC / Now Playing / MPRIS2）
  useEffect(() => {
    if (isVideoPlayerRoute || !currentTrack) return;
    const title = currentTrack.Name || '未知歌曲';
    const artist = formatTrackArtists(currentTrack);

    if (
      typeof navigator !== 'undefined' &&
      'mediaSession' in navigator &&
      typeof MediaMetadata !== 'undefined'
    ) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title,
          artist,
          album: currentTrack.Album || 'Nocta · 诺塔音乐',
        });
      } catch {
        // ignore
      }
    }

    // 绑定 Web MediaSession 控制句柄（防止视频播放器卸载清空后系统媒体键失效）
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.setActionHandler('play', () => {
          useMusicPlayerStore.getState().play();
        });
        navigator.mediaSession.setActionHandler('pause', () => {
          useMusicPlayerStore.getState().pause();
        });
        navigator.mediaSession.setActionHandler('nexttrack', () => {
          useMusicPlayerStore.getState().playNext(false);
        });
        navigator.mediaSession.setActionHandler('previoustrack', () => {
          useMusicPlayerStore.getState().playPrev();
        });
      } catch {
        // ignore unsupported action handlers
      }
    }

    if (isTauri) {
      mediaSessionCommands
        .syncMetadata({
          title,
          subtitle: artist,
          durationSecs: Number.isFinite(duration) && duration > 0 ? duration : null,
        })
        .catch(() => {});
    }

    return () => {
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try {
          navigator.mediaSession.setActionHandler('play', null);
          navigator.mediaSession.setActionHandler('pause', null);
          navigator.mediaSession.setActionHandler('nexttrack', null);
          navigator.mediaSession.setActionHandler('previoustrack', null);
        } catch {
          // ignore
        }
      }
    };
  }, [isTauri, isVideoPlayerRoute, currentTrack?.Id, currentTrack?.Name, duration]);

  useEffect(() => {
    if (isVideoPlayerRoute || !currentTrack) return;
    const stateStr = isPlaying ? 'playing' : 'paused';

    const pushPlayback = () => {
      const pos = Math.max(0, getActiveAudio()?.currentTime || 0);
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try {
          navigator.mediaSession.playbackState = stateStr;
        } catch {
          // ignore
        }
      }
      if (isTauri) {
        mediaSessionCommands
          .syncPlayback({
            playbackState: stateStr,
            positionSecs: pos,
          })
          .catch(() => {});
      }
    };

    pushPlayback();
    if (!isPlaying || !isTauri) return;
    const timer = window.setInterval(pushPlayback, 5000);
    return () => window.clearInterval(timer);
  }, [isTauri, isVideoPlayerRoute, currentTrack?.Id, isPlaying]);

  // 8. 监听系统媒体键与耳机断连自动暂停（仅非视频页生效）
  useEffect(() => {
    if (isVideoPlayerRoute) return;

    const unlisteners: Promise<UnlistenFn>[] = [];
    if (isTauri) {
      unlisteners.push(
        listen<MediaControlEventPayload>('media://control', (event) => {
          const store = useMusicPlayerStore.getState();
          if (!store.currentTrack) return;
          switch (event.payload?.action) {
            case 'play':
              store.play();
              break;
            case 'pause':
            case 'stop':
              store.pause();
              break;
            case 'toggle':
              store.togglePlay();
              break;
            case 'next':
              store.playNext(false);
              break;
            case 'previous':
              store.playPrev();
              break;
          }
        })
      );

      unlisteners.push(
        listen<AudioOutputChangedPayload>('media://audio-output-changed', (event) => {
          const pausePref = usePlayerStore.getState().playerPreferences.pauseOnHeadphoneDisconnect;
          if (event.payload?.shouldPause && pausePref) {
            useMusicPlayerStore.getState().pause();
          }
        })
      );
    }

    return () => {
      unlisteners.forEach((p) => p.then((u) => u()).catch(() => {}));
    };
  }, [isTauri, isVideoPlayerRoute]);

  const makeSlotHandlers = (slot: 'A' | 'B') => {
    const isActiveSlot = () => activeSlotRef.current === slot;
    const getSlotEl = () => (slot === 'A' ? slotARef.current : slotBRef.current);

    return {
      onTimeUpdate: () => {
        if (!isActiveSlot()) return;
        const audio = getSlotEl();
        if (!audio) return;
        const t = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        const d = Number.isFinite(audio.duration) ? audio.duration : 0;
        const timeStore = useMusicTimeStore.getState();
        timeStore.setCurrentTime(t);
        const store = useMusicPlayerStore.getState();
        if (d > 0 && Math.abs(d - store.duration) > 0.5) {
          store.setDuration(d);
        }
        if (audio.buffered.length > 0) {
          const end = audio.buffered.end(audio.buffered.length - 1);
          timeStore.setBuffered(end);
        }

        // 每 8 秒静默更新本地队列续播进度快照
        if (Math.abs(t - lastPersistedSecRef.current) >= 8) {
          lastPersistedSecRef.current = t;
          store.persistQueueSnapshot(t);
        }

        // 剩余不到 20s 时预加载下一首（仅确定性下一曲模式，复用同一 Rust 音频代理 token）
        const hasDeterministicNext =
          playMode === 'loop' || (playMode === 'sequence' && currentIndex < queue.length - 1);
        if (
          d > 0 &&
          d - t < 20 &&
          queue.length > 1 &&
          sourceServer &&
          hasDeterministicNext &&
          preloadRef.current
        ) {
          const nextIdx = (currentIndex + 1) % queue.length;
          const nextTrack = queue[nextIdx];
          if (nextTrack && preloadedTrackIdRef.current !== nextTrack.Id) {
            preloadedTrackIdRef.current = nextTrack.Id;
            const nextCandidates = buildAudioStreamCandidates(
              sourceServer.url,
              sourceServer.userId,
              nextTrack,
              sourceServer.accessToken
            );
            const firstNextRaw = nextCandidates[0];
            if (firstNextRaw) {
              void resolvePlayableAudioUrl(firstNextRaw, sourceServer).then((url) => {
                if (preloadRef.current && preloadedTrackIdRef.current === nextTrack.Id) {
                  preloadedEntryRef.current = {
                    trackId: nextTrack.Id,
                    rawUrl: firstNextRaw,
                    localUrl: url,
                  };
                  preloadRef.current.src = url;
                  preloadRef.current.load();
                }
              });
            }
          }
        }
      },
      onLoadedMetadata: () => {
        if (!isActiveSlot()) return;
        const audio = getSlotEl();
        if (!audio) return;
        const store = useMusicPlayerStore.getState();
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          store.setDuration(audio.duration);
        }
        const pendingResume = store.consumePendingResumeTime();
        if (
          pendingResume &&
          pendingResume > 1 &&
          Number.isFinite(audio.duration) &&
          pendingResume < audio.duration - 2
        ) {
          try {
            audio.currentTime = pendingResume;
            useMusicTimeStore.getState().setCurrentTime(pendingResume);
          } catch {
            // ignore seek error on initial restore
          }
        }
        store.setLoading(false);
      },
      onCanPlay: () => {
        if (!isActiveSlot()) return;
        useMusicPlayerStore.getState().setLoading(false);
      },
      onWaiting: () => {
        if (!isActiveSlot()) return;
        useMusicPlayerStore.getState().setLoading(true);
      },
      onPlaying: () => {
        if (!isActiveSlot()) return;
        suppressPauseCountRef.current[slot] = 0;
        isTrackSwitchingRef.current = false;
        const store = useMusicPlayerStore.getState();
        store.setLoading(false);
        store.setPlaying(true);
      },
      onPause: () => {
        if (suppressPauseCountRef.current[slot] > 0) {
          suppressPauseCountRef.current[slot] -= 1;
          return;
        }
        if (!isActiveSlot()) return;
        const audio = getSlotEl();
        if (!audio || audio.ended || !audio.getAttribute('src') || isTrackSwitchingRef.current) {
          return;
        }
        useMusicPlayerStore.getState().setPlaying(false);
      },
      onEnded: () => {
        if (!isActiveSlot()) return;
        useMusicPlayerStore.getState().playNext(true);
      },
      onError: () => {
        if (!isActiveSlot()) return;
        const audio = getSlotEl();
        if (!audio || !currentTrack || !sourceServer) return;
        const nextCandidateIdx = candidateIndexRef.current + 1;
        if (nextCandidateIdx < candidatesRef.current.length) {
          candidateIndexRef.current = nextCandidateIdx;
          const rawNext = candidatesRef.current[nextCandidateIdx];
          const seqSnapshot = loadSeqRef.current;
          void resolvePlayableAudioUrl(rawNext, sourceServer).then((url) => {
            if (seqSnapshot !== loadSeqRef.current || !isActiveSlot()) return;
            stopActiveFade();
            pauseSlotSilently(getInactiveSlot(), true);
            const st = useMusicPlayerStore.getState();
            audio.muted = st.muted;
            audio.volume = st.muted ? 0 : st.volume;
            audio.src = url;
            audio.load();
            if (st.isPlaying) {
              audio.play().catch(() => {});
            }
          });
          return;
        }

        stopActiveFade();
        isTrackSwitchingRef.current = false;
        pauseSlotSilently(getInactiveSlot(), true);
        const store = useMusicPlayerStore.getState();
        store.setLoading(false);
        store.setPlaying(false);
        store.setError('暂时无法播放此歌曲，请稍后重试');
      },
    };
  };

  const handlersA = makeSlotHandlers('A');
  const handlersB = makeSlotHandlers('B');

  return (
    <>
      <audio ref={slotARef} preload="auto" {...handlersA} className="hidden" />
      <audio ref={slotBRef} preload="auto" {...handlersB} className="hidden" />
      <audio ref={preloadRef} preload="metadata" muted className="hidden" />
    </>
  );
};
