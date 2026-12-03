import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCanonicalMediaKey,
  buildWatchRecordFromItem,
  collectCanonicalRecordKeys,
  evaluateDetailResumeSuggestion,
  evaluatePlayerResumeSuggestion,
  extractCanonicalProviderIds,
  findMatchingWatchRecord,
  mergeWatchHistoryLedgers,
  normalizeMediaTitle,
  normalizePlaybackSyncSettings,
  upsertWatchRecordInLedger,
} from '../src/services/watchHistoryLedger.ts';

const TICKS = 10_000_000;

test('buildCanonicalMediaKey prioritizes external ProviderIds and falls back to normalized title + year', () => {
  const ids = extractCanonicalProviderIds({
    Imdb: ' TT0944947 ',
    TheMovieDb: '1399',
    TVDB: '121361',
  });
  assert.equal(
    buildCanonicalMediaKey({ mediaKind: 'Episode', providerIds: ids, title: '权力的游戏', productionYear: 2011 }),
    'series:tmdb:1399'
  );

  assert.equal(normalizeMediaTitle('进击的巨人 第4季 (2020)'), '进击的巨人');
  assert.equal(
    buildCanonicalMediaKey({ mediaKind: 'Movie', providerIds: {}, title: 'Dune: Part Two (2024)', productionYear: 2024 }),
    'movie:title:duneparttwo:2024'
  );
});

test('findMatchingWatchRecord matches across different ProviderIds and rejects conflicting IDs on title fallback', () => {
  const records = {
    'series:tmdb:1399': {
      key: 'series:tmdb:1399',
      mediaKind: 'Episode',
      title: '权力的游戏',
      originalTitle: 'Game of Thrones',
      productionYear: 2011,
      providerIds: { tmdb: '1399', imdb: 'tt0944947' },
      seasonNumber: 1,
      episodeNumber: 5,
      positionSeconds: 900,
      played: false,
      sourceServerName: '主服',
      sourceServerKey: 'https://a.example___u1',
      updatedAt: 5000,
    },
    'movie:tmdb:11111': {
      key: 'movie:tmdb:11111',
      mediaKind: 'Movie',
      title: '同名电影',
      productionYear: 2024,
      providerIds: { tmdb: '11111' },
      positionSeconds: 1200,
      played: false,
      sourceServerName: '主服',
      sourceServerKey: 'https://a.example___u1',
      updatedAt: 5000,
    },
  };

  // B 服只有 IMDb ID，没有 TMDB ID，也能跨 ID 瞬间命中
  const crossIdHit = findMatchingWatchRecord(records, {
    mediaKind: 'Episode',
    providerIds: { imdb: 'tt0944947' },
    title: '冰与火之歌',
  });
  assert.equal(crossIdHit?.key, 'series:tmdb:1399');

  // 双方都有 TMDB ID 且互相冲突时，即使同名同年也绝不误匹配
  const conflictMiss = findMatchingWatchRecord(records, {
    mediaKind: 'Movie',
    providerIds: { tmdb: '99999' },
    title: '同名电影',
    productionYear: 2024,
  });
  assert.equal(conflictMiss, null);
});

test('upsertWatchRecordInLedger upgrades title key to TMDB key, merges ProviderIds, and guards recent completion', () => {
  const baseTime = 1_700_000_000_000;
  let records = {};

  const first = buildWatchRecordFromItem({
    item: { Id: 'e1', Type: 'Episode', Name: 'Ep 1', ParentIndexNumber: 1, IndexNumber: 1, RunTimeTicks: 2400 * TICKS },
    parentSeries: { Id: 's1', Name: '测试剧集', ProductionYear: 2024 },
    positionSeconds: 600,
    sourceServerName: 'A服',
    sourceServerKey: 'https://a.example___u1',
    now: baseTime,
  });
  assert.ok(first);
  records = upsertWatchRecordInLedger(records, first).next;
  assert.ok(records['series:title:测试剧集:2024']);

  // B 服带有 TMDB ID，自动收敛升级为 series:tmdb:888 并清理旧标题键
  const second = buildWatchRecordFromItem({
    item: { Id: 'e1-b', Type: 'Episode', Name: 'Ep 1', ParentIndexNumber: 1, IndexNumber: 1, RunTimeTicks: 2400 * TICKS },
    parentSeries: { Id: 's1-b', Name: '测试剧集', ProductionYear: 2024, ProviderIds: { Tmdb: '888', Imdb: 'tt888' } },
    positionSeconds: 2390,
    sourceServerName: 'B服',
    sourceServerKey: 'https://b.example___u1',
    now: baseTime + 10_000,
  });
  assert.ok(second);
  assert.equal(second.played, true);
  const upgraded = upsertWatchRecordInLedger(records, second);
  assert.equal(upgraded.finalKey, 'series:tmdb:888');
  assert.equal(upgraded.replacedKey, 'series:title:测试剧集:2024');
  assert.equal(upgraded.next['series:title:测试剧集:2024'], undefined);
  assert.equal(upgraded.next['series:tmdb:888'].played, true);

  // 刚完播 1 分钟内收到同集未完播事件，不倒退覆盖完播状态
  const staleUnplayed = buildWatchRecordFromItem({
    item: { Id: 'e1-b', Type: 'Episode', Name: 'Ep 1', ParentIndexNumber: 1, IndexNumber: 1, RunTimeTicks: 2400 * TICKS },
    parentSeries: { Id: 's1-b', Name: '测试剧集', ProductionYear: 2024, ProviderIds: { Tmdb: '888' } },
    positionSeconds: 1200,
    sourceServerName: 'B服',
    sourceServerKey: 'https://b.example___u1',
    now: baseTime + 60_000,
  });
  assert.ok(staleUnplayed);
  const protectedRes = upsertWatchRecordInLedger(upgraded.next, staleUnplayed);
  assert.equal(protectedRes.next['series:tmdb:888'].played, true);
});

test('evaluateDetailResumeSuggestion supports series cross-episode, cross-season, next-episode, and movie clamping', () => {
  const now = Date.parse('2026-12-03T12:00:00.000Z');
  const episodes = [
    { Id: 'ep1', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 1, RunTimeTicks: 2400 * TICKS },
    { Id: 'ep2', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 2, RunTimeTicks: 2400 * TICKS },
    { Id: 'ep3', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 2400 * TICKS },
    { Id: 'ep4', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 4, RunTimeTicks: 2400 * TICKS },
  ];
  const seasons = [
    { Id: 'sea1', IndexNumber: 1 },
    { Id: 'sea2', IndexNumber: 2 },
  ];

  // 1. 账本在 S01E03 18:20，B 服尚未看，提示直接续播 S01E03
  const s1e3Record = {
    key: 'series:tmdb:1399',
    mediaKind: 'Episode',
    title: 'Show',
    providerIds: { tmdb: '1399' },
    seasonNumber: 1,
    episodeNumber: 3,
    positionSeconds: 1100,
    durationSeconds: 2400,
    played: false,
    sourceServerName: 'A服',
    sourceServerKey: 'https://a.example___u1',
    updatedAt: now,
  };
  const resumeEp = evaluateDetailResumeSuggestion({
    record: s1e3Record,
    currentServerKey: 'https://b.example___u1',
    mediaKind: 'Episode',
    currentItem: episodes[0],
    currentEpisodes: episodes,
    currentSeasons: seasons,
  });
  assert.equal(resumeEp?.action, 'resume_episode');
  assert.equal(resumeEp?.matchedEpisode?.Id, 'ep3');
  assert.equal(resumeEp?.resumeSeconds, 1100);
  assert.equal(resumeEp?.recordEpisodeTag, 'S01E03');

  // 2. 账本 S01E03 已完播 -> 自动推荐续播下一集 S01E04
  const nextEp = evaluateDetailResumeSuggestion({
    record: { ...s1e3Record, played: true, positionSeconds: 0 },
    currentServerKey: 'https://b.example___u1',
    mediaKind: 'Episode',
    currentItem: episodes[0],
    currentEpisodes: episodes,
    currentSeasons: seasons,
  });
  assert.equal(nextEp?.action, 'play_next_episode');
  assert.equal(nextEp?.matchedEpisode?.Id, 'ep4');
  assert.equal(nextEp?.nextEpisodeTag, 'S01E04');

  // 3. 账本在 S02E02（另一季尚未拉取分集，但目标服存在 Season 2）-> 返回 targetSeasonId
  const crossSeason = evaluateDetailResumeSuggestion({
    record: { ...s1e3Record, seasonNumber: 2, episodeNumber: 2 },
    currentServerKey: 'https://b.example___u1',
    mediaKind: 'Episode',
    currentItem: episodes[0],
    currentEpisodes: episodes,
    currentSeasons: seasons,
  });
  assert.equal(crossSeason?.action, 'resume_episode');
  assert.equal(crossSeason?.targetSeasonId, 'sea2');
  assert.equal(crossSeason?.recordEpisodeTag, 'S02E02');

  // 4. 当前服务器有明显更新的播放时间戳（> 5 分钟）-> 不打扰
  const newerOnCurrent = evaluateDetailResumeSuggestion({
    record: s1e3Record,
    currentServerKey: 'https://b.example___u1',
    mediaKind: 'Episode',
    currentItem: episodes[0],
    currentEpisodes: [
      ...episodes.slice(0, 3),
      {
        ...episodes[3],
        UserData: {
          PlaybackPositionTicks: 500 * TICKS,
          Played: false,
          LastPlayedDate: new Date(now + 15 * 60_000).toISOString(),
        },
      },
    ],
    currentSeasons: seasons,
  });
  assert.equal(newerOnCurrent, null);
});

test('evaluatePlayerResumeSuggestion only prompts when playing same episode/movie and behind by >= 15s', () => {
  const now = Date.parse('2026-12-03T12:00:00.000Z');
  const record = {
    key: 'series:tmdb:1399',
    mediaKind: 'Episode',
    title: 'Show',
    providerIds: { tmdb: '1399' },
    seasonNumber: 1,
    episodeNumber: 3,
    positionSeconds: 1200,
    durationSeconds: 2400,
    played: false,
    sourceServerName: 'A服',
    sourceServerKey: 'https://a.example___u1',
    updatedAt: now,
  };

  // 同集且落后 > 15s：提示跳转
  const hit = evaluatePlayerResumeSuggestion({
    record,
    currentItem: { Id: 'b-e3', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 2400 * TICKS },
    liveSeconds: 60,
  });
  assert.equal(hit?.resumeSeconds, 1200);

  // 正在播第 4 集：不误提示第 3 集的进度
  const diffEp = evaluatePlayerResumeSuggestion({
    record,
    currentItem: { Id: 'b-e4', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 4, RunTimeTicks: 2400 * TICKS },
    liveSeconds: 60,
  });
  assert.equal(diffEp, null);

  // 已经看到 1250s 超过账本进度：不倒退打扰
  const ahead = evaluatePlayerResumeSuggestion({
    record,
    currentItem: { Id: 'b-e3', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 2400 * TICKS },
    liveSeconds: 1250,
  });
  assert.equal(ahead, null);
});

test('mergeWatchHistoryLedgers converges cross-keys by LWW and honors delete tombstones', () => {
  const now = 2_000_000_000_000;
  const localRecords = {
    'series:imdb:tt0944947': {
      key: 'series:imdb:tt0944947',
      mediaKind: 'Episode',
      title: 'Game of Thrones',
      providerIds: { imdb: 'tt0944947' },
      seasonNumber: 1,
      episodeNumber: 2,
      positionSeconds: 500,
      played: false,
      sourceServerName: 'A服',
      sourceServerKey: 'https://a.example___u1',
      updatedAt: now - 10_000,
    },
    'movie:tmdb:555': {
      key: 'movie:tmdb:555',
      mediaKind: 'Movie',
      title: 'Deleted Movie',
      providerIds: { tmdb: '555' },
      positionSeconds: 900,
      played: false,
      sourceServerName: 'A服',
      sourceServerKey: 'https://a.example___u1',
      updatedAt: now - 20_000,
    },
  };

  const remoteRecords = {
    'series:tmdb:1399': {
      key: 'series:tmdb:1399',
      mediaKind: 'Episode',
      title: '权力的游戏',
      providerIds: { tmdb: '1399', imdb: 'tt0944947' },
      seasonNumber: 1,
      episodeNumber: 4,
      positionSeconds: 1400,
      played: false,
      sourceServerName: 'B服',
      sourceServerKey: 'https://b.example___u1',
      updatedAt: now - 2_000,
    },
  };

  const { merged, deleteTimestamps } = mergeWatchHistoryLedgers({
    localRecords,
    remoteRecords,
    localDeleteTimestamps: {},
    remoteDeleteTimestamps: {
      'movie:tmdb:555': now - 5_000,
    },
    now,
  });

  // 同剧跨键收敛至 series:tmdb:1399，保留较新集数与双方 ProviderIds 并集
  assert.equal(Object.keys(merged).length, 1);
  assert.equal(merged['series:tmdb:1399']?.episodeNumber, 4);
  assert.equal(merged['series:tmdb:1399']?.providerIds.imdb, 'tt0944947');
  // 被远端更新时间戳删除的电影不会从本地复活
  assert.equal(merged['movie:tmdb:555'], undefined);
  assert.equal(deleteTimestamps['movie:tmdb:555'], now - 5_000);
});

test('normalizePlaybackSyncSettings migrates legacy pullMode cleanly', () => {
  const migrated = normalizePlaybackSyncSettings({
    enabled: true,
    pullMode: 'auto',
    syncViaCloud: false,
  });
  assert.equal(migrated.enabled, true);
  assert.equal(migrated.promptMode, 'auto');
  assert.equal(migrated.syncViaCloud, false);
});

test('regression: normalizeMediaTitle preserves PS2/Series1, upsert guards older updatedAt, and cross-key tombstones block resurrection', () => {
  // m4: 无分隔符标题不被误裁
  assert.equal(normalizeMediaTitle('PS2'), 'ps2');
  assert.equal(normalizeMediaTitle('Series1'), 'series1');
  assert.equal(normalizeMediaTitle('The Bear S03'), 'thebear');

  // M1: 较旧时间戳异步到达时不覆盖较新进度
  const newer = {
    key: 'series:tmdb:1399',
    mediaKind: 'Episode',
    title: 'Show',
    providerIds: { tmdb: '1399' },
    seasonNumber: 1,
    episodeNumber: 5,
    positionSeconds: 1500,
    played: false,
    sourceServerName: 'A服',
    sourceServerKey: 'https://a.example___u1',
    updatedAt: 5000,
  };
  const older = {
    ...newer,
    episodeNumber: 3,
    positionSeconds: 400,
    providerIds: { tmdb: '1399', imdb: 'tt0944947' },
    updatedAt: 3000,
  };
  const kept = upsertWatchRecordInLedger({ 'series:tmdb:1399': newer }, older);
  assert.equal(kept.next['series:tmdb:1399'].episodeNumber, 5);
  assert.equal(kept.next['series:tmdb:1399'].positionSeconds, 1500);
  assert.equal(kept.next['series:tmdb:1399'].providerIds.imdb, 'tt0944947');

  // M3.3: 同服切季（当前季无目标集）不误弹跨服提示
  const sameServerCrossSeason = evaluateDetailResumeSuggestion({
    record: newer,
    currentServerKey: 'https://a.example___u1',
    mediaKind: 'Episode',
    currentEpisodes: [{ Id: 's2e1', Type: 'Episode', ParentIndexNumber: 2, IndexNumber: 1 }],
    currentSeasons: [
      { Id: 'sea1', IndexNumber: 1 },
      { Id: 'sea2', IndexNumber: 2 },
    ],
  });
  assert.equal(sameServerCrossSeason, null);

  // m3: 本季最后一集完播且目标服存在下一季时，提示续播 S02E01
  const seasonFinaleNext = evaluateDetailResumeSuggestion({
    record: { ...newer, episodeNumber: 10, played: true, positionSeconds: 0 },
    currentServerKey: 'https://b.example___u1',
    mediaKind: 'Episode',
    currentEpisodes: [{ Id: 's1e10', Type: 'Episode', ParentIndexNumber: 1, IndexNumber: 10 }],
    currentSeasons: [
      { Id: 'sea1', IndexNumber: 1 },
      { Id: 'sea2', IndexNumber: 2 },
    ],
  });
  assert.equal(seasonFinaleNext?.action, 'play_next_episode');
  assert.equal(seasonFinaleNext?.targetSeasonNumber, 2);
  assert.equal(seasonFinaleNext?.targetEpisodeNumber, 1);
  assert.equal(seasonFinaleNext?.targetSeasonId, 'sea2');
  assert.equal(seasonFinaleNext?.nextEpisodeTag, 'S02E01');

  // M4: 设备 A 删除 series:tmdb:1399（附带 imdb 派生墓碑）后，离线设备 B 旧的 series:imdb:tt0944947 不复活
  const now = 2_000_000_000_000;
  const mergedRes = mergeWatchHistoryLedgers({
    localRecords: {
      'series:imdb:tt0944947': {
        key: 'series:imdb:tt0944947',
        mediaKind: 'Episode',
        title: 'Show',
        providerIds: { imdb: 'tt0944947' },
        seasonNumber: 1,
        episodeNumber: 2,
        positionSeconds: 300,
        played: false,
        sourceServerName: 'A服',
        sourceServerKey: 'https://a.example___u1',
        updatedAt: now - 20_000,
      },
    },
    remoteRecords: {},
    remoteDeleteTimestamps: {
      'series:tmdb:1399': now - 5_000,
      'series:imdb:tt0944947': now - 5_000,
    },
    now,
  });
  assert.equal(Object.keys(mergedRes.merged).length, 0);
});

test('regression: deleting Dune (1984) does not kill Dune (2021) or distinct-TMDB same-year movie, while blocking title-only 1984 and imdb alias', () => {
  const now = Date.now();
  const dune1984 = {
    key: 'movie:tmdb:841',
    mediaKind: 'Movie',
    title: 'Dune',
    productionYear: 1984,
    providerIds: { tmdb: '841', imdb: 'tt0087182' },
    positionSeconds: 900,
    durationSeconds: 8220,
    played: false,
    updatedAt: now - 20_000,
  };
  const dune1984DeleteKeys = collectCanonicalRecordKeys(dune1984);
  // 有年份时不派生无年份裸标题键 movie:title:dune
  assert.equal(dune1984DeleteKeys.includes('movie:title:dune'), false);
  assert.equal(dune1984DeleteKeys.includes('movie:title:dune:1984'), true);
  assert.equal(dune1984DeleteKeys.includes('movie:tmdb:841'), true);
  assert.equal(dune1984DeleteKeys.includes('movie:imdb:tt0087182'), true);

  const deleteTimestamps = {};
  for (const k of dune1984DeleteKeys) {
    deleteTimestamps[k] = now - 5_000;
  }

  const dune2021 = {
    key: 'movie:tmdb:438631',
    mediaKind: 'Movie',
    title: 'Dune',
    productionYear: 2021,
    providerIds: { tmdb: '438631' },
    positionSeconds: 1800,
    durationSeconds: 9300,
    played: false,
    updatedAt: now - 10_000,
  };
  const sameYearDifferentTmdb = {
    key: 'movie:tmdb:999999',
    mediaKind: 'Movie',
    title: 'Dune',
    productionYear: 1984,
    providerIds: { tmdb: '999999' },
    positionSeconds: 600,
    durationSeconds: 5400,
    played: false,
    updatedAt: now - 10_000,
  };
  const dune1984ImdbAlias = {
    key: 'movie:imdb:tt0087182',
    mediaKind: 'Movie',
    title: 'Dune',
    productionYear: 1984,
    providerIds: { imdb: 'tt0087182' },
    positionSeconds: 900,
    durationSeconds: 8220,
    played: false,
    updatedAt: now - 10_000,
  };
  const dune1984TitleOnly = {
    key: 'movie:title:dune:1984',
    mediaKind: 'Movie',
    title: 'Dune',
    productionYear: 1984,
    providerIds: {},
    positionSeconds: 900,
    durationSeconds: 8220,
    played: false,
    updatedAt: now - 10_000,
  };

  const res = mergeWatchHistoryLedgers({
    localRecords: {},
    remoteRecords: {
      [dune2021.key]: dune2021,
      [sameYearDifferentTmdb.key]: sameYearDifferentTmdb,
      [dune1984ImdbAlias.key]: dune1984ImdbAlias,
      [dune1984TitleOnly.key]: dune1984TitleOnly,
    },
    localDeleteTimestamps: deleteTimestamps,
    now,
  });

  // Dune (2021) 与同年但不同 TMDB ID 的电影必须存活
  assert.ok(res.merged['movie:tmdb:438631']);
  assert.ok(res.merged['movie:tmdb:999999']);
  // Dune (1984) 的 imdb 别名与无外部 ID 标题兜底记录均被墓碑拦截
  assert.equal(res.merged['movie:imdb:tt0087182'], undefined);
  assert.equal(res.merged['movie:title:dune:1984'], undefined);
});

