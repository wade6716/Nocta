import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSkipCanonicalKey,
  computeOutroSegmentPatch,
  mergeSkipSegmentEntries,
  OUTRO_ASK_TOAST_MS,
  OUTRO_AUTO_COUNTDOWN_MS,
  OUTRO_AUTO_LEAD_SECONDS,
  resolveEffectiveOutroStart,
  resolveOutroTriggerSpec,
  resolveSkipSegmentsForItem,
  sanitizeSkipSegmentsRecord,
  shouldTriggerAutoNext,
} from '../src/player/skipSegmentsUtils.ts';

test('computeOutroSegmentPatch stores both outroStart and outroOffsetFromEnd for series episodes, and only outroStart for movies', () => {
  const seriesPatch = computeOutroSegmentPatch(1410, 1500, 'ep-1', true);
  assert.deepEqual(seriesPatch, {
    itemId: 'ep-1',
    outroStart: 1410,
    outroOffsetFromEnd: 90,
  });

  const moviePatch = computeOutroSegmentPatch(7000, 7200, 'mv-1', false);
  assert.deepEqual(moviePatch, {
    itemId: 'mv-1',
    outroStart: 7000,
  });
});

test('resolveEffectiveOutroStart adapts outro trigger point across episodes of varying lengths', () => {
  // 剧集第 1 集总长 25:00 (1500s)，在 23:30 (1410s) 标记片尾 -> 距片尾 90s
  const stored = {
    itemId: 'ep-1',
    outroStart: 1410,
    outroOffsetFromEnd: 90,
  };

  // 第 2 集总长 28:00 (1680s)，即使 > 1410s，仍应按 1680 - 90 = 1590s 触发，避免正片还没播完就误弹
  assert.equal(resolveEffectiveOutroStart(stored, 1680, true), 1590);

  // 第 3 集总长仅 22:00 (1320s < 原绝对值 1410s)，应按 1320 - 90 = 1230s 触发，不失效
  assert.equal(resolveEffectiveOutroStart(stored, 1320, true), 1230);

  // 旧版仅含绝对 outroStart（无 outroOffsetFromEnd）的剧集标记应保持兼容
  const legacyStored = { itemId: 'ep-1', outroStart: 1400 };
  assert.equal(resolveEffectiveOutroStart(legacyStored, 1500, true), 1400);
  // 若新集总长小于旧绝对 outroStart，安全返回 undefined
  assert.equal(resolveEffectiveOutroStart(legacyStored, 1300, true), undefined);

  // 电影严格使用 outroStart
  assert.equal(resolveEffectiveOutroStart(stored, 1680, false), 1410);
});

test('shouldTriggerAutoNext triggers at remaining <= 0.5s including seek(total - 0.25) edge case', () => {
  assert.equal(shouldTriggerAutoNext(0.25, 1499.75), true);
  assert.equal(shouldTriggerAutoNext(0.5, 1499.5), true);
  assert.equal(shouldTriggerAutoNext(0, 1500), true);
  assert.equal(shouldTriggerAutoNext(1.2, 1498.8), false);
  // 起播 10s 内即便 remaining <= 0.5 也不误触连播
  assert.equal(shouldTriggerAutoNext(0.2, 5), false);
});

test('resolveOutroTriggerSpec triggers 5s early with 5s countdown in auto mode, and at outroStart in ask mode', () => {
  assert.equal(OUTRO_AUTO_LEAD_SECONDS, 5);
  assert.equal(OUTRO_AUTO_COUNTDOWN_MS, 5000);
  assert.equal(OUTRO_ASK_TOAST_MS, 8000);

  assert.deepEqual(resolveOutroTriggerSpec(1410, 1500, 'auto'), {
    triggerAtSec: 1405,
    countdownMs: 5000,
  });

  // 边界：outroStart === 5 时，提前 5 秒应钳制到 0
  assert.deepEqual(resolveOutroTriggerSpec(5, 100, 'auto'), {
    triggerAtSec: 0,
    countdownMs: 5000,
  });

  // 仅提示模式：到达片尾标记时再弹出 8 秒提示
  assert.deepEqual(resolveOutroTriggerSpec(1410, 1500, 'ask'), {
    triggerAtSec: 1410,
    countdownMs: 8000,
  });

  // 无效或过于贴近结尾的标记返回 null
  assert.equal(resolveOutroTriggerSpec(undefined, 1500, 'auto'), null);
  assert.equal(resolveOutroTriggerSpec(4, 1500, 'auto'), null);
  assert.equal(resolveOutroTriggerSpec(1499, 1500, 'auto'), null);
});

test('resolveSkipSegmentsForItem recovers skip segments across servers, library rescans, and partial key splits', () => {
  const skipSegments = {
    series_1001: {
      itemId: 'ep-1-a',
      introEnd: 95,
      outroStart: 1320,
      outroOffsetFromEnd: 90,
      canonicalKey: buildSkipCanonicalKey({
        Id: 'ep-1-a',
        Type: 'Episode',
        SeriesId: '1001',
        SeriesName: '凡人修仙传',
      }),
      seriesName: '凡人修仙传',
      introUpdatedAt: 5000,
      outroUpdatedAt: 5000,
      updatedAt: 5000,
    },
    item_ep_split: {
      itemId: 'ep_split',
      outroStart: 1200,
      outroOffsetFromEnd: 85,
      outroUpdatedAt: 4000,
      updatedAt: 4000,
    },
    series_split: {
      itemId: 'ep_split',
      introEnd: 88,
      introUpdatedAt: 4500,
      updatedAt: 4500,
    },
  };

  // 1. 切换 Emby 服务器或库重建后 SeriesId 改变，仍能通过规范剧名键命中原片头/片尾
  const crossServerMatch = resolveSkipSegmentsForItem(skipSegments, {
    Id: 'ep-2-b',
    Type: 'Episode',
    SeriesId: '998877',
    SeriesName: '凡人修仙传 (2020)',
  });
  assert.ok(crossServerMatch);
  assert.equal(crossServerMatch.segments.introEnd, 95);
  assert.equal(crossServerMatch.segments.outroOffsetFromEnd, 90);
  assert.deepEqual(crossServerMatch.allMatchedKeys, ['series_1001']);

  // 2. 片尾先写在 item_ 键、片头后写在 series_ 键时，字段级合并保留双方，绝不丢失旧片尾
  const mergedSplit = resolveSkipSegmentsForItem(skipSegments, {
    Id: 'ep_split',
    Type: 'Episode',
    SeriesId: 'split',
  });
  assert.ok(mergedSplit);
  assert.equal(mergedSplit.segments.introEnd, 88);
  assert.equal(mergedSplit.segments.outroStart, 1200);
  assert.equal(mergedSplit.segments.outroOffsetFromEnd, 85);
});

test('mergeSkipSegmentEntries merges intro and outro independently by field LWW and honors explicit field clear', () => {
  // 设备 A 仅标片头，设备 B 仅标片尾 -> 合并保留两者
  const merged = mergeSkipSegmentEntries(
    { itemId: 'ep1', introEnd: 90, introUpdatedAt: 1000, updatedAt: 1000 },
    { itemId: 'ep2', outroStart: 1320, outroOffsetFromEnd: 90, outroUpdatedAt: 1050, updatedAt: 1050 }
  );
  assert.equal(merged.introEnd, 90);
  assert.equal(merged.outroStart, 1320);
  assert.equal(merged.outroOffsetFromEnd, 90);
  assert.equal(merged.updatedAt, 1050);

  // 设备 B 显式清除片头（introUpdatedAt 更新且 introEnd=undefined）-> 合并后片头保持清除，片尾保留
  const afterClear = mergeSkipSegmentEntries(merged, {
    itemId: 'ep2',
    outroStart: 1320,
    outroOffsetFromEnd: 90,
    introUpdatedAt: 2000,
    outroUpdatedAt: 1050,
    updatedAt: 2000,
  });
  assert.equal(afterClear.introEnd, undefined);
  assert.equal(afterClear.outroStart, 1320);
  assert.equal(afterClear.introUpdatedAt, 2000);

  // 清洗历史无 updatedAt 的条目，避免被当作 0 时间戳丢弃
  const sanitized = sanitizeSkipSegmentsRecord({
    series_legacy: { itemId: 'ep1', introEnd: 80 },
    broken_empty: { itemId: 'ep2' },
  });
  assert.equal(sanitized.series_legacy.introEnd, 80);
  assert.equal(sanitized.series_legacy.updatedAt, 1);
  assert.equal('broken_empty' in sanitized, false);
});
