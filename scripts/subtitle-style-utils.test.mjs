import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampSubtitleBackOpacity,
  clampSubtitleBorderSize,
  clampSubtitleOpacity,
  classifySubtitleTrackKind,
  computeEffectiveSubPos,
  computeSafeMaxSubPos,
  DEFAULT_SAFE_MAX_SUB_POS,
  DEFAULT_SUBTITLE_COLOR,
  formatMpvArgbColor,
  normalizeHexColor,
  resolveMpvAssOverrideMode,
} from '../src/player/subtitleStyleUtils.ts';

test('normalizeHexColor normalizes #RGB, #RRGGBB and falls back on invalid inputs', () => {
  assert.equal(normalizeHexColor('#fff'), '#FFFFFF');
  assert.equal(normalizeHexColor(' #fde047 '), '#FDE047');
  assert.equal(normalizeHexColor('#a1b2c3'), '#A1B2C3');
  assert.equal(normalizeHexColor('red'), DEFAULT_SUBTITLE_COLOR);
  assert.equal(normalizeHexColor('#12345'), DEFAULT_SUBTITLE_COLOR);
  assert.equal(normalizeHexColor(null, '#E5E7EB'), '#E5E7EB');
});

test('formatMpvArgbColor produces #AARRGGBB for boundary and mid opacities', () => {
  assert.equal(formatMpvArgbColor('#FFFFFF', 100), '#FFFFFFFF');
  assert.equal(formatMpvArgbColor('#FFFFFF', 80), '#CCFFFFFF');
  assert.equal(formatMpvArgbColor('#FDE047', 50), '#80FDE047');
  assert.equal(formatMpvArgbColor('#000000', 0), '#00000000');
  assert.equal(formatMpvArgbColor('invalid', 150), '#FFFFFFFF');
  assert.equal(formatMpvArgbColor('#abc', -10), '#00AABBCC');
});

test('clamp helpers enforce bounds and rounding', () => {
  assert.equal(clampSubtitleOpacity(15), 30);
  assert.equal(clampSubtitleOpacity(84.6), 85);
  assert.equal(clampSubtitleOpacity(120), 100);
  assert.equal(clampSubtitleOpacity('NaN', 90), 90);

  assert.equal(clampSubtitleBackOpacity(-5), 0);
  assert.equal(clampSubtitleBackOpacity(45.2), 45);
  assert.equal(clampSubtitleBackOpacity(99), 85);

  assert.equal(clampSubtitleBorderSize(-1), 0);
  assert.equal(clampSubtitleBorderSize(2.34), 2.3);
  assert.equal(clampSubtitleBorderSize(7), 5);
});

test('computeSafeMaxSubPos adapts to viewport heights and guards invalid inputs', () => {
  assert.equal(computeSafeMaxSubPos(72, 600, 14), 85);
  assert.equal(computeSafeMaxSubPos(72, 800, 14), 89);
  assert.equal(computeSafeMaxSubPos(72, 1080, 14), 92);
  assert.equal(computeSafeMaxSubPos(72, 2160, 14), 92);
  assert.equal(computeSafeMaxSubPos(300, 600, 14), 60);
  assert.equal(computeSafeMaxSubPos(0, 800), DEFAULT_SAFE_MAX_SUB_POS);
  assert.equal(computeSafeMaxSubPos(72, 0), DEFAULT_SAFE_MAX_SUB_POS);
  assert.equal(computeSafeMaxSubPos(NaN, 800), DEFAULT_SAFE_MAX_SUB_POS);
});

test('computeEffectiveSubPos lifts only when OSD is visible and avoidOsd is enabled', () => {
  // OSD hidden -> keeps user baseSubPos
  assert.equal(
    computeEffectiveSubPos({
      baseSubPos: 100,
      avoidOsd: true,
      osdVisible: false,
      safeMaxSubPos: 86,
    }),
    100
  );

  // OSD visible & avoidOsd enabled -> clamps down to safeMaxSubPos
  assert.equal(
    computeEffectiveSubPos({
      baseSubPos: 100,
      avoidOsd: true,
      osdVisible: true,
      safeMaxSubPos: 86,
    }),
    86
  );

  // User already set subtitle higher than safeMaxSubPos -> never pushed down
  assert.equal(
    computeEffectiveSubPos({
      baseSubPos: 74,
      avoidOsd: true,
      osdVisible: true,
      safeMaxSubPos: 86,
    }),
    74
  );

  // avoidOsd disabled -> keeps baseSubPos even when OSD is visible
  assert.equal(
    computeEffectiveSubPos({
      baseSubPos: 100,
      avoidOsd: false,
      osdVisible: true,
      safeMaxSubPos: 86,
    }),
    100
  );

  // previewingBasePos active -> bypasses OSD clamping for live preview
  assert.equal(
    computeEffectiveSubPos({
      baseSubPos: 96,
      avoidOsd: true,
      osdVisible: true,
      safeMaxSubPos: 86,
      previewingBasePos: true,
    }),
    96
  );
});

test('resolveMpvAssOverrideMode maps false/undefined to scale and true to strip', () => {
  assert.equal(resolveMpvAssOverrideMode(false), 'scale');
  assert.equal(resolveMpvAssOverrideMode(true), 'strip');
  assert.equal(resolveMpvAssOverrideMode(undefined), 'scale');
});

test('classifySubtitleTrackKind distinguishes ASS, bitmap, text, and unknown subtitle codecs', () => {
  assert.equal(classifySubtitleTrackKind('ass'), 'ass');
  assert.equal(classifySubtitleTrackKind('SSA'), 'ass');

  for (const bitmapCodec of [
    'hdmv_pgs_subtitle',
    'pgssub',
    'pgs',
    'sup',
    'dvd_subtitle',
    'dvdsub',
    'vobsub',
    'dvbsub',
    'dvb_subtitle',
    'xsub',
  ]) {
    assert.equal(
      classifySubtitleTrackKind(bitmapCodec),
      'bitmap',
      `Expected bitmap for ${bitmapCodec}`
    );
  }

  for (const textCodec of [
    'subrip',
    'srt',
    'webvtt',
    'vtt',
    'mov_text',
    'tx3g',
    'ttml',
    'dfxp',
    'smi',
    'sami',
    'microdvd',
    'subviewer',
    'utf8',
    'plain',
    'text',
  ]) {
    assert.equal(
      classifySubtitleTrackKind(textCodec),
      'text',
      `Expected text for ${textCodec}`
    );
  }

  assert.equal(classifySubtitleTrackKind(''), 'unknown');
  assert.equal(classifySubtitleTrackKind(null), 'unknown');
  assert.equal(classifySubtitleTrackKind(undefined), 'unknown');
  assert.equal(classifySubtitleTrackKind('unknown_codec'), 'unknown');
});
