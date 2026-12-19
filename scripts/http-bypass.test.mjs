import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildDirectBypassNoProxy,
  formatHttpErrorMessage,
  shouldBypassProxy,
} from '../src/api/http.ts';

test('buildDirectBypassNoProxy covers domains, IPv4 CIDR, IPv6 CIDR, and exact target IP', () => {
  assert.equal(
    buildDirectBypassNoProxy('https://media.example.com:8920/emby/System/Info'),
    '*,0.0.0.0/0,::/0'
  );
  assert.equal(
    buildDirectBypassNoProxy('http://192.0.2.10:5005/nocta/nocta-sync.json'),
    '*,0.0.0.0/0,::/0,192.0.2.10'
  );
  assert.equal(
    buildDirectBypassNoProxy('http://[2001:db8::1]:8096/System/Info'),
    '*,0.0.0.0/0,::/0,2001:db8::1'
  );
  assert.equal(
    buildDirectBypassNoProxy('http://[::1]:5005/dav/'),
    '*,0.0.0.0/0,::/0,::1'
  );
  assert.equal(buildDirectBypassNoProxy(), '*,0.0.0.0/0,::/0');
  assert.equal(buildDirectBypassNoProxy('not-a-valid-url'), '*,0.0.0.0/0,::/0');
});

test('formatHttpErrorMessage preserves Tauri string rejections and Error messages', () => {
  assert.equal(
    formatHttpErrorMessage(
      'error sending request for url (http://192.0.2.10:5005/nocta/nocta-sync.json)',
      'fallback'
    ),
    'error sending request for url (http://192.0.2.10:5005/nocta/nocta-sync.json)'
  );
  assert.equal(formatHttpErrorMessage('   ', 'fallback'), 'fallback');
  assert.equal(formatHttpErrorMessage(new Error('network timeout'), 'fallback'), 'network timeout');
  assert.equal(formatHttpErrorMessage(new Error(''), 'fallback'), 'fallback');
  assert.equal(formatHttpErrorMessage({ message: 'custom error' }, 'fallback'), 'custom error');
  assert.equal(formatHttpErrorMessage(Object.create(null), 'fallback'), 'fallback');
  assert.equal(formatHttpErrorMessage({}, 'fallback'), 'fallback');
  assert.equal(formatHttpErrorMessage(null, 'fallback'), 'fallback');
  assert.equal(formatHttpErrorMessage(undefined, 'fallback'), 'fallback');
});

test('shouldBypassProxy matches all shared cross-language bypass vectors', () => {
  const vectorsPath = fileURLToPath(new URL('./http-bypass-vectors.json', import.meta.url));
  const vectors = JSON.parse(fs.readFileSync(vectorsPath, 'utf8'));
  assert.ok(Array.isArray(vectors) && vectors.length >= 10);
  for (const vec of vectors) {
    assert.equal(shouldBypassProxy(vec.url, vec.rules), vec.expected, vec.name);
  }
});

test('macOS bundle config declares Local Network usage description and ad-hoc signing without hardened runtime', () => {
  const plistPath = fileURLToPath(new URL('../src-tauri/Info.plist', import.meta.url));
  const plistContent = fs.readFileSync(plistPath, 'utf8');
  assert.match(plistContent, /<key>NSLocalNetworkUsageDescription<\/key>/);
  assert.match(plistContent, /<string>[^<]+<\/string>/);

  const macosConfPath = fileURLToPath(
    new URL('../src-tauri/tauri.macos.conf.json', import.meta.url)
  );
  const macosConf = JSON.parse(fs.readFileSync(macosConfPath, 'utf8'));
  assert.equal(macosConf.bundle?.macOS?.signingIdentity, '-');
  assert.equal(macosConf.bundle?.macOS?.hardenedRuntime, false);
});
