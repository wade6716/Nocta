import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYER_DICTIONARY_CAPS,
  createDebouncedStorageWriter,
  pruneRecordByTimestamp,
  pruneRecordMaxEntries,
  readStorageJson,
  readStorageRaw,
  removeStorageKey,
  writeStorageJson,
  writeStorageRaw,
} from '../src/utils/storageAdapter.ts';

function createMockEnv(search = '') {
  const store = new Map();
  let setCalls = 0;
  let removeCalls = 0;
  let throwOnSet = false;

  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      setCalls += 1;
      if (throwOnSet) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      store.set(k, String(v));
    },
    removeItem: (k) => {
      removeCalls += 1;
      store.delete(k);
    },
  };

  const listeners = new Map();
  const prevWindow = globalThis.window;
  const prevStorage = globalThis.localStorage;
  globalThis.window = {
    location: { search },
    addEventListener: (event, cb) => {
      const list = listeners.get(event) || [];
      list.push(cb);
      listeners.set(event, list);
    },
  };
  globalThis.localStorage = mockStorage;

  return {
    store,
    dispatch(event) {
      for (const cb of listeners.get(event) || []) cb();
    },
    get setCalls() {
      return setCalls;
    },
    get removeCalls() {
      return removeCalls;
    },
    setThrowOnSet(val) {
      throwOnSet = val;
    },
    restore() {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
    },
  };
}

test('?osd=1 overlay window hard-blocks all storage writes and removes', () => {
  const env = createMockEnv('?osd=1');
  try {
    env.store.set('k', '"existing"');
    assert.equal(readStorageJson('k', null), 'existing');
    assert.equal(writeStorageRaw('k', 'new'), false);
    assert.equal(writeStorageJson('k2', { a: 1 }), false);
    assert.equal(removeStorageKey('k'), false);

    const writer = createDebouncedStorageWriter('k3', 50);
    writer.schedule({ x: 1 });
    assert.equal(writer.flush(), false);
    writer.cancel();

    assert.equal(env.setCalls, 0);
    assert.equal(env.removeCalls, 0);
    assert.equal(env.store.get('k'), '"existing"');
  } finally {
    env.restore();
  }
});

test('normal window reads/writes/removes cleanly and tolerates corrupt JSON and quota errors', () => {
  const env = createMockEnv('');
  try {
    assert.equal(writeStorageRaw('raw', 'hello'), true);
    assert.equal(readStorageRaw('raw'), 'hello');

    assert.equal(writeStorageJson('obj', { count: 42 }), true);
    assert.deepEqual(readStorageJson('obj', { count: 0 }), { count: 42 });

    env.store.set('corrupt', '{bad-json');
    assert.deepEqual(readStorageJson('corrupt', { ok: true }), { ok: true });

    const writer = createDebouncedStorageWriter('debounced', 1000);
    writer.schedule({ v: 1 });
    writer.schedule({ v: 2 });
    assert.equal(writer.flush(), true);
    assert.deepEqual(readStorageJson('debounced', null), { v: 2 });

    env.setThrowOnSet(true);
    assert.equal(writeStorageRaw('overflow', 'data'), false);
    assert.equal(writeStorageJson('overflow2', { big: true }), false);

    env.setThrowOnSet(false);
    assert.equal(removeStorageKey('raw'), true);
    assert.equal(readStorageRaw('raw'), null);
  } finally {
    env.restore();
  }
});

test('pruneRecordByTimestamp keeps newest entries without mutating input', () => {
  const input = {
    a: { boundAt: 10 },
    b: { boundAt: 50 },
    c: { boundAt: 30 },
    d: { boundAt: 50 },
    e: { boundAt: 20 },
  };
  const snapshot = structuredClone(input);
  const pruned = pruneRecordByTimestamp(input, 3, (v) => v.boundAt);

  assert.deepEqual(input, snapshot);
  assert.deepEqual(Object.keys(pruned).sort(), ['b', 'c', 'd']);
  assert.equal(pruneRecordByTimestamp(input, 10, (v) => v.boundAt), input);
  assert.deepEqual(pruneRecordByTimestamp(input, 0, (v) => v.boundAt), {});
});

test('pruneRecordMaxEntries keeps tail entries in insertion order without mutating input', () => {
  const input = { k1: 1, k2: 2, k3: 3, k4: 4 };
  const snapshot = structuredClone(input);
  const pruned = pruneRecordMaxEntries(input, 2);

  assert.deepEqual(input, snapshot);
  assert.deepEqual(pruned, { k3: 3, k4: 4 });
  assert.equal(pruneRecordMaxEntries(input, 4), input);
  assert.deepEqual(pruneRecordMaxEntries(input, 0), {});

  assert.equal(PLAYER_DICTIONARY_CAPS.danmakuBindings, 2000);
  assert.equal(PLAYER_DICTIONARY_CAPS.seriesDanmakuBindings, 1000);
  assert.equal(PLAYER_DICTIONARY_CAPS.skipSegments, 2000);
  assert.equal(PLAYER_DICTIONARY_CAPS.videoLayouts, 2000);
  assert.equal(PLAYER_DICTIONARY_CAPS.itemOffsets, 2000);
  assert.equal(PLAYER_DICTIONARY_CAPS.seriesOffsets, 1000);
});

test('createDebouncedStorageWriter flushes pending writes on beforeunload and stays blocked in ?osd=1', () => {
  const normalEnv = createMockEnv('');
  try {
    const writer = createDebouncedStorageWriter('music_queue', 1200);
    writer.schedule({ tracks: ['a', 'b'] });
    assert.equal(normalEnv.store.has('music_queue'), false);
    normalEnv.dispatch('beforeunload');
    assert.equal(normalEnv.store.get('music_queue'), JSON.stringify({ tracks: ['a', 'b'] }));
  } finally {
    normalEnv.restore();
  }

  const osdEnv = createMockEnv('?osd=1');
  try {
    const writer = createDebouncedStorageWriter('music_queue', 1200);
    writer.schedule({ tracks: ['x'] });
    osdEnv.dispatch('beforeunload');
    assert.equal(osdEnv.setCalls, 0);
  } finally {
    osdEnv.restore();
  }
});
