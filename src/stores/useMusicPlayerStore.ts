import {
  createDebouncedStorageWriter,
  readStorageRaw,
  writeStorageRaw,
} from '../utils/storageAdapter';
import { create } from 'zustand';
import { EmbyItem } from '../api/embyClient';
import { useMusicTimeStore } from './useMusicTimeStore';

export type ActiveSpace = 'video' | 'music';
export type MusicPlayMode = 'sequence' | 'loop' | 'single' | 'shuffle';
export type NowPlayingVisualMode = 'cover' | 'vinyl';

export interface MusicServerContext {
  id: string;
  name: string;
  url: string;
  userId: string;
  accessToken: string;
}

interface PersistedMusicPrefs {
  activeSpace: ActiveSpace;
  volume: number;
  muted: boolean;
  playMode: MusicPlayMode;
  nowPlayingVisualMode: NowPlayingVisualMode;
  crossfadeEnabled: boolean;
}

interface PersistedQueueSnapshot {
  serverId: string;
  currentIndex: number;
  savedTime: number;
  queue: EmbyItem[];
}

const PREFS_STORAGE_KEY = 'nocta_music_prefs_v1';
const QUEUE_STORAGE_KEY = 'nocta_music_queue_v1';
const MAX_PERSISTED_QUEUE_ITEMS = 150;

const queueWriter = createDebouncedStorageWriter<PersistedQueueSnapshot | null>(
  QUEUE_STORAGE_KEY,
  1200,
  (snap) => JSON.stringify(snap)
);

function compactTrackForPersistence(track: EmbyItem): EmbyItem {
  return {
    Id: track.Id,
    Name: track.Name,
    Type: track.Type,
    MediaType: track.MediaType,
    RunTimeTicks: track.RunTimeTicks,
    IndexNumber: track.IndexNumber,
    Album: track.Album,
    AlbumId: track.AlbumId,
    AlbumArtist: track.AlbumArtist,
    AlbumArtists: track.AlbumArtists,
    Artists: track.Artists,
    ArtistItems: track.ArtistItems,
    AlbumPrimaryImageTag: track.AlbumPrimaryImageTag,
    ImageTags: track.ImageTags,
    BackdropImageTags: track.BackdropImageTags?.slice(0, 1),
    Container: track.Container,
    Bitrate: track.Bitrate,
    UserData: track.UserData ? { IsFavorite: Boolean(track.UserData.IsFavorite) } : undefined,
    MediaSources: track.MediaSources?.slice(0, 1).map((ms) => ({
      Id: ms.Id,
      Name: ms.Name,
      Path: ms.Path,
      Container: ms.Container,
      Size: ms.Size,
      Bitrate: ms.Bitrate,
      MediaStreams: ms.MediaStreams?.filter((s) => s.Type === 'Audio').slice(0, 1),
    })),
  };
}

function loadPrefs(): PersistedMusicPrefs {
  try {
    const raw = readStorageRaw(PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        activeSpace: parsed.activeSpace === 'music' ? 'music' : 'video',
        volume:
          typeof parsed.volume === 'number' && parsed.volume >= 0 && parsed.volume <= 1
            ? parsed.volume
            : 0.8,
        muted: Boolean(parsed.muted),
        playMode: ['sequence', 'loop', 'single', 'shuffle'].includes(parsed.playMode)
          ? parsed.playMode
          : 'loop',
        nowPlayingVisualMode: parsed.nowPlayingVisualMode === 'vinyl' ? 'vinyl' : 'cover',
        crossfadeEnabled: parsed.crossfadeEnabled !== false,
      };
    }
  } catch {
    // ignore storage errors
  }
  return {
    activeSpace: 'video',
    volume: 0.8,
    muted: false,
    playMode: 'loop',
    nowPlayingVisualMode: 'cover',
    crossfadeEnabled: true,
  };
}

function savePrefs(prefs: PersistedMusicPrefs) {
  try {
    writeStorageRaw(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

function readPersistedQueueSnapshot(): PersistedQueueSnapshot | null {
  try {
    const raw = readStorageRaw(QUEUE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed.serverId !== 'string' ||
      !Array.isArray(parsed.queue) ||
      parsed.queue.length === 0
    ) {
      return null;
    }
    const validQueue = parsed.queue.filter((t: any) => t && typeof t.Id === 'string');
    if (validQueue.length === 0) return null;
    const idx =
      typeof parsed.currentIndex === 'number'
        ? Math.max(0, Math.min(Math.floor(parsed.currentIndex), validQueue.length - 1))
        : 0;
    const savedTime =
      typeof parsed.savedTime === 'number' && Number.isFinite(parsed.savedTime) && parsed.savedTime >= 0
        ? parsed.savedTime
        : 0;
    return {
      serverId: parsed.serverId,
      currentIndex: idx,
      savedTime,
      queue: validQueue,
    };
  } catch {
    return null;
  }
}

interface MusicPlayerState {
  activeSpace: ActiveSpace;
  queue: EmbyItem[];
  currentIndex: number;
  currentTrack: EmbyItem | null;
  sourceServer: MusicServerContext | null;
  isPlaying: boolean;
  isLoading: boolean;
  duration: number;
  volume: number;
  muted: boolean;
  playMode: MusicPlayMode;
  crossfadeEnabled: boolean;
  error: string | null;
  isNowPlayingOpen: boolean;
  isQueueOpen: boolean;
  nowPlayingVisualMode: NowPlayingVisualMode;
  seekRequest: { time: number; seq: number } | null;
  trackPlayNonce: number;
  pendingResumeTime: number | null;
  hydratedFromStorage: boolean;

  setActiveSpace: (space: ActiveSpace) => void;
  syncSourceServer: (server: MusicServerContext) => void;
  hydratePersistedQueue: (servers: MusicServerContext[]) => void;
  persistQueueSnapshot: (savedTime?: number) => void;
  consumePendingResumeTime: () => number | null;
  playTracks: (tracks: EmbyItem[], startIndex: number, server: MusicServerContext) => void;
  appendToQueue: (tracks: EmbyItem[], server: MusicServerContext) => void;
  insertPlayNext: (track: EmbyItem, server: MusicServerContext) => void;
  removeFromQueue: (index: number) => void;
  clearQueue: () => void;
  togglePlay: () => void;
  play: () => void;
  pause: () => void;
  playNext: (autoEnded?: boolean) => void;
  playPrev: () => void;
  requestSeek: (seconds: number) => void;
  setCurrentTime: (seconds: number) => void;
  setDuration: (seconds: number) => void;
  setBuffered: (seconds: number) => void;
  setPlaying: (playing: boolean) => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  cyclePlayMode: () => void;
  toggleCrossfade: () => void;
  setNowPlayingOpen: (open: boolean) => void;
  setQueueOpen: (open: boolean) => void;
  setNowPlayingVisualMode: (mode: NowPlayingVisualMode) => void;
  updateTrackFavorite: (itemId: string, isFavorite: boolean) => void;
}

const initialPrefs = loadPrefs();
let seekSeqCounter = 0;

function persistFromState(s: MusicPlayerState) {
  savePrefs({
    activeSpace: s.activeSpace,
    volume: s.volume,
    muted: s.muted,
    playMode: s.playMode,
    nowPlayingVisualMode: s.nowPlayingVisualMode,
    crossfadeEnabled: s.crossfadeEnabled,
  });
}

function scheduleQueueSnapshot(
  queue: EmbyItem[],
  currentIndex: number,
  sourceServer: MusicServerContext | null,
  savedTime?: number
) {
  if (!sourceServer || queue.length === 0 || currentIndex < 0) {
    queueWriter.schedule(null);
    return;
  }
  // 截取以当前曲目为窗口的最多 150 首，防止超长歌单撑爆 localStorage
  let sliceStart = 0;
  if (queue.length > MAX_PERSISTED_QUEUE_ITEMS) {
    sliceStart = Math.max(
      0,
      Math.min(
        currentIndex - Math.floor(MAX_PERSISTED_QUEUE_ITEMS / 3),
        queue.length - MAX_PERSISTED_QUEUE_ITEMS
      )
    );
  }
  const sliced = queue
    .slice(sliceStart, sliceStart + MAX_PERSISTED_QUEUE_ITEMS)
    .map(compactTrackForPersistence);
  const adjustedIdx = Math.max(0, Math.min(currentIndex - sliceStart, sliced.length - 1));
  queueWriter.schedule({
    serverId: sourceServer.id,
    currentIndex: adjustedIdx,
    savedTime:
      savedTime !== undefined
        ? Math.max(0, Math.floor(savedTime))
        : Math.max(0, Math.floor(useMusicTimeStore.getState().currentTime)),
    queue: sliced,
  });
}

export const useMusicPlayerStore = create<MusicPlayerState>((set, get) => ({
  activeSpace: initialPrefs.activeSpace,
  queue: [],
  currentIndex: -1,
  currentTrack: null,
  sourceServer: null,
  isPlaying: false,
  isLoading: false,
  duration: 0,
  volume: initialPrefs.volume,
  muted: initialPrefs.muted,
  playMode: initialPrefs.playMode,
  crossfadeEnabled: initialPrefs.crossfadeEnabled,
  error: null,
  isNowPlayingOpen: false,
  isQueueOpen: false,
  nowPlayingVisualMode: initialPrefs.nowPlayingVisualMode,
  seekRequest: null,
  trackPlayNonce: 0,
  pendingResumeTime: null,
  hydratedFromStorage: false,

  setActiveSpace: (activeSpace) =>
    set((s) => {
      const next = { ...s, activeSpace };
      persistFromState(next);
      return { activeSpace };
    }),

  syncSourceServer: (server) =>
    set((s) => {
      if (!s.sourceServer || s.sourceServer.id !== server.id) return s;
      if (
        s.sourceServer.url === server.url &&
        s.sourceServer.accessToken === server.accessToken &&
        s.sourceServer.userId === server.userId &&
        s.sourceServer.name === server.name
      ) {
        return s;
      }
      return { sourceServer: server };
    }),

  hydratePersistedQueue: (servers) => {
    const state = get();
    if (state.hydratedFromStorage || state.queue.length > 0 || servers.length === 0) return;
    const snap = readPersistedQueueSnapshot();
    if (!snap) {
      set({ hydratedFromStorage: true });
      return;
    }
    const matchedServer = servers.find((s) => s.id === snap.serverId);
    if (!matchedServer) {
      set({ hydratedFromStorage: true });
      return;
    }
    const track = snap.queue[snap.currentIndex];
    const dur = track?.RunTimeTicks ? track.RunTimeTicks / 10_000_000 : 0;
    const clampedSaved = dur > 0 ? Math.min(snap.savedTime, Math.max(0, dur - 2)) : snap.savedTime;
    useMusicTimeStore.getState().resetTime(clampedSaved);
    set({
      queue: snap.queue,
      currentIndex: snap.currentIndex,
      currentTrack: track,
      sourceServer: matchedServer,
      isPlaying: false,
      isLoading: false,
      duration: dur,
      pendingResumeTime: clampedSaved > 1 ? clampedSaved : null,
      hydratedFromStorage: true,
    });
  },

  persistQueueSnapshot: (savedTime) => {
    const s = get();
    scheduleQueueSnapshot(s.queue, s.currentIndex, s.sourceServer, savedTime);
  },

  consumePendingResumeTime: () => {
    const t = get().pendingResumeTime;
    if (t !== null) {
      set({ pendingResumeTime: null });
    }
    return t;
  },

  playTracks: (tracks, startIndex, server) => {
    const validTracks = tracks.filter((t) => t && t.Id);
    if (validTracks.length === 0) return;
    const clampedIdx = Math.max(0, Math.min(startIndex, validTracks.length - 1));
    useMusicTimeStore.getState().resetTime(0);
    set((s) => ({
      queue: validTracks,
      currentIndex: clampedIdx,
      currentTrack: validTracks[clampedIdx],
      sourceServer: server,
      isPlaying: true,
      isLoading: true,
      duration: validTracks[clampedIdx].RunTimeTicks
        ? validTracks[clampedIdx].RunTimeTicks / 10_000_000
        : 0,
      error: null,
      trackPlayNonce: s.trackPlayNonce + 1,
      pendingResumeTime: null,
      hydratedFromStorage: true,
    }));
    scheduleQueueSnapshot(validTracks, clampedIdx, server, 0);
  },

  appendToQueue: (tracks, server) => {
    const valid = tracks.filter((t) => t && t.Id);
    if (valid.length === 0) return;
    const state = get();
    if (state.queue.length === 0) {
      state.playTracks(valid, 0, server);
      return;
    }
    const existingIds = new Set(state.queue.map((t) => t.Id));
    const additions = valid.filter((t) => !existingIds.has(t.Id));
    if (additions.length === 0) return;
    const nextQueue = [...state.queue, ...additions];
    set({ queue: nextQueue });
    scheduleQueueSnapshot(nextQueue, state.currentIndex, state.sourceServer || server);
  },

  insertPlayNext: (track, server) => {
    if (!track || !track.Id) return;
    const state = get();
    if (state.queue.length === 0 || state.currentIndex < 0) {
      state.playTracks([track], 0, server);
      return;
    }
    if (state.currentTrack?.Id === track.Id) return;
    const filtered = state.queue.filter((t) => t.Id !== track.Id);
    const currIdx = filtered.findIndex((t) => t.Id === state.currentTrack?.Id);
    const insertAt = currIdx >= 0 ? currIdx + 1 : 0;
    filtered.splice(insertAt, 0, track);
    const nextIndex = currIdx >= 0 ? currIdx : 0;
    set({
      queue: filtered,
      currentIndex: nextIndex,
    });
    scheduleQueueSnapshot(filtered, nextIndex, state.sourceServer || server);
  },

  removeFromQueue: (index) => {
    const state = get();
    if (index < 0 || index >= state.queue.length) return;
    const nextQueue = [...state.queue];
    nextQueue.splice(index, 1);

    if (nextQueue.length === 0) {
      useMusicTimeStore.getState().resetTime(0);
      set({
        queue: [],
        currentIndex: -1,
        currentTrack: null,
        isPlaying: false,
        isLoading: false,
        duration: 0,
        isNowPlayingOpen: false,
        pendingResumeTime: null,
      });
      scheduleQueueSnapshot([], -1, null, 0);
      return;
    }

    if (index === state.currentIndex) {
      const nextIdx = Math.min(index, nextQueue.length - 1);
      const nextTrack = nextQueue[nextIdx];
      useMusicTimeStore.getState().resetTime(0);
      set((s) => ({
        queue: nextQueue,
        currentIndex: nextIdx,
        currentTrack: nextTrack,
        isLoading: s.isPlaying,
        duration: nextTrack.RunTimeTicks ? nextTrack.RunTimeTicks / 10_000_000 : 0,
        error: null,
        trackPlayNonce: s.trackPlayNonce + 1,
        pendingResumeTime: null,
      }));
      scheduleQueueSnapshot(nextQueue, nextIdx, state.sourceServer, 0);
    } else if (index < state.currentIndex) {
      const nextIdx = state.currentIndex - 1;
      set({
        queue: nextQueue,
        currentIndex: nextIdx,
      });
      scheduleQueueSnapshot(nextQueue, nextIdx, state.sourceServer);
    } else {
      set({ queue: nextQueue });
      scheduleQueueSnapshot(nextQueue, state.currentIndex, state.sourceServer);
    }
  },

  clearQueue: () => {
    useMusicTimeStore.getState().resetTime(0);
    set({
      queue: [],
      currentIndex: -1,
      currentTrack: null,
      isPlaying: false,
      isLoading: false,
      duration: 0,
      error: null,
      isNowPlayingOpen: false,
      isQueueOpen: false,
      pendingResumeTime: null,
    });
    scheduleQueueSnapshot([], -1, null, 0);
  },

  togglePlay: () => {
    const state = get();
    if (!state.currentTrack) return;
    set({ isPlaying: !state.isPlaying });
  },

  play: () => {
    if (!get().currentTrack) return;
    set({ isPlaying: true });
  },

  pause: () => set({ isPlaying: false }),

  playNext: (autoEnded = false) => {
    const state = get();
    const { queue, currentIndex, playMode } = state;
    if (queue.length === 0) return;

    if (autoEnded && playMode === 'single') {
      seekSeqCounter += 1;
      useMusicTimeStore.getState().setCurrentTime(0);
      set({
        seekRequest: { time: 0, seq: seekSeqCounter },
        isPlaying: true,
      });
      return;
    }

    let nextIndex = currentIndex + 1;
    if (playMode === 'shuffle' && queue.length > 1) {
      do {
        nextIndex = Math.floor(Math.random() * queue.length);
      } while (nextIndex === currentIndex);
    } else if (nextIndex >= queue.length) {
      if (autoEnded && playMode === 'sequence') {
        useMusicTimeStore.getState().setCurrentTime(0);
        set({ isPlaying: false });
        return;
      }
      nextIndex = 0;
    }

    const nextTrack = queue[nextIndex];
    useMusicTimeStore.getState().resetTime(0);
    set((s) => ({
      currentIndex: nextIndex,
      currentTrack: nextTrack,
      isPlaying: true,
      isLoading: true,
      duration: nextTrack.RunTimeTicks ? nextTrack.RunTimeTicks / 10_000_000 : 0,
      error: null,
      trackPlayNonce: s.trackPlayNonce + 1,
      pendingResumeTime: null,
    }));
    scheduleQueueSnapshot(queue, nextIndex, state.sourceServer, 0);
  },

  playPrev: () => {
    const state = get();
    const { queue, currentIndex, playMode } = state;
    const currentTime = useMusicTimeStore.getState().currentTime;
    if (queue.length === 0) return;

    if (currentTime > 4) {
      seekSeqCounter += 1;
      useMusicTimeStore.getState().setCurrentTime(0);
      set({
        seekRequest: { time: 0, seq: seekSeqCounter },
        isPlaying: true,
      });
      return;
    }

    let prevIndex = currentIndex - 1;
    if (playMode === 'shuffle' && queue.length > 1) {
      do {
        prevIndex = Math.floor(Math.random() * queue.length);
      } while (prevIndex === currentIndex);
    } else if (prevIndex < 0) {
      prevIndex = queue.length - 1;
    }

    const prevTrack = queue[prevIndex];
    useMusicTimeStore.getState().resetTime(0);
    set((s) => ({
      currentIndex: prevIndex,
      currentTrack: prevTrack,
      isPlaying: true,
      isLoading: true,
      duration: prevTrack.RunTimeTicks ? prevTrack.RunTimeTicks / 10_000_000 : 0,
      error: null,
      trackPlayNonce: s.trackPlayNonce + 1,
      pendingResumeTime: null,
    }));
    scheduleQueueSnapshot(queue, prevIndex, state.sourceServer, 0);
  },

  requestSeek: (seconds) => {
    seekSeqCounter += 1;
    const clamped = Math.max(0, seconds);
    useMusicTimeStore.getState().setCurrentTime(clamped);
    set({
      seekRequest: { time: clamped, seq: seekSeqCounter },
      pendingResumeTime: null,
    });
  },

  setCurrentTime: (currentTime) => {
    useMusicTimeStore.getState().setCurrentTime(currentTime);
  },
  setDuration: (duration) => set({ duration }),
  setBuffered: (buffered) => {
    useMusicTimeStore.getState().setBuffered(buffered);
  },
  setPlaying: (isPlaying) => set({ isPlaying }),
  setLoading: (isLoading) => set({ isLoading }),
  setError: (error) => set({ error }),

  setVolume: (volume) =>
    set((s) => {
      const clamped = Math.max(0, Math.min(1, volume));
      const next = { ...s, volume: clamped, muted: clamped === 0 ? s.muted : false };
      persistFromState(next);
      return { volume: clamped, muted: next.muted };
    }),

  toggleMute: () =>
    set((s) => {
      const next = { ...s, muted: !s.muted };
      persistFromState(next);
      return { muted: next.muted };
    }),

  cyclePlayMode: () =>
    set((s) => {
      const order: MusicPlayMode[] = ['loop', 'shuffle', 'single', 'sequence'];
      const nextMode = order[(order.indexOf(s.playMode) + 1) % order.length];
      const next = { ...s, playMode: nextMode };
      persistFromState(next);
      return { playMode: nextMode };
    }),

  toggleCrossfade: () =>
    set((s) => {
      const next = { ...s, crossfadeEnabled: !s.crossfadeEnabled };
      persistFromState(next);
      return { crossfadeEnabled: next.crossfadeEnabled };
    }),

  setNowPlayingOpen: (isNowPlayingOpen) => set({ isNowPlayingOpen }),
  setQueueOpen: (isQueueOpen) => set({ isQueueOpen }),

  setNowPlayingVisualMode: (nowPlayingVisualMode) =>
    set((s) => {
      const next = { ...s, nowPlayingVisualMode };
      persistFromState(next);
      return { nowPlayingVisualMode };
    }),

  updateTrackFavorite: (itemId, isFavorite) =>
    set((s) => {
      const patchItem = (it: EmbyItem): EmbyItem =>
        it.Id === itemId
          ? {
              ...it,
              UserData: {
                ...(it.UserData || {}),
                IsFavorite: isFavorite,
              },
            }
          : it;

      return {
        queue: s.queue.map(patchItem),
        currentTrack: s.currentTrack ? patchItem(s.currentTrack) : null,
      };
    }),
}));
