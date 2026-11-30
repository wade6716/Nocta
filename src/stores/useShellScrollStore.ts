import { create } from 'zustand';

interface ShellScrollState {
  heroScrollProgress: number;
  setHeroScrollProgress: (progress: number) => void;
}

function quantizeProgress(value: number): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(value) ? value : 1));
  if (clamped <= 0.005) return 0;
  if (clamped >= 0.995) return 1;
  return Math.round(clamped * 50) / 50;
}

export const useShellScrollStore = create<ShellScrollState>((set, get) => ({
  heroScrollProgress: 1,
  setHeroScrollProgress: (progress) => {
    const next = quantizeProgress(progress);
    if (get().heroScrollProgress === next) return;
    set({ heroScrollProgress: next });
  },
}));

let pendingRafId: number | null = null;
let pendingProgress = 1;

export function scheduleHeroScrollProgress(scrollTop: number, isHeroRoute: boolean): void {
  pendingProgress = isHeroRoute ? Math.min(1, Math.max(0, scrollTop / 200)) : 1;
  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
    useShellScrollStore.getState().setHeroScrollProgress(pendingProgress);
    return;
  }
  if (pendingRafId !== null) return;
  pendingRafId = window.requestAnimationFrame(() => {
    pendingRafId = null;
    useShellScrollStore.getState().setHeroScrollProgress(pendingProgress);
  });
}

export function setHeroScrollProgressImmediate(scrollTop: number, isHeroRoute: boolean): void {
  if (pendingRafId !== null && typeof window !== 'undefined') {
    window.cancelAnimationFrame(pendingRafId);
    pendingRafId = null;
  }
  const progress = isHeroRoute ? Math.min(1, Math.max(0, scrollTop / 200)) : 1;
  useShellScrollStore.getState().setHeroScrollProgress(progress);
}
