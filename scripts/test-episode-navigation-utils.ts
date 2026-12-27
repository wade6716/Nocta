import test from 'node:test';
import assert from 'node:assert/strict';
import type { EmbyItem } from '../src/api/embyClient';
import {
  findCurrentEpisodeIndex,
  findNextSeason,
  formatEpisodeShortLabel,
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
