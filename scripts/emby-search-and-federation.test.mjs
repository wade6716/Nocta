import assert from 'node:assert/strict';
import test from 'node:test';
import {
  searchFederatedMediaItems,
  searchMediaItems,
  sortFederatedSearchItems,
} from '../src/api/emby/search.ts';
import { clearAllPageCaches } from '../src/services/pageCache.ts';
import { jsonResponse, withMockHttp } from './helpers/mockHarness.ts';

test('searchMediaItems penetrates excluded libraries via ParentId, filters non-video views, and folds episodes into parent Series', async () => {
  clearAllPageCaches();

  await withMockHttp(
    async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/emby/Users/u1/Views') {
        return jsonResponse({
          Items: [
            { Id: 'lib-anime', Name: '独立动漫库', CollectionType: 'tvshows' },
            { Id: 'lib-movies', Name: '电影精选', CollectionType: 'movies' },
            { Id: 'lib-music', Name: '无损音乐', CollectionType: 'music' },
            { Id: 'lib-photos', Name: '家庭相册', CollectionType: 'photos' },
          ],
        });
      }

      if (parsed.pathname === '/emby/Users/u1/Items') {
        const parentId = parsed.searchParams.get('ParentId');
        // 模拟管理员将「独立动漫库」从全局搜索排除：无 ParentId 时返回空！
        if (!parentId) {
          return jsonResponse({
            Items: [
              // 混入脏音频数据，验证 isVideoMedia 严格剔除
              { Id: 'dirty-audio-1', Name: 'Frieren OST', Type: 'Audio', MediaType: 'Audio' },
            ],
          });
        }
        if (parentId === 'lib-anime') {
          return jsonResponse({
            Items: [
              {
                Id: 'ep-101',
                Name: '冒险的终点',
                Type: 'Episode',
                SeriesId: 'series-frieren',
                SeriesName: '葬送的芙莉莲',
                ParentIndexNumber: 1,
                IndexNumber: 1,
              },
              {
                Id: 'ep-102',
                Name: '并非魔法',
                Type: 'Episode',
                SeriesId: 'series-frieren',
                SeriesName: '葬送的芙莉莲',
                ParentIndexNumber: 1,
                IndexNumber: 2,
              },
              {
                Id: 'series-frieren',
                Name: '葬送的芙莉莲',
                Type: 'Series',
                ProductionYear: 2023,
                RecursiveItemCount: 28,
              },
            ],
          });
        }
        if (parentId === 'lib-movies') {
          return jsonResponse({
            Items: [
              {
                Id: 'movie-frieren-sp',
                Name: '芙莉莲剧场版',
                Type: 'Movie',
                ProductionYear: 2025,
              },
            ],
          });
        }
        return jsonResponse({ Items: [] });
      }

      if (parsed.pathname === '/emby/Search/Hints') {
        return jsonResponse({ SearchHints: [] });
      }

      return jsonResponse({}, 404);
    },
    async (calls) => {
      const results = await searchMediaItems('http://emby-a.example.com', 'u1', 'tok-1', {
        keyword: '芙莉莲',
      });

      // 1. 严禁穿透检索 music / photos 库
      const queriedParentIds = calls
        .map((c) => new URL(c.url).searchParams.get('ParentId'))
        .filter(Boolean);
      assert.deepEqual(queriedParentIds.sort(), ['lib-anime', 'lib-movies']);

      // 2. 剔除 Audio 且同剧多集与剧集主体折叠为唯一 Series 主体，并注入所属媒体库名
      assert.equal(results.length, 2);
      const seriesItem = results.find((it) => it.Id === 'series-frieren');
      assert.ok(seriesItem, 'Expected parent Series card to be retained over child episodes');
      assert.equal(seriesItem.Type, 'Series');
      assert.equal(seriesItem.LibraryName, '独立动漫库');
      assert.equal(seriesItem.LibraryId, 'lib-anime');
      assert.equal(seriesItem.RecursiveItemCount, 28);

      // 3. 5 分钟内二次搜索复用 getCachedSearchViews，零重复 /Views 请求；clearAllPageCaches 后立即重拉
      const viewsCountBefore = calls.filter((c) => c.url.includes('/Views')).length;
      assert.equal(viewsCountBefore, 1);

      await searchMediaItems('http://emby-a.example.com', 'u1', 'tok-1', {
        keyword: '芙莉莲',
      });
      assert.equal(
        calls.filter((c) => c.url.includes('/Views')).length,
        1,
        'Second search within TTL must hit getCachedSearchViews'
      );

      clearAllPageCaches();
      await searchMediaItems('http://emby-a.example.com', 'u1', 'tok-1', {
        keyword: '芙莉莲',
      });
      assert.equal(
        calls.filter((c) => c.url.includes('/Views')).length,
        2,
        'clearAllPageCaches() must invalidate cached search views on server/line switch'
      );
    }
  );
});

test('searchFederatedMediaItems streams fast-server results immediately and isolates slow/timed-out servers', async () => {
  clearAllPageCaches();
  const streamedEvents = [];

  await withMockHttp(
    async (url) => {
      if (url.startsWith('http://fast.example.com')) {
        if (url.includes('/Views')) {
          return jsonResponse({ Items: [{ Id: 'v1', Name: '电影库', CollectionType: 'movies' }] });
        }
        if (url.includes('ParentId=v1')) {
          return jsonResponse({
            Items: [{ Id: 'm-1', Name: 'Dune', Type: 'Movie', ProductionYear: 2021 }],
          });
        }
        return jsonResponse({ Items: [], SearchHints: [] });
      }

      if (url.startsWith('http://slow.example.com')) {
        // 挂起超过 timeoutMs，验证单服超时隔离不拖死快服
        await new Promise((resolve) => setTimeout(resolve, 250));
        return jsonResponse({ Items: [] });
      }

      return jsonResponse({}, 500);
    },
    async () => {
      const response = await searchFederatedMediaItems(
        [
          {
            id: 'srv-fast',
            name: '极速服',
            url: 'http://fast.example.com',
            userId: 'u-fast',
            accessToken: 't-fast',
          },
          {
            id: 'srv-slow',
            name: '慢速超时服',
            url: 'http://slow.example.com',
            userId: 'u-slow',
            accessToken: 't-slow',
          },
        ],
        {
          keyword: 'Dune',
          timeoutMs: 60,
          onServerResult: (evt) => streamedEvents.push(evt),
        }
      );

      assert.equal(streamedEvents.length >= 1, true);
      assert.equal(streamedEvents[0].stat.serverId, 'srv-fast');
      assert.equal(streamedEvents[0].stat.ok, true);

      assert.equal(response.items.length, 1);
      assert.equal(response.items[0].Id, 'm-1');
      assert.equal(response.items[0].ServerId, 'srv-fast');
      assert.equal(response.items[0].ServerName, '极速服');
      assert.equal(response.items[0].ServerUrl, 'http://fast.example.com');

      const slowStat = response.stats.find((s) => s.serverId === 'srv-slow');
      assert.ok(slowStat);
      assert.equal(slowStat.ok, false);
    }
  );
});

test('sortFederatedSearchItems prioritizes exact match > prefix match > Series/Movie over Episode > newer year', () => {
  const sorted = sortFederatedSearchItems(
    [
      { Id: '4', Name: 'Arcane Origins', Type: 'Episode', ProductionYear: 2024 },
      { Id: '3', Name: 'Arcane Legends', Type: 'Series', ProductionYear: 2021 },
      { Id: '2', Name: 'Arcane Legends', Type: 'Series', ProductionYear: 2024 },
      { Id: '1', Name: 'Arcane', Type: 'Series', ProductionYear: 2021 },
    ],
    'arcane'
  );
  assert.deepEqual(
    sorted.map((i) => i.Id),
    ['1', '2', '3', '4']
  );
});
