import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeVirtualRange,
  resolvePosterGridColumns,
  resolveSearchGridColumns,
} from '../src/hooks/useVirtualWindow.ts';
import {
  base64ToUint8Array,
  decryptData,
  encryptData,
  uint8ArrayToBase64,
} from '../src/utils/crypto.ts';
import {
  computeDanmakuHeatmapAndPeaks,
  suggestDanmakuOffsetAlignment,
  transformDanmakuCommentsFast,
} from '../src/player/danmakuWorkerCore.ts';
import {
  clearAllPageCaches,
  registerPageCacheClearHook,
} from '../src/services/pageCache.ts';

test('computeVirtualRange handles empty lists and computes exact slice + padding invariants', () => {
  const empty = computeVirtualRange({
    rowCount: 0,
    rowHeight: 60,
    scrollTop: 0,
    viewportHeight: 600,
  });
  assert.deepEqual(empty, {
    startIndex: 0,
    endIndex: -1,
    paddingTop: 0,
    paddingBottom: 0,
    totalHeight: 0,
  });

  const mid = computeVirtualRange({
    rowCount: 200,
    rowHeight: 50,
    scrollTop: 2500, // row 50
    viewportHeight: 500, // 10 visible rows (50..59)
    overscan: 3,
  });
  assert.equal(mid.startIndex, 47);
  assert.equal(mid.endIndex, 62);
  assert.equal(mid.paddingTop, 47 * 50);
  assert.equal(mid.paddingBottom, (200 - 1 - 62) * 50);
  assert.equal(
    mid.paddingTop + (mid.endIndex - mid.startIndex + 1) * 50 + mid.paddingBottom,
    mid.totalHeight
  );

  const clampedBottom = computeVirtualRange({
    rowCount: 20,
    rowHeight: 100,
    scrollTop: 99999,
    viewportHeight: 300,
    overscan: 2,
  });
  assert.equal(clampedBottom.endIndex, 19);
  assert.equal(clampedBottom.paddingBottom, 0);
});

test('resolvePosterGridColumns matches LibraryPage responsive breakpoints', () => {
  assert.equal(resolvePosterGridColumns(400), 2);
  assert.equal(resolvePosterGridColumns(640), 3);
  assert.equal(resolvePosterGridColumns(768), 4);
  assert.equal(resolvePosterGridColumns(1024), 5);
  assert.equal(resolvePosterGridColumns(1280), 6);
  assert.equal(resolvePosterGridColumns(1536), 7);
});

test('resolveSearchGridColumns matches SearchPage responsive breakpoints', () => {
  assert.equal(resolveSearchGridColumns(400), 2);
  assert.equal(resolveSearchGridColumns(640), 3);
  assert.equal(resolveSearchGridColumns(768), 4);
  assert.equal(resolveSearchGridColumns(1024), 6);
  assert.equal(resolveSearchGridColumns(1600), 6);
});

test('chunked Base64 encoding and AES-GCM crypto roundtrip handle large multi-chunk payloads', async () => {
  assert.equal(uint8ArrayToBase64(new Uint8Array(0)), '');
  assert.equal(base64ToUint8Array('').byteLength, 0);

  // 超过 16 KiB 分块阈值数倍的二进制数据（140 KiB），验证跨块边界拼接准确性
  const large = new Uint8Array(140 * 1024 + 13);
  for (let i = 0; i < large.length; i++) {
    large[i] = (i * 31 + 7) & 0xff;
  }
  const encoded = uint8ArrayToBase64(large);
  const decoded = base64ToUint8Array(encoded);
  assert.equal(decoded.byteLength, large.byteLength);
  assert.deepEqual(decoded, large);

  const sampleJson = JSON.stringify({
    note: 'Nocta sync perf payload',
    entries: Array.from({ length: 200 }, (_, i) => ({ id: `ep-${i}`, offset: i * 0.5 })),
  });
  const encrypted = await encryptData(sampleJson, 'test-passphrase-123');
  const decrypted = await decryptData(
    encrypted.ciphertext,
    encrypted.iv,
    encrypted.salt,
    'test-passphrase-123'
  );
  assert.equal(decrypted, sampleJson);
});

test('transformDanmakuCommentsFast shares flyweight style objects and does not mutate base style on duplicate merge', () => {
  const raw = [
    { cid: 1, p: '10.0,1,25,16777215', m: '前方高能' },
    { cid: 2, p: '10.5,1,25,16777215', m: '前方高能' },
    { cid: 3, p: '11.0,1,25,16777215', m: '前方高能' },
    { cid: 4, p: '15.0,1,25,16777215', m: '普通白字A' },
    { cid: 5, p: '16.0,1,25,16777215', m: '普通白字B' },
    { cid: 6, p: '17.0,5,25,16711680', m: '红色顶部' },
  ];

  const items = transformDanmakuCommentsFast(raw, {
    strokeWidth: 2,
    mergeDuplicates: true,
  });

  assert.equal(items.length, 4);
  assert.equal(items[0].text, '前方高能 ×3');
  assert.equal(items[0].style.lineWidth, 3); // boosted shared style

  // 普通白字 A 和 B 必须共享完全相同的 style 引用，且未被合并项污染 lineWidth
  assert.equal(items[1].style, items[2].style);
  assert.equal(items[1].style.lineWidth, 2);
  assert.notEqual(items[0].style, items[1].style);
  assert.equal(items[3].mode, 'top');
  assert.equal(items[3].style.fillStyle, '#ff0000');
});

test('transformDanmakuCommentsFast filters by mode, colorMode, and blockedWords', () => {
  const raw = [
    { cid: 1, p: '1,1,25,16777215', m: '正常滚动' },
    { cid: 2, p: '2,5,25,16777215', m: '顶部弹幕' },
    { cid: 3, p: '3,4,25,16711680', m: '彩色底部' },
    { cid: 4, p: '4,1,25,16777215', m: '剧透预警ABC' },
  ];

  const filtered = transformDanmakuCommentsFast(raw, {
    blockTop: true,
    colorMode: 'blocked',
    blockedWords: ['剧透'],
    mergeDuplicates: false,
  });

  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].text, '正常滚动');
});

test('computeDanmakuHeatmapAndPeaks computes normalized curve and peak phrases', () => {
  const raw = [];
  for (let i = 0; i < 8; i++) {
    raw.push({ cid: i, p: `${50 + i * 0.1},1,25,16777215`, m: '名场面来了！！！' });
  }
  raw.push({ cid: 99, p: '10,1,25,16777215', m: '开场路过' });

  const { heatmap, peakPhrases } = computeDanmakuHeatmapAndPeaks(raw, 100, 10);
  assert.equal(heatmap.length, 10);
  assert.equal(peakPhrases.length, 10);
  assert.equal(Math.max(...heatmap), 1);

  const bucket5 = peakPhrases[5];
  assert.ok(bucket5);
  assert.equal(bucket5.text, '名场面来了！！！');
  assert.equal(bucket5.count, 8);
  assert.equal(bucket5.isPeak, true);
});

test('suggestDanmakuOffsetAlignment avoids guessing direction from duration alone and honors verified anchors', () => {
  // 1. 差异 <= 15s 不打扰
  assert.equal(
    suggestDanmakuOffsetAlignment({
      rawComments: [],
      sourceDuration: 2410,
      embyDuration: 2400,
    }),
    null
  );

  // 2a. 仅有时长差（弹幕更长，无锚点）-> 不得猜测方向，recommendedOffsetSec 必须为 null
  const longerOnly = suggestDanmakuOffsetAlignment({
    rawComments: [],
    sourceDuration: 2418,
    embyDuration: 2400,
  });
  assert.ok(longerOnly);
  assert.equal(longerOnly.recommendedOffsetSec, null);
  assert.equal(longerOnly.source, 'duration_only');
  assert.equal(longerOnly.likelyTailOnly, false);

  // 2b. 仅有时长差（弹幕更短，无锚点）-> 不得直接平移 -45s，recommendedOffsetSec 必须为 null
  const shorterOnly = suggestDanmakuOffsetAlignment({
    rawComments: [],
    sourceDuration: 2355,
    embyDuration: 2400,
  });
  assert.ok(shorterOnly);
  assert.equal(shorterOnly.recommendedOffsetSec, null);
  assert.equal(shorterOnly.source, 'duration_only');
  assert.equal(shorterOnly.diffSec, -45);
  assert.equal(shorterOnly.likelyTailOnly, false);

  // 3. OP 弹幕中位时间与 Emby introStartSec 相差 <= 6s -> 判定为仅片尾彩蛋差异
  const opAlignedComments = [
    { cid: 1, p: '88,1,25,16777215', m: '神OP来了' },
    { cid: 2, p: '90,1,25,16777215', m: '跳过片头' },
    { cid: 3, p: '92,1,25,16777215', m: 'op起！' },
  ];
  const tailOnly = suggestDanmakuOffsetAlignment({
    rawComments: opAlignedComments,
    sourceDuration: 2460,
    embyDuration: 2400,
    introStartSec: 90,
  });
  assert.ok(tailOnly);
  assert.equal(tailOnly.source, 'intro_anchor');
  assert.equal(tailOnly.likelyTailOnly, true);
  assert.equal(tailOnly.recommendedOffsetSec, 0);
  assert.equal(tailOnly.confidence, 'high');

  // 4. OP 弹幕紧密聚集在 105s 而 Emby 片头在 90s -> 高置信度建议校准 +15s
  const opShiftedComments = [
    { cid: 1, p: '104,1,25,16777215', m: '神OP来了' },
    { cid: 2, p: '105,1,25,16777215', m: '跳过片头' },
    { cid: 3, p: '106,1,25,16777215', m: 'op起！' },
  ];
  const highConf = suggestDanmakuOffsetAlignment({
    rawComments: opShiftedComments,
    sourceDuration: 2445,
    embyDuration: 2400,
    introStartSec: 90,
  });
  assert.ok(highConf);
  assert.equal(highConf.source, 'intro_anchor');
  assert.equal(highConf.likelyTailOnly, false);
  assert.equal(highConf.recommendedOffsetSec, 15);
  assert.equal(highConf.confidence, 'high');

  // 5. 片头结束词（正片开始/空降）或离散分布的关键词不得误判为片头起点锚点
  const endOfIntroComments = [
    { cid: 1, p: '178,1,25,16777215', m: '正片开始' },
    { cid: 2, p: '180,1,25,16777215', m: '空降成功' },
    { cid: 3, p: '182,1,25,16777215', m: '正片开始！' },
  ];
  const noFalseAnchor = suggestDanmakuOffsetAlignment({
    rawComments: endOfIntroComments,
    sourceDuration: 2350,
    embyDuration: 2400,
    introStartSec: 90,
  });
  assert.ok(noFalseAnchor);
  assert.equal(noFalseAnchor.source, 'duration_only');
  assert.equal(noFalseAnchor.recommendedOffsetSec, null);

  const scatteredOpComments = [
    { cid: 1, p: '20,1,25,16777215', m: '跳过片头' },
    { cid: 2, p: '95,1,25,16777215', m: '神OP来了' },
    { cid: 3, p: '190,1,25,16777215', m: 'op起！' },
  ];
  const scatteredFallback = suggestDanmakuOffsetAlignment({
    rawComments: scatteredOpComments,
    sourceDuration: 2350,
    embyDuration: 2400,
    introStartSec: 90,
  });
  assert.ok(scatteredFallback);
  assert.equal(scatteredFallback.source, 'duration_only');
  assert.equal(scatteredFallback.recommendedOffsetSec, null);
});

test('registerPageCacheClearHook runs on clearAllPageCaches and unregisters cleanly', () => {
  let calls = 0;
  const unregister = registerPageCacheClearHook(() => {
    calls += 1;
  });
  clearAllPageCaches();
  assert.equal(calls, 1);

  unregister();
  clearAllPageCaches();
  assert.equal(calls, 1);
});

test('danmakuWorkerClient keeps full and heatmapOnly queued slots separate so heatmapOnly never evicts formattedComments', async () => {
  const prevWorker = globalThis.Worker;
  const postedRequests = [];
  let activeWorker = null;

  class MockWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      activeWorker = this;
    }
    postMessage(req) {
      postedRequests.push(req);
    }
    terminate() {}
  }

  globalThis.Worker = MockWorker;
  try {
    const { runDanmakuTransformAsync } = await import(
      `../src/player/danmakuWorkerClient.ts?non-evict-test=${Date.now()}`
    );

    const bigComments = Array.from({ length: 1600 }, (_, i) => ({
      cid: i + 1,
      p: `${(i % 100) + 0.5},1,25,16777215`,
      m: `danmu-${i}`,
    }));

    // 1. Start an in-flight full job
    const job1Promise = runDanmakuTransformAsync({
      rawComments: bigComments,
      commentsRevision: 101,
      options: { fontSize: 24 },
      durationSeconds: 120,
      computeHeatmap: false,
    });
    assert.equal(postedRequests.length, 1);

    // 2. While job 1 is in flight, queue a full formattedComments job (Effect A)
    const fullQueuedPromise = runDanmakuTransformAsync({
      rawComments: bigComments,
      commentsRevision: 101,
      options: { fontSize: 26 },
      durationSeconds: 120,
      computeHeatmap: true,
    });

    // 3. Immediately queue heatmapOnly jobs (Effect B) — must NOT evict fullQueuedPromise!
    const heatmapStalePromise = runDanmakuTransformAsync({
      rawComments: bigComments,
      commentsRevision: 101,
      options: { blockTop: false },
      durationSeconds: 120,
      computeHeatmap: true,
      heatmapOnly: true,
    });
    const heatmapLatestPromise = runDanmakuTransformAsync({
      rawComments: bigComments,
      commentsRevision: 101,
      options: { blockTop: true },
      durationSeconds: 120,
      computeHeatmap: true,
      heatmapOnly: true,
    });

    // Older queued heatmapOnly job IS superseded by newer heatmapOnly job
    const staleHeatRes = await heatmapStalePromise;
    assert.equal(staleHeatRes.superseded, true);

    // Complete job 1 -> should dispatch fullQueuedPromise next (NOT superseded!)
    activeWorker.onmessage({
      data: { reqId: postedRequests[0].reqId, formattedComments: [{ text: 'job1' }] },
    });
    const res1 = await job1Promise;
    assert.equal(res1.superseded, undefined);
    assert.equal(res1.formattedComments.length, 1);

    assert.equal(postedRequests.length, 2);
    assert.equal(postedRequests[1].heatmapOnly, undefined);
    assert.equal(postedRequests[1].options.fontSize, 26);

    // Complete fullQueuedPromise -> should dispatch heatmapLatestPromise next
    activeWorker.onmessage({
      data: {
        reqId: postedRequests[1].reqId,
        formattedComments: [{ text: 'full-job-survived' }],
        heatmap: [0.5],
        peakPhrases: [null],
      },
    });
    const fullRes = await fullQueuedPromise;
    assert.equal(fullRes.superseded, undefined);
    assert.equal(fullRes.formattedComments[0].text, 'full-job-survived');

    assert.equal(postedRequests.length, 3);
    assert.equal(postedRequests[2].heatmapOnly, true);

    activeWorker.onmessage({
      data: {
        reqId: postedRequests[2].reqId,
        formattedComments: [],
        heatmap: [1],
        peakPhrases: [{ text: 'peak', count: 10, isPeak: true }],
      },
    });
    const heatRes = await heatmapLatestPromise;
    assert.equal(heatRes.superseded, undefined);
    assert.deepEqual(heatRes.heatmap, [1]);
  } finally {
    if (prevWorker === undefined) {
      delete globalThis.Worker;
    } else {
      globalThis.Worker = prevWorker;
    }
  }
});
