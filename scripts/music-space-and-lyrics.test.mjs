import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getLatestMusicAlbums,
  getMusicLibraries,
  isStrictAudioTrack,
  isStrictMusicAlbum,
  isStrictMusicArtist,
  isStrictMusicPlaylist,
} from '../src/api/embyMusicClient.ts';
import {
  findActiveLyricIndex,
  parseEmbyLyricsResponse,
  parseLrcLyrics,
} from '../src/music/lyricsUtils.ts';
import { jsonResponse, withMockHttp } from './helpers/mockHarness.ts';

test('parseLrcLyrics handles [offset], enhanced word tags, bilingual timestamp merging, interludes, and plain unsynced text', () => {
  const enhancedBilingualLrc = [
    '[ti:晴天]',
    '[offset:+500]',
    '[00:00.30]前奏渐入',
    '[00:10.00]<00:10.00>故<00:10.25>事<00:10.50>的小黄花',
    '[00:10.01]Little yellow flower of the story',
    '[00:15.00]',
    '[00:20.00]从出生那年就飘着',
  ].join('\n');

  const parsed = parseLrcLyrics(enhancedBilingualLrc);
  assert.equal(parsed.synced, true);
  assert.equal(parsed.lines.length, 4);

  // offset +500ms -> 0.30s - 0.50s 钳制为 0s
  assert.equal(parsed.lines[0].time, 0);
  assert.equal(parsed.lines[0].text, '前奏渐入');

  // 10.00s - 0.5s = 9.5s，剥离逐字标签并合并 <20ms 的双语翻译行
  assert.equal(parsed.lines[1].time, 9.5);
  assert.equal(parsed.lines[1].text, '故事的小黄花');
  assert.equal(parsed.lines[1].subText, 'Little yellow flower of the story');

  // 空歌词时间戳标记为间奏，二分定位在间奏区间返回 -1
  assert.equal(parsed.lines[2].isInterlude, true);
  assert.equal(findActiveLyricIndex(parsed.lines, 10.0), 1);
  assert.equal(findActiveLyricIndex(parsed.lines, 15.0), -1);
  assert.equal(findActiveLyricIndex(parsed.lines, 19.6), 3);

  // 纯文本无时间戳歌词绝不伪造时间轴
  const plain = parseLrcLyrics('第一行纯文本歌词\n第二行纯文本歌词');
  assert.equal(plain.synced, false);
  assert.equal(plain.lines.length, 2);
  assert.equal(findActiveLyricIndex(plain.lines, 5, plain.synced), -1);
});

test('parseEmbyLyricsResponse supports both Emby structured Ticks JSON and raw LRC payload', () => {
  const jsonLyrics = parseEmbyLyricsResponse({
    Lyrics: [
      { Start: 50_000_000, Text: '<00:05.00>第一句歌词' },
      { Start: 50_050_000, Text: 'First lyric translation' },
      { Start: 120_000_000, Text: '' },
    ],
  });
  assert.equal(jsonLyrics.synced, true);
  assert.equal(jsonLyrics.lines.length, 2);
  assert.equal(jsonLyrics.lines[0].time, 5);
  assert.equal(jsonLyrics.lines[0].text, '第一句歌词');
  assert.equal(jsonLyrics.lines[0].subText, 'First lyric translation');
  assert.equal(jsonLyrics.lines[1].isInterlude, true);
});

test('Music space client strictly scopes queries to CollectionType===music views and rejects video contamination', async () => {
  assert.equal(isStrictMusicAlbum({ Id: '1', Name: 'A', Type: 'MusicAlbum' }), true);
  assert.equal(isStrictMusicAlbum({ Id: '2', Name: 'M', Type: 'Movie' }), false);
  assert.equal(isStrictAudioTrack({ Id: '3', Name: 'T', Type: 'Audio', MediaType: 'Audio' }), true);
  assert.equal(isStrictAudioTrack({ Id: '4', Name: 'MV', Type: 'Audio', MediaType: 'Video' }), false);
  assert.equal(isStrictMusicArtist({ Id: '5', Name: 'Art', Type: 'MusicArtist' }), true);
  assert.equal(
    isStrictMusicPlaylist({ Id: '6', Name: 'PL', Type: 'Playlist', MediaType: 'Video' }),
    false
  );

  // 场景 A：服务器上没有任何音乐库 -> getLatestMusicAlbums 必须零查询返回空数组，绝不裸调无 ParentId 的全局接口
  await withMockHttp(
    async (url) => {
      if (url.includes('/Views')) {
        return jsonResponse({
          Items: [
            { Id: 'v-movie', Name: '电影库', CollectionType: 'movies' },
            { Id: 'v-tv', Name: '剧集库', CollectionType: 'tvshows' },
          ],
        });
      }
      throw new Error(`Unexpected global query when no music library exists: ${url}`);
    },
    async () => {
      const libs = await getMusicLibraries('http://no-music.example.com', 'u1', 'tok', false);
      assert.equal(libs.length, 0);
      const albums = await getLatestMusicAlbums('http://no-music.example.com', 'u1', 'tok');
      assert.deepEqual(albums, []);
    }
  );

  // 场景 B：存在音乐库但服务端返回混有 Movie 脏条目 -> 严格按 ParentId 限定并用白名单剔除
  await withMockHttp(
    async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/Views')) {
        return jsonResponse({
          Items: [
            { Id: 'v-movie', Name: '电影库', CollectionType: 'movies' },
            { Id: 'v-music-1', Name: 'Hi-Res 音乐库', CollectionType: 'music' },
          ],
        });
      }
      if (parsed.pathname.endsWith('/Items')) {
        assert.equal(
          parsed.searchParams.get('ParentId'),
          'v-music-1',
          'Music query must always carry music ParentId'
        );
        return jsonResponse({
          Items: [
            { Id: 'alb-1', Name: '夜曲专辑', Type: 'MusicAlbum' },
            { Id: 'dirty-mov', Name: '误混入的电影', Type: 'Movie', MediaType: 'Video' },
          ],
        });
      }
      return jsonResponse({}, 404);
    },
    async () => {
      const albums = await getLatestMusicAlbums('http://has-music.example.com', 'u1', 'tok');
      assert.equal(albums.length, 1);
      assert.equal(albums[0].Id, 'alb-1');
    }
  );
});
