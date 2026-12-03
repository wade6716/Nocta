import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PLAYBACK_SYNC_SETTINGS,
  buildAnyProviderIdQuery,
  buildSourceMediaIdentity,
  computeTargetWritePayload,
  extractCanonicalProviderIds,
  isPlaybackCompleted,
  matchEpisodeInList,
  normalizeMediaTitle,
  normalizePlaybackSyncSettings,
  rankSeriesOrMovieCandidates,
  resolveLatestPlaybackState,
  validateDurationCompatibility,
} from '../src/services/crossServerProgressMatcher.ts';

const TICKS = 10_000_000;

test('extractCanonicalProviderIds normalizes aliases and builds prioritized AnyProviderIdEquals query', () => {
  const ids = extractCanonicalProviderIds({
    Imdb: ' TT0944947 ',
    TheMovieDb: '1399',
    TVDB: '121361',
    bgm: '42',
    Unknown: 'abc',
    Empty: '   ',
  });

  assert.deepEqual(ids, {
    imdb: 'tt0944947',
    tmdb: '1399',
    tvdb: '121361',
    bangumi: '42',
  });
  assert.equal(
    buildAnyProviderIdQuery(ids),
    'tmdb.1399,tvdb.121361,imdb.tt0944947,bangumi.42'
  );
});

test('normalizeMediaTitle strips season suffixes, trailing years, punctuation and case', () => {
  assert.equal(normalizeMediaTitle('进击的巨人 第4季 (2020)'), '进击的巨人');
  assert.equal(normalizeMediaTitle('Breaking Bad Season 2'), 'breakingbad');
  assert.equal(normalizeMediaTitle('Dune: Part Two（2024）'), 'duneparttwo');
  assert.equal(normalizeMediaTitle('The Bear S03'), 'thebear');
});

test('rankSeriesOrMovieCandidates prioritizes ProviderIds and rejects mismatched years on title fallback', () => {
  const candidates = [
    {
      Id: 'wrong-year',
      Name: 'Dune',
      ProductionYear: 1984,
      ProviderIds: { Tmdb: '841' },
    },
    {
      Id: 'exact-year',
      Name: 'Dune',
      ProductionYear: 2021,
      ProviderIds: { Tmdb: '438631' },
    },
    {
      Id: 'copy-4k',
      Name: '沙丘',
      OriginalTitle: 'Dune',
      ProductionYear: 2021,
      ProviderIds: { Tmdb: '438631' },
    },
  ];

  // ProviderId 精确匹配返回所有同服副本（最多 3 个）
  const byProvider = rankSeriesOrMovieCandidates(
    { name: '沙丘', productionYear: 2021, providerIds: { tmdb: '438631' } },
    candidates
  );
  assert.equal(byProvider.length, 2);
  assert.deepEqual(
    byProvider.map((r) => r.item.Id).sort(),
    ['copy-4k', 'exact-year']
  );

  // 无 ProviderId 时，按标题+年份排除相差过大的同名老版（1984）
  const byTitleOnly = rankSeriesOrMovieCandidates(
    { name: 'Dune', productionYear: 2021, providerIds: {} },
    candidates.map((c) => ({ ...c, ProviderIds: undefined }))
  );
  assert.equal(byTitleOnly.some((r) => r.item.Id === 'wrong-year'), false);
  assert.equal(byTitleOnly.length, 2);
});

test('matchEpisodeInList matches by episode ProviderId, SxxExx, specials S00 and merged episodes', () => {
  const episodes = [
    { Id: 's0e1', ParentIndexNumber: 0, IndexNumber: 1, ProviderIds: { Tvdb: '9001' } },
    { Id: 's1e1-2', ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2 },
    { Id: 's2e5', ParentIndexNumber: 2, IndexNumber: 5, ProviderIds: { Tmdb: '55555' } },
  ];

  // 单集 ProviderId 命中
  const byEpId = matchEpisodeInList(
    { itemProviderIds: { tmdb: '55555' }, seasonNumber: 2, episodeNumber: 5 },
    episodes
  );
  assert.equal(byEpId[0]?.item.Id, 's2e5');
  assert.equal(byEpId[0]?.matchedBy, 'episode_provider_id');

  // 特别篇 S00E01 严格匹配
  const special = matchEpisodeInList(
    { itemProviderIds: {}, seasonNumber: 0, episodeNumber: 1 },
    episodes
  );
  assert.equal(special[0]?.item.Id, 's0e1');

  // 合并集 S01E02 匹配到 E01-E02
  const merged = matchEpisodeInList(
    { itemProviderIds: {}, seasonNumber: 1, episodeNumber: 2 },
    episodes
  );
  assert.equal(merged[0]?.item.Id, 's1e1-2');
});

test('validateDurationCompatibility allows minor encode differences and blocks extreme runtime mismatches', () => {
  // 45 分钟 vs 46 分钟：允许
  assert.equal(
    validateDurationCompatibility(45 * 60 * TICKS, 46 * 60 * TICKS).compatible,
    true
  );
  // 缺失片长（如未探测 STRM）：放行
  assert.equal(validateDurationCompatibility(45 * 60 * TICKS, undefined).compatible, true);
  // 24 分钟单集 vs 90 分钟 SP 合并版：拦截
  const mismatch = validateDurationCompatibility(24 * 60 * TICKS, 90 * 60 * TICKS);
  assert.equal(mismatch.compatible, false);
  assert.ok(mismatch.reason);
});

test('computeTargetWritePayload handles completion, clamping, 0s protection, and idempotency', () => {
  // 0 秒防误清
  const tooSmall = computeTargetWritePayload({
    sourcePositionSeconds: 3,
    sourceDurationSeconds: 2400,
    targetRuntimeTicks: 2400 * TICKS,
  });
  assert.equal(tooSmall.shouldWrite, false);
  assert.equal(tooSmall.skipReason, 'position_too_small');

  // 正常写入 + 针对更短目标片长的安全钳制（不误标完播）
  const clamped = computeTargetWritePayload({
    sourcePositionSeconds: 2390,
    sourceDurationSeconds: 2450,
    targetRuntimeTicks: 2400 * TICKS,
  });
  assert.equal(clamped.shouldWrite, true);
  assert.equal(clamped.completed, false);
  assert.equal(clamped.effectiveSeconds, 2385);
  assert.equal(clamped.payload?.playbackPositionTicks, 2385 * TICKS);

  // 距片尾 < 15s 判定完播，统一写入 Played=true, Position=0
  assert.equal(isPlaybackCompleted(2390, 2400), true);
  const completed = computeTargetWritePayload({
    sourcePositionSeconds: 2390,
    sourceDurationSeconds: 2400,
    targetRuntimeTicks: 2400 * TICKS,
  });
  assert.equal(completed.shouldWrite, true);
  assert.equal(completed.completed, true);
  assert.equal(completed.payload?.played, true);
  assert.equal(completed.payload?.playbackPositionTicks, 0);

  // 幂等跳过：差值 < 10 秒
  const idempotent = computeTargetWritePayload({
    sourcePositionSeconds: 605,
    sourceDurationSeconds: 2400,
    targetRuntimeTicks: 2400 * TICKS,
    targetExistingUserData: {
      Played: false,
      PlaybackPositionTicks: 600 * TICKS,
    },
  });
  assert.equal(idempotent.shouldWrite, false);
  assert.equal(idempotent.skipReason, 'delta_too_small');

  // 保护近期刚完播状态不被旧未完播事件倒灌
  const now = Date.parse('2026-12-03T12:00:00.000Z');
  const protectPlayed = computeTargetWritePayload({
    sourcePositionSeconds: 600,
    sourceDurationSeconds: 2400,
    sourceTimestampMs: now,
    targetRuntimeTicks: 2400 * TICKS,
    targetExistingUserData: {
      Played: true,
      PlaybackPositionTicks: 0,
      LastPlayedDate: new Date(now - 60_000).toISOString(),
    },
  });
  assert.equal(protectPlayed.shouldWrite, false);
  assert.equal(protectPlayed.skipReason, 'target_recently_played');
});

test('resolveLatestPlaybackState resolves by newer timestamp first, then completed/further progress', () => {
  const baseTime = Date.parse('2026-12-03T10:00:00.000Z');
  const local = {
    serverKey: 'a___u',
    serverId: 'a',
    serverName: 'Server A',
    itemId: '1',
    positionSeconds: 300,
    played: false,
    lastPlayedAtMs: baseTime,
  };

  // 1. 远端更新的时间戳胜出（即便远端是重刷且进度更小）
  const newerRes = resolveLatestPlaybackState(local, [
    {
      serverKey: 'b___u',
      serverId: 'b',
      serverName: 'Server B',
      itemId: '2',
      positionSeconds: 180,
      played: false,
      lastPlayedAtMs: baseTime + 20 * 60_000,
    },
  ]);
  assert.equal(newerRes.hasNewerRemote, true);
  assert.equal(newerRes.winner.serverId, 'b');
  assert.equal(newerRes.reason, 'newer_timestamp');

  // 2. 5 分钟时间窗口内：进度领先 >= 15s 胜出
  const furtherRes = resolveLatestPlaybackState(local, [
    {
      serverKey: 'b___u',
      serverId: 'b',
      serverName: 'Server B',
      itemId: '2',
      positionSeconds: 900,
      played: false,
      lastPlayedAtMs: baseTime + 60_000,
    },
  ]);
  assert.equal(furtherRes.hasNewerRemote, true);
  assert.equal(furtherRes.winner.positionSeconds, 900);
  assert.equal(furtherRes.reason, 'further_progress');

  // 3. 差值 < 15s 不打扰用户
  const nearTie = resolveLatestPlaybackState(local, [
    {
      serverKey: 'b___u',
      serverId: 'b',
      serverName: 'Server B',
      itemId: '2',
      positionSeconds: 310,
      played: false,
      lastPlayedAtMs: baseTime + 30_000,
    },
  ]);
  assert.equal(nearTie.hasNewerRemote, false);

  // 4. 远端已看胜出
  const completedRes = resolveLatestPlaybackState(local, [
    {
      serverKey: 'b___u',
      serverId: 'b',
      serverName: 'Server B',
      itemId: '2',
      positionSeconds: 0,
      played: true,
      lastPlayedAtMs: baseTime + 30_000,
    },
  ]);
  assert.equal(completedRes.hasNewerRemote, true);
  assert.equal(completedRes.winner.played, true);
  assert.equal(completedRes.reason, 'completed_on_remote');
});

test('buildSourceMediaIdentity and normalizePlaybackSyncSettings sanitize invalid inputs', () => {
  const id = buildSourceMediaIdentity(
    {
      Id: 'ep-10',
      Name: 'Pilot',
      Type: 'Episode',
      SeriesId: 'ser-1',
      SeriesName: 'Show X',
      ParentIndexNumber: 1,
      IndexNumber: 1,
      ProviderIds: { Tvdb: '777' },
    },
    {
      Id: 'ser-1',
      Name: 'Show X',
      OriginalTitle: 'Show X Original',
      ProductionYear: 2023,
      ProviderIds: { Tmdb: '12345' },
    }
  );
  assert.ok(id);
  assert.equal(id.mediaKind, 'Episode');
  assert.equal(id.seriesProviderIds.tmdb, '12345');
  assert.equal(id.itemProviderIds.tvdb, '777');

  assert.equal(buildSourceMediaIdentity({ Id: 'song-1', Name: 'Song', Type: 'Audio' }), null);

  const norm = normalizePlaybackSyncSettings({
    enabled: true,
    heartbeatIntervalSec: 10,
    pullMode: 'invalid',
    serverModes: {
      'HTTPS://A.EXAMPLE___User': 'source_only',
      'bad-mode': 'unknown',
    },
  });
  assert.equal(norm.enabled, true);
  assert.equal(norm.heartbeatIntervalSec, 30);
  assert.equal(norm.pullMode, DEFAULT_PLAYBACK_SYNC_SETTINGS.pullMode);
  assert.deepEqual(norm.serverModes, {
    'https://a.example___user': 'source_only',
  });
});

test('rankSeriesOrMovieCandidates rejects explicit shared-provider ID conflicts on title fallback', () => {
  const candidates = [
    {
      Id: 'same-title-different-tmdb',
      Name: '同名电影',
      ProductionYear: 2024,
      ProviderIds: { Tmdb: '99999' },
    },
    {
      Id: 'same-title-no-provider',
      Name: '同名电影',
      ProductionYear: 2024,
    },
  ];

  const ranked = rankSeriesOrMovieCandidates(
    { name: '同名电影', productionYear: 2024, providerIds: { tmdb: '11111' } },
    candidates
  );
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0]?.item.Id, 'same-title-no-provider');
});

test('computeTargetWritePayload skips stale retry when target has newer LastPlayedDate', () => {
  const targetTime = Date.parse('2026-12-03T12:15:00.000Z');
  const staleRetryTime = Date.parse('2026-12-03T12:00:00.000Z');

  const res = computeTargetWritePayload({
    sourcePositionSeconds: 300,
    sourceDurationSeconds: 2400,
    sourceTimestampMs: staleRetryTime,
    targetRuntimeTicks: 2400 * TICKS,
    targetExistingUserData: {
      Played: false,
      PlaybackPositionTicks: 2100 * TICKS,
      LastPlayedDate: new Date(targetTime).toISOString(),
    },
  });
  assert.equal(res.shouldWrite, false);
  assert.equal(res.skipReason, 'target_newer');
});
