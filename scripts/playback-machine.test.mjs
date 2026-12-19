import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INITIAL_PLAYBACK_MACHINE_STATE,
  playbackMachineReducer,
} from '../src/player/playbackMachine.ts';

test('BEGIN_LOAD increments epoch, enables loading, clears first frame and error', () => {
  const errored = playbackMachineReducer(INITIAL_PLAYBACK_MACHINE_STATE, {
    type: 'SET_ERROR',
    error: 'network error',
  });
  assert.equal(errored.phase, 'error');
  assert.equal(errored.isLoadingVideo, false);

  const next = playbackMachineReducer(errored, { type: 'BEGIN_LOAD' });
  assert.equal(next.phase, 'loading');
  assert.equal(next.epoch, errored.epoch + 1);
  assert.equal(next.isLoadingVideo, true);
  assert.equal(next.hasFirstFrame, false);
  assert.equal(next.isBuffering, false);
  assert.equal(next.videoError, null);
});

test('FIRST_FRAME_READY exits loading overlay and ignores stale epochs', () => {
  const loaded = playbackMachineReducer(INITIAL_PLAYBACK_MACHINE_STATE, { type: 'BEGIN_LOAD' });
  const stale = playbackMachineReducer(loaded, { type: 'FIRST_FRAME_READY', epoch: loaded.epoch - 1 });
  assert.equal(stale, loaded);
  assert.equal(stale.isLoadingVideo, true);
  assert.equal(stale.hasFirstFrame, false);

  const ready = playbackMachineReducer(loaded, { type: 'FIRST_FRAME_READY', epoch: loaded.epoch });
  assert.equal(ready.phase, 'playing');
  assert.equal(ready.isLoadingVideo, false);
  assert.equal(ready.hasFirstFrame, true);
});

test('mid-playback buffering never re-opens full-screen isLoadingVideo overlay', () => {
  let state = playbackMachineReducer(INITIAL_PLAYBACK_MACHINE_STATE, { type: 'FIRST_FRAME_READY' });
  assert.equal(state.isLoadingVideo, false);
  assert.equal(state.hasFirstFrame, true);

  state = playbackMachineReducer(state, { type: 'SET_BUFFERING', buffering: true });
  assert.equal(state.phase, 'buffering');
  assert.equal(state.isBuffering, true);
  assert.equal(state.isLoadingVideo, false);

  state = playbackMachineReducer(state, { type: 'SET_BUFFERING', buffering: false });
  assert.equal(state.phase, 'playing');
  assert.equal(state.isBuffering, false);
  assert.equal(state.isLoadingVideo, false);
});

test('SET_ERROR clears loading and buffering and enters error phase', () => {
  let state = playbackMachineReducer(INITIAL_PLAYBACK_MACHINE_STATE, { type: 'SET_BUFFERING', buffering: true });
  state = playbackMachineReducer(state, { type: 'SET_ERROR', error: 'decode failed' });
  assert.equal(state.phase, 'error');
  assert.equal(state.isLoadingVideo, false);
  assert.equal(state.isBuffering, false);
  assert.equal(state.videoError, 'decode failed');

  const cleared = playbackMachineReducer(state, { type: 'SET_ERROR', error: null });
  assert.equal(cleared.videoError, null);
  assert.equal(cleared.phase, 'idle');
});

test('START_RELAY transitions to relaying phase, increments epoch, and clears previous error', () => {
  let state = playbackMachineReducer(INITIAL_PLAYBACK_MACHINE_STATE, {
    type: 'SET_ERROR',
    error: 'open failed',
  });
  const prevEpoch = state.epoch;
  state = playbackMachineReducer(state, { type: 'START_RELAY', epoch: prevEpoch });
  assert.equal(state.phase, 'relaying');
  assert.equal(state.epoch, prevEpoch + 1);
  assert.equal(state.isLoadingVideo, true);
  assert.equal(state.hasFirstFrame, false);
  assert.equal(state.isBuffering, false);
  assert.equal(state.videoError, null);
});

test('SET_BUFFERING(true) and SET_LOADING(true) are ignored while in error state', () => {
  const errored = playbackMachineReducer(INITIAL_PLAYBACK_MACHINE_STATE, {
    type: 'SET_ERROR',
    error: 'fatal error',
  });
  assert.equal(
    playbackMachineReducer(errored, { type: 'SET_BUFFERING', buffering: true }),
    errored
  );
  assert.equal(
    playbackMachineReducer(errored, { type: 'SET_LOADING', loading: true }),
    errored
  );
});
