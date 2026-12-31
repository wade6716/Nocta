import test from 'node:test';
import assert from 'node:assert/strict';
import type { EmbyItem } from '../src/api/embyClient';
import {
  filterEpisodesForPlaybackSeason,
  findCurrentEpisodeIndex,
  findNextSeason,
  formatEpisodeShortLabel,
  isSameEpisodeSlot,
  pickMatchingSeason,
  resolveAdjacentEpisodes,
} from '../src/player/episodeNavigationUtils';

function makeSeason(id: string, indexNumber?: number, name?: string): EmbyItem {
  return {
    Id: id,
    Name: name || (indexNumber !== undefined ? `第 ${indexNumber} 季` : 'Season'),
    Type: 'Season',
    IndexNumber: indexNumber,
  };
}

function makeEpisode(
  id: string,
  indexNumber: number,
  parentIndexNumber = 1,
  extra: Partial<EmbyItem> = {}
): EmbyItem {
  return {
    Id: id,
    Name: extra.Name || `第 ${indexNumber} 集标题`,
    Type: 'Episode',
    SeriesId: 'series-1',
    SeasonId: extra.SeasonId ?? `season-${parentIndexNumber}`,
    IndexNumber: indexNumber,
    ParentIndexNumber: parentIndexNumber,
    ...extra,
  };
}

test('pickMatchingSeason prefers SeasonId, falls back to ParentIndexNumber, skips Season 0 Specials', () => {
  const s0 = makeSeason('s0', 0, '特别篇');
  const s1 = makeSeason('s1', 1, '第 1 季');
  const s2 = makeSeason('s2', 2, '第 2 季');

  // 1. 精确匹配 SeasonId
  assert.equal(pickMatchingSeason([s0, s1, s2], makeEpisode('e2', 1, 2, { SeasonId: 's2' }))?.Id, 's2');

  // 2. 缺失 SeasonId 时按 ParentIndexNumber 匹配，不误落到 s0
  assert.equal(
    pickMatchingSeason([s0, s1, s2], makeEpisode('e2', 1, 2, { SeasonId: undefined }))?.Id,
    's2'
  );

  // 3. 均缺失时跳过第 0 季特别篇，优先选正片第 1 季
  assert.equal(
    pickMatchingSeason([s0, s1, s2], { Id: 'ep-x', Name: 'X', Type: 'Episode' })?.Id,
    's1'
  );
});

test('findNextSeason advances to next regular season and never jumps from or into Specials', () => {
  const s0 = makeSeason('s0', 0, '特别篇');
  const s1 = makeSeason('s1', 1);
  const s2 = makeSeason('s2', 2);
  const s3 = makeSeason('s3', 3);

  assert.equal(findNextSeason([s0, s1, s2, s3], s1, makeEpisode('e12', 12, 1))?.Id, 's2');
  assert.equal(findNextSeason([s0, s1, s2, s3], s3, makeEpisode('e12', 12, 3)), null);
  assert.equal(findNextSeason([s0, s1, s2], s0, makeEpisode('sp1', 1, 0, { SeasonId: 's0' })), null);
});

test('findCurrentEpisodeIndex and resolveAdjacentEpisodes handle multi-version IDs and cross-season next', () => {
  const ep1 = makeEpisode('ep-1-1080p', 1, 1, {
    MediaSources: [
      { Id: 'ep-1-1080p', Name: '1080P' },
      { Id: 'ep-1-4k', Name: '4K' },
    ],
  });
  const ep2a = makeEpisode('ep-2-1080p', 2, 1);
  const ep2b = makeEpisode('ep-2-4k', 2, 1);
  const ep3 = makeEpisode('ep-3-1080p', 3, 1);
  const s2e1 = makeEpisode('s2-ep-1', 1, 2, { SeasonId: 'season-2', Name: '新篇章' });

  // 1. 当前播放的是合并多版本的次源 ID（ep-1-4k）仍应正确命中 ep1 并给出 ep2a 作为下一集
  const playingMergedAlt = makeEpisode('ep-1-4k', 1, 1);
  assert.equal(findCurrentEpisodeIndex([ep1, ep2a, ep2b, ep3], playingMergedAlt), 0);
  const adj1 = resolveAdjacentEpisodes([ep1, ep2a, ep2b, ep3], playingMergedAlt);
  assert.equal(adj1.prevEpisode, null);
  assert.equal(adj1.nextEpisode?.Id, 'ep-2-1080p');

  // 2. 当前播放 ep2a，同集多版本 ep2b 应被跳过，直接定位到 ep3
  const adj2 = resolveAdjacentEpisodes([ep1, ep2a, ep2b, ep3], ep2a);
  assert.equal(adj2.prevEpisode?.Id, 'ep-1-1080p');
  assert.equal(adj2.nextEpisode?.Id, 'ep-3-1080p');

  // 3. 当前是本季最后一集 ep3，自动衔接下一季首集 s2e1
  const adj3 = resolveAdjacentEpisodes([ep1, ep2a, ep2b, ep3], ep3, s2e1);
  assert.equal(adj3.nextEpisode?.Id, 's2-ep-1');
  assert.equal(formatEpisodeShortLabel(s2e1, ep3), '第 2 季 第 1 集 · 新篇章');
  assert.equal(formatEpisodeShortLabel(ep2a, ep1), '第 2 集 · 第 2 集标题');
});

test('findNextSeason never jumps backwards on unsorted seasons or into unnumbered extras', () => {
  const s1 = makeSeason('s1', 1);
  const s2 = makeSeason('s2', 2);
  const s3 = makeSeason('s3', 3);
  const unnumberedExtras = makeSeason('extras', undefined, '花絮');

  // 1. 乱序季列表 [s1, s3, s2] 下，第 3 季大结局后严禁倒跳回第 2 季
  assert.equal(findNextSeason([s1, s3, s2], s3, makeEpisode('e12', 12, 3)), null);
  assert.equal(findNextSeason([s1, s3, s2], s1, makeEpisode('e12', 12, 1))?.Id, 's2');

  // 2. 末季后存在无编号虚拟季（IndexNumber: undefined）时严禁误跳入
  assert.equal(
    findNextSeason([s1, s2, unnumberedExtras], s2, makeEpisode('e12', 12, 2)),
    null
  );

  // 3. 仅当当前季本身无编号（currentSeasonNumber === null）时才使用数组顺序兜底，且仍跳过第 0 季特别篇
  const unnumberedA = makeSeason('part-a', undefined, '上篇');
  const unnumberedB = makeSeason('part-b', undefined, '下篇');
  const s0 = makeSeason('s0', 0, '特别篇');
  assert.equal(
    findNextSeason(
      [unnumberedA, s0, unnumberedB],
      unnumberedA,
      { Id: 'ep-a', Name: 'A', Type: 'Episode', SeasonId: 'part-a' }
    )?.Id,
    'part-b'
  );
});

test('isSameEpisodeSlot and findCurrentEpisodeIndex distinguish episodes across differing SeasonIds when ParentIndexNumber is missing', () => {
  const s1e1 = makeEpisode('s1-e1', 1, 1, {
    SeasonId: 'season-1',
    ParentIndexNumber: undefined,
  });
  const s2e1 = makeEpisode('s2-e1', 1, 2, {
    SeasonId: 'season-2',
    ParentIndexNumber: undefined,
  });
  const s1e1Dup = makeEpisode('s1-e1-4k', 1, 1, {
    SeasonId: 'season-1',
    ParentIndexNumber: undefined,
  });

  assert.equal(isSameEpisodeSlot(s1e1, s2e1), false);
  assert.equal(isSameEpisodeSlot(s1e1, s1e1Dup), true);
  assert.equal(findCurrentEpisodeIndex([s1e1, s2e1], s2e1), 1);

  const adj = resolveAdjacentEpisodes([s1e1, s2e1], s1e1);
  assert.equal(adj.nextEpisode?.Id, 's2-e1');
});

test('filterEpisodesForPlaybackSeason isolates Specials and multi-season episodes when matchSeason is null', () => {
  const sp1 = makeEpisode('sp-1', 1, 0, { SeasonId: 'season-0' });
  const sp2 = makeEpisode('sp-2', 2, 0, { SeasonId: 'season-0' });
  const s1e1 = makeEpisode('s1-1', 1, 1, { SeasonId: 'season-1' });
  const s1e2 = makeEpisode('s1-2', 2, 1, { SeasonId: 'season-1' });
  const s2e1 = makeEpisode('s2-1', 1, 2, { SeasonId: 'season-2' });
  const all = [sp1, sp2, s1e1, s1e2, s2e1];

  // 1. matchSeason 为 null 且当前播放第 0 季特别篇 -> 仅保留第 0 季，绝不续播跳入第 1 季正片
  const spFiltered = filterEpisodesForPlaybackSeason(all, sp2, null);
  assert.deepEqual(
    spFiltered.map((e) => e.Id),
    ['sp-1', 'sp-2']
  );
  assert.equal(resolveAdjacentEpisodes(spFiltered, sp2).nextEpisode, null);

  // 2. matchSeason 为 null 且仅有 ParentIndexNumber（缺 SeasonId）-> 仍按季号隔离
  const noSeasonIdS1E1 = makeEpisode('s1-a', 1, 1, { SeasonId: undefined });
  const noSeasonIdS1E2 = makeEpisode('s1-b', 2, 1, { SeasonId: undefined });
  const noSeasonIdSp1 = makeEpisode('sp-a', 1, 0, { SeasonId: undefined });
  const filteredByNum = filterEpisodesForPlaybackSeason(
    [noSeasonIdSp1, noSeasonIdS1E1, noSeasonIdS1E2],
    noSeasonIdS1E1,
    null
  );
  assert.deepEqual(
    filteredByNum.map((e) => e.Id),
    ['s1-a', 's1-b']
  );
});

test('filterEpisodesForPlaybackSeason filters by matchSeason when present and falls back to allEpisodes when empty', () => {
  const s1 = makeSeason('season-1', 1);
  const s3 = makeSeason('season-3', 3);
  const sp1 = makeEpisode('sp-1', 1, 0, { SeasonId: 'season-0' });
  const s1e1 = makeEpisode('s1-1', 1, 1, { SeasonId: 'season-1' });
  const s1e2 = makeEpisode('s1-2', 2, 1, { SeasonId: undefined });
  const s2e1 = makeEpisode('s2-1', 1, 2, { SeasonId: 'season-2' });
  const all = [sp1, s1e1, s1e2, s2e1];

  // 1. matchSeason !== null 时同时匹配 SeasonId 与 ParentIndexNumber
  const matchedS1 = filterEpisodesForPlaybackSeason(all, s1e1, s1);
  assert.deepEqual(
    matchedS1.map((e) => e.Id),
    ['s1-1', 's1-2']
  );

  // 2. matchSeason 不命中任何分集时安全回退到 allEpisodes，避免播放队列被掏空
  const fallbackAll = filterEpisodesForPlaybackSeason(all, s1e1, s3);
  assert.deepEqual(
    fallbackAll.map((e) => e.Id),
    ['sp-1', 's1-1', 's1-2', 's2-1']
  );
});

test('isSameEpisodeSlot handles symmetric currentItem.MediaSources matching', () => {
  const mergedCurrent = makeEpisode('ep-1-1080p', 1, 1, {
    MediaSources: [
      { Id: 'ep-1-1080p', Name: '1080P' },
      { Id: 'ep-1-4k', Name: '4K' },
    ],
  });
  const unmergedAltCandidate: EmbyItem = {
    Id: 'ep-1-4k',
    Name: '4K 版',
    Type: 'Episode',
    SeriesId: 'series-1',
  };

  assert.equal(isSameEpisodeSlot(mergedCurrent, unmergedAltCandidate), true);
  assert.equal(isSameEpisodeSlot(unmergedAltCandidate, mergedCurrent), true);
});

test('formatEpisodeShortLabel formats Specials without showing Season 0 prefix', () => {
  const s1e12 = makeEpisode('s1-12', 12, 1, { SeasonId: 'season-1' });
  const sp1 = makeEpisode('sp-1', 1, 0, { SeasonId: 'season-0', Name: 'OVA 番外篇' });
  const sp0 = makeEpisode('sp-0', 0, 0, { SeasonId: 'season-0', Name: '总集篇' });

  // 特别篇不加「第 0 季」前缀
  assert.equal(formatEpisodeShortLabel(sp1, s1e12), '第 1 集 · OVA 番外篇');
  // IndexNumber === 0 时直接展示名称
  assert.equal(formatEpisodeShortLabel(sp0, sp1), '总集篇');
});
