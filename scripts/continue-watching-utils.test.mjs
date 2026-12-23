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
  parseIsoTimestampMs,
} from '../src/utils/continueWatchingUtils.ts';

test('mergeServerPlaybackHistory prioritizes Resume > NextUp > RecentlyPlayed within the same series and sorts strictly by LastPlayedDate', () => {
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

  // 剧集 A 最近播放（12-19）排在最前，且保留断点第5集，不被 NextUp 第6集覆盖
  assert.equal(merged.length, 2);
  assert.equal(merged[0].Id, 'ep-s1-e5');
  assert.equal(isItemInProgress(merged[0]), true);
  assert.equal(isItemNextUp(merged[0]), false);

  // 连载剧 B 保留待播下一集第11集，继承上次播放时间（12-13），不会因新集入库 DateCreated 顶到 12-19 前面
  assert.equal(merged[1].Id, 'ep-b-11');
  assert.equal(isItemNextUp(merged[1]), true);
  assert.equal(merged[1].UserData?.LastPlayedDate, '2026-12-13T10:00:00Z');
  assert.equal(merged[1].ActivityDate, '2026-12-13T10:00:00Z');
});

test('multi-server mixed sorting orders all servers strictly by LastPlayedDate descending without letting old server items jump to top', () => {
  const serverAItems = mergeServerPlaybackHistory({
    resumeItems: [
      {
        Id: 'srv-a-old-undated-resume',
        Name: 'A服无时间老断点',
        Type: 'Movie',
        UserData: {
          PlaybackPositionTicks: 300_000_000,
          Played: false,
        },
      },
      {
        Id: 'srv-a-minvalue-resume',
        Name: 'A服零值时间老断点',
        Type: 'Movie',
        UserData: {
          PlaybackPositionTicks: 200_000_000,
          Played: false,
          LastPlayedDate: '0001-01-01T00:00:00.0000000Z',
        },
      },
      {
        Id: 'srv-a-recent-resume',
        Name: 'A服昨天的电影',
        Type: 'Movie',
        UserData: {
          PlaybackPositionTicks: 500_000_000,
          Played: false,
          LastPlayedDate: '2026-12-22T20:00:00Z',
        },
      },
    ],
    nextUpItems: [
      {
        Id: 'srv-a-old-series-nextup',
        Name: '第2集',
        Type: 'Episode',
        SeriesId: 'old-series',
        SeriesName: 'A服一年前弃剧(今日刷新strm)',
        DateCreated: '2026-12-23T11:00:00Z',
        UserData: { Played: false },
      },
    ],
    recentlyPlayedItems: [
      {
        Id: 'srv-a-old-series-ep1',
        Name: '第1集',
        Type: 'Episode',
        SeriesId: 'old-series',
        SeriesName: 'A服一年前弃剧(今日刷新strm)',
        UserData: {
          Played: true,
          LastPlayedDate: '2025-11-01T10:00:00Z',
        },
      },
    ],
  });

  const serverBItems = mergeServerPlaybackHistory({
    resumeItems: [
      {
        Id: 'srv-b-just-watched',
        Name: '第8集',
        Type: 'Episode',
        SeriesId: 'hot-drama-b',
        SeriesName: 'B服刚在看的剧',
        UserData: {
          PlaybackPositionTicks: 1_200_000_000,
          Played: false,
          LastPlayedDate: '2026-12-23T12:10:00Z',
        },
      },
    ],
    nextUpItems: [
      {
        Id: 'srv-b-finished-ep3-nextup',
        Name: '第4集',
        Type: 'Episode',
        SeriesId: 'series-b2',
        SeriesName: 'B服两小时前刚看完一集',
        DateCreated: '2024-05-01T00:00:00Z',
        UserData: { Played: false },
      },
    ],
    recentlyPlayedItems: [
      {
        Id: 'srv-b-finished-ep3',
        Name: '第3集',
        Type: 'Episode',
        SeriesId: 'series-b2',
        SeriesName: 'B服两小时前刚看完一集',
        UserData: {
          Played: true,
          LastPlayedDate: '2026-12-23T10:00:00Z',
        },
      },
    ],
  });

  const combined = [...serverAItems, ...serverBItems].sort(comparePlaybackActivity);
  assert.deepEqual(
    combined.map((it) => it.Id),
    [
      'srv-b-just-watched', // 2026-12-23 12:10
      'srv-b-finished-ep3-nextup', // 2026-12-23 10:00 (inherited from ep3)
      'srv-a-recent-resume', // 2026-12-22 20:00
      'srv-a-old-series-nextup', // 2025-11-01 10:00 (NOT bumped by 2026-12-23 DateCreated)
      'srv-a-old-undated-resume', // undated (ms = 0)
      'srv-a-minvalue-resume', // .NET MinValue (ms = 0)
    ]
  );
});

test('mergeContinueWatchingForHome sorts strictly by LastPlayedDate while preserving isNewlyAddedNextUp badge detection', () => {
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

  // 严格按播放时间由近到远：刚看完老剧 D 第1集（12-20）-> 18日电影断点（12-18）-> 13日看过的追更剧 C（12-13）
  assert.deepEqual(
    homeList.map((it) => it.Id),
    ['ep-d-2', 'movie-1', 'ep-c-12']
  );

  const nowMs = Date.parse('2026-12-20T10:00:00Z');
  // 老剧 D 的第2集是 2023 年入库的，不应误报为「新集更新」
  assert.equal(isNewlyAddedNextUp(homeList[0], nowMs), false);
  // 追更剧 C 的第12集是今天入库且晚于上次观看，仍保留「新集更新」徽章识别
  assert.equal(isNewlyAddedNextUp(homeList[2], nowMs), true);
});

test('mergeContinueWatchingForHome enriches undated resume item from recentlyPlayedItems by Id', () => {
  const resumeMissingDate = {
    Id: 'movie-recent',
    Name: '刚看的电影',
    Type: 'Movie',
    UserData: { PlaybackPositionTicks: 500_000_000, Played: false },
  };
  const olderResume = {
    Id: 'movie-older',
    Name: '昨天的电影',
    Type: 'Movie',
    UserData: {
      PlaybackPositionTicks: 500_000_000,
      Played: false,
      LastPlayedDate: '2026-12-22T10:00:00Z',
    },
  };
  const recentWithDate = {
    Id: 'movie-recent',
    Name: '刚看的电影',
    Type: 'Movie',
    UserData: {
      PlaybackPositionTicks: 500_000_000,
      Played: false,
      LastPlayedDate: '2026-12-23T10:00:00Z',
    },
  };

  const homeList = mergeContinueWatchingForHome({
    resumeItems: [olderResume, resumeMissingDate],
    nextUpItems: [],
    recentlyPlayedItems: [recentWithDate],
  });

  assert.deepEqual(
    homeList.map((it) => it.Id),
    ['movie-recent', 'movie-older']
  );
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

test('comparePlaybackActivity places dated items ahead of undated resumable items and ignores stale cached ActivityDate', () => {
  const undatedResume = {
    Id: 'res-no-date',
    Name: '无时间断点',
    Type: 'Movie',
    UserData: { PlaybackPositionTicks: 100_000_000, Played: false },
  };
  const undatedNextUp = {
    Id: 'nextup-no-date',
    Name: '无时间下一集',
    Type: 'Episode',
    IsNextUp: true,
    DateCreated: '2026-12-23T12:00:00Z',
    // 模拟旧版本磁盘缓存遗留的污染 ActivityDate
    ActivityDate: '2026-12-23T12:00:00Z',
    UserData: { Played: false },
  };
  const datedFinished = {
    Id: 'done-dated',
    Name: '已看完',
    Type: 'Movie',
    UserData: { Played: true, LastPlayedDate: '2026-12-20T10:00:00Z' },
  };

  assert.equal(comparePlaybackActivity(datedFinished, undatedResume) < 0, true);
  assert.equal(comparePlaybackActivity(datedFinished, undatedNextUp) < 0, true);
  // 同为缺失播放时间时，仍保持进行中断点 > 待播下一集
  assert.equal(comparePlaybackActivity(undatedResume, undatedNextUp) < 0, true);
  // .NET DateTime.MinValue 应解析为 0
  assert.equal(parseIsoTimestampMs('0001-01-01T00:00:00.0000000Z'), 0);
});

test('mergeServerPlaybackHistory caps distinct recent items via maxRecentItems while using full recent history for NextUp timestamps', () => {
  const recentItems = [
    {
      Id: 'binge-e3',
      Name: '第3集',
      Type: 'Episode',
      SeriesId: 's-binge',
      SeriesName: '刷剧',
      UserData: { Played: true, LastPlayedDate: '2026-12-23T12:00:00Z' },
    },
    {
      Id: 'binge-e2',
      Name: '第2集',
      Type: 'Episode',
      SeriesId: 's-binge',
      SeriesName: '刷剧',
      UserData: { Played: true, LastPlayedDate: '2026-12-23T11:00:00Z' },
    },
    {
      Id: 'older-show-e1',
      Name: '第1集',
      Type: 'Episode',
      SeriesId: 's-older',
      SeriesName: '前天看的剧',
      UserData: { Played: true, LastPlayedDate: '2026-12-21T10:00:00Z' },
    },
    {
      Id: 'ancient-movie',
      Name: '更早的电影',
      Type: 'Movie',
      UserData: { Played: true, LastPlayedDate: '2025-01-01T10:00:00Z' },
    },
  ];
  const nextUpItems = [
    {
      Id: 'older-show-e2',
      Name: '第2集',
      Type: 'Episode',
      SeriesId: 's-older',
      SeriesName: '前天看的剧',
      UserData: { Played: false },
    },
  ];

  const merged = mergeServerPlaybackHistory({
    resumeItems: [],
    nextUpItems,
    recentlyPlayedItems: recentItems,
    maxRecentItems: 2,
  });

  // ancient-movie 超出 maxRecentItems=2 被截断，但 older-show-e2 依然通过全量 recentItems 拿到了 12-21 的 LastPlayedDate
  assert.deepEqual(
    merged.map((it) => it.Id),
    ['binge-e3', 'older-show-e2']
  );
  assert.equal(merged[1].UserData?.LastPlayedDate, '2026-12-21T10:00:00Z');
});
