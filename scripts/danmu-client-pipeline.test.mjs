import assert from 'node:assert/strict';
import test from 'node:test';
import {
  autoMatchAndFetchDanmu,
  parseDanmuEpisodeInfo,
} from '../src/api/danmuClient.ts';
import {
  getServerHealth,
  recordServerSuccess,
  resetAllServerHealth,
} from '../src/api/danmuServerHealth.ts';
import { jsonResponse, withMockHttp } from './helpers/mockHarness.ts';

test('autoMatchAndFetchDanmu falls back to Stage 2 keyword search when Stage 1 returns 0 comments, never appends @preferredPlatform, and picks duration-aligned match', async () => {
  const srv = {
    id: 'dm-primary',
    name: '主弹幕源',
    baseUrl: 'http://danmu-stage2.example.com/tok123',
    preferredPlatform: 'bilibili',
  };
  recordServerSuccess(srv.baseUrl, 20);

  await withMockHttp(
    async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/api/config')) {
        return jsonResponse({ capabilities: { structuredMatch: true, durationFilter: true } });
      }
      if (parsed.pathname.endsWith('/api/v2/match')) {
        return jsonResponse({
          isMatched: true,
          matches: [
            {
              episodeId: 1001,
              animeId: 50,
              animeTitle: '孤独摇滚',
              episodeTitle: '第1话 转动的孤独',
              videoDuration: 1420,
              commentCount: 0,
            },
          ],
        });
      }
      if (parsed.pathname.endsWith('/api/v2/comment/1001')) {
        // Stage 1 实际拉取到 0 条弹幕 -> 必须触发 Stage 2 回退
        return jsonResponse({ count: 0, comments: [], videoDuration: 1420 });
      }
      if (parsed.pathname.endsWith('/api/v2/search/anime')) {
        const kw = parsed.searchParams.get('keyword') || '';
        // 红线断言：绝不向搜索关键词拼接 @bilibili 等平台后缀
        assert.equal(kw.includes('@'), false, `Stage 2 keyword must never append @platform: ${kw}`);
        return jsonResponse({
          animes: [
            {
              animeId: 88,
              animeTitle: '孤独摇滚！',
              seasonNumber: 1,
              year: 2022,
              type: 'tvseries',
              episodes: [
                {
                  episodeId: 2001,
                  episodeTitle: '[Bilibili] 第01话 转动的孤独',
                  videoDuration: 1422,
                },
              ],
            },
          ],
        });
      }
      if (parsed.pathname.endsWith('/api/v2/comment/2001')) {
        return jsonResponse({
          count: 3,
          videoDuration: 1422,
          comments: [
            { cid: 1, p: '12.5,1,16777215,[bilibili]', m: '波奇酱！' },
            { cid: 2, p: '15.0,1,16777215,[bilibili]', m: '吉他英雄' },
            { cid: 3, p: '20.0,5,16711680,[bilibili]', m: '名场面打卡' },
          ],
        });
      }
      return jsonResponse({}, 404);
    },
    async (calls) => {
      const res = await autoMatchAndFetchDanmu([srv], srv, {
        seriesName: '孤独摇滚',
        seasonNumber: 1,
        episodeNumber: 1,
        itemType: 'Episode',
        fileName: 'Bocchi.the.Rock.S01E01.mkv',
        videoDurationSec: 1420,
      });

      assert.ok(res, 'Expected Stage 2 fallback to resolve valid danmaku');
      assert.equal(res.match.matchedBy, 'keyword_search');
      assert.equal(res.match.episodeId, 2001);
      assert.equal(res.comments.length, 3);
      assert.equal(res.fallbackReason, 'empty_comments');
      assert.ok(
        calls.some((c) => c.url.includes('/api/v2/search/anime')),
        'Stage 2 search endpoint should be invoked'
      );
    }
  );
});

test('autoMatchAndFetchDanmu fails over when primary server returns 502 and does NOT penalize healthy server on 200 empty result', async () => {
  const brokenPrimary = {
    id: 'dm-broken',
    name: '故障节点',
    baseUrl: 'http://danmu-502.example.com/t1',
  };
  const healthyBackup = {
    id: 'dm-backup',
    name: '备用健康节点',
    baseUrl: 'http://danmu-empty200.example.com/t2',
  };
      resetAllServerHealth();
      recordServerSuccess(brokenPrimary.baseUrl, 30);
      recordServerSuccess(healthyBackup.baseUrl, 40);

  await withMockHttp(
    async (url) => {
      if (url.startsWith(brokenPrimary.baseUrl)) {
        if (url.includes('/api/config')) return jsonResponse({}, 502);
        return jsonResponse({ error: 'Bad Gateway' }, 502);
      }
      if (url.startsWith(healthyBackup.baseUrl)) {
        if (url.includes('/api/config')) return jsonResponse({ capabilities: {} });
        if (url.includes('/api/v2/match')) return jsonResponse({ isMatched: false, matches: [] });
        if (url.includes('/api/v2/search/anime')) return jsonResponse({ animes: [] });
      }
      return jsonResponse({}, 404);
    },
    async () => {
      const res = await autoMatchAndFetchDanmu([brokenPrimary, healthyBackup], brokenPrimary, {
        seriesName: '不存在的冷门测试番剧',
        seasonNumber: 1,
        episodeNumber: 1,
        itemType: 'Episode',
        videoDurationSec: 1400,
      });

      assert.equal(res, null);

      const brokenHealth = getServerHealth(brokenPrimary.baseUrl);
      assert.ok(brokenHealth && brokenHealth.consecutiveFailures >= 1, '502 must record failure');

      const backupHealth = getServerHealth(healthyBackup.baseUrl);
      assert.equal(
        backupHealth?.consecutiveFailures ?? 0,
        0,
        '200 OK empty result must never penalize server health'
      );
    }
  );
});

test('parseDanmuEpisodeInfo strips streaming platform prefixes while preserving SP / OVA / OAD special markers', () => {
  const normalBili = parseDanmuEpisodeInfo(
    { episodeId: 1, episodeTitle: '【bilibili】第08话 旅途的同伴' },
    0
  );
  assert.equal(normalBili.platform, 'bilibili');
  assert.equal(normalBili.episodeNumber, 8);
  assert.equal(normalBili.badgeLabel, '第8集');

  const ovaEp = parseDanmuEpisodeInfo(
    { episodeId: 2, episodeTitle: '[爱奇艺] OVA1 温泉特别篇' },
    1
  );
  assert.equal(ovaEp.platform, 'iqiyi');
  assert.equal(ovaEp.episodeNumber, undefined);
  assert.equal(ovaEp.shortLabel, 'OVA1');
  assert.equal(ovaEp.badgeLabel, 'OVA1');

  const spEp = parseDanmuEpisodeInfo({ episodeId: 3, episodeTitle: 'SP 幕后特辑' }, 2);
  assert.equal(spEp.episodeNumber, undefined);
  assert.equal(spEp.shortLabel, 'SP');
});
