import { create } from 'zustand';

export interface PlaybackTimeState {
  currentTime: number;
  duration: number;
  setPlaybackTime: (currentTime: number, duration?: number) => void;
  resetPlaybackTime: () => void;
}

/**
 * 高频瞬态播放进度 Store（约 250ms 刷新一次），
 * 与低频配置/会话 Store（usePlayerStore）隔离，避免播放期间唤醒 PlayerPage 整树重渲染。
 */
export const usePlaybackTimeStore = create<PlaybackTimeState>((set) => ({
  currentTime: 0,
  duration: 0,
  setPlaybackTime: (currentTime, duration) =>
    set((state) => {
      const nextDuration = duration !== undefined ? duration : state.duration;
      if (state.currentTime === currentTime && state.duration === nextDuration) {
        return state;
      }
      return { currentTime, duration: nextDuration };
    }),
  resetPlaybackTime: () =>
    set((state) =>
      state.currentTime === 0 && state.duration === 0
        ? state
        : { currentTime: 0, duration: 0 }
    ),
}));
