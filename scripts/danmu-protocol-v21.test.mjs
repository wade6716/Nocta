import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCommentQueryPath,
  buildStructuredMatchPayload,
  filterAndOrderMatchCandidates,
  normalizeDanmuPlatform,
  normalizeDanmuProviderIds,
  parseDanmuCommentAttr,
  rankMatchingEpisodes,
} from '../src/api/danmuMatchPolicy.ts';
import {
  suggestDanmakuOffsetAlignment,
  transformDanmakuCommentsFast,
} from '../src/player/danmakuWorkerCore.ts';

test('normalizeDanmuPlatform maps legacy aliases, bracket tags, and composite sources', () => {
  assert.equal(normalizeDanmuPlatform('bilibili1'), 'bilibili');
  assert.equal(normalizeDanmuPlatform('[B站]'), 'bilibili');
  assert.equal(normalizeDanmuPlatform('qiyi'), 'iqiyi');
  assert.equal(normalizeDanmuPlatform('imgo'), 'mgtv');
  assert.equal(normalizeDanmuPlatform('tencent'), 'qq');
  assert.equal(normalizeDanmuPlatform('baha'), 'bahamut');
  assert.equal(normalizeDanmuPlatform('bilibili1&tencent'), 'bilibili&qq');
  assert.equal(normalizeDanmuPlatform(''), undefined);
});

test('normalizeDanmuProviderIds lowercases Emby ProviderIds and drops unsupported/empty entries', () => {
  const normalized = normalizeDanmuProviderIds({
    Tmdb: '114472',
    Imdb: 'tt20242042',
    Tvdb: 402026,
    Douban: '  26647087  ',
    Bgm: '389156',
    Trakt: 'ignored-key',
    Empty: '',
  });
  assert.deepEqual(normalized, {
    tmdb: '114472',
    imdb: 'tt20242042',
    tvdb: '402026',
    douban: '26647087',
    bangumi: '389156',
  });
  assert.equal(normalizeDanmuProviderIds({ Unknown: '123' }), undefined);
});

test('buildStructuredMatchPayload sends full v2.1 structured body when capable and degrades cleanly on legacy nodes', () => {
  const req = {
    fileName: '三体 S01E01',
    title: '三体',
    originalTitle: 'Three-Body',
    mediaType: 'episode',
    year: 2023,
    season: 1,
    episode: 1,
    videoDuration: 2715.4,
    providerIds: { tmdb: '114472', imdb: 'tt20242042' },
    preferredPlatform: 'bilibili1',
    maxMatches: 5,
    timeoutMs: 3500,
  };

  const v21Payload = buildStructuredMatchPayload(req, {
    protocolVersion: '2.1',
    structuredMatch: true,
    providerIdMatch: true,
  });
  assert.equal(v21Payload.title, '三体');
  assert.equal(v21Payload.originalTitle, 'Three-Body');
  assert.equal(v21Payload.mediaType, 'episode');
  assert.equal(v21Payload.videoDuration, 2715);
  assert.deepEqual(v21Payload.providerIds, { tmdb: '114472', imdb: 'tt20242042' });
  assert.equal(v21Payload.preferredPlatform, 'bilibili');
  assert.equal(v21Payload.strictPlatform, false);
  assert.equal(v21Payload.maxMatches, 5);
  assert.equal(v21Payload.timeoutMs, 3500);

  // Without providerIdMatch capability, providerIds is omitted
  const v21NoProvider = buildStructuredMatchPayload(req, {
    structuredMatch: true,
    providerIdMatch: false,
  });
  assert.equal(v21NoProvider.providerIds, undefined);

  // Legacy node degrades to fileName + raw @preferredPlatform
  const legacyPayload = buildStructuredMatchPayload(req, {});
  assert.deepEqual(legacyPayload, { fileName: '三体 S01E01 @bilibili1' });
});

test('filterAndOrderMatchCandidates drops non-main and mismatched durations and demotes 0-comment entries', () => {
  const candidates = [
    { episodeId: 1, episodeType: 'preview', videoDuration: 90, commentCount: 500 },
    { episodeId: 2, episodeType: 'main', videoDuration: 3600, commentCount: 800 }, // huge diff vs 2700s
    { episodeId: 3, episodeType: 'main', videoDuration: 2710, commentCount: 0 }, // 0 comments -> tail
    { episodeId: 4, episodeType: 'main', videoDuration: 2705, commentCount: 120 },
    { episodeId: 5, episodeType: 'main', videoDuration: null, commentCount: null },
  ];

  const filtered = filterAndOrderMatchCandidates(candidates, {
    localDurationSec: 2700,
    allowSpecial: false,
  });
  assert.deepEqual(
    filtered.map((c) => c.episodeId),
    [4, 5, 3]
  );

  // When allowSpecial is true, SP/preview items are kept if duration is acceptable
  const spFiltered = filterAndOrderMatchCandidates(
    [
      { episodeId: 10, episodeType: 'sp', videoDuration: 1500, commentCount: 50 },
      { episodeId: 11, episodeType: 'main', videoDuration: 1505, commentCount: 100 },
    ],
    { localDurationSec: 1500, allowSpecial: true }
  );
  assert.deepEqual(
    spFiltered.map((c) => c.episodeId),
    [10, 11]
  );
});

test('buildCommentQueryPath appends targetDuration only when durationFilter capability is enabled', () => {
  const v21Path = buildCommentQueryPath(
    10001,
    { localDurationSec: 2715.2, withRelated: true, chConvert: 1 },
    { durationFilter: true }
  );
  assert.ok(v21Path.startsWith('/api/v2/comment/10001?'));
  assert.ok(v21Path.includes('format=json'));
  assert.ok(v21Path.includes('duration=true'));
  assert.ok(v21Path.includes('withRelated=true'));
  assert.ok(v21Path.includes('targetDuration=2715'));
  assert.ok(v21Path.includes('chConvert=1'));

  const legacyPath = buildCommentQueryPath(
    10001,
    { localDurationSec: 2715, withRelated: true, chConvert: 1 },
    {}
  );
  assert.ok(!legacyPath.includes('targetDuration='));
});

test('parseDanmuCommentAttr parses 4-part danmu_api format, 8-part Bilibili XML, and legacy 4-part fixtures', () => {
  // 4-part LogVar danmu_api v2.1 format: time,mode,decimalColor,[source]
  const v21Red = parseDanmuCommentAttr('12.34,5,16711680,[bilibili1]');
  assert.deepEqual(v21Red, {
    time: 12.34,
    rawType: 5,
    decimalColor: 16711680,
    sourceTag: 'bilibili',
  });

  const v21Black = parseDanmuCommentAttr('5.0,1,0,[qq]');
  assert.deepEqual(v21Black, {
    time: 5,
    rawType: 1,
    decimalColor: 0,
    sourceTag: 'qq',
  });

  const v21Blue = parseDanmuCommentAttr('10.0,1,255,[bilibili]');
  assert.deepEqual(v21Blue, {
    time: 10,
    rawType: 1,
    decimalColor: 255,
    sourceTag: 'bilibili',
  });

  // 8-part Bilibili XML format: time,mode,fontSize,decimalColor,ts,pool,hash,id
  const xml8 = parseDanmuCommentAttr('18.5,4,25,65280,1700000000,0,deadbeef,99');
  assert.deepEqual(xml8, {
    time: 18.5,
    rawType: 4,
    decimalColor: 65280,
  });

  // Legacy truncated 4-part fixture: time,mode,fontSize,decimalColor
  const legacy4 = parseDanmuCommentAttr('17.0,5,25,16711680');
  assert.deepEqual(legacy4, {
    time: 17,
    rawType: 5,
    decimalColor: 16711680,
  });
});

test('transformDanmakuCommentsFast restores 4-part colors and filters disabledSources instantaneously', () => {
  const raw = [
    { cid: 1, p: '10.0,1,16711680,[bilibili]', m: 'B站红字' },
    { cid: 2, p: '11.0,1,65280,[qq]', m: '腾讯绿字' },
    { cid: 3, p: '12.0,1,16777215,[iqiyi]', m: '爱奇艺白字' },
  ];

  const all = transformDanmakuCommentsFast(raw, { mergeDuplicates: false });
  assert.equal(all.length, 3);
  assert.equal(all[0].style.fillStyle, '#ff0000');
  assert.equal(all[1].style.fillStyle, '#00ff00');
  assert.equal(all[2].style.fillStyle, '#ffffff');

  const filtered = transformDanmakuCommentsFast(raw, {
    mergeDuplicates: false,
    disabledSources: ['qq', 'qiyi'],
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].text, 'B站红字');
});

test('rankMatchingEpisodes prioritizes v2.1 structured episodeType, videoDuration, and commentCount', () => {
  const episodes = [
    {
      episodeId: 'ep-preview',
      episodeTitle: '第1集 预告',
      parsedEpisodeNumber: 1,
      episodeType: 'preview',
      platform: 'bilibili',
      videoDuration: 90,
      commentCount: 300,
    },
    {
      episodeId: 'ep-empty',
      episodeTitle: '第1集 正片',
      parsedEpisodeNumber: 1,
      episodeType: 'main',
      platform: 'bilibili',
      videoDuration: 2710,
      commentCount: 0,
    },
    {
      episodeId: 'ep-cut',
      episodeTitle: '第1集 删减版',
      parsedEpisodeNumber: 1,
      episodeType: 'main',
      platform: 'qq',
      videoDuration: 2100,
      commentCount: 500,
    },
    {
      episodeId: 'ep-best',
      episodeTitle: '第1集 正片',
      parsedEpisodeNumber: 1,
      episodeType: 'main',
      platform: 'iqiyi',
      videoDuration: 2712,
      commentCount: 420,
    },
  ];

  const ranked = rankMatchingEpisodes(
    episodes,
    (ep) => ({
      platform: ep.platform,
      cleanTitle: ep.episodeTitle,
      episodeNumber: ep.parsedEpisodeNumber,
      subTitle: '',
      episodeType: ep.episodeType,
      videoDuration: ep.videoDuration,
      commentCount: ep.commentCount,
    }),
    {
      episodeNumber: 1,
      videoDurationSec: 2715,
      limit: 3,
    }
  );

  assert.equal(ranked[0].episodeId, 'ep-best');
});

test('suggestDanmakuOffsetAlignment surfaces v2.1 serverSuggestedOffset with high confidence', () => {
  const suggestion = suggestDanmakuOffsetAlignment({
    rawComments: [],
    serverSuggestedOffset: 12.4,
  });
  assert.ok(suggestion);
  assert.equal(suggestion.recommendedOffsetSec, 12.5);
  assert.equal(suggestion.source, 'server_correlation');
  assert.equal(suggestion.confidence, 'high');
  assert.equal(suggestion.likelyTailOnly, false);
});
