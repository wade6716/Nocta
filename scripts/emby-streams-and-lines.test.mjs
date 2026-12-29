import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildNativeDirectStreamUrl,
  buildPlaybackInfoRequestBody,
  buildStandardEmbyStaticStreamUrl,
  mapStreamTracks,
  rebaseMediaSourceForServerUrl,
  resolveEmbyDirectStreamCandidate,
  resolveEmbyFallbackStreamCandidates,
} from '../src/api/emby/streams.ts';
import {
  collectSiblingEpisodeMediaSources,
  formatMediaSourceMeta,
  getMediaSourceQualityScore,
  mergeMediaSources,
} from '../src/player/playbackSessionService.ts';
import {
  buildItemImageUrl,
  bumpImageProxyRevision,
  getImageProxyRevision,
  resolveEpisodeThumbnailUrl,
  resolveItemBackdropUrl,
  resolveItemLogoUrl,
  resolveItemPosterUrl,
  resolvePersonImageUrl,
  stripImageFormatWebp,
  unwrapEmbyImageUrl,
  wrapEmbyImageUrl,
} from '../src/api/emby/images.ts';
import {
  PRIMARY_LINE_ID,
  getActiveServerLine,
  mergeBackupLines,
  reconcileServerLines,
  resolveForcedProxyConfig,
  resolveLineProxyPolicy,
  resolveMergedActiveLineId,
  resolveServerPlaybackProxyOptions,
} from '../src/utils/serverLines.ts';

// =============================================================================
// 1. Emby Streams (100% Zero-Transcode Direct Play & SSRF Protection)
// =============================================================================

test('buildStandardEmbyStaticStreamUrl normalizes matroska/multi-container and includes static=true', () => {
  const url = buildStandardEmbyStaticStreamUrl(
    'https://media.example.com:8920/',
    'item-fallback',
    {
      Id: 'ms-1',
      ItemId: 'item-real',
      Container: 'matroska,webm',
      Name: '4K Remux',
    },
    'sess-42',
    'tok-abc'
  );

  assert.equal(
    url,
    'https://media.example.com:8920/emby/Videos/item-real/stream.mkv?static=true&MediaSourceId=ms-1&PlaySessionId=sess-42&api_key=tok-abc&X-Emby-Token=tok-abc'
  );
});

test('resolveEmbyDirectStreamCandidate rejects transcoding URLs and deduplicates /emby subpath', () => {
  for (const transcodingUrl of [
    '/videos/100/stream.mp4?VideoCodec=h264&AudioCodec=aac',
    'https://media.example.com/emby/videos/100/stream.mp4?AudioCodec=mp3',
    '/videos/100/master.m3u8?TranscodingProtocol=hls',
    '/videos/100/stream?videocodec=hevc',
  ]) {
    assert.equal(
      resolveEmbyDirectStreamCandidate(
        'https://media.example.com',
        { Id: 'ms-1', DirectStreamUrl: transcodingUrl },
        'tok-1'
      ),
      null,
      `Expected transcoding URL to be rejected: ${transcodingUrl}`
    );
  }

  // Deduplicates /emby prefix when serverUrl already ends with /emby
  const joined = resolveEmbyDirectStreamCandidate(
    'https://media.example.com/emby/',
    { Id: 'ms-1', DirectStreamUrl: '/emby/Videos/100/stream.mkv?MediaSourceId=ms-1' },
    'tok-1'
  );
  assert.equal(
    joined,
    'https://media.example.com/emby/Videos/100/stream.mkv?MediaSourceId=ms-1&static=true&api_key=tok-1'
  );

  // Does not duplicate static= or api_key when already present
  const alreadyAnnotated = resolveEmbyDirectStreamCandidate(
    'https://media.example.com',
    {
      Id: 'ms-1',
      DirectStreamUrl: '/videos/100/stream.mkv?static=true&X-Emby-Token=existing-tok',
    },
    'tok-1'
  );
  assert.equal(
    alreadyAnnotated,
    'https://media.example.com/videos/100/stream.mkv?static=true&X-Emby-Token=existing-tok'
  );
});

test('buildNativeDirectStreamUrl never bypasses Emby 302/307 with stale .strm mediaSource.Path', () => {
  const strmSource = {
    Id: 'ms-strm',
    Container: 'mkv',
    IsRemote: true,
    Path: 'https://stale-cdn.example.net/expired-token/video.mkv',
    DirectStreamUrl: '/videos/200/stream.mkv?MediaSourceId=ms-strm',
  };

  const withDirect = buildNativeDirectStreamUrl(
    'https://emby.example.com',
    '200',
    strmSource,
    'sess-1',
    'tok-1'
  );
  assert.equal(
    withDirect,
    'https://emby.example.com/videos/200/stream.mkv?MediaSourceId=ms-strm&static=true&api_key=tok-1'
  );

  // Even without DirectStreamUrl, must use standard /emby/Videos/{id}/stream, never raw .strm Path
  const withoutDirect = buildNativeDirectStreamUrl(
    'https://emby.example.com',
    '200',
    { ...strmSource, DirectStreamUrl: undefined },
    'sess-1',
    'tok-1'
  );
  assert.match(withoutDirect, /^https:\/\/emby\.example\.com\/emby\/Videos\/200\/stream\.mkv\?static=true/);
  assert.equal(withoutDirect.includes('stale-cdn.example.net'), false);
});

test('resolveEmbyFallbackStreamCandidates orders .strm Path last and blocks private-IP SSRF from public servers', () => {
  const publicSource = {
    Id: 'ms-1',
    Container: 'mkv',
    IsRemote: true,
    DirectStreamUrl: '/videos/9/stream.mkv?MediaSourceId=ms-1',
    Path: 'https://cdn-fallback.example.net/file.mkv',
  };

  const candidates = resolveEmbyFallbackStreamCandidates(
    'https://emby.example.com',
    '9',
    publicSource,
    'sess-1',
    'tok-1'
  );
  assert.equal(candidates.length, 3);
  assert.equal(candidates[0].startsWith('https://emby.example.com/videos/9/stream.mkv'), true);
  assert.equal(candidates[1].startsWith('https://emby.example.com/emby/Videos/9/stream.mkv'), true);
  assert.equal(candidates[2], 'https://cdn-fallback.example.net/file.mkv');

  // Excludes currentUrl from fallback list
  const excludingCurrent = resolveEmbyFallbackStreamCandidates(
    'https://emby.example.com',
    '9',
    publicSource,
    'sess-1',
    'tok-1',
    candidates[0]
  );
  assert.deepEqual(excludingCurrent, [candidates[1], candidates[2]]);

  // Public Emby server must filter loopback / RFC1918 / link-local .strm Path (SSRF protection)
  for (const privatePath of [
    'http://127.0.0.1:8080/internal.mkv',
    'http://localhost:9000/secret.mkv',
    'http://10.0.0.5/lan.mkv',
    'http://172.16.4.2/lan.mkv',
    'http://192.168.1.50/nas.mkv',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]:8080/v6.mkv',
  ]) {
    const filtered = resolveEmbyFallbackStreamCandidates(
      'https://public-emby.example.com',
      '9',
      { ...publicSource, Path: privatePath },
      'sess-1',
      'tok-1'
    );
    assert.equal(
      filtered.includes(privatePath),
      false,
      `Public Emby server must filter private-IP fallback: ${privatePath}`
    );
  }

  // LAN Emby server IS allowed to fall back to a LAN .strm Path
  const lanCandidates = resolveEmbyFallbackStreamCandidates(
    'http://192.168.1.10:8096',
    '9',
    { ...publicSource, Path: 'http://192.168.1.20:5244/d/movie.mkv' },
    'sess-1',
    'tok-1'
  );
  assert.equal(lanCandidates.includes('http://192.168.1.20:5244/d/movie.mkv'), true);
});

test('rebaseMediaSourceForServerUrl rewrites absolute DirectStreamUrl to backup line origin & subpath', () => {
  const rebased = rebaseMediaSourceForServerUrl(
    {
      Id: 'ms-1',
      DirectStreamUrl: 'https://line1.example.com/videos/55/stream.mkv?static=true&api_key=abc',
    },
    'https://line2.example.com:8443/emby/'
  );
  assert.equal(
    rebased.DirectStreamUrl,
    'https://line2.example.com:8443/emby/videos/55/stream.mkv?static=true&api_key=abc'
  );

  // Relative DirectStreamUrl is returned unchanged
  const relative = { Id: 'ms-2', DirectStreamUrl: '/videos/55/stream.mkv' };
  assert.equal(rebaseMediaSourceForServerUrl(relative, 'https://line2.example.com'), relative);
});

test('resolveEmbyDirectStreamCandidate preserves cross-origin signed URLs and annotates known-line URLs cleanly', () => {
  const signedExternalUrl =
    'https://cdn-s3.example-storage.net/bucket/movie.mkv?X-Amz-Signature=deadbeef&X-Amz-Credential=cred123#t=30';

  const resolvedExternal = resolveEmbyDirectStreamCandidate(
    'https://line1.example.com',
    { Id: 'ms-ext', DirectStreamUrl: signedExternalUrl },
    'emby-secret-token',
    ['https://line1.example.com', 'https://line2.example.com/emby']
  );
  // External signed URL must be returned verbatim without leaking Emby api_key or appending static=true
  assert.equal(resolvedExternal, signedExternalUrl);
  assert.equal(resolvedExternal.includes('emby-secret-token'), false);
  assert.equal(resolvedExternal.includes('static=true'), false);

  // Known backup-line URL DOES receive static=true and api_key via searchParams while keeping #fragment
  const resolvedBackupLine = resolveEmbyDirectStreamCandidate(
    'https://line1.example.com',
    {
      Id: 'ms-bak',
      DirectStreamUrl: 'https://line2.example.com/emby/Videos/77/stream.mkv?MediaSourceId=ms-bak#chapter=2',
    },
    'emby-secret-token',
    ['https://line1.example.com', 'https://line2.example.com/emby']
  );
  assert.equal(
    resolvedBackupLine,
    'https://line2.example.com/emby/Videos/77/stream.mkv?MediaSourceId=ms-bak&static=true&api_key=emby-secret-token#chapter=2'
  );
});

test('rebaseMediaSourceForServerUrl skips cross-origin external URLs and rebases multi-line subpaths', () => {
  const knownLines = [
    'https://line1.example.com/media/emby',
    'https://line2.example.com/alt',
    'https://line3.example.com',
  ];

  // Cross-origin third-party CDN/S3 URL must NOT be rewritten when switching backup lines
  const externalSource = {
    Id: 'ms-cdn',
    DirectStreamUrl:
      'https://oss.example-cdn.net/videos/55/stream.mkv?OSSAccessKeyId=ak&Signature=sig999',
  };
  assert.equal(
    rebaseMediaSourceForServerUrl(externalSource, 'https://line2.example.com/alt', knownLines),
    externalSource
  );
  // Even without knownLineUrls, third-party signed URLs must be skipped
  assert.equal(
    rebaseMediaSourceForServerUrl(externalSource, 'https://line2.example.com/alt'),
    externalSource
  );

  // Subpath-to-subpath rebase strips source line subpath prefix before prepending target prefix and preserves #hash
  const subpathSource = {
    Id: 'ms-sub',
    DirectStreamUrl:
      'https://line1.example.com/media/emby/Videos/55/stream.mkv?static=true&api_key=abc#t=120',
  };
  const rebasedToAlt = rebaseMediaSourceForServerUrl(
    subpathSource,
    'https://line2.example.com/alt',
    knownLines
  );
  assert.equal(
    rebasedToAlt.DirectStreamUrl,
    'https://line2.example.com/alt/Videos/55/stream.mkv?static=true&api_key=abc#t=120'
  );

  // Subpath-to-root rebase strips source line subpath prefix cleanly
  const rebasedToRoot = rebaseMediaSourceForServerUrl(
    subpathSource,
    'https://line3.example.com',
    knownLines
  );
  assert.equal(
    rebasedToRoot.DirectStreamUrl,
    'https://line3.example.com/Videos/55/stream.mkv?static=true&api_key=abc#t=120'
  );
});

test('mapStreamTracks maps global Emby MediaStream.Index into independent 1-based mpv aid/sid', () => {
  const { audioTracks, subtitleTracks } = mapStreamTracks(
    'https://emby.example.com',
    'item-1',
    {
      Id: 'ms-1',
      MediaStreams: [
        { Index: 0, Type: 'Video', Codec: 'hevc' },
        { Index: 1, Type: 'Audio', Codec: 'truehd', Language: 'jpn', DisplayTitle: 'Japanese TrueHD', IsDefault: true },
        { Index: 2, Type: 'Audio', Codec: 'aac', Language: 'chi', DisplayTitle: 'Chinese AAC' },
        { Index: 3, Type: 'Subtitle', Codec: 'ass', Language: 'chi', DisplayTitle: '简中特效', IsExternal: false, IsDefault: true },
        { Index: 4, Type: 'Subtitle', Codec: 'subrip', Language: 'eng', DisplayTitle: 'English External', IsExternal: true },
        { Index: 5, Type: 'Subtitle', Codec: 'pgssub', Language: 'jpn', DisplayTitle: '日本語', IsExternal: false },
      ],
    },
    'tok-1'
  );

  assert.equal(audioTracks.length, 2);
  assert.equal(audioTracks[0].mpvId, 1);
  assert.equal(audioTracks[0].originalIndex, 1);
  assert.equal(audioTracks[1].mpvId, 2);
  assert.equal(audioTracks[1].originalIndex, 2);

  assert.equal(subtitleTracks.length, 3);
  assert.equal(subtitleTracks[0].id, 'sub-3');
  assert.equal(subtitleTracks[0].mpvId, 1);
  assert.equal(subtitleTracks[0].isExternal, false);
  assert.equal(subtitleTracks[1].id, 'ext-sub-4');
  assert.equal(subtitleTracks[1].isExternal, true);
  assert.equal(typeof subtitleTracks[1].mpvId, 'string');
  assert.match(String(subtitleTracks[1].mpvId), /\.srt\?/);
  assert.equal(subtitleTracks[2].id, 'sub-5');
  assert.equal(subtitleTracks[2].mpvId, 2);
  assert.equal(subtitleTracks[2].originalIndex, 5);
});

test('buildPlaybackInfoRequestBody declares External & Embed SubtitleProfiles without transcoding', () => {
  const body = buildPlaybackInfoRequestBody();
  assert.equal(body.EnableDirectPlay, true);
  assert.equal(body.EnableDirectStream, true);
  assert.equal('TranscodingProfiles' in body.DeviceProfile, false);

  const profiles = body.DeviceProfile.SubtitleProfiles;
  assert.ok(Array.isArray(profiles) && profiles.length > 0);
  for (const fmt of [
    'srt',
    'subrip',
    'ass',
    'ssa',
    'vtt',
    'webvtt',
    'sub',
    'smi',
    'pgssub',
    'dvdsub',
    'ttml',
    'lrc',
    'mov_text',
    'tx3g',
  ]) {
    assert.ok(
      profiles.some((p) => p.Format === fmt && p.Method === 'External'),
      `Missing External SubtitleProfile for ${fmt}`
    );
    assert.ok(
      profiles.some((p) => p.Format === fmt && p.Method === 'Embed'),
      `Missing Embed SubtitleProfile for ${fmt}`
    );
  }
});

test('mapStreamTracks uses ext-sub- namespace for external subtitles and disambiguates multi-version titles', () => {
  const { subtitleTracks } = mapStreamTracks(
    'https://emby.example.com',
    'item-strm',
    {
      Id: 'ms-strm',
      MediaStreams: [
        // 模拟 .strm 中外挂字幕 Index=1 与内封字幕同处低位索引
        { Index: 1, Type: 'Subtitle', Codec: 'ass', Language: 'chi', DisplayTitle: '简体中文', IsExternal: false },
        { Index: 2, Type: 'Subtitle', Codec: 'subrip', Language: 'chi', DisplayTitle: '简体中文', IsExternal: true },
        { Index: 3, Type: 'Subtitle', Codec: 'subrip', Language: 'chi', DisplayTitle: '简体中文', IsExternal: true },
        { Index: 4, Type: 'Subtitle', Codec: 'ass', Language: 'chi', DisplayTitle: 'Chinese', Title: '双语特效', IsExternal: true },
      ],
    },
    'tok-1'
  );

  assert.deepEqual(
    subtitleTracks.map((t) => t.id),
    ['sub-1', 'ext-sub-2', 'ext-sub-3', 'ext-sub-4']
  );
  assert.equal(subtitleTracks[0].title, '简体中文 (ASS)');
  assert.equal(subtitleTracks[1].title, '简体中文 (SRT · 外挂) #1');
  assert.equal(subtitleTracks[2].title, '简体中文 (SRT · 外挂) #2');
  assert.equal(subtitleTracks[3].title, 'Chinese · 双语特效');
});

test('mergeMediaSources merges MediaStreams by Index without wiping subtitle DeliveryUrl or extra tracks', () => {
  const merged = mergeMediaSources(
    [
      {
        Id: 'ms-1',
        Container: 'mkv',
        DirectStreamUrl: '/videos/1/stream.mkv?MediaSourceId=ms-1',
        MediaStreams: [
          { Index: 0, Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160 },
          {
            Index: 2,
            Type: 'Subtitle',
            Codec: 'subrip',
            IsExternal: true,
            DeliveryUrl: '/Videos/1/ms-1/Subtitles/2/0/Stream.srt',
          },
        ],
      },
    ],
    [
      {
        Id: 'ms-1',
        Container: 'mkv',
        MediaStreams: [
          { Index: 0, Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160 },
          { Index: 1, Type: 'Audio', Codec: 'aac', Language: 'jpn', DisplayTitle: 'Japanese AAC' },
          {
            Index: 2,
            Type: 'Subtitle',
            Codec: 'subrip',
            Language: 'chi',
            DisplayTitle: '简体中文外挂',
            Title: '特效版',
            IsExternal: true,
          },
          {
            Index: 3,
            Type: 'Subtitle',
            Codec: 'ass',
            Language: 'eng',
            DisplayTitle: 'English ASS',
            IsExternal: true,
          },
        ],
      },
    ]
  );

  assert.equal(merged.length, 1);
  const streams = merged[0].MediaStreams || [];
  assert.deepEqual(
    streams.map((s) => s.Index),
    [0, 1, 2, 3]
  );
  // Index 2 既保留 primary 的 DeliveryUrl，又补齐 secondary 的 DisplayTitle/Title/Language
  const sub2 = streams.find((s) => s.Index === 2);
  assert.equal(sub2?.DeliveryUrl, '/Videos/1/ms-1/Subtitles/2/0/Stream.srt');
  assert.equal(sub2?.DisplayTitle, '简体中文外挂');
  assert.equal(sub2?.Title, '特效版');
  assert.equal(sub2?.Language, 'chi');
  // Index 1 与 Index 3 仅存在于 secondary，绝不丢失
  assert.equal(streams.find((s) => s.Index === 1)?.DisplayTitle, 'Japanese AAC');
  assert.equal(streams.find((s) => s.Index === 3)?.DisplayTitle, 'English ASS');
});

test('mergeMediaSources preserves primary version when ms.Id === ms.ItemId and drops only synthetic placeholders', () => {
  // 1. 真实合并多版本：主版本 4K 的 Id 恰好等于 ItemId，次版本 2K 的 Id !== ItemId -> 必须同时保留并 4K 优先
  const mergedReal = mergeMediaSources(
    [
      {
        Id: 'ep-100',
        ItemId: 'ep-100',
        Name: '4K HEVC',
        Container: 'mkv',
        MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160 }],
      },
      {
        Id: 'ms-2k-alt',
        ItemId: 'ep-100',
        Name: '2K DCI',
        Container: 'mkv',
        MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'h264', Width: 2048, Height: 1080 }],
      },
    ],
    [
      {
        Id: 'ep-100',
        ItemId: 'ep-100',
        Name: '4K HEVC',
        Size: 8_000_000_000,
      },
    ]
  );

  assert.equal(mergedReal.length, 2);
  assert.deepEqual(
    mergedReal.map((ms) => ms.Id),
    ['ep-100', 'ms-2k-alt']
  );
  assert.equal(mergedReal[0].Size, 8_000_000_000);
  assert.equal(mergedReal[0]._isSyntheticPlaceholder, undefined);

  // 2. collectSiblingEpisodeMediaSources 合成的占位条目（_isSyntheticPlaceholder: true）在合并真实 MediaSource 后仍被剔除
  const currentEp = {
    Id: 'ep-a',
    Name: 'EP01 4K',
    Type: 'Episode',
    SeasonId: 's-1',
    IndexNumber: 1,
    ParentIndexNumber: 1,
    MediaSources: [
      {
        Id: 'ep-a',
        Name: '4K',
        MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160 }],
      },
    ],
  };
  const siblingWithoutMediaSources = {
    Id: 'ep-b',
    Name: 'EP01 2K',
    Type: 'Episode',
    SeasonId: 's-1',
    IndexNumber: 1,
    ParentIndexNumber: 1,
  };

  const siblingSources = collectSiblingEpisodeMediaSources(currentEp, [
    currentEp,
    siblingWithoutMediaSources,
  ]);
  const placeholder = siblingSources.find((s) => s.Id === 'ep-b');
  assert.equal(placeholder?._isSyntheticPlaceholder, true);

  // 合并真实 PlaybackInfo 源（Id !== ItemId）后，占位条目被自动移除
  const afterRealSiblingLoaded = mergeMediaSources(siblingSources, [
    {
      Id: 'ms-real-b',
      ItemId: 'ep-b',
      Name: '2K Real',
      MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', Width: 2048, Height: 858 }],
    },
  ]);
  assert.deepEqual(
    afterRealSiblingLoaded.map((ms) => ms.Id),
    ['ep-a', 'ms-real-b']
  );

  // 若真实源 Id 恰好与占位条目 Id 相同（ep-b），合并后清除占位标记并保留该真实源
  const afterSameIdPromoted = mergeMediaSources(siblingSources, [
    {
      Id: 'ep-b',
      ItemId: 'ep-b',
      Name: '2K Real SameId',
      MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', Width: 2048, Height: 1080 }],
    },
  ]);
  assert.deepEqual(
    afterSameIdPromoted.map((ms) => ms.Id),
    ['ep-a', 'ep-b']
  );
  assert.equal(afterSameIdPromoted[1]._isSyntheticPlaceholder, undefined);
});

test('getMediaSourceQualityScore and formatMediaSourceMeta classify DCI 2K as 2K while keeping 1920x1080 as 1080p', () => {
  const cases = [
    { width: 3840, height: 2160, expectedTier: 2160, expectedLabel: '4K' },
    { width: 2048, height: 1080, expectedTier: 1440, expectedLabel: '2K' },
    { width: 2048, height: 858, expectedTier: 1440, expectedLabel: '2K' },
    { width: 1920, height: 1080, expectedTier: 1080, expectedLabel: '1080p' },
  ];

  for (const { width, height, expectedTier, expectedLabel } of cases) {
    const ms = {
      Id: `ms-${width}x${height}`,
      Container: 'mkv',
      MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', Width: width, Height: height }],
    };
    assert.equal(
      getMediaSourceQualityScore(ms).resolutionTier,
      expectedTier,
      `Expected tier ${expectedTier} for ${width}x${height}`
    );
    assert.equal(
      formatMediaSourceMeta(ms).resolutionLabel,
      expectedLabel,
      `Expected label ${expectedLabel} for ${width}x${height}`
    );
  }
});

// =============================================================================
// 2. Emby Images (No-Tag Zero-Request 500 Guard & stripImageFormatWebp)
// =============================================================================

test('image resolvers return empty string (zero requests) when item lacks image tags', () => {
  const bareMovie = { Id: 'm-1', Name: 'Unscraped.strm', Type: 'Movie' };
  const bareEpisode = { Id: 'e-1', Name: 'EP01', Type: 'Episode', SeriesId: 's-1' };

  assert.equal(resolveItemPosterUrl('https://emby.example.com', bareMovie), '');
  assert.equal(resolveItemBackdropUrl('https://emby.example.com', bareMovie), '');
  assert.equal(resolveItemLogoUrl('https://emby.example.com', bareMovie), '');
  assert.equal(resolveEpisodeThumbnailUrl('https://emby.example.com', bareEpisode), '');
  assert.equal(resolvePersonImageUrl('https://emby.example.com', { Id: 'p-1', Name: 'Actor' }), '');
});

test('image resolvers prefer Series Primary for Episode poster and ParentBackdrop for Episode hero', () => {
  const episode = {
    Id: 'ep-5',
    Name: 'Episode 5',
    Type: 'Episode',
    SeriesId: 'ser-1',
    SeriesPrimaryImageTag: 'ser-primary-tag',
    ParentBackdropItemId: 'ser-1',
    ParentBackdropImageTags: ['parent-bd-tag'],
    ImageTags: { Primary: 'ep-primary-tag' },
  };

  const poster = resolveItemPosterUrl('https://emby.example.com', episode);
  assert.match(poster, /\/emby\/Items\/ser-1\/Images\/Primary\?.*&tag=ser-primary-tag$/);

  const heroBackdrop = resolveItemBackdropUrl('https://emby.example.com', episode, { mode: 'hero' });
  assert.match(heroBackdrop, /\/emby\/Items\/ser-1\/Images\/Backdrop\/0\?.*&tag=parent-bd-tag$/);

  const thumb = resolveEpisodeThumbnailUrl('https://emby.example.com', episode);
  assert.match(thumb, /\/emby\/Items\/ep-5\/Images\/Primary\?.*&tag=ep-primary-tag$/);
});

test('stripImageFormatWebp removes format=webp while preserving tag and supports nocta-img wrapped URLs', () => {
  const plain = buildItemImageUrl('https://emby.example.com', 'item-1', 'tag-xyz', {
    type: 'Primary',
    maxWidth: 400,
    quality: 85,
    format: 'webp',
  });
  const strippedPlain = stripImageFormatWebp(plain);
  assert.ok(strippedPlain);
  assert.equal(strippedPlain.includes('format=webp'), false);
  assert.equal(strippedPlain.includes('tag=tag-xyz'), true);
  // Second call returns null (one-shot retry lock)
  assert.equal(stripImageFormatWebp(strippedPlain), null);

  // Windows nocta-img.localhost wrapped URL
  const revBefore = getImageProxyRevision();
  const revNext = bumpImageProxyRevision();
  assert.equal(revNext, revBefore + 1);

  const winWrapped = wrapEmbyImageUrl(plain, { isTauri: true, isWindows: true });
  assert.match(winWrapped, /^http:\/\/nocta-img\.localhost\/fetch\?url=/);
  assert.equal(unwrapEmbyImageUrl(winWrapped), plain);

  const strippedWin = stripImageFormatWebp(winWrapped);
  assert.ok(strippedWin);
  assert.match(strippedWin, /^http:\/\/nocta-img\.localhost\/fetch\?url=/);
  const unwrappedStrippedWin = unwrapEmbyImageUrl(strippedWin);
  assert.equal(unwrappedStrippedWin.includes('format=webp'), false);
  assert.equal(unwrappedStrippedWin.includes('tag=tag-xyz'), true);

  // macOS/Linux nocta-img:// wrapped URL
  const macWrapped = wrapEmbyImageUrl(plain, { isTauri: true, isWindows: false });
  assert.match(macWrapped, /^nocta-img:\/\/localhost\/fetch\?url=/);
  const strippedMac = stripImageFormatWebp(macWrapped);
  assert.ok(strippedMac);
  assert.match(strippedMac, /^nocta-img:\/\/localhost\/fetch\?url=/);
  assert.equal(unwrapEmbyImageUrl(strippedMac).includes('format=webp'), false);
  assert.equal(unwrapEmbyImageUrl(strippedMac).includes('tag=tag-xyz'), true);
});

// =============================================================================
// 3. Multi-Line Server Routing & Unified Proxy Policy (src/utils/serverLines.ts)
// =============================================================================

test('reconcileServerLines normalizes URLs, keeps active backup line in sync, and falls back when deleted', () => {
  const synced = reconcileServerLines({
    url: 'old.example.com:8096/',
    primaryUrl: 'primary.example.com:8096/',
    activeLineId: 'bak-1',
    backupLines: [
      { id: 'bak-1', name: 'HK Line', url: 'https://hk.example.com/', proxyMode: 'proxy' },
    ],
  });

  assert.equal(synced.primaryUrl, 'http://primary.example.com:8096');
  assert.equal(synced.activeLineId, 'bak-1');
  assert.equal(synced.url, 'https://hk.example.com');
  assert.equal(synced.primaryProxyMode, 'follow');
  assert.equal(getActiveServerLine(synced)?.id, 'bak-1');

  // When activeLineId points to a deleted backup line, gracefully revert to primary
  const recovered = reconcileServerLines({
    ...synced,
    backupLines: [],
  });
  assert.equal(recovered.activeLineId, PRIMARY_LINE_ID);
  assert.equal(recovered.url, 'http://primary.example.com:8096');
});

test('resolveForcedProxyConfig and resolveLineProxyPolicy respect line mode, server flags, and global proxy', () => {
  const globalManual = { type: 'manual', serverUrl: 'http://127.0.0.1:7890' };
  const globalDirectWithSaved = { type: 'direct', serverUrl: 'socks5://127.0.0.1:10808' };
  const serverManual = { type: 'manual', serverUrl: 'http://127.0.0.1:8888' };

  assert.deepEqual(resolveForcedProxyConfig(globalManual, serverManual), serverManual);
  assert.deepEqual(resolveForcedProxyConfig(globalManual, { type: 'direct' }), globalManual);
  assert.deepEqual(resolveForcedProxyConfig(globalDirectWithSaved, null), {
    type: 'manual',
    serverUrl: 'socks5://127.0.0.1:10808',
  });
  assert.deepEqual(resolveForcedProxyConfig({ type: 'direct' }, null), { type: 'system' });

  // Line direct overrides global proxy
  const directPolicy = resolveLineProxyPolicy('direct', { directLibrary: false }, globalManual, 'library');
  assert.deepEqual(directPolicy, { proxyConfig: { type: 'direct' }, direct: true, forceProxy: false });

  // Line proxy forces proxy even if server directPlayback=true
  const forcedPolicy = resolveLineProxyPolicy(
    'proxy',
    { directPlayback: true, proxyConfig: serverManual },
    { type: 'direct' },
    'playback'
  );
  assert.deepEqual(forcedPolicy, { proxyConfig: serverManual, direct: false, forceProxy: true });

  // Line follow respects scope-specific directLibrary vs directPlayback
  const followLib = resolveLineProxyPolicy(
    'follow',
    { directLibrary: true, directPlayback: false },
    globalManual,
    'library'
  );
  assert.equal(followLib.direct, true);

  const followPlay = resolveLineProxyPolicy(
    'follow',
    { directLibrary: true, directPlayback: false },
    globalManual,
    'playback'
  );
  assert.equal(followPlay.direct, false);
  assert.deepEqual(followPlay.proxyConfig, globalManual);
});

test('resolveServerPlaybackProxyOptions resolves active line proxy options consistently', () => {
  const globalProxy = { type: 'manual', serverUrl: 'http://127.0.0.1:7890' };

  const serverOnProxyBackup = {
    url: 'https://bak.example.com',
    primaryUrl: 'https://main.example.com',
    activeLineId: 'bak-proxy',
    directPlayback: true,
    backupLines: [
      { id: 'bak-proxy', name: 'Proxy Backup', url: 'https://bak.example.com', proxyMode: 'proxy' },
    ],
  };

  const proxyOpts = resolveServerPlaybackProxyOptions(serverOnProxyBackup, globalProxy);
  assert.equal(proxyOpts.directPlayback, false);
  assert.equal(proxyOpts.forceProxy, true);
  assert.deepEqual(proxyOpts.serverProxyConfig, globalProxy);

  const serverOnDirectPrimary = {
    url: 'https://main.example.com',
    primaryUrl: 'https://main.example.com',
    primaryProxyMode: 'direct',
    proxyConfig: { type: 'manual', serverUrl: 'http://127.0.0.1:9999' },
    activeLineId: PRIMARY_LINE_ID,
    backupLines: [],
  };
  const directOpts = resolveServerPlaybackProxyOptions(serverOnDirectPrimary, globalProxy);
  assert.equal(directOpts.directPlayback, true);
  assert.equal(directOpts.forceProxy, false);
  // Preserves non-direct serverProxyConfig so in-player temporary force-proxy override still works
  assert.deepEqual(directOpts.serverProxyConfig, serverOnDirectPrimary.proxyConfig);
});

test('mergeBackupLines and resolveMergedActiveLineId deduplicate by URL and remap active IDs across devices', () => {
  const merged = mergeBackupLines(
    [
      {
        id: 'local-1',
        name: 'SG Direct',
        url: 'https://sg.example.com/',
        proxyMode: 'direct',
        lastLatencyMs: 90,
        lastTestAt: 1000,
      },
    ],
    [
      {
        id: 'remote-99',
        name: 'SG Remote',
        url: 'https://SG.EXAMPLE.COM',
        proxyMode: 'proxy',
        lastLatencyMs: 28,
        lastTestAt: 5000,
      },
    ]
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'local-1');
  assert.equal(merged[0].lastLatencyMs, 28);
  assert.equal(merged[0].lastTestAt, 5000);

  const remappedActiveId = resolveMergedActiveLineId(
    {
      url: 'https://main.example.com',
      primaryUrl: 'https://main.example.com',
      activeLineId: PRIMARY_LINE_ID,
      backupLines: merged,
    },
    {
      url: 'https://sg.example.com',
      primaryUrl: 'https://main.example.com',
      activeLineId: 'remote-99',
      backupLines: [
        { id: 'remote-99', name: 'SG Remote', url: 'https://sg.example.com', proxyMode: 'proxy' },
      ],
    },
    merged
  );
  assert.equal(remappedActiveId, 'local-1');
});
