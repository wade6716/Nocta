// e2e/fixtures/mockServers.ts
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';

// 1,642-byte deflate-compressed genuine 60-second Cue-indexed 16x16 VP9 WebM (decodes & seeks natively in open-source Chromium)
const TINY_60S_VP9_WEBM_DEFLATE_B64 =
  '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';

const TINY_WEBM_BUFFER: Buffer = zlib.inflateRawSync(
  Buffer.from(TINY_60S_VP9_WEBM_DEFLATE_B64, 'base64')
);

const TINY_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function createSilentWavBuffer(durationSec = 4, sampleRate = 8000): Buffer {
  const numSamples = durationSec * sampleRate;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + numSamples, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34); // 8-bit unsigned PCM
  header.write('data', 36);
  header.writeUInt32LE(numSamples, 40);
  const pcm = Buffer.alloc(numSamples, 128);
  return Buffer.concat([header, pcm]);
}

const TINY_WAV_BUFFER = createSilentWavBuffer(4);

function serveBinaryRange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  buf: Buffer,
  contentType: string
) {
  const total = buf.length;
  const rangeHdr = req.headers.range;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);

  if (rangeHdr && rangeHdr.startsWith('bytes=')) {
    const [sRaw, eRaw] = rangeHdr.slice(6).split('-');
    const start = sRaw ? Number.parseInt(sRaw, 10) : 0;
    const end = eRaw ? Math.min(total - 1, Number.parseInt(eRaw, 10)) : total - 1;
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < total) {
      const slice = buf.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(slice.length),
      });
      res.end(req.method === 'HEAD' ? undefined : slice);
      return;
    }
  }

  res.writeHead(200, { 'Content-Length': String(total) });
  res.end(req.method === 'HEAD' ? undefined : buf);
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve({});
      }
    });
  });
}

export interface MockCinemaCluster {
  embyUrl: string;
  embyBackupUrl: string;
  danmuUrl: string;
  untaggedImageRequests: string[];
  reportedPositions: Record<string, number>;
  close: () => Promise<void>;
}

export async function startMockCinemaCluster(): Promise<MockCinemaCluster> {
  const untaggedImageRequests: string[] = [];
  const reportedPositions: Record<string, number> = {};

  const SERIES_BEBOP = {
    Id: 'ser-bebop',
    Name: '星际牛仔',
    OriginalTitle: 'Cowboy Bebop',
    Type: 'Series',
    MediaType: 'Video',
    ProductionYear: 1998,
    PremiereDate: '1998-04-03T00:00:00.0000000Z',
    CommunityRating: 9.6,
    OfficialRating: 'TV-14',
    ChildCount: 1,
    RecursiveItemCount: 2,
    Status: 'Ended',
    Genres: ['科幻', '动画'],
    Overview: '赏金猎人史派克与杰特驾驶Bebop号在太阳系闯荡的太空爵士物语。',
    ImageTags: { Primary: 'tag-bebop-p' },
    BackdropImageTags: ['tag-bebop-bg'],
  };

  const SEASON_1 = {
    Id: 'sea-bebop-1',
    Name: '第 1 季',
    Type: 'Season',
    SeriesId: 'ser-bebop',
    SeriesName: '星际牛仔',
    IndexNumber: 1,
    ImageTags: { Primary: 'tag-sea1' },
  };

  const makeEpisode = (idx: number, title: string) => {
    const id = `ep-bebop-${idx}`;
    const posTicks = reportedPositions[id] || 0;
    return {
      Id: id,
      Name: title,
      Type: 'Episode',
      MediaType: 'Video',
      SeriesId: 'ser-bebop',
      SeriesName: '星际牛仔',
      SeasonId: 'sea-bebop-1',
      SeasonName: '第 1 季',
      ParentIndexNumber: 1,
      IndexNumber: idx,
      ProductionYear: 1998,
      RunTimeTicks: 60 * 10_000_000,
      Overview: `星际牛仔第 ${idx} 话剧情简介`,
      ImageTags: { Primary: `tag-ep-${idx}` },
      ParentBackdropItemId: 'ser-bebop',
      ParentBackdropImageTags: ['tag-bebop-bg'],
      Container: 'webm',
      UserData: {
        PlaybackPositionTicks: posTicks,
        Played: false,
      },
      MediaSources: [
        {
          Id: `ms-bebop-${idx}`,
          ItemId: id,
          Name: '1080p WebM Direct',
          Container: 'webm',
          Protocol: 'File',
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          Size: TINY_WEBM_BUFFER.length,
          Bitrate: 500_000,
          RunTimeTicks: 60 * 10_000_000,
          DirectStreamUrl: `/Videos/${id}/stream.webm?static=true`,
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'vp9', Width: 1920, Height: 1080 },
          ],
        },
      ],
    };
  };

  const MOVIE_BLADE = {
    Id: 'mov-blade',
    Name: '银翼杀手2049',
    Type: 'Movie',
    MediaType: 'Video',
    ProductionYear: 2017,
    CommunityRating: 8.5,
    RunTimeTicks: 60 * 10_000_000,
    Genres: ['科幻'],
    Overview: '复制人K揭开尘封秘密的赛博朋克旅程。',
    ImageTags: { Primary: 'tag-blade-p' },
    BackdropImageTags: ['tag-blade-bg'],
    Container: 'webm',
    UserData: { PlaybackPositionTicks: 0, Played: false },
  };

  // 故意无任何 ImageTags / BackdropImageTags 的 .strm 未刮削条目，验证前端零无 tag 图片请求（防 Emby .NET 500）
  const MOVIE_UNSCRAPED = {
    Id: 'mov-unscraped',
    Name: '未刮削测试原盘',
    Type: 'Movie',
    MediaType: 'Video',
    ProductionYear: 2024,
    RunTimeTicks: 60 * 10_000_000,
    Container: 'webm',
    UserData: { PlaybackPositionTicks: 0, Played: false },
  };

  const MUSIC_ALBUM = {
    Id: 'alb-jazz-1',
    Name: 'Tank! 太空爵士原声集',
    Type: 'MusicAlbum',
    ProductionYear: 1998,
    Artists: ['SEATBELTS'],
    AlbumArtist: 'SEATBELTS',
    ChildCount: 1,
    RunTimeTicks: 4 * 10_000_000,
    ImageTags: { Primary: 'tag-alb-1' },
  };

  const MUSIC_TRACK = {
    Id: 'trk-tank-1',
    Name: 'Tank! (Opening Theme)',
    Type: 'Audio',
    MediaType: 'Audio',
    AlbumId: 'alb-jazz-1',
    Album: 'Tank! 太空爵士原声集',
    Artists: ['SEATBELTS'],
    AlbumArtist: 'SEATBELTS',
    IndexNumber: 1,
    ParentIndexNumber: 1,
    RunTimeTicks: 4 * 10_000_000,
    Container: 'wav',
    Bitrate: 1_411_000,
    ImageTags: { Primary: 'tag-trk-1' },
    AlbumPrimaryImageTag: 'tag-alb-1',
    MediaSources: [
      {
        Id: 'ms-trk-1',
        Container: 'wav',
        Size: TINY_WAV_BUFFER.length,
        Bitrate: 1_411_000,
        MediaStreams: [{ Type: 'Audio', Codec: 'pcm_u8', SampleRate: 44100, BitDepth: 16 }],
      },
    ],
  };

  const handleEmbyRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsed.pathname.replace(/^\/emby(?=\/)/, '');

    const sendJson = (payload: unknown, status = 200) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(text)),
      });
      res.end(text);
    };

    if (pathname === '/System/Info/Public' || pathname === '/System/Info') {
      sendJson({
        Id: 'mock-emby-srv-1',
        ServerName: 'Nocta 模拟影院服',
        Version: '4.8.10.0',
      });
      return;
    }

    if (pathname === '/Users/AuthenticateByName' && req.method === 'POST') {
      const body = await readJsonBody(req);
      sendJson({
        AccessToken: 'e2e-mock-token',
        ServerId: 'mock-emby-srv-1',
        User: {
          Id: 'u-e2e',
          Name: body?.Username || 'cinema_member',
        },
      });
      return;
    }

    if (/^\/Items\/([^/]+)\/Images\//.test(pathname)) {
      if (!parsed.searchParams.get('tag')) {
        untaggedImageRequests.push(parsed.pathname + parsed.search);
        res.writeHead(500);
        res.end('NullReferenceException: missing tag');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': String(TINY_1X1_PNG.length),
      });
      res.end(TINY_1X1_PNG);
      return;
    }

    if (/^\/Videos\/[^/]+\/stream/.test(pathname)) {
      serveBinaryRange(req, res, TINY_WEBM_BUFFER, 'video/webm');
      return;
    }

    if (/^\/Audio\/[^/]+\/(?:universal|stream)/.test(pathname)) {
      serveBinaryRange(req, res, TINY_WAV_BUFFER, 'audio/wav');
      return;
    }

    if (pathname.endsWith('/Lyrics')) {
      sendJson({
        Lyrics: [
          { Start: 0, Text: 'I think it is time we blow this scene' },
          { Start: 20_000_000, Text: '3, 2, 1 Let us jam!' },
        ],
      });
      return;
    }

    if (pathname.startsWith('/Sessions/Playing')) {
      const body = await readJsonBody(req);
      if (body?.ItemId && typeof body?.PositionTicks === 'number') {
        reportedPositions[String(body.ItemId)] = body.PositionTicks;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === '/Users/u-e2e/Views') {
      sendJson({
        Items: [
          { Id: 'lib-movies', Name: '4K 电影馆', CollectionType: 'movies', ImageTags: { Primary: 't-v1' } },
          { Id: 'lib-excluded-anime', Name: '私藏番剧库', CollectionType: 'tvshows', ImageTags: { Primary: 't-v2' } },
          { Id: 'lib-hires-music', Name: '无损音乐厅', CollectionType: 'music', ImageTags: { Primary: 't-v3' } },
        ],
      });
      return;
    }

    if (pathname === '/Items/Counts') {
      sendJson({ MovieCount: 2, SeriesCount: 1, EpisodeCount: 2, SongCount: 1, AlbumCount: 1 });
      return;
    }

    if (pathname === '/Users/u-e2e/Items/Resume') {
      const ep1 = makeEpisode(1, '小行星蓝调');
      const items = ep1.UserData.PlaybackPositionTicks > 0 ? [ep1] : [];
      sendJson({ Items: items, TotalRecordCount: items.length });
      return;
    }

    if (pathname === '/Shows/NextUp') {
      const ep1 = makeEpisode(1, '小行星蓝调');
      sendJson({ Items: [ep1], TotalRecordCount: 1 });
      return;
    }

    if (pathname === '/Users/u-e2e/Items/Latest') {
      const parentId = parsed.searchParams.get('ParentId');
      if (parentId === 'lib-movies') {
        sendJson([MOVIE_BLADE, MOVIE_UNSCRAPED]);
        return;
      }
      if (parentId === 'lib-excluded-anime') {
        sendJson([SERIES_BEBOP]);
        return;
      }
      if (parentId === 'lib-hires-music') {
        sendJson([MUSIC_ALBUM]);
        return;
      }
      sendJson([MOVIE_BLADE, SERIES_BEBOP]);
      return;
    }

    if (pathname === '/Shows/ser-bebop/Seasons') {
      sendJson({ Items: [SEASON_1], TotalRecordCount: 1 });
      return;
    }

    if (pathname === '/Shows/ser-bebop/Episodes') {
      const items = [makeEpisode(1, '小行星蓝调'), makeEpisode(2, '野狗悲歌')];
      sendJson({ Items: items, TotalRecordCount: items.length });
      return;
    }

    if (/^\/Items\/([^/]+)\/Similar$/.test(pathname)) {
      sendJson({ Items: [], TotalRecordCount: 0 });
      return;
    }

    const playbackMatch = pathname.match(/^\/Items\/([^/]+)\/PlaybackInfo$/);
    if (playbackMatch) {
      const id = playbackMatch[1];
      const ep = id === 'ep-bebop-2' ? makeEpisode(2, '野狗悲歌') : makeEpisode(1, '小行星蓝调');
      sendJson({
        PlaySessionId: `ps-e2e-${id}`,
        MediaSources: ep.MediaSources,
      });
      return;
    }

    const detailMatch = pathname.match(/^\/Users\/u-e2e\/Items\/([^/]+)$/);
    if (detailMatch) {
      const id = detailMatch[1];
      if (id === 'ser-bebop') return sendJson(SERIES_BEBOP);
      if (id === 'sea-bebop-1') return sendJson(SEASON_1);
      if (id === 'ep-bebop-1') return sendJson(makeEpisode(1, '小行星蓝调'));
      if (id === 'ep-bebop-2') return sendJson(makeEpisode(2, '野狗悲歌'));
      if (id === 'mov-blade') return sendJson(MOVIE_BLADE);
      if (id === 'mov-unscraped') return sendJson(MOVIE_UNSCRAPED);
      if (id === 'alb-jazz-1') return sendJson(MUSIC_ALBUM);
      if (id === 'trk-tank-1') return sendJson(MUSIC_TRACK);
      return sendJson({}, 404);
    }

    if (pathname === '/Search/Hints') {
      sendJson({ SearchHints: [] });
      return;
    }

    if (pathname === '/Artists' || pathname === '/Artists/AlbumArtists') {
      sendJson({
        Items: [{ Id: 'art-seatbelts', Name: 'SEATBELTS', Type: 'MusicArtist', ImageTags: { Primary: 't-art' } }],
        TotalRecordCount: 1,
      });
      return;
    }

    if (pathname === '/Users/u-e2e/Items') {
      const parentId = parsed.searchParams.get('ParentId');
      const searchTerm = (parsed.searchParams.get('SearchTerm') || '').trim();
      const includeTypes = parsed.searchParams.get('IncludeItemTypes') || '';

      if (searchTerm) {
        // 模拟管理员将 lib-excluded-anime 从全局搜索排除：无 ParentId 时绝不返回星际牛仔！
        if (!parentId) {
          sendJson({ Items: [], TotalRecordCount: 0 });
          return;
        }
        if (parentId === 'lib-excluded-anime' && '星际牛仔小行星蓝调'.includes(searchTerm)) {
          sendJson({
            Items: [
              makeEpisode(1, '小行星蓝调'),
              makeEpisode(2, '野狗悲歌'),
              SERIES_BEBOP,
            ],
            TotalRecordCount: 3,
          });
          return;
        }
        sendJson({ Items: [], TotalRecordCount: 0 });
        return;
      }

      if (parentId === 'lib-hires-music' || parentId === 'alb-jazz-1') {
        if (includeTypes.includes('MusicAlbum')) {
          sendJson({ Items: [MUSIC_ALBUM], TotalRecordCount: 1 });
          return;
        }
        if (includeTypes.includes('Audio')) {
          // 故意混入一条脏视频条目，验证音乐空间客户端白名单 100% 过滤视频污染
          sendJson({
            Items: [MUSIC_TRACK, MOVIE_BLADE],
            TotalRecordCount: 2,
          });
          return;
        }
        if (includeTypes.includes('Playlist')) {
          sendJson({ Items: [], TotalRecordCount: 0 });
          return;
        }
      }

      if (parentId === 'ser-bebop' || parentId === 'sea-bebop-1') {
        sendJson({
          Items: [makeEpisode(1, '小行星蓝调'), makeEpisode(2, '野狗悲歌')],
          TotalRecordCount: 2,
        });
        return;
      }

      // 首页焦点推荐 / 常规视频列表（严禁返回音乐条目）
      if (includeTypes.includes('Movie') || includeTypes.includes('Series') || includeTypes.includes('Episode')) {
        const ep1 = makeEpisode(1, '小行星蓝调');
        const list =
          parsed.searchParams.get('Filters')?.includes('IsPlayed') && ep1.UserData.PlaybackPositionTicks === 0
            ? []
            : [SERIES_BEBOP, MOVIE_BLADE, MOVIE_UNSCRAPED];
        sendJson({ Items: list, TotalRecordCount: list.length });
        return;
      }

      sendJson({ Items: [], TotalRecordCount: 0 });
      return;
    }

    sendJson({}, 404);
  };

  const handleDanmuRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const sendJson = (payload: unknown, status = 200) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(text)),
      });
      res.end(text);
    };

    if (parsed.pathname.endsWith('/api/config')) {
      sendJson({
        version: '2.1.0',
        capabilities: { structuredMatch: true, durationFilter: true },
      });
      return;
    }

    if (parsed.pathname.endsWith('/api/v2/match')) {
      await readJsonBody(req);
      sendJson({
        isMatched: true,
        matches: [
          {
            episodeId: 9001,
            animeId: 301,
            animeTitle: '星际牛仔',
            episodeTitle: '第1话 小行星蓝调',
            videoDuration: 60,
            commentCount: 4,
            confidence: 0.98,
          },
        ],
      });
      return;
    }

    if (parsed.pathname.endsWith('/api/v2/comment/9001')) {
      sendJson({
        count: 4,
        videoDuration: 60,
        comments: [
          { cid: 1, p: '1.0,1,16777215,[bilibili]', m: 'See You Space Cowboy...' },
          { cid: 2, p: '3.0,1,16777215,[bilibili]', m: '3, 2, 1 Let us jam!' },
          { cid: 3, p: '12.0,5,16766720,[bilibili]', m: '神作开场' },
          { cid: 4, p: '25.0,1,16777215,[bilibili]', m: '爵士乐永远的神' },
        ],
      });
      return;
    }

    sendJson({ animes: [] });
  };

  const embyPrimary = http.createServer((req, res) => void handleEmbyRequest(req, res));
  const embyBackup = http.createServer((req, res) => void handleEmbyRequest(req, res));
  const danmuSrv = http.createServer((req, res) => void handleDanmuRequest(req, res));

  await Promise.all([
    new Promise<void>((r) => embyPrimary.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => embyBackup.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => danmuSrv.listen(0, '127.0.0.1', r)),
  ]);

  const pPort = (embyPrimary.address() as AddressInfo).port;
  const bPort = (embyBackup.address() as AddressInfo).port;
  const dPort = (danmuSrv.address() as AddressInfo).port;

  return {
    embyUrl: `http://127.0.0.1:${pPort}`,
    embyBackupUrl: `http://127.0.0.1:${bPort}`,
    danmuUrl: `http://127.0.0.1:${dPort}/e2etoken`,
    untaggedImageRequests,
    reportedPositions,
    close: async () => {
      await Promise.all([
        new Promise<void>((r) => embyPrimary.close(() => r())),
        new Promise<void>((r) => embyBackup.close(() => r())),
        new Promise<void>((r) => danmuSrv.close(() => r())),
      ]);
    },
  };
}
