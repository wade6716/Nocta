import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSkipCanonicalKey,
  computeOutroSegmentPatch,
  extractEpisodicVideoInfo,
  getSkipSeriesYear,
  getSkipStorageKey,
  isSkipSeriesLikeItem,
  mergeSkipSegmentEntries,
  OUTRO_ASK_TOAST_MS,
  OUTRO_AUTO_COUNTDOWN_MS,
  OUTRO_AUTO_LEAD_SECONDS,
  resolveEffectiveOutroStart,
  resolveOutroTriggerSpec,
  resolveSkipSeasonNumber,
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
    series_legacy: { itemId: 'ep1', introEnd: 80, seriesYear: 2020 },
    series_bad_year: { itemId: 'ep3', introEnd: 85, seriesYear: 99999 },
    clear_only: { itemId: 'ep4', introUpdatedAt: 2000, updatedAt: 2000 },
    broken_empty: { itemId: 'ep2' },
  });
  assert.equal(sanitized.series_legacy.introEnd, 80);
  assert.equal(sanitized.series_legacy.updatedAt, 1);
  assert.equal(sanitized.series_legacy.seriesYear, 2020);
  assert.equal(sanitized.series_bad_year.seriesYear, undefined);
  assert.equal('clear_only' in sanitized, false);
  assert.equal('broken_empty' in sanitized, false);

  // preserveClearOnlyEntries=true 保留带字段清除时间戳的 v2 记录供同步合并转墓碑，同时仍丢弃无时间戳空壳
  const sanitizedForSync = sanitizeSkipSegmentsRecord(
    {
      clear_only: { itemId: 'ep4', introUpdatedAt: 2000, updatedAt: 2000 },
      broken_empty: { itemId: 'ep2' },
    },
    { preserveClearOnlyEntries: true }
  );
  assert.equal(sanitizedForSync.clear_only?.introUpdatedAt, 2000);
  assert.equal('broken_empty' in sanitizedForSync, false);
});

test('mergeSkipSegmentEntries preserves legacy field timestamp below mergedUpdatedAt so later clears never resurrect', () => {
  // 3 端场景 A：设备 1 遗留记录仅含 outroStart(updatedAt=1000, 无 outroUpdatedAt)，设备 2 在 T=1500 新增片头
  const mergedAB = mergeSkipSegmentEntries(
    { itemId: 'ep1', outroStart: 1320, outroOffsetFromEnd: 90, updatedAt: 1000 },
    { itemId: 'ep2', introEnd: 90, introUpdatedAt: 1500, updatedAt: 1500 }
  );
  assert.equal(mergedAB.introEnd, 90);
  assert.equal(mergedAB.outroStart, 1320);
  assert.equal(mergedAB.updatedAt, 1500);
  // 关键：未修改的遗留片尾必须显式落盘 outroUpdatedAt=1000，绝不能回退继承 updatedAt=1500
  assert.equal(mergedAB.outroUpdatedAt, 1000);

  // 设备 3 在 T=1200 清除了片尾（介于 1000 与 1500 之间）-> 合并后片尾必须保持清除，不复活
  const afterClearC = mergeSkipSegmentEntries(mergedAB, {
    itemId: 'ep3',
    outroUpdatedAt: 1200,
    updatedAt: 1200,
  });
  assert.equal(afterClearC.introEnd, 90);
  assert.equal(afterClearC.outroStart, undefined);
  assert.equal(afterClearC.outroOffsetFromEnd, undefined);
  assert.equal(afterClearC.outroUpdatedAt, 1200);

  // 对称场景 B：设备 1 遗留记录仅含 introEnd(updatedAt=1000)，设备 2 在 T=1500 新增片尾，设备 3 在 T=1200 清除片头
  const mergedIntroLegacy = mergeSkipSegmentEntries(
    { itemId: 'ep1', introEnd: 88, updatedAt: 1000 },
    { itemId: 'ep2', outroStart: 1400, outroUpdatedAt: 1500, updatedAt: 1500 }
  );
  assert.equal(mergedIntroLegacy.introUpdatedAt, 1000);
  const afterIntroClear = mergeSkipSegmentEntries(mergedIntroLegacy, {
    itemId: 'ep3',
    introUpdatedAt: 1200,
    updatedAt: 1200,
  });
  assert.equal(afterIntroClear.introEnd, undefined);
  assert.equal(afterIntroClear.outroStart, 1400);

  // 单设备多键归并场景：item_ 遗留片尾(1000) + series_ 片头(1500) + 跨服旧键在 T=1200 清除片尾（且 updatedAt=1600）
  const singleDeviceResolved = resolveSkipSegmentsForItem(
    {
      item_ep1: {
        itemId: 'ep1',
        outroStart: 1320,
        outroOffsetFromEnd: 90,
        updatedAt: 1000,
      },
      series_s1: {
        itemId: 'ep1',
        introEnd: 90,
        introUpdatedAt: 1500,
        canonicalKey: 'series:title:测试番剧',
        seriesName: '测试番剧',
        updatedAt: 1500,
      },
      series_old: {
        itemId: 'ep1',
        introEnd: 90,
        introUpdatedAt: 1500,
        outroUpdatedAt: 1200,
        canonicalKey: 'series:title:测试番剧',
        seriesName: '测试番剧',
        updatedAt: 1600,
      },
    },
    {
      Id: 'ep1',
      Type: 'Episode',
      SeriesId: 's1',
      SeriesName: '测试番剧',
    }
  );
  assert.ok(singleDeviceResolved);
  assert.equal(singleDeviceResolved.segments.introEnd, 90);
  assert.equal(singleDeviceResolved.segments.outroStart, undefined);
  assert.equal(singleDeviceResolved.segments.outroOffsetFromEnd, undefined);
});

test('seriesYear guard prevents same-title remake collisions while ignoring Episode air years and preserving backward compatibility', () => {
  // CRITICAL：仅 Series 提取 seriesYear，Episode 即使带 ProductionYear/PremiereDate 也严禁提取
  assert.equal(
    getSkipSeriesYear({
      Id: 'ser-2024',
      Type: 'Series',
      Name: '狼与香辛料',
      ProductionYear: 2024,
    }),
    2024
  );
  assert.equal(
    getSkipSeriesYear({
      Id: 'ep-s2',
      Type: 'Episode',
      SeriesId: 'ser-2008',
      SeriesName: '狼与香辛料',
      ProductionYear: 2009,
      PremiereDate: '2009-07-09T00:00:00Z',
    }),
    undefined
  );

  const skipSegments = {
    series_old_1999: {
      itemId: 'ser-1999',
      introEnd: 85,
      canonicalKey: 'series:title:全职猎人',
      seriesName: '全职猎人',
      seriesYear: 1999,
      introUpdatedAt: 3000,
      updatedAt: 3000,
    },
    series_legacy_no_year: {
      itemId: 'ser-legacy',
      introEnd: 92,
      canonicalKey: 'series:title:钢之炼金术师',
      seriesName: '钢之炼金术师',
      introUpdatedAt: 3000,
      updatedAt: 3000,
    },
  };

  // 1. 同名翻拍剧集（双方均有 seriesYear 且不同：1999 vs 2011）-> 跳过裸剧名兜底，不误匹配
  const remakeSeries = resolveSkipSegmentsForItem(skipSegments, {
    Id: 'ser-2011',
    Type: 'Series',
    Name: '全职猎人',
    ProductionYear: 2011,
  });
  assert.equal(remakeSeries, undefined);

  // 2. 同名且同年份（1999 vs 1999）-> 跨服兜底正常命中
  const sameYearSeries = resolveSkipSegmentsForItem(skipSegments, {
    Id: 'ser-1999-other-server',
    Type: 'Series',
    Name: '全职猎人',
    ProductionYear: 1999,
  });
  assert.ok(sameYearSeries);
  assert.equal(sameYearSeries.segments.introEnd, 85);

  // 3. 任一侧无 seriesYear（旧版未记录年份的条目 或 仅持 Episode 元数据）-> 保持向后兼容匹配
  const targetWithYearLegacyEntry = resolveSkipSegmentsForItem(skipSegments, {
    Id: 'ser-2009',
    Type: 'Series',
    Name: '钢之炼金术师',
    ProductionYear: 2009,
  });
  assert.ok(targetWithYearLegacyEntry);
  assert.equal(targetWithYearLegacyEntry.segments.introEnd, 92);

  const episodeWithoutSeriesYear = resolveSkipSegmentsForItem(skipSegments, {
    Id: 'ep-1',
    Type: 'Episode',
    SeriesId: 'ser-other',
    SeriesName: '全职猎人',
    ProductionYear: 2012, // 分集年份必须被忽略
  });
  assert.ok(episodeWithoutSeriesYear);
  assert.equal(episodeWithoutSeriesYear.segments.introEnd, 85);
});

test('cross-key migration preserves original field timestamps even when primary key carries an older field-clear timestamp', () => {
  // 主键 series_mig 已记录旧的片尾清除时间戳 outroUpdatedAt=1200，而单集键在 t=2000 标记了片尾
  const skipSegments = {
    series_mig: {
      itemId: 'ep-1',
      introEnd: 80,
      introUpdatedAt: 1500,
      outroUpdatedAt: 1200,
      updatedAt: 1500,
    },
    item_ep_mig: {
      itemId: 'ep_mig',
      outroStart: 1320,
      outroOffsetFromEnd: 90,
      outroUpdatedAt: 2000,
      updatedAt: 2000,
    },
  };

  const resolved = resolveSkipSegmentsForItem(skipSegments, {
    Id: 'ep_mig',
    Type: 'Episode',
    SeriesId: 'mig',
  });
  assert.ok(resolved);
  assert.equal(resolved.segments.outroStart, 1320);
  assert.equal(resolved.segments.outroOffsetFromEnd, 90);
  assert.equal(resolved.segments.outroUpdatedAt, 2000);

  // 模拟 handleMarkIntroEnd 迁移逻辑：即使 directExisting.outroUpdatedAt 已存在(1200)，仍显式保留 max(1200, 2000)=2000
  const directExisting = skipSegments.series_mig;
  const migratedOutroTs = resolved.segments.outroUpdatedAt;
  const migratedEntry = {
    ...directExisting,
    itemId: 'ep_mig',
    introEnd: 92,
    introUpdatedAt: 99999,
    outroStart: resolved.segments.outroStart,
    outroOffsetFromEnd: resolved.segments.outroOffsetFromEnd,
    outroUpdatedAt: Math.max(directExisting.outroUpdatedAt ?? 0, migratedOutroTs),
    updatedAt: 99999,
  };
  assert.equal(migratedEntry.outroUpdatedAt, 2000);

  // 另一设备在 t=2500 清除了片尾 -> 合并后片尾应被清除而不因时间戳虚高复活
  const merged = mergeSkipSegmentEntries(migratedEntry, {
    itemId: 'ep_mig',
    outroUpdatedAt: 2500,
    updatedAt: 2500,
  });
  assert.equal(merged.introEnd, 92);
  assert.equal(merged.outroStart, undefined);
  assert.equal(merged.outroOffsetFromEnd, undefined);
  assert.equal(merged.outroUpdatedAt, 2500);
});

test('per-season isolation prevents Season 2 / Specials (S0) from overwriting Season 1 while keeping legacy v1/v2 fallback for Season 1', () => {
  const s1Ep = {
    Id: 'ep-s1e1',
    Type: 'Episode',
    SeriesId: '1001',
    SeriesName: '葬送的芙莉莲',
    ParentIndexNumber: 1,
    IndexNumber: 1,
  };
  const s2Ep = {
    Id: 'ep-s2e1',
    Type: 'Episode',
    SeriesId: '1001',
    SeriesName: '葬送的芙莉莲',
    ParentIndexNumber: 2,
    IndexNumber: 1,
  };
  const spEp = {
    Id: 'ep-s0e1',
    Type: 'Episode',
    SeriesId: '1001',
    SeriesName: '葬送的芙莉莲',
    ParentIndexNumber: 0,
    SeasonName: 'Specials',
    IndexNumber: 1,
  };

  assert.equal(getSkipStorageKey(s1Ep), 'series_1001::S1');
  assert.equal(getSkipStorageKey(s2Ep), 'series_1001::S2');
  assert.equal(getSkipStorageKey(spEp), 'series_1001::S0');

  const skipSegments = {
    // 历史遗留未分季记录（无 seasonNumber / 无 ::S1 后缀）
    series_1001: {
      itemId: 'ep-legacy',
      introEnd: 88,
      outroStart: 1320,
      outroOffsetFromEnd: 90,
      canonicalKey: 'series:title:葬送的芙莉莲',
      seriesName: '葬送的芙莉莲',
      introUpdatedAt: 1000,
      outroUpdatedAt: 1000,
      updatedAt: 1000,
    },
    // 第 2 季拥有不同的 OP/ED，且修改时间更晚 (t=5000)
    'series_1001::S2': {
      itemId: 'ep-s2e1',
      introEnd: 105,
      outroStart: 1360,
      outroOffsetFromEnd: 75,
      canonicalKey: buildSkipCanonicalKey(s2Ep),
      seriesName: '葬送的芙莉莲',
      seasonNumber: 2,
      introUpdatedAt: 5000,
      outroUpdatedAt: 5000,
      updatedAt: 5000,
    },
  };

  // 1. 播放第 1 季时：命中历史遗留 series_1001 (88s)，绝不被更晚标记的第 2 季 (105s) 覆盖！
  const matchS1 = resolveSkipSegmentsForItem(skipSegments, s1Ep);
  assert.ok(matchS1);
  assert.equal(matchS1.segments.introEnd, 88);
  assert.equal(matchS1.segments.outroOffsetFromEnd, 90);
  assert.equal(matchS1.allMatchedKeys.includes('series_1001::S2'), false);

  // 2. 播放第 2 季时：仅命中 series_1001::S2 (105s)，不混入第 1 季！
  const matchS2 = resolveSkipSegmentsForItem(skipSegments, s2Ep);
  assert.ok(matchS2);
  assert.equal(matchS2.segments.introEnd, 105);
  assert.deepEqual(matchS2.allMatchedKeys, ['series_1001::S2']);

  // 3. 播放第 0 季（特别篇/OVA）时：不套用正片季 OP/ED
  const matchSp = resolveSkipSegmentsForItem(skipSegments, spEp);
  assert.equal(matchSp, undefined);
});

test('standalone scraped season Series ("第一季" vs "第二季") isolate properly and align cross-server with multi-season Series S2', () => {
  // 服务器 B 将第一季、第二季刮削为两个独立 Series（ParentIndexNumber 均为 1）
  const standaloneS1 = {
    Id: 'b-s1-ep2',
    Type: 'Episode',
    SeriesId: 'srvB_101',
    SeriesName: '凡人修仙传 第一季',
    ParentIndexNumber: 1,
  };
  const standaloneS2 = {
    Id: 'b-s2-ep2',
    Type: 'Episode',
    SeriesId: 'srvB_202',
    SeriesName: '凡人修仙传 第二季',
    ParentIndexNumber: 1,
  };
  // 服务器 A 为单剧多季结构，第二季 ParentIndexNumber 为 2
  const multiSeasonServerAS2 = {
    Id: 'a-s2-ep5',
    Type: 'Episode',
    SeriesId: 'srvA_999',
    SeriesName: '凡人修仙传',
    ParentIndexNumber: 2,
  };

  assert.equal(resolveSkipSeasonNumber(standaloneS1), 1);
  assert.equal(resolveSkipSeasonNumber(standaloneS2), 2);
  assert.equal(resolveSkipSeasonNumber(multiSeasonServerAS2), 2);

  const skipSegments = {
    [getSkipStorageKey(standaloneS1)]: {
      itemId: standaloneS1.Id,
      introEnd: 90,
      canonicalKey: buildSkipCanonicalKey(standaloneS1),
      seriesName: '凡人修仙传',
      seasonNumber: 1,
      introUpdatedAt: 2000,
      updatedAt: 2000,
    },
    [getSkipStorageKey(standaloneS2)]: {
      itemId: standaloneS2.Id,
      introEnd: 112,
      canonicalKey: buildSkipCanonicalKey(standaloneS2),
      seriesName: '凡人修仙传',
      seasonNumber: 2,
      introUpdatedAt: 4000,
      updatedAt: 4000,
    },
  };

  // 独立第一季不被独立第二季覆盖
  const resS1 = resolveSkipSegmentsForItem(skipSegments, standaloneS1);
  assert.ok(resS1);
  assert.equal(resS1.segments.introEnd, 90);
  assert.deepEqual(resS1.allMatchedKeys, ['series_srvB_101::S1']);

  // 另一台服务器的多季结构 S2 能跨服自动复用独立第二季的标记
  const resCrossServerS2 = resolveSkipSegmentsForItem(skipSegments, multiSeasonServerAS2);
  assert.ok(resCrossServerS2);
  assert.equal(resCrossServerS2.segments.introEnd, 112);
});

test('cross-server Series ProviderIds match across completely different language titles while respecting season isolation', () => {
  const serverAEnEp = {
    Id: 'en-ep1',
    Type: 'Episode',
    SeriesId: 'en-100',
    SeriesName: "Frieren: Beyond Journey's End",
    ParentIndexNumber: 1,
  };
  const serverAContext = {
    seriesProviderIds: { tmdb: '209867', tvdb: '424536' },
    seriesYear: 2023,
  };

  const skipSegments = {
    [getSkipStorageKey(serverAEnEp)]: {
      itemId: serverAEnEp.Id,
      introEnd: 94,
      outroStart: 1330,
      outroOffsetFromEnd: 90,
      canonicalKey: buildSkipCanonicalKey(serverAEnEp, serverAContext),
      seriesName: 'frierenbeyondjourneysend',
      seasonNumber: 1,
      seriesProviderIds: serverAContext.seriesProviderIds,
      seriesYear: 2023,
      introUpdatedAt: 6000,
      outroUpdatedAt: 6000,
      updatedAt: 6000,
    },
  };

  // 设备 B 连接中文刮削服（剧名与英文完全不同，但 TMDB ID 一致）
  const serverBZhS1 = {
    Id: 'zh-ep3',
    Type: 'Episode',
    SeriesId: 'zh-888',
    SeriesName: '葬送的芙莉莲',
    ParentIndexNumber: 1,
  };
  const matched = resolveSkipSegmentsForItem(skipSegments, serverBZhS1, {
    seriesProviderIds: { tmdb: '209867' },
  });
  assert.ok(matched);
  assert.equal(matched.segments.introEnd, 94);
  assert.equal(matched.segments.outroOffsetFromEnd, 90);

  // 同 TMDB ID 的第 2 季不会误套用第 1 季片头
  const serverBZhS2 = { ...serverBZhS1, Id: 'zh-s2e1', ParentIndexNumber: 2 };
  assert.equal(
    resolveSkipSegmentsForItem(skipSegments, serverBZhS2, {
      seriesProviderIds: { tmdb: '209867' },
    }),
    undefined
  );
});

test('unscraped folder Video episodes share skip segments across episodes without colliding standalone movies in a shared folder', () => {
  const folderEp1 = {
    Id: 'vid-101',
    Type: 'Video',
    ParentId: 'folder-anime',
    Name: '[ANi] 胆大党 - 01 [1080P][Baha].mkv',
  };
  const folderEp2 = {
    Id: 'vid-102',
    Type: 'Video',
    ParentId: 'folder-anime',
    Name: '[ANi] 胆大党 - 02 [1080P][Baha].mkv',
  };

  assert.ok(extractEpisodicVideoInfo(folderEp1));
  assert.equal(isSkipSeriesLikeItem(folderEp1), true);
  assert.equal(getSkipStorageKey(folderEp1), getSkipStorageKey(folderEp2));

  const segments = {
    [getSkipStorageKey(folderEp1)]: {
      itemId: folderEp1.Id,
      introEnd: 90,
      outroStart: 1350,
      outroOffsetFromEnd: 90,
      canonicalKey: buildSkipCanonicalKey(folderEp1),
      seriesName: '胆大党',
      introUpdatedAt: 3000,
      outroUpdatedAt: 3000,
      updatedAt: 3000,
    },
  };
  const ep2Match = resolveSkipSegmentsForItem(segments, folderEp2);
  assert.ok(ep2Match);
  assert.equal(ep2Match.segments.introEnd, 90);
  assert.equal(ep2Match.segments.outroOffsetFromEnd, 90);

  // 同一文件夹下的多部独立电影（无分集号特征）必须严格按单文件 item_<Id> 隔离
  const movieA = {
    Id: 'mv-a',
    Type: 'Video',
    ParentId: 'folder-movies',
    Name: 'Inception (2010) 2160p.mkv',
  };
  const movieB = {
    Id: 'mv-b',
    Type: 'Video',
    ParentId: 'folder-movies',
    Name: 'Interstellar (2014) 2160p.mkv',
  };
  assert.equal(isSkipSeriesLikeItem(movieA), false);
  assert.equal(getSkipStorageKey(movieA), 'item_mv-a');
  assert.equal(getSkipStorageKey(movieB), 'item_mv-b');
});
