import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareFavoriteWatchlistItems,
  comparePlaybackActivity,
  isItemInProgress,
  isItemNextUp,
  isNewlyAddedNextUp,
  mergeContinueWatchingForHome,
  mergeServerPlaybackHistory,
} from '../src/utils/continueWatchingUtils.ts';

test('mergeServerPlaybackHistory prioritizes Resume > NextUp > RecentlyPlayed within the same series', () => {
  const resumeEp = {
    Id: 'ep-s1-e5',
    Name: '第5集',
    Type: 'Episode',
    SeriesId: 'series-a',
    SeriesName: '剧集 A',
    UserData: {
      PlaybackPositionTicks: 600_000_000,
      Played: false,
      LastPlayedDate: '2026-12-19T12:00:00Z',
    },
  };
  const nextUpForA = {
    Id: 'ep-s1-e6',
    Name: '第6集',
    Type: 'Episode',
    SeriesId: 'series-a',
    SeriesName: '剧集 A',
    DateCreated: '2026-12-20T08:00:00Z',
    UserData: { Played: false },
  };
  const nextUpForB = {
    Id: 'ep-b-11',
    Name: '第11集',
    Type: 'Episode',
    SeriesId: 'series-b',
    SeriesName: '连载剧 B',
    DateCreated: '2026-12-20T09:00:00Z',
    UserData: { Played: false },
  };
  const recentOldEpForB = {
    Id: 'ep-b-10',
    Name: '第10集',
    Type: 'Episode',
    SeriesId: 'series-b',
    SeriesName: '连载剧 B',
    UserData: {
      Played: true,
      LastPlayedDate: '2026-12-13T10:00:00Z',
    },
  };

  const merged = mergeServerPlaybackHistory({
    resumeItems: [resumeEp],
    nextUpItems: [nextUpForA, nextUpForB],
    recentlyPlayedItems: [recentOldEpForB],
  });

  // 连载剧 B 今天新入库第11集，应替代旧的第10集，并凭借 DateCreated 浮到最前
  assert.equal(merged.length, 2);
  assert.equal(merged[0].Id, 'ep-b-11');
  assert.equal(isItemNextUp(merged[0]), true);
  assert.equal(merged[0].UserData?.LastPlayedDate, '2026-12-13T10:00:00Z');
  assert.equal(merged[0].ActivityDate, '2026-12-20T09:00:00Z');

  // 剧集 A 保留断点第5集，不被 NextUp 第6集覆盖
  assert.equal(merged[1].Id, 'ep-s1-e5');
  assert.equal(isItemInProgress(merged[1]), true);
  assert.equal(isItemNextUp(merged[1]), false);
});

test('mergeContinueWatchingForHome promotes newly aired NextUp episodes above older resumes', () => {
  const olderResumeMovie = {
    Id: 'movie-1',
    Name: '电影 1',
    Type: 'Movie',
    UserData: {
      PlaybackPositionTicks: 900_000_000,
      Played: false,
      LastPlayedDate: '2026-12-18T12:00:00Z',
    },
  };
  const newlyReleasedNextUp = {
    Id: 'ep-c-12',
    Name: '第12集',
    Type: 'Episode',
    SeriesId: 'series-c',
    SeriesName: '追更剧 C',
    DateCreated: '2026-12-20T02:00:00Z',
    UserData: { Played: false },
  };
  const oldPlayedC = {
    Id: 'ep-c-11',
    Name: '第11集',
    Type: 'Episode',
    SeriesId: 'series-c',
    SeriesName: '追更剧 C',
    UserData: {
      Played: true,
      LastPlayedDate: '2026-12-13T02:00:00Z',
    },
  };
  const catalogNextUp = {
    Id: 'ep-d-2',
    Name: '第2集',
    Type: 'Episode',
    SeriesId: 'series-d',
    SeriesName: '老剧 D',
    DateCreated: '2023-01-01T00:00:00Z',
    UserData: { Played: false },
  };
  const justFinishedD1 = {
    Id: 'ep-d-1',
    Name: '第1集',
    Type: 'Episode',
    SeriesId: 'series-d',
    SeriesName: '老剧 D',
    UserData: {
      Played: true,
      LastPlayedDate: '2026-12-20T05:00:00Z',
    },
  };

  const homeList = mergeContinueWatchingForHome({
    resumeItems: [olderResumeMovie],
    nextUpItems: [newlyReleasedNextUp, catalogNextUp],
    recentlyPlayedItems: [oldPlayedC, justFinishedD1],
  });

  // 刚看完老剧 D 第1集（05:00）最先 -> 追更剧 C 新入库第12集（02:00）其次 -> 18日的电影断点在后
  assert.deepEqual(
    homeList.map((it) => it.Id),
    ['ep-d-2', 'ep-c-12', 'movie-1']
  );

  const nowMs = Date.parse('2026-12-20T10:00:00Z');
  // 老剧 D 的第2集是 2023 年入库的，不应误报为「新集更新」
  assert.equal(isNewlyAddedNextUp(homeList[0], nowMs), false);
  // 追更剧 C 的第12集是今天入库且晚于上次观看，应标为「新集更新」
  assert.equal(isNewlyAddedNextUp(homeList[1], nowMs), true);
});

test('mergeContinueWatchingForHome falls back to recentlyPlayedItems only when Resume and NextUp are both empty', () => {
  const finishedMovie = {
    Id: 'movie-done',
    Name: '已看完电影',
    Type: 'Movie',
    UserData: { Played: true, LastPlayedDate: '2026-12-19T00:00:00Z' },
  };

  const fallback = mergeContinueWatchingForHome({
    resumeItems: [],
    nextUpItems: [],
    recentlyPlayedItems: [finishedMovie],
  });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].Id, 'movie-done');
  assert.equal(isItemNextUp(fallback[0]), false);
});

test('compareFavoriteWatchlistItems ranks series with unwatched episodes first, followed by unwatched movies, continuing caught-up series, and finished items', () => {
  const items = [
    {
      Id: 'done-series',
      Name: '完结已看完',
      Type: 'Series',
      Status: 'Ended',
      DateCreated: '2026-12-20T09:00:00Z',
      UserData: { UnplayedItemCount: 0, Played: true },
    },
    {
      Id: 'continuing-caught-up',
      Name: '连载已追平',
      Type: 'Series',
      Status: 'Continuing',
      DateCreated: '2026-12-19T09:00:00Z',
      UserData: { UnplayedItemCount: 0, Played: true },
    },
    {
      Id: 'unwatched-movie',
      Name: '待看电影',
      Type: 'Movie',
      DateCreated: '2026-12-18T09:00:00Z',
      UserData: { Played: false },
    },
    {
      Id: 'series-updated',
      Name: '更新2集待看',
      Type: 'Series',
      Status: 'Continuing',
      DateCreated: '2026-12-20T01:00:00Z',
      UserData: { UnplayedItemCount: 2, Played: false },
    },
  ];

  const sorted = [...items].sort(compareFavoriteWatchlistItems);
  assert.deepEqual(
    sorted.map((it) => it.Id),
    ['series-updated', 'unwatched-movie', 'continuing-caught-up', 'done-series']
  );
});

test('comparePlaybackActivity places undated resumable items ahead of dated completed items', () => {
  const undatedResume = {
    Id: 'res-no-date',
    Name: '无时间断点',
    Type: 'Movie',
    UserData: { PlaybackPositionTicks: 100_000_000, Played: false },
  };
  const datedFinished = {
    Id: 'done-dated',
    Name: '已看完',
    Type: 'Movie',
    UserData: { Played: true, LastPlayedDate: '2026-12-20T10:00:00Z' },
  };

  assert.equal(comparePlaybackActivity(undatedResume, datedFinished) < 0, true);
});
