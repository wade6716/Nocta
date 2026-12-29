import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildExternalSubtitleCandidateUrls,
  buildHtml5VttCandidateUrls,
  extractSubtitleExtFromUrl,
  formatMpvTrackIdPropertyValue,
  formatSubtitleCodecLabel,
  isExternalSubtitleSource,
  isManagedTempSubtitlePath,
  isRejectedSubtitleContentType,
  isValidWebVttContent,
  languagesMatch,
  looksLikeHtmlErrorPayload,
  normalizeSubtitleFormatExtension,
  normalizeSubtitlePathKey,
  reconcileAudioTracks,
  reconcileSubtitleTracks,
  redactSubtitleUrlForLog,
} from '../src/player/subtitleTrackUtils.ts';

test('normalizeSubtitleFormatExtension maps FFmpeg/Emby codec names to valid Emby extensions', () => {
  assert.equal(normalizeSubtitleFormatExtension('subrip'), 'srt');
  assert.equal(normalizeSubtitleFormatExtension('SRT'), 'srt');
  assert.equal(normalizeSubtitleFormatExtension('webvtt'), 'vtt');
  assert.equal(normalizeSubtitleFormatExtension('mov_text'), 'srt');
  assert.equal(normalizeSubtitleFormatExtension('ass'), 'ass');
  assert.equal(normalizeSubtitleFormatExtension('ssa'), 'ssa');
  assert.equal(normalizeSubtitleFormatExtension('pgssub'), 'sup');
  assert.equal(normalizeSubtitleFormatExtension(undefined), 'srt');
});

test('buildExternalSubtitleCandidateUrls prioritizes DeliveryUrl and avoids invalid Stream.subrip', () => {
  const urls = buildExternalSubtitleCandidateUrls(
    'https://emby.example.com/',
    'item-100',
    'ms-200',
    {
      Index: 4,
      Codec: 'subrip',
      DeliveryUrl: '/Videos/item-100/ms-200/Subtitles/4/Stream.srt?api_key=tok123',
      IsExternal: true,
      IsTextSubtitleStream: true,
    },
    'tok123'
  );

  assert.equal(urls[0], 'https://emby.example.com/Videos/item-100/ms-200/Subtitles/4/Stream.srt?api_key=tok123');
  assert.equal(
    urls[1],
    'https://emby.example.com/emby/Videos/item-100/ms-200/Subtitles/4/Stream.srt?api_key=tok123'
  );
  assert.ok(urls.every((u) => !u.includes('Stream.subrip')));
  assert.ok(urls.some((u) => u.includes('/Subtitles/4/0/Stream.srt?api_key=tok123')));
  assert.ok(urls.some((u) => u.includes('/Subtitles/4/Stream.vtt?api_key=tok123')));

  // Image subtitle (PGS) should not append text srt/vtt fallbacks
  const pgsUrls = buildExternalSubtitleCandidateUrls(
    'https://emby.example.com',
    'item-100',
    'ms-200',
    {
      Index: 5,
      Codec: 'pgssub',
      IsExternal: true,
      IsTextSubtitleStream: false,
    },
    'tok123'
  );
  assert.ok(pgsUrls.some((u) => u.includes('/Stream.sup?api_key=tok123')));
  assert.ok(pgsUrls.every((u) => !u.includes('/Stream.srt') && !u.includes('/Stream.vtt')));
});

test('buildHtml5VttCandidateUrls builds Emby and root VTT conversion endpoints without duplicating /emby', () => {
  const urls = buildHtml5VttCandidateUrls(
    'https://emby.example.com',
    'item-1',
    'ms-1',
    3,
    'tok-abc',
    ['https://cdn.example.com/subs/custom.vtt', 'https://cdn.example.com/subs/custom.srt']
  );
  assert.deepEqual(urls, [
    'https://emby.example.com/emby/Videos/item-1/ms-1/Subtitles/3/Stream.vtt?api_key=tok-abc',
    'https://emby.example.com/emby/Videos/item-1/ms-1/Subtitles/3/0/Stream.vtt?api_key=tok-abc',
    'https://emby.example.com/Videos/item-1/ms-1/Subtitles/3/Stream.vtt?api_key=tok-abc',
    'https://emby.example.com/Videos/item-1/ms-1/Subtitles/3/0/Stream.vtt?api_key=tok-abc',
    'https://cdn.example.com/subs/custom.vtt',
  ]);

  const embySubpathUrls = buildHtml5VttCandidateUrls(
    'https://emby.example.com/emby/',
    'item/1',
    'ms 2',
    3,
    'tok-abc'
  );
  assert.deepEqual(embySubpathUrls, [
    'https://emby.example.com/emby/Videos/item%2F1/ms%202/Subtitles/3/Stream.vtt?api_key=tok-abc',
    'https://emby.example.com/emby/Videos/item%2F1/ms%202/Subtitles/3/0/Stream.vtt?api_key=tok-abc',
  ]);
});

test('buildExternalSubtitleCandidateUrls avoids /emby/emby and subpath duplication and encodes IDs', () => {
  const embySuffixUrls = buildExternalSubtitleCandidateUrls(
    'https://media.example.com/emby',
    'id/1',
    'src#2',
    {
      Index: 2,
      Codec: 'subrip',
      DeliveryUrl: '/emby/Videos/id%2F1/src%232/Subtitles/2/Stream.srt?api_key=tok',
      IsExternal: true,
      IsTextSubtitleStream: true,
    },
    'tok'
  );
  assert.ok(embySuffixUrls.every((u) => !u.includes('/emby/emby/')));
  assert.equal(
    embySuffixUrls[0],
    'https://media.example.com/emby/Videos/id%2F1/src%232/Subtitles/2/Stream.srt?api_key=tok'
  );
  assert.ok(
    embySuffixUrls.some((u) =>
      u.includes('/emby/Videos/id%2F1/src%232/Subtitles/2/0/Stream.srt?api_key=tok')
    )
  );

  const reverseProxyUrls = buildExternalSubtitleCandidateUrls(
    'https://media.example.com/cinema',
    'item-9',
    'ms-9',
    {
      Index: 6,
      Codec: 'ass',
      DeliveryUrl: '/cinema/emby/Videos/item-9/ms-9/Subtitles/6/Stream.ass',
      IsExternal: true,
      IsTextSubtitleStream: true,
    },
    'tok9'
  );
  assert.ok(reverseProxyUrls.every((u) => !u.includes('/cinema/cinema/')));
  assert.equal(
    reverseProxyUrls[0],
    'https://media.example.com/cinema/emby/Videos/item-9/ms-9/Subtitles/6/Stream.ass?api_key=tok9'
  );
});

test('subtitle payload validation, log redaction, and path normalization helpers', () => {
  assert.equal(isRejectedSubtitleContentType('text/html; charset=utf-8'), true);
  assert.equal(isRejectedSubtitleContentType('application/json'), true);
  assert.equal(isRejectedSubtitleContentType('text/vtt; charset=utf-8'), false);
  assert.equal(isRejectedSubtitleContentType('application/x-subrip'), false);
  assert.equal(isRejectedSubtitleContentType(null), false);

  assert.equal(looksLikeHtmlErrorPayload('<!DOCTYPE html><html><body>404</body></html>'), true);
  assert.equal(
    looksLikeHtmlErrorPayload(new TextEncoder().encode('  <html><head></head></html>')),
    true
  );
  assert.equal(looksLikeHtmlErrorPayload('{1}{25}MicroDVD line'), false);
  assert.equal(looksLikeHtmlErrorPayload('<?xml version="1.0"?><tt></tt>'), false);
  assert.equal(looksLikeHtmlErrorPayload('1\n00:00:01,000 --> 00:00:02,000\nHello'), false);

  assert.equal(isValidWebVttContent('\uFEFFWEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi'), true);
  assert.equal(isValidWebVttContent('<html>404</html>'), false);
  assert.equal(isValidWebVttContent('1\n00:00:01,000 --> 00:00:02,000\nSRT'), false);

  assert.equal(
    redactSubtitleUrlForLog('https://emby.example.com/Stream.srt?api_key=secret123&foo=bar'),
    'https://emby.example.com/Stream.srt?api_key=***&foo=bar'
  );

  assert.equal(
    normalizeSubtitlePathKey('/private/var/folders/ab/nocta-subtitles/sub_1.srt'),
    normalizeSubtitlePathKey('/var/folders/ab/nocta-subtitles/sub_1.srt')
  );
  assert.equal(
    normalizeSubtitlePathKey('/private/tmp/nocta-subtitles/sub_1.srt'),
    normalizeSubtitlePathKey('/tmp/nocta-subtitles/sub_1.srt')
  );
  assert.equal(
    normalizeSubtitlePathKey('C:\\Temp\\nocta-subtitles\\sub_1.srt'),
    normalizeSubtitlePathKey('c:/Temp/nocta-subtitles/sub_1.srt')
  );
});

test('isExternalSubtitleSource distinguishes URLs and local paths from numeric mpv sids', () => {
  assert.equal(isExternalSubtitleSource('https://emby.example.com/sub.srt'), true);
  assert.equal(isExternalSubtitleSource('/var/folders/xx/nocta-subtitles/sub_1.srt'), true);
  assert.equal(isExternalSubtitleSource('C:\\Users\\demo\\AppData\\Local\\Temp\\nocta-subtitles\\sub_1.srt'), true);
  assert.equal(isExternalSubtitleSource('blob:http://localhost/abc'), true);
  assert.equal(isExternalSubtitleSource('1'), false);
  assert.equal(isExternalSubtitleSource('sub-2'), false);
  assert.equal(isExternalSubtitleSource(''), false);

  assert.equal(isManagedTempSubtitlePath('/tmp/nocta-subtitles/sub_1.srt'), true);
  assert.equal(isManagedTempSubtitlePath('C:\\Temp\\nocta-subtitles\\sub_1.ass'), true);
  assert.equal(isManagedTempSubtitlePath('/Users/demo/Downloads/custom.srt'), false);
});

test('formatMpvTrackIdPropertyValue always returns string to avoid libmpv-wrapper double coercion (-11)', () => {
  assert.strictEqual(formatMpvTrackIdPropertyValue(1), '1');
  assert.strictEqual(formatMpvTrackIdPropertyValue('1'), '1');
  assert.strictEqual(formatMpvTrackIdPropertyValue('sub-12'), '12');
  assert.strictEqual(formatMpvTrackIdPropertyValue('audio-2'), '2');
  assert.strictEqual(formatMpvTrackIdPropertyValue('AUTO'), 'auto');
  assert.strictEqual(formatMpvTrackIdPropertyValue('no'), 'no');
  assert.strictEqual(formatMpvTrackIdPropertyValue(''), 'no');
  assert.equal(typeof formatMpvTrackIdPropertyValue(3), 'string');
});

test('languagesMatch normalizes ISO-639-1/2/3 and regional language codes', () => {
  assert.equal(languagesMatch('chi', 'zh'), true);
  assert.equal(languagesMatch('zho', 'zh-CN'), true);
  assert.equal(languagesMatch('chs', 'zh-Hans'), true);
  assert.equal(languagesMatch('eng', 'en-US'), true);
  assert.equal(languagesMatch('jpn', 'ja'), true);
  assert.equal(languagesMatch('chi', 'eng'), false);
  assert.equal(languagesMatch(undefined, 'zh'), false);
});

test('reconcileSubtitleTracks enriches titles, filters managed temp echoes, and fixes selectedSubtitleId', () => {
  const embyInitial = [
    {
      id: 'sub-3',
      type: 'subtitle',
      mpvId: 1,
      title: '简体中文 (ASS)',
      language: 'chi',
      codec: 'ass',
      isExternal: false,
      isDefault: true,
      originalIndex: 3,
    },
    {
      id: 'sub-4',
      type: 'subtitle',
      mpvId: 2,
      title: 'English (SRT)',
      language: 'eng',
      codec: 'subrip',
      isExternal: false,
      isDefault: false,
      originalIndex: 4,
    },
    {
      id: 'sub-5',
      type: 'subtitle',
      mpvId: 'https://emby.example.com/emby/Videos/1/1/Subtitles/5/Stream.srt?api_key=tok',
      title: '日本語 (外挂 SRT)',
      language: 'jpn',
      codec: 'subrip',
      isExternal: true,
      isDefault: false,
      originalIndex: 5,
    },
  ];

  // 1. mpv 首次上报内封 track-list（ID 为 1-based sub-1 / sub-2，标题仅为语言码）
  const mpvInitial = [
    {
      id: 'sub-1',
      type: 'subtitle',
      mpvId: 1,
      title: 'chi',
      language: 'chi',
      codec: 'ass',
      isExternal: false,
      isDefault: true,
      isSelected: true,
      originalIndex: 1,
    },
    {
      id: 'sub-2',
      type: 'subtitle',
      mpvId: 2,
      title: 'eng',
      language: 'eng',
      codec: 'subrip',
      isExternal: false,
      isDefault: false,
      isSelected: false,
      originalIndex: 2,
    },
  ];

  const afterMpv = reconcileSubtitleTracks(embyInitial, 'sub-3', mpvInitial);
  assert.equal(afterMpv.subtitleTracks.length, 3);
  assert.equal(afterMpv.subtitleTracks[0].id, 'sub-1');
  assert.equal(afterMpv.subtitleTracks[0].title, '简体中文 (ASS)');
  assert.equal(afterMpv.subtitleTracks[1].title, 'English (SRT)');
  assert.equal(afterMpv.subtitleTracks[2].id, 'sub-5');
  assert.equal(afterMpv.selectedSubtitleId, 'sub-1');

  // 2. 用户选中 Emby 外挂字幕 sub-5，mpv 加载托管临时文件并回显 track-list -> 不得产生重复项，且保持选中 sub-5
  const mpvWithManagedTemp = [
    { ...mpvInitial[0], isSelected: false },
    mpvInitial[1],
    {
      id: 'sub-3',
      type: 'subtitle',
      mpvId: 3,
      title: 'sub_item_ms_5.srt',
      language: undefined,
      codec: 'subrip',
      isExternal: true,
      isDefault: false,
      isSelected: true,
      originalIndex: 3,
      externalFilename: '/tmp/nocta-subtitles/sub_item_ms_5.srt',
    },
  ];
  const afterExtSelect = reconcileSubtitleTracks(
    afterMpv.subtitleTracks,
    'sub-5',
    mpvWithManagedTemp
  );
  assert.equal(afterExtSelect.subtitleTracks.length, 3);
  assert.equal(afterExtSelect.selectedSubtitleId, 'sub-5');

  // 3. 用户拖入本机外挂字幕文件 -> 应保留并切换选中至该新拖入轨道
  const mpvWithUserDrop = [
    ...mpvWithManagedTemp.map((t) => ({ ...t, isSelected: false })),
    {
      id: 'sub-4',
      type: 'subtitle',
      mpvId: 4,
      title: 'my-local.ass',
      language: undefined,
      codec: 'ass',
      isExternal: true,
      isDefault: false,
      isSelected: true,
      originalIndex: 4,
      externalFilename: '/Users/demo/Downloads/my-local.ass',
    },
  ];
  const afterDrop = reconcileSubtitleTracks(
    afterExtSelect.subtitleTracks,
    'sub-5',
    mpvWithUserDrop
  );
  assert.equal(afterDrop.subtitleTracks.length, 4);
  assert.equal(afterDrop.selectedSubtitleId, 'sub-4');

  // 4. 用户关闭字幕（prevSelectedId=null，mpv 均未选中）-> 保持 null
  const afterClose = reconcileSubtitleTracks(
    afterMpv.subtitleTracks,
    null,
    mpvInitial.map((t) => ({ ...t, isSelected: false }))
  );
  assert.equal(afterClose.selectedSubtitleId, null);

  // 5. 从已有本机拖入外挂字幕切回 Emby 外挂字幕（下载中 mpv 仍上报旧本机外挂 selected）-> 保持选中 Emby 外挂字幕
  const switchingBackToEmbyExt = reconcileSubtitleTracks(
    afterDrop.subtitleTracks,
    'sub-5',
    mpvWithUserDrop
  );
  assert.equal(switchingBackToEmbyExt.selectedSubtitleId, 'sub-5');

  // 6. 同一语言和标题的多条 Emby 外挂字幕（例如不同版本/格式）不得互相吞并，且应过滤直链回显
  const duplicateTitleEmbySubs = [
    {
      id: 'sub-10',
      type: 'subtitle',
      mpvId: 'https://emby.example.com/emby/Videos/1/1/Subtitles/10/Stream.srt?api_key=tok',
      externalUrls: ['https://emby.example.com/emby/Videos/1/1/Subtitles/10/Stream.srt?api_key=tok'],
      title: 'Chinese',
      language: 'chi',
      codec: 'subrip',
      isExternal: true,
      isDefault: false,
      originalIndex: 10,
    },
    {
      id: 'sub-11',
      type: 'subtitle',
      mpvId: 'https://emby.example.com/emby/Videos/1/1/Subtitles/11/Stream.ass?api_key=tok',
      externalUrls: ['https://emby.example.com/emby/Videos/1/1/Subtitles/11/Stream.ass?api_key=tok'],
      title: 'Chinese',
      language: 'chi',
      codec: 'ass',
      isExternal: true,
      isDefault: false,
      originalIndex: 11,
    },
  ];
  const mpvDirectUrlEcho = [
    {
      id: 'sub-1',
      type: 'subtitle',
      mpvId: 1,
      title: 'Stream.srt',
      language: undefined,
      codec: 'subrip',
      isExternal: true,
      isDefault: false,
      isSelected: true,
      originalIndex: 1,
      externalFilename:
        'https://emby.example.com/emby/Videos/1/1/Subtitles/10/Stream.srt?api_key=tok',
    },
  ];
  const mergedSameTitle = reconcileSubtitleTracks(
    duplicateTitleEmbySubs,
    'sub-10',
    mpvDirectUrlEcho
  );
  assert.equal(mergedSameTitle.subtitleTracks.length, 2);
  assert.deepEqual(
    mergedSameTitle.subtitleTracks.map((t) => t.id),
    ['sub-10', 'sub-11']
  );
  assert.equal(mergedSameTitle.selectedSubtitleId, 'sub-10');
});

test('reconcileAudioTracks enriches generic mpv titles and tracks active selection', () => {
  const embyAudio = [
    {
      id: 'audio-1',
      type: 'audio',
      mpvId: 1,
      title: '国语 (AC3 5.1)',
      language: 'chi',
      codec: 'ac3',
      isExternal: false,
      isDefault: true,
      originalIndex: 1,
    },
    {
      id: 'audio-2',
      type: 'audio',
      mpvId: 2,
      title: 'English (DTS-HD MA)',
      language: 'eng',
      codec: 'dts',
      isExternal: false,
      isDefault: false,
      originalIndex: 2,
    },
  ];
  const mpvAudio = [
    {
      id: 'audio-1',
      type: 'audio',
      mpvId: 1,
      title: 'chi',
      language: 'chi',
      codec: 'ac3',
      isExternal: false,
      isDefault: true,
      isSelected: false,
      originalIndex: 1,
    },
    {
      id: 'audio-2',
      type: 'audio',
      mpvId: 2,
      title: 'eng',
      language: 'eng',
      codec: 'dts',
      isExternal: false,
      isDefault: false,
      isSelected: true,
      originalIndex: 2,
    },
  ];
  const res = reconcileAudioTracks(embyAudio, 'audio-1', mpvAudio);
  assert.equal(res.audioTracks[0].title, '国语 (AC3 5.1)');
  assert.equal(res.audioTracks[1].title, 'English (DTS-HD MA)');
  assert.equal(res.selectedAudioId, 'audio-2');
});

test('extractSubtitleExtFromUrl ignores dots in query parameters and normalizes format', () => {
  assert.equal(
    extractSubtitleExtFromUrl(
      'https://emby.example.com/emby/Videos/1/2/Subtitles/3/Stream.ass?MediaSourceId=abc.123&api_key=tok.xyz',
      'srt'
    ),
    'ass'
  );
  assert.equal(
    extractSubtitleExtFromUrl(
      'https://emby.example.com/emby/Videos/1/2/Subtitles/3/Stream?MediaSourceId=abc.123',
      'vtt'
    ),
    'vtt'
  );
  assert.equal(
    extractSubtitleExtFromUrl(
      '/emby/Videos/1/2/Subtitles/3/Stream.subrip?MediaSourceId=v1.2.3',
      'ass'
    ),
    'srt'
  );
  assert.equal(
    extractSubtitleExtFromUrl('https://cdn.example.com/subs/ep01.webvtt#frag.4', 'srt'),
    'vtt'
  );
  assert.equal(extractSubtitleExtFromUrl('', 'SUBRIP'), 'srt');
  assert.equal(formatSubtitleCodecLabel('subrip'), 'SRT');
  assert.equal(formatSubtitleCodecLabel('pgssub'), 'PGS');
  assert.equal(formatSubtitleCodecLabel('ass'), 'ASS');
});

test('reconcileSubtitleTracks prevents .strm internal/external id collision and protects pendingManualSelectId', () => {
  // 1. 模拟 .strm 或遗留外挂字幕携带 sub-1 与 mpv 内封轨道 sub-1 同 ID 冲突
  const legacyCollidingPrev = [
    {
      id: 'sub-1',
      type: 'subtitle',
      mpvId: 'https://emby.example.com/emby/Videos/9/ms/Subtitles/1/Stream.ass?api_key=tok',
      externalUrls: [
        'https://emby.example.com/emby/Videos/9/ms/Subtitles/1/Stream.ass?api_key=tok',
      ],
      title: '简中特效外挂',
      language: 'chi',
      codec: 'ass',
      isExternal: true,
      isDefault: false,
      originalIndex: 1,
    },
  ];
  const mpvIncoming = [
    {
      id: 'sub-1',
      type: 'subtitle',
      mpvId: 1,
      title: 'English Internal',
      language: 'eng',
      codec: 'subrip',
      isExternal: false,
      isDefault: true,
      isSelected: true,
      originalIndex: 1,
    },
    {
      id: 'sub-2',
      type: 'subtitle',
      mpvId: 2,
      title: '日本語 Internal',
      language: 'jpn',
      codec: 'ass',
      isExternal: false,
      isDefault: false,
      isSelected: false,
      originalIndex: 2,
    },
  ];

  const disambiguated = reconcileSubtitleTracks(legacyCollidingPrev, 'sub-1', mpvIncoming);
  assert.equal(disambiguated.subtitleTracks.length, 3);
  const ids = disambiguated.subtitleTracks.map((t) => t.id);
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.includes('sub-1'));
  assert.ok(ids.includes('ext-sub-1'));
  // 原先选中的外挂字幕被消歧为 ext-sub-1 后仍保持选中，不被内封 sub-1 劫持
  assert.equal(disambiguated.selectedSubtitleId, 'ext-sub-1');

  // 2. 用户手动切到 sub-2，但过期 mpv track-list 仍报告 sub-1 isSelected=true -> 必须保持 sub-2 不回弹
  const pendingSwitch = reconcileSubtitleTracks(
    disambiguated.subtitleTracks,
    'sub-2',
    mpvIncoming,
    { hasPendingManualSelect: true, pendingManualSelectId: 'sub-2' }
  );
  assert.equal(pendingSwitch.selectedSubtitleId, 'sub-2');

  // 3. 用户手动点击「关闭字幕」，过期 mpv track-list 仍报告 sub-1 isSelected=true -> 必须保持 null 不回弹
  const pendingOff = reconcileSubtitleTracks(
    disambiguated.subtitleTracks,
    null,
    mpvIncoming,
    { hasPendingManualSelect: true, pendingManualSelectId: null }
  );
  assert.equal(pendingOff.selectedSubtitleId, null);

  // 4. 用户手动切到外挂字幕 ext-sub-1，过期 mpv track-list 仍报告内封 sub-1 isSelected=true -> 保持 ext-sub-1
  const pendingExt = reconcileSubtitleTracks(
    disambiguated.subtitleTracks,
    'ext-sub-1',
    mpvIncoming,
    { hasPendingManualSelect: true, pendingManualSelectId: 'ext-sub-1' }
  );
  assert.equal(pendingExt.selectedSubtitleId, 'ext-sub-1');
});
