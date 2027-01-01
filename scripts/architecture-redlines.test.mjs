import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();

function walkFiles(dir, predicate) {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (entry.name === 'target' || entry.name === 'node_modules' || entry.name === 'dist') {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, predicate));
    } else if (predicate(entry.name, fullPath)) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Strip C / JS / TS single-line and block comments while preserving line numbers (replacing with spaces/newlines)
 * so warning comments like "严禁调用 getProperty(..., 'node')" never false-positive, while real code does.
 */
export function stripCodeCommentsPreservingLines(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\r\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/.*$/gm, (_, prefix) => prefix);
}

export function scanObjectiveCAvailableViolations(code, relFile = 'sample.m') {
  const clean = stripCodeCommentsPreservingLines(code);
  const hits = [];
  clean.split('\n').forEach((line, idx) => {
    if (/@available\s*\(/.test(line)) {
      hits.push(`${relFile}:${idx + 1}: ${line.trim()}`);
    }
  });
  return hits;
}

export function scanMpvFfiViolations(code, relFile = 'sample.ts') {
  const clean = stripCodeCommentsPreservingLines(code);
  const hits = [];
  const lines = clean.split('\n');
  lines.forEach((line, idx) => {
    if (/\bgetProperty\s*\([^)]*['"]node['"]\s*\)/.test(line)) {
      hits.push(`${relFile}:${idx + 1}: forbidden getProperty(..., 'node')`);
    }
    if (
      /\bsetProperty\s*\(\s*['"](?:sid|secondary-sid|aid|osd-level)['"]\s*,\s*-?\d+(?:\.\d+)?\s*\)/.test(
        line
      )
    ) {
      hits.push(`${relFile}:${idx + 1}: numeric value passed to Choices int property`);
    }
  });
  if (
    /from\s+['"]tauri-plugin-libmpv-api['"]/.test(clean) &&
    /\bimport\s*\{[^}]*\bdestroy\b[^}]*\}\s*from\s*['"]tauri-plugin-libmpv-api['"]/.test(clean)
  ) {
    hits.push(`${relFile}: forbidden import of destroy from tauri-plugin-libmpv-api`);
  }
  return hits;
}

test('L0 detectors accurately catch synthetic violations while ignoring explanatory comments', () => {
  assert.equal(
    scanObjectiveCAvailableViolations('// 严禁使用 @available(macOS 12.0, *)\nint x = 1;').length,
    0
  );
  assert.equal(
    scanObjectiveCAvailableViolations('if (@available(macOS 12.0, *)) { return 1; }').length,
    1
  );

  assert.equal(
    scanMpvFfiViolations("/* 严禁 getProperty('track-list', 'node') */\nsetProperty('sid', '1');")
      .length,
    0
  );
  assert.equal(scanMpvFfiViolations("await getProperty('track-list', 'node');").length, 1);
  assert.equal(scanMpvFfiViolations("await setProperty('sid', 1);").length, 1);
  assert.equal(
    scanMpvFfiViolations("import { init, destroy } from 'tauri-plugin-libmpv-api';").length,
    1
  );
});

test('L0 Redline 1: macOS Objective-C files never use @available (prevents thin-LTO undefined symbol)', () => {
  const objcFiles = walkFiles(path.join(ROOT, 'src-tauri', 'src'), (name) => name.endsWith('.m'));
  assert.ok(objcFiles.length >= 2, 'Expected macOS .m source files in src-tauri/src');

  const violations = [];
  for (const file of objcFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const content = fs.readFileSync(file, 'utf8');
    violations.push(...scanObjectiveCAvailableViolations(content, rel));
  }
  assert.deepEqual(violations, []);
});

test('L0 Redline 2: libmpv FFI calls obey memory-safety and string-choice property rules', () => {
  const tsFiles = walkFiles(path.join(ROOT, 'src'), (name) => /\.(ts|tsx)$/.test(name));
  const violations = [];
  for (const file of tsFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const content = fs.readFileSync(file, 'utf8');
    violations.push(...scanMpvFfiViolations(content, rel));
  }
  assert.deepEqual(violations, []);
});

test('L0 Redline 3: Danmu client and UI never probe non-existent /api/v2/version route', () => {
  const tsFiles = walkFiles(path.join(ROOT, 'src'), (name) => /\.(ts|tsx)$/.test(name));
  const hits = [];
  for (const file of tsFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const clean = stripCodeCommentsPreservingLines(fs.readFileSync(file, 'utf8'));
    if (clean.includes('/api/v2/version')) {
      hits.push(rel);
    }
  }
  assert.deepEqual(hits, []);
});

test('L0 Redline 4: Store dependency DAG and App root zero-rerender scroll isolation remain intact', () => {
  const hostsStore = stripCodeCommentsPreservingLines(
    fs.readFileSync(path.join(ROOT, 'src', 'stores', 'useEmbyHostsStore.ts'), 'utf8')
  );
  assert.equal(
    /useAuthStore/.test(hostsStore),
    false,
    'useEmbyHostsStore.ts must never import useAuthStore (prevents circular store init)'
  );

  const syncMeta = stripCodeCommentsPreservingLines(
    fs.readFileSync(path.join(ROOT, 'src', 'services', 'configSyncMeta.ts'), 'utf8')
  );
  assert.equal(
    /from\s+['"][^'"]*stores\//.test(syncMeta),
    false,
    'configSyncMeta.ts must maintain zero Store dependencies'
  );

  const appTsx = stripCodeCommentsPreservingLines(
    fs.readFileSync(path.join(ROOT, 'src', 'App.tsx'), 'utf8')
  );
  assert.equal(
    /useShellScrollStore\s*\(/.test(appTsx),
    false,
    'App.tsx must not subscribe directly to useShellScrollStore (prevents full-tree scroll rerenders)'
  );
});

test('L0 Redline 5: Tauri HTTP capabilities keep explicit port wildcards for non-standard Emby ports', () => {
  const capJson = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'src-tauri', 'capabilities', 'main.json'), 'utf8')
  );
  const httpRule = (capJson.permissions || []).find(
    (p) => typeof p === 'object' && p !== null && p.identifier === 'http:allow-fetch'
  );
  assert.ok(httpRule && Array.isArray(httpRule.allow), 'http:allow-fetch rule must exist');

  const urls = new Set(httpRule.allow.map((entry) => entry.url));
  for (const requiredPattern of [
    'http://*:*',
    'http://*:*/*',
    'http://*:*/**',
    'https://*:*',
    'https://*:*/*',
    'https://*:*/**',
  ]) {
    assert.equal(
      urls.has(requiredPattern),
      true,
      `capabilities/main.json missing required explicit-port pattern: ${requiredPattern}`
    );
  }
});

test('L0 Redline 6: Source, Rust backend, and tests contain zero local user paths or personal emails', () => {
  const rootsToScan = [
    { dir: path.join(ROOT, 'src'), allowFixtureUsers: false },
    { dir: path.join(ROOT, 'src-tauri', 'src'), allowFixtureUsers: false },
    { dir: path.join(ROOT, 'scripts'), allowFixtureUsers: true },
    { dir: path.join(ROOT, 'e2e'), allowFixtureUsers: true },
  ];
  const syntheticUsers = new Set(['demo', 'test', 'tester', 'example', 'mock', 'fixture']);
  const winUserPathRe = new RegExp('[A-Za-z]:\\\\' + 'Users\\\\([A-Za-z0-9_.-]+)', 'g');
  const winForwardUserPathRe = new RegExp('[A-Za-z]:/' + 'Users/([A-Za-z0-9_.-]+)', 'g');
  const unixHomePathRe = new RegExp('(?:^|[\\s"\'`])/(?:Users|home)/([A-Za-z0-9_.-]+)/', 'g');
  const personalEmailRe =
    /\b[A-Za-z0-9._%+-]+@(?:gmail|qq|163|126|outlook|hotmail|icloud|foxmail|yeah)\.com\b/gi;

  const findDisallowedUserHits = (text, regex, allowFixtureUsers) => {
    const bad = [];
    for (const m of text.matchAll(regex)) {
      const fullMatch = m[0] || '';
      const user = (m[1] || '').toLowerCase();
      if (allowFixtureUsers && syntheticUsers.has(user)) continue;
      // Exclude standard Emby/Jellyfin REST API route segments like '/Users/{id}/Views' or '/Users/AuthenticateByName'
      const tail = text.slice((m.index || 0) + fullMatch.length, (m.index || 0) + fullMatch.length + 32);
      if (
        fullMatch.includes('/Users/') &&
        /^(?:Views|Items|Images|Configuration|Policy|FavoriteItems|PlayedItems)\b/i.test(tail)
      ) {
        continue;
      }
      if (user === 'authenticatebyname' || user === 'public') continue;
      bad.push(fullMatch);
    }
    return bad;
  };

  const violations = [];
  for (const { dir: scanDir, allowFixtureUsers } of rootsToScan) {
    const files = walkFiles(scanDir, (name) => /\.(ts|tsx|js|mjs|rs|m|json)$/.test(name));
    for (const file of files) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      if (rel === 'scripts/architecture-redlines.test.mjs') continue;
      const content = fs.readFileSync(file, 'utf8');
      const pathHits = [
        ...findDisallowedUserHits(content, winUserPathRe, allowFixtureUsers),
        ...findDisallowedUserHits(content, winForwardUserPathRe, allowFixtureUsers),
        ...findDisallowedUserHits(content, unixHomePathRe, allowFixtureUsers),
      ];
      if (pathHits.length > 0) {
        violations.push(`${rel}: hardcoded local OS user directory path`);
      }

      const emailHit = content.match(personalEmailRe);
      if (emailHit) {
        violations.push(`${rel}: personal email pattern (${emailHit[0]})`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
