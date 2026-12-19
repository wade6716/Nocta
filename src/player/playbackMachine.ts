export type PlaybackPhase =
  | 'idle'
  | 'resolving'
  | 'loading'
  | 'playing'
  | 'paused'
  | 'buffering'
  | 'relaying'
  | 'error';

export interface PlaybackMachineState {
  phase: PlaybackPhase;
  epoch: number;
  isLoadingVideo: boolean;
  hasFirstFrame: boolean;
  isBuffering: boolean;
  videoError: string | null;
}

export type PlaybackMachineAction =
  | { type: 'BEGIN_LOAD'; incrementEpoch?: boolean }
  | { type: 'START_RELAY'; epoch?: number }
  | { type: 'SET_LOADING'; loading: boolean; epoch?: number }
  | { type: 'FIRST_FRAME_READY'; epoch?: number }
  | { type: 'RESET_FIRST_FRAME'; epoch?: number }
  | { type: 'SET_BUFFERING'; buffering: boolean; epoch?: number }
  | { type: 'SET_PAUSED'; paused: boolean; epoch?: number }
  | { type: 'SET_ERROR'; error: string | null; epoch?: number }
  | { type: 'RESET' };

export const INITIAL_PLAYBACK_MACHINE_STATE: PlaybackMachineState = {
  phase: 'loading',
  epoch: 0,
  isLoadingVideo: true,
  hasFirstFrame: false,
  isBuffering: false,
  videoError: null,
};

function isStaleEpoch(state: PlaybackMachineState, epoch?: number): boolean {
  return epoch !== undefined && epoch !== state.epoch;
}

/**
 * 纯函数播放会话有限状态机：
 * - 切集/重载可通过 epoch 隔离过期异步事件；
 * - 仅 FIRST_FRAME_READY（voConfigured || playbackRestart）允许退出加载遮罩；
 * - 已出首帧后的播放中缓冲（SET_BUFFERING）严禁重拉全屏 isLoadingVideo 遮罩。
 */
export function playbackMachineReducer(
  state: PlaybackMachineState,
  action: PlaybackMachineAction
): PlaybackMachineState {
  switch (action.type) {
    case 'BEGIN_LOAD': {
      const nextEpoch = action.incrementEpoch === false ? state.epoch : state.epoch + 1;
      return {
        phase: 'loading',
        epoch: nextEpoch,
        isLoadingVideo: true,
        hasFirstFrame: false,
        isBuffering: false,
        videoError: null,
      };
    }

    case 'START_RELAY': {
      if (isStaleEpoch(state, action.epoch)) return state;
      return {
        ...state,
        phase: 'relaying',
        epoch: state.epoch + 1,
        isLoadingVideo: true,
        hasFirstFrame: false,
        isBuffering: false,
        videoError: null,
      };
    }

    case 'SET_LOADING': {
      if (isStaleEpoch(state, action.epoch)) return state;
      if (action.loading && state.videoError !== null) return state;
      if (state.isLoadingVideo === action.loading) return state;
      const nextPhase: PlaybackPhase = action.loading
        ? state.phase === 'relaying'
          ? 'relaying'
          : 'loading'
        : state.videoError
        ? 'error'
        : state.isBuffering
        ? 'buffering'
        : state.hasFirstFrame
        ? state.phase === 'paused'
          ? 'paused'
          : 'playing'
        : state.phase;
      return {
        ...state,
        phase: nextPhase,
        isLoadingVideo: action.loading,
      };
    }

    case 'FIRST_FRAME_READY': {
      if (isStaleEpoch(state, action.epoch)) return state;
      const nextPhase: PlaybackPhase = state.videoError
        ? 'error'
        : state.isBuffering
        ? 'buffering'
        : state.phase === 'paused'
        ? 'paused'
        : 'playing';
      if (state.hasFirstFrame && !state.isLoadingVideo && state.phase === nextPhase) {
        return state;
      }
      return {
        ...state,
        phase: nextPhase,
        hasFirstFrame: true,
        isLoadingVideo: false,
      };
    }

    case 'RESET_FIRST_FRAME': {
      if (isStaleEpoch(state, action.epoch)) return state;
      if (!state.hasFirstFrame) return state;
      return {
        ...state,
        hasFirstFrame: false,
      };
    }

    case 'SET_BUFFERING': {
      if (isStaleEpoch(state, action.epoch)) return state;
      if (action.buffering && state.videoError !== null) return state;
      if (state.isBuffering === action.buffering) return state;
      // 播放中缓冲严禁拉起全屏 isLoadingVideo 遮罩
      const nextPhase: PlaybackPhase = state.videoError
        ? 'error'
        : action.buffering
        ? 'buffering'
        : state.hasFirstFrame
        ? state.phase === 'paused'
          ? 'paused'
          : 'playing'
        : state.isLoadingVideo
        ? state.phase === 'relaying'
          ? 'relaying'
          : 'loading'
        : state.phase;
      return {
        ...state,
        phase: nextPhase,
        isBuffering: action.buffering,
      };
    }

    case 'SET_PAUSED': {
      if (isStaleEpoch(state, action.epoch)) return state;
      if (!state.hasFirstFrame || state.isBuffering || state.videoError) return state;
      const nextPhase: PlaybackPhase = action.paused ? 'paused' : 'playing';
      if (state.phase === nextPhase) return state;
      return {
        ...state,
        phase: nextPhase,
      };
    }

    case 'SET_ERROR': {
      if (isStaleEpoch(state, action.epoch)) return state;
      if (action.error === null) {
        if (state.videoError === null) return state;
        return {
          ...state,
          videoError: null,
          phase: state.isLoadingVideo
            ? 'loading'
            : state.isBuffering
            ? 'buffering'
            : state.hasFirstFrame
            ? 'playing'
            : 'idle',
        };
      }
      return {
        ...state,
        phase: 'error',
        isLoadingVideo: false,
        isBuffering: false,
        videoError: action.error,
      };
    }

    case 'RESET':
      return INITIAL_PLAYBACK_MACHINE_STATE;

    default:
      return state;
  }
}
