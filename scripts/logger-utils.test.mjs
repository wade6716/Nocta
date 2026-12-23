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
