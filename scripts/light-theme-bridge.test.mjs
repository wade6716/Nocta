import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();
const INDEX_CSS_PATH = path.join(ROOT, 'src', 'index.css');

function walkSourceFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(fullPath));
    } else if (/\.(tsx|ts)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function escapeCssClassSelector(className) {
  return '.' + className.replace(/[[\]#/:.]/g, '\\$&');
}

function isDarkHexColor(hex) {
  const raw = String(hex || '').replace(/^#/, '');
  let r;
  let g;
  let b;
  if (raw.length === 3) {
    r = Number.parseInt(raw[0] + raw[0], 16);
    g = Number.parseInt(raw[1] + raw[1], 16);
    b = Number.parseInt(raw[2] + raw[2], 16);
  } else if (raw.length === 6) {
    r = Number.parseInt(raw.slice(0, 2), 16);
    g = Number.parseInt(raw.slice(2, 4), 16);
    b = Number.parseInt(raw.slice(4, 6), 16);
  } else {
    return false;
  }
  return r < 0x40 && g < 0x40 && b < 0x50;
}

export function findBareNonFiveMultipleOpacities(rootDir = ROOT) {
  const files = walkSourceFiles(path.join(rootDir, 'src'));
  const opacityRe =
    /(?<![a-zA-Z0-9-])(?:(?:hover|focus|active|disabled|group-hover|dark|peer-checked|focus-within):)*(?:bg|text|border|ring|from|via|to|fill|stroke|shadow|divide|placeholder|outline)-(?:white|black|[a-z]+-\d{2,3}|\[#[0-9a-fA-F]{3,8}\])\/(\d{1,3})\b/g;

  const hits = [];
  for (const file of files) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      for (const match of line.matchAll(opacityRe)) {
        const value = Number(match[1]);
        if (value % 5 !== 0) {
          hits.push({ file: rel, line: idx + 1, token: match[0] });
        }
      }
    });
  }
  return hits;
}

test('light-mode bridge avoids dangerous substring [class*="bg-*"] exclusions', () => {
  const css = fs.readFileSync(INDEX_CSS_PATH, 'utf8');
  const bridgeStart = css.indexOf('Light-Mode Glass Token Bridge');
  assert.ok(bridgeStart !== -1, 'Light-Mode Glass Token Bridge section must exist in src/index.css');
  const bridgeCss = css.slice(bridgeStart);

  assert.equal(
    /\[class\*=["']bg-/.test(bridgeCss),
    false,
    'Light-mode bridge must not use [class*="bg-..."] substring matching, which hides white text inside translucent cards'
  );
});

test('light-mode bridge narrows .fixed.inset-0 scrim rule to explicit dark backdrop classes', () => {
  const css = fs.readFileSync(INDEX_CSS_PATH, 'utf8');
  assert.equal(
    /\.nocta-theme-scope\s*:where\(\.fixed\.inset-0\)/.test(css),
    false,
    'Bare .fixed.inset-0 scrim rule must not match non-backdrop fixed elements'
  );
  assert.match(
    css,
    /\.fixed\.inset-0\.bg-black\\\/75/,
    'Explicit dark modal scrim classes like .fixed.inset-0.bg-black/75 must be mapped'
  );
});

test('light-mode bridge keeps base .bg-white/10 specificity low enough for peer-checked states', () => {
  const css = fs.readFileSync(INDEX_CSS_PATH, 'utf8');
  assert.match(
    css,
    /html\.light\s+:where\(\.nocta-theme-scope\)\s+:where\([^)]*\.bg-white\\\/10[^)]*\):where\(:not\(\.preserve-dark\):not\(\.preserve-dark \*\)\)/,
    'Base .bg-white/10 override must use :where(.nocta-theme-scope) and :where(:not(...)) so peer-checked:bg-primary wins'
  );
});

test('all non-player bare dark hex backgrounds are mapped in src/index.css light-mode bridge', () => {
  const css = fs.readFileSync(INDEX_CSS_PATH, 'utf8');
  const bridgeStart = css.indexOf('Light-Mode Glass Token Bridge');
  const bridgeCss = css.slice(bridgeStart);

  const excludedFiles = new Set([
    path.join(ROOT, 'src', 'pages', 'PlayerPage.tsx'),
    path.join(ROOT, 'src', 'components', 'music', 'NowPlayingOverlay.tsx'),
    path.join(ROOT, 'src', 'components', 'media', 'HeroCarousel.tsx'),
  ]);

  // Intentional dark-only surfaces (light ink accent #1D1D1F or elements inside .preserve-dark)
  const allowedIntentional = new Map([
    ['bg-[#1D1D1F]', new Set(['src/components/layout/ServerSwitcherDropdown.tsx', 'src/pages/settings/AppearanceTab.tsx'])],
    ['bg-[#1D1D1F]/10', new Set(['src/pages/DetailPage.tsx'])],
    ['bg-[#0A0A0C]', new Set(['src/pages/DetailPage.tsx'])],
    ['bg-[#1C1C1E]', new Set(['src/pages/DetailPage.tsx'])],
    ['bg-[#1C1C1E]/95', new Set(['src/pages/settings/AppearanceTab.tsx'])],
    ['bg-[#181E30]', new Set(['src/pages/music/MusicHomePage.tsx'])],
    ['bg-[#121215]', new Set(['src/components/common/Skeletons.tsx'])],
    ['bg-[#0A0A0C]/[0.84]', new Set(['src/components/layout/TitleBar.tsx'])],
  ]);

  const files = walkSourceFiles(path.join(ROOT, 'src')).filter((file) => {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    if (rel.startsWith('src/components/player/')) return false;
    return !excludedFiles.has(file);
  });

  const unmapped = [];
  // Matches bare bg-[#...] as well as hover:bg-[#...] / focus:bg-[#...] dark hex backgrounds (3- or 6-digit)
  const darkBgRe = /(?<![a-zA-Z0-9:-])(?:(?:hover|focus):)?bg-\[(#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?)\](?:\/[\d.\[\]]+)?/g;

  for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const content = fs.readFileSync(file, 'utf8');
    const lines = content.split('\n');
    lines.forEach((line, idx) => {
      for (const match of line.matchAll(darkBgRe)) {
        const cls = match[0];
        const hex = match[1];
        if (!isDarkHexColor(hex)) continue;
        if (allowedIntentional.get(cls)?.has(rel)) continue;
        const escaped = escapeCssClassSelector(cls);
        if (!bridgeCss.includes(escaped)) {
          unmapped.push(`${rel}:${idx + 1} (${cls})`);
        }
      }
    });
  }

  assert.deepEqual(
    unmapped,
    [],
    `Found bare or hover/focus dark hex backgrounds missing from light-mode bridge in src/index.css:\n${unmapped.join('\n')}`
  );
});

test('Tailwind v3 opacity modifiers avoid bare non-5-multiple values (prevents silent drop)', () => {
  // Strictly enforced repo-wide: 0 bare non-5-multiple Tailwind v3 opacities permitted.
  const LEGACY_NON_FIVE_OPACITY_FILES = new Set([]);

  const strict = process.env.NOCTA_STRICT_TAILWIND_OPACITY === '1';
  const violations = findBareNonFiveMultipleOpacities(ROOT)
    .filter((hit) => strict || !LEGACY_NON_FIVE_OPACITY_FILES.has(hit.file))
    .map((hit) => `${hit.file}:${hit.line} (${hit.token})`);

  assert.deepEqual(
    violations,
    [],
    `Found bare non-5-multiple Tailwind v3 opacity utilities (use multiples of 5 or bracket syntax like /[0.92]):\n${violations.join('\n')}`
  );
});

test('global range slider default accent uses zero-specificity @layer base :where() so Tailwind accent-* wins', () => {
  const css = fs.readFileSync(INDEX_CSS_PATH, 'utf8');
  assert.match(
    css,
    /@layer\s+base\s*\{[\s\S]*?:where\(input\[type="range"\]\)\s*\{\s*accent-color:\s*rgb\(var\(--nocta-primary\)\);/,
    'input[type="range"] default accent-color must be wrapped in @layer base with :where() so utility classes like accent-white and accent-purple-400 are not overridden'
  );
  assert.equal(
    /(?<!:where\()input\[type="range"\]\s*\{/.test(css),
    false,
    'Bare input[type="range"] selector has higher specificity (0,1,1) than Tailwind .accent-* utilities (0,1,0)'
  );
});

test('light-mode theme and player bridges map translucent white and pastel text tokens to high-contrast inks', () => {
  const css = fs.readFileSync(INDEX_CSS_PATH, 'utf8');
  const themeStart = css.indexOf('Light-Mode Glass Token Bridge');
  const playerStart = css.indexOf('Player Floating Overlay Theme Bridge');
  assert.ok(themeStart !== -1 && playerStart > themeStart);

  const themeBridge = css.slice(themeStart, playerStart);
  const playerBridge = css.slice(playerStart);

  const requiredTokens = [
    'text-white/95',
    'text-white/90',
    'text-white/85',
    'text-white/80',
    'text-white/75',
    'text-white/60',
    'text-white/55',
    'text-sky-100',
    'text-amber-100',
    'text-amber-200',
    'text-amber-300/80',
    'text-emerald-100',
    'text-emerald-200',
    'text-emerald-400/90',
    'text-red-100',
    'text-red-200',
    'text-red-300/80',
    'text-rose-100',
    'text-yellow-400',
  ];

  for (const token of requiredTokens) {
    const escaped = escapeCssClassSelector(token);
    assert.ok(
      themeBridge.includes(escaped),
      `Missing ${token} (${escaped}) in .nocta-theme-scope light-mode bridge`
    );
    assert.ok(
      playerBridge.includes(escaped),
      `Missing ${token} (${escaped}) in .nocta-player-scope light-mode bridge`
    );
  }
});
