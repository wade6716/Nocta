import { create } from 'zustand';

interface MusicTimeState {
  currentTime: number;
  buffered: number;
  setCurrentTime: (seconds: number) => void;
  setBuffered: (seconds: number) => void;
  resetTime: (initialTime?: number) => void;
}

/**
 * 独立高频音乐播放时间 Store：
 * 与 useMusicPlayerStore 解耦，防止 <audio> 每秒 4~5 次 timeupdate 唤醒底栏与全屏沉浸页整树重渲染。
 */
export const useMusicTimeStore = create<MusicTimeState>((set) => ({
  currentTime: 0,
  buffered: 0,
  setCurrentTime: (currentTime) =>
    set((prev) => (Math.abs(prev.currentTime - currentTime) < 0.05 ? prev : { currentTime })),
  setBuffered: (buffered) =>
    set((prev) => (Math.abs(prev.buffered - buffered) < 0.25 ? prev : { buffered })),
  resetTime: (initialTime = 0) => set({ currentTime: Math.max(0, initialTime), buffered: 0 }),
}));
