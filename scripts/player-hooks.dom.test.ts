// scripts/player-hooks.dom.test.ts
import assert from 'node:assert/strict';
import test, { after, before, afterEach } from 'node:test';
import { installHappyDom, type DomTestContext } from './helpers/domTestEnv.ts';
import { jsonResponse, withMockHttp } from './helpers/mockHarness.ts';
import { useAuthStore } from '../src/stores/useAuthStore.ts';
import { useDanmuStore } from '../src/stores/useDanmuStore.ts';
import { usePlayerStore } from '../src/stores/usePlayerStore.ts';
import { detailPageCache } from '../src/services/pageCache.ts';

let domCtx: DomTestContext | null = null;
let renderHook: typeof import('@testing-library/react').renderHook;
let act: typeof import('@testing-library/react').act;
let cleanup: typeof import('@testing-library/react').cleanup;
let MpvDanmakuBridgeCls: typeof import('../src/components/player/MpvDanmakuBridge.ts').MpvDanmakuBridge;
let useDanmakuSessionFn: typeof import('../src/player/hooks/useDanmakuSession.ts').useDanmakuSession;
let useEmbyPlaybackReporterFn: typeof import('../src/player/hooks/useEmbyPlaybackReporter.ts').useEmbyPlaybackReporter;
let useSkipSegmentsControllerFn: typeof import('../src/player/hooks/useSkipSegmentsController.ts').useSkipSegmentsController;

before(async () => {
  domCtx = installHappyDom();
  const [rtl, bridgeMod, danmakuMod, reporterMod, skipMod] = await Promise.all([
    import('@testing-library/react'),
    import('../src/components/player/MpvDanmakuBridge.ts'),
    import('../src/player/hooks/useDanmakuSession.ts'),
    import('../src/player/hooks/useEmbyPlaybackReporter.ts'),
    import('../src/player/hooks/useSkipSegmentsController.ts'),
  ]);
  renderHook = rtl.renderHook;
  act = rtl.act;
  cleanup = rtl.cleanup;
  MpvDanmakuBridgeCls = bridgeMod.MpvDanmakuBridge;
  useDanmakuSessionFn = danmakuMod.useDanmakuSession;
  useEmbyPlaybackReporterFn = reporterMod.useEmbyPlaybackReporter;
  useSkipSegmentsControllerFn = skipMod.useSkipSegmentsController;
});

afterEach(() => {
  cleanup?.();
});

after(() => {
  domCtx?.teardown();
  domCtx = null;
});

test('useDanmakuSession enforces lazy loading on visible===true, ignores effectiveDuration updates, and preserves formattedComments across slider tweaks', async () => {
  const activeDanmuServer = {
    id: 'dm-dom-1',
    name: '测试弹幕源',
    baseUrl: 'http://danmu-dom.example.com/tok',
  };
  useDanmuStore.getState().importServers([activeDanmuServer], 'dm-dom-1', 'replace');
  // 1. 初始设为隐藏弹幕 (visible = false)
  usePlayerStore.getState().updateDanmakuSettings({ visible: false });

  const sampleItem = {
    Id: 'ep-dom-1',
    Name: '第1话 启程',
    Type: 'Episode',
    SeriesId: 'ser-dom-1',
    SeriesName: '测试番剧',
    ParentIndexNumber: 1,
    IndexNumber: 1,
    RunTimeTicks: 1420 * 10_000_000,
  };

  await withMockHttp(
    async (url) => {
      if (url.includes('/api/config')) {
        return jsonResponse({ capabilities: { structuredMatch: true } });
      }
      if (url.includes('/api/v2/match')) {
        return jsonResponse({
          isMatched: true,
          matches: [
            {
              episodeId: 777,
              animeId: 10,
              animeTitle: '测试番剧',
              episodeTitle: '第1话 启程',
              videoDuration: 1420,
              commentCount: 2,
            },
          ],
        });
      }
      if (url.includes('/api/v2/comment/777')) {
        return jsonResponse({
          count: 2,
          videoDuration: 1420,
          comments: [
            { cid: 1, p: '5.0,1,16777215,[bilibili]', m: '第一条弹幕' },
            { cid: 2, p: '12.0,5,16777215,[bilibili]', m: '顶部弹幕' },
          ],
        });
      }
      return jsonResponse({}, 404);
    },
    async (calls) => {
      const bridge = new MpvDanmakuBridgeCls();
      const { result, rerender } = renderHook(
        (props: { duration: number }) =>
          useDanmakuSessionFn({
            item: sampleItem,
            itemId: sampleItem.Id,
            currentServer: null,
            effectiveDuration: props.duration,
            bridge,
            activeDanmuServer,
          }),
        { initialProps: { duration: 0 } }
      );

      // visible=false 时严禁发起任何弹幕网络请求
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(calls.length, 0, 'visible===false must emit zero danmaku requests');

      // 切为 visible=true -> 触发按需懒加载
      await act(async () => {
        usePlayerStore.getState().updateDanmakuSettings({ visible: true });
        await new Promise((r) => setTimeout(r, 60));
      });

      assert.equal(result.current.rawComments.length, 2);
      assert.equal(result.current.formattedComments.length, 2);
      const matchCallsAfterLoad = calls.filter((c) => c.url.includes('/api/v2/match')).length;
      assert.equal(matchCallsAfterLoad, 1);

      // effectiveDuration 从 0 更新为 1420 时，严禁重复触发弹幕网络拉取
      await act(async () => {
        rerender({ duration: 1420 });
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(
        calls.filter((c) => c.url.includes('/api/v2/match')).length,
        1,
        'effectiveDuration update must NOT re-trigger danmaku network fetch'
      );

      // 拖动透明度/速度/显示区域/底栏避让滑块时，formattedComments 引用必须保持严格不变（零闪烁红线）
      const prevFormattedRef = result.current.formattedComments;
      await act(async () => {
        usePlayerStore.getState().updateDanmakuSettings({
          opacity: 0.5,
          speed: 180,
          area: 0.5,
          bottomMargin: 64,
        });
      });
      assert.equal(
        Object.is(result.current.formattedComments, prevFormattedRef),
        true,
        'Slider adjustments must preserve formattedComments reference identity to prevent Canvas rebuild flicker'
      );
    }
  );
});

test('useEmbyPlaybackReporter reports Start, deduplicates Stopped across manual call + unmount, and preserves live position', async () => {
  const srv = {
    id: 'srv-rep-1',
    name: '上报测试服',
    url: 'http://rep.example.com',
    userId: 'u-rep',
    username: 'reporter',
    accessToken: 'tok-rep',
  };
  useAuthStore.getState().importServers([{ ...srv, lastActive: Date.now() }], 'replace', srv.id);

  const epItem = {
    Id: 'ep-rep-1',
    Name: '第2话',
    Type: 'Episode',
    RunTimeTicks: 1500 * 10_000_000,
  };
  const mediaSource = { Id: 'ms-rep-1', Container: 'mkv' };

  await withMockHttp(
    async () => new Response(null, { status: 204 }),
    async (calls) => {
      const initialTimeRef = { current: 600 };
      const lastValidTimeRef = { current: 600 };
      const engineRef = { current: null };

      const { result, unmount } = renderHook(() =>
        useEmbyPlaybackReporterFn({
          serverId: srv.id,
          serverUrl: srv.url,
          serverUserId: srv.userId,
          serverAccessToken: srv.accessToken,
          item: epItem,
          mediaSource: mediaSource as any,
          playSessionId: 'ps-rep-100',
          initialTime: 600,
          initialTimeRef,
          lastValidTimeRef,
          engineRef: engineRef as any,
        })
      );

      await new Promise((r) => setTimeout(r, 20));
      const startCalls = calls.filter((c) => c.url.endsWith('/Sessions/Playing'));
      assert.equal(startCalls.length, 1, 'Playback Start should be reported once');

      // 模拟播放推进到 925 秒，主动调用 reportStoppedNow（例如切集前），随后组件卸载
      lastValidTimeRef.current = 925;
      await act(async () => {
        await result.current.reportStoppedNow();
      });
      unmount();
      await new Promise((r) => setTimeout(r, 20));

      const stoppedCalls = calls.filter((c) => c.url.endsWith('/Sessions/Playing/Stopped'));
      assert.equal(
        stoppedCalls.length,
        1,
        'reportedStoppedSessionRef must prevent duplicate Stopped report on unmount'
      );
      const body = JSON.parse(stoppedCalls[0].bodyText || '{}');
      assert.equal(body.PositionTicks, 925 * 10_000_000);
    }
  );
});

test('useSkipSegmentsController detects CreditsStart chapter fallback, pops 5s outro toast, and clamps skip to duration - 1 when no next episode exists', async () => {
  usePlayerStore.getState().updateSkipSettings({
    skipIntroEnabled: true,
    skipOutroEnabled: true,
    skipOutroAction: 'auto',
  });

  const movieItem = {
    Id: 'mov-skip-1',
    Name: '测试电影',
    Type: 'Movie',
    RunTimeTicks: 1000 * 10_000_000,
  };
  usePlayerStore.setState({ item: movieItem as any });
  const chapters = [
    { Name: 'Opening', StartPositionTicks: 0, MarkerType: 'IntroStart' },
    { Name: 'Main', StartPositionTicks: 90 * 10_000_000, MarkerType: 'IntroEnd' },
    { Name: 'Ending Credits', StartPositionTicks: 900 * 10_000_000, MarkerType: 'CreditsStart' },
  ];

  const seekTargets: number[] = [];
  const initialTimeRef = { current: 0 };
  const lastValidTimeRef = { current: 0 };
  const engineRef = { current: null };

  const { result } = renderHook(() =>
    useSkipSegmentsControllerFn({
      item: movieItem,
      itemId: movieItem.Id,
      initialTime: 0,
      effectiveDuration: 1000,
      chapters: chapters as any,
      isLoadingVideo: false,
      videoError: null,
      initialTimeRef,
      lastValidTimeRef,
      engineRef: engineRef as any,
      onSeek: (sec) => seekTargets.push(sec),
      onSeekDelta: () => {},
      onPlayNextEpisode: () => false, // 无下一集
      showMiniHud: () => {},
    })
  );

  // 1. 距离 CreditsStart (900s) 提前 5 秒（895.5s）时触发片尾提示浮窗
  act(() => {
    result.current.checkOutroAtTime(895.5, 1000);
  });
  assert.ok(result.current.outroToast, 'Expected CreditsStart chapter fallback to trigger outroToast 5s early');

  // 2. 无下一集时点击跳过片尾 -> 精确落点在 seek(total - 1) = 999s
  act(() => {
    result.current.handleSkipOutro();
  });
  assert.equal(result.current.outroToast, null);
  assert.deepEqual(seekTargets, [999]);

  // 3. 验证 detailPageCache LRU 读写可用
  detailPageCache.set('test-key', {
    item: movieItem as any,
    seriesItem: null,
    seasons: [],
    selectedSeasonId: null,
    episodes: [],
    similarItems: [],
  });
  assert.equal(detailPageCache.get('test-key')?.data.item.Id, 'mov-skip-1');
  detailPageCache.clear();
});
