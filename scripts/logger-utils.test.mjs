import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOG_LEVEL_OPTIONS,
  MAX_FRONTEND_LOG_MESSAGE_CHARS,
  extractTargetAndMessage,
  formatLogArgs,
  formatLogSize,
  normalizeLogLevel,
  redactSensitiveLogText,
  shouldEmitLog,
} from '../src/utils/loggerUtils.ts';
import { loggingCommands } from '../src/bridge/tauriCommands.ts';
import {
  appLogger,
  configureLoggerRuntime,
  flushFrontendLogs,
  writeAppLog,
} from '../src/services/loggerService.ts';

test('normalizeLogLevel and shouldEmitLog enforce strict severity ordering', () => {
  assert.equal(normalizeLogLevel('ERROR'), 'error');
  assert.equal(normalizeLogLevel('err'), 'error');
  assert.equal(normalizeLogLevel('WARNING'), 'warn');
  assert.equal(normalizeLogLevel('info'), 'info');
  assert.equal(normalizeLogLevel('debug'), 'debug');
  assert.equal(normalizeLogLevel('trace'), 'trace');
  assert.equal(normalizeLogLevel('unknown'), 'info');
  assert.equal(normalizeLogLevel(null), 'info');

  assert.equal(LOG_LEVEL_OPTIONS.length, 5);

  assert.equal(shouldEmitLog('error', 'error'), true);
  assert.equal(shouldEmitLog('warn', 'error'), false);
  assert.equal(shouldEmitLog('warn', 'info'), true);
  assert.equal(shouldEmitLog('info', 'info'), true);
  assert.equal(shouldEmitLog('debug', 'info'), false);
  assert.equal(shouldEmitLog('debug', 'debug'), true);
  assert.equal(shouldEmitLog('trace', 'debug'), false);
  assert.equal(shouldEmitLog('trace', 'trace'), true);
});

test('redactSensitiveLogText strips URL credentials, query secrets, headers, cookies, and JSON-escaped tokens', () => {
  const raw = [
    'GET https://alice:s3cr3t@media.example.com:8096/emby/Videos/1/stream.mkv?static=true&api_key=abc123&X-Emby-Token=tok999',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'X-Emby-Authorization: MediaBrowser Client="Nocta", Version="0.3.33", Token="emby_tok_888"',
    JSON.stringify({
      'X-Emby-Authorization': 'MediaBrowser Client="Nocta", Token="json_emby_secret"',
      Authorization: 'Bearer json_jwt_secret',
      password: 'mySecretPass!',
      accessToken: 'acc_777',
      secretAccessKey: 'aws_999',
      user: 'ok',
    }),
    'X-Api-Key: ext_api_999 X-Auth-Token: ext_auth_888',
    'Cookie: sid=first_cookie; session=second_cookie_secret',
    'Set-Cookie: auth=set_cookie_secret; HttpOnly',
  ].join('\n');

  const redacted = redactSensitiveLogText(raw);

  for (const secret of [
    'alice:s3cr3t',
    'abc123',
    'tok999',
    'eyJhbGciOiJIUzI1NiJ9',
    'emby_tok_888',
    'json_emby_secret',
    'json_jwt_secret',
    'mySecretPass!',
    'acc_777',
    'aws_999',
    'ext_api_999',
    'ext_auth_888',
    'first_cookie',
    'second_cookie_secret',
    'set_cookie_secret',
  ]) {
    assert.equal(redacted.includes(secret), false, `leaked secret "${secret}" in: ${redacted}`);
  }

  assert.equal(redacted.includes('https://media.example.com:8096/emby/Videos/1/stream.mkv'), true);
  assert.equal(redacted.includes('static=true'), true);
  assert.equal(redacted.includes('api_key=***'), true);
  assert.equal(redacted.includes('Client="Nocta"'), true);
  assert.equal(redacted.includes('Token="***"'), true);
  assert.equal(redacted.includes('Token=\\"***\\"'), true);
  assert.equal(redacted.includes('"Authorization":"***"'), true);
  assert.equal(redacted.includes('"user":"ok"'), true);
});

test('redactSensitiveLogText masks danmu_api path tokens, trailing-colon proxy URLs, Pw, encryptionPassphrase, and Proxy-Authorization', () => {
  const raw = [
    'GET https://danmu.example.com/myDanmuSecret888/api/config',
    'POST https://danmu.example.com/superTok999/api/v2/match?foo=1',
    'Failed connecting via socks5://proxyUser:proxySecret@127.0.0.1:1080: connection reset',
    'Proxy-Authorization: Basic dXNlcjpwYXNzMTIz',
    'Pw=embyQuickPass123&other=ok',
    JSON.stringify({
      Pw: 'jsonEmbyPass456',
      encryptionPassphrase: 'mySyncVaultPassword!',
      'Proxy-Authorization': 'Basic cHJveHk6c2VjcmV0',
      keep: 'visible',
    }),
  ].join('\n');

  const redacted = redactSensitiveLogText(raw);

  for (const secret of [
    'myDanmuSecret888',
    'superTok999',
    'proxyUser',
    'proxySecret',
    'dXNlcjpwYXNzMTIz',
    'embyQuickPass123',
    'jsonEmbyPass456',
    'mySyncVaultPassword!',
    'cHJveHk6c2VjcmV0',
  ]) {
    assert.equal(redacted.includes(secret), false, `leaked secret "${secret}" in: ${redacted}`);
  }

  assert.equal(redacted.includes('https://danmu.example.com/****/api/config'), true);
  assert.equal(redacted.includes('https://danmu.example.com/****/api/v2/match?foo=1'), true);
  assert.equal(redacted.includes('socks5://127.0.0.1:1080:'), true);
  assert.equal(redacted.includes('Proxy-Authorization: ***'), true);
  assert.equal(redacted.includes('Pw=***'), true);
  assert.equal(redacted.includes('"Pw":"***"'), true);
  assert.equal(redacted.includes('"encryptionPassphrase":"***"'), true);
  assert.equal(redacted.includes('"Proxy-Authorization":"***"'), true);
  assert.equal(redacted.includes('"keep":"visible"'), true);
});

test('redactSensitiveLogText truncates oversized payloads cleanly', () => {
  const huge = 'x'.repeat(MAX_FRONTEND_LOG_MESSAGE_CHARS + 500);
  const out = redactSensitiveLogText(huge);
  assert.equal(out.endsWith('...[truncated]'), true);
  assert.equal(out.length <= MAX_FRONTEND_LOG_MESSAGE_CHARS + 20, true);
});

test('extractTargetAndMessage parses bracket module tags and handles circular objects & Errors', () => {
  const err = new Error('connection refused');
  const extracted = extractTargetAndMessage(['[MpvEngine Init Error]', err]);
  assert.equal(extracted.target, 'MpvEngine_Init_Error');
  assert.equal(extracted.message.includes('Error: connection refused'), true);

  const circular = { name: 'node', password: 'hidden' };
  circular.self = circular;
  const formatted = formatLogArgs(['payload:', circular]);
  assert.equal(formatted.includes('[Circular]'), true);
  assert.equal(formatted.includes('hidden'), false);
  assert.equal(formatted.includes('"name":"node"'), true);
});

test('formatLogSize formats byte ranges cleanly', () => {
  assert.equal(formatLogSize(0), '0 B');
  assert.equal(formatLogSize(-5), '0 B');
  assert.equal(formatLogSize(Number.NaN), '0 B');
  assert.equal(formatLogSize(512), '512 B');
  assert.equal(formatLogSize(2048), '2.0 KB');
  assert.equal(formatLogSize(1.5 * 1024 * 1024), '1.50 MB');
  assert.equal(formatLogSize(2 * 1024 * 1024 * 1024), '2.00 GB');
});

test('formatLogArgs and extractTargetAndMessage handle primitives, BigInt, symbols, and untagged messages', () => {
  const formatted = formatLogArgs([null, undefined, 42n, Symbol('sym'), function demoFn() {}]);
  assert.equal(formatted, 'null undefined 42 Symbol(sym) [Function demoFn]');

  const untagged = extractTargetAndMessage(['plain message without bracket'], 'customFallback');
  assert.equal(untagged.target, 'customFallback');
  assert.equal(untagged.message, 'plain message without bracket');
});

test('loggerService stays zero-IPC when disabled and respects level filtering when enabled', async (t) => {
  const batches = [];
  t.mock.method(loggingCommands, 'writeBatch', async (entries) => {
    batches.push(entries);
  });

  try {
    configureLoggerRuntime(false, 'trace');
    appLogger.error('Auth', 'should not emit while disabled');
    await flushFrontendLogs({ drainAll: true });
    assert.equal(batches.length, 0);

    configureLoggerRuntime(true, 'warn');
    appLogger.info('Player', 'below threshold');
    appLogger.warn('Player', 'warn threshold hit');
    await flushFrontendLogs({ drainAll: true });

    assert.equal(batches.length, 1);
    assert.equal(batches[0].length, 1);
    assert.equal(batches[0][0].level, 'warn');
    assert.equal(batches[0][0].target, 'Player');
    assert.equal(batches[0][0].message, 'warn threshold hit');
  } finally {
    configureLoggerRuntime(false, 'info');
  }
});

test('loggerService caps pending queue at 500 entries, serializes drainAll, and swallows IPC errors', async (t) => {
  const received = [];
  let releaseFirstBatch;
  const firstBatchGate = new Promise((resolve) => {
    releaseFirstBatch = resolve;
  });
  let callIndex = 0;

  t.mock.method(loggingCommands, 'writeBatch', async (entries) => {
    callIndex += 1;
    if (callIndex === 1) {
      // Hold first batch briefly to verify inflightFlush serialization
      await firstBatchGate;
    }
    received.push(...entries);
    if (callIndex === 2) {
      throw new Error('simulated IPC failure must be swallowed');
    }
  });

  try {
    configureLoggerRuntime(true, 'info');
    // Emit 540 info logs: triggers auto-flush at threshold=40, then queues 500+ while batch 1 is inflight
    for (let i = 0; i < 560; i++) {
      writeAppLog('info', 'RingTest', `msg-${i}`);
    }

    releaseFirstBatch();
    await flushFrontendLogs({ drainAll: true });

    // Batch 1 (40 entries) + capped queue (<= 500 entries) should all be drained without throwing
    assert.ok(received.length > 0 && received.length <= 540, `unexpected drained count: ${received.length}`);
    // Most recent entry must be preserved after ring-buffer eviction
    assert.equal(received[received.length - 1].message, 'msg-559');
  } finally {
    configureLoggerRuntime(false, 'info');
  }
});
