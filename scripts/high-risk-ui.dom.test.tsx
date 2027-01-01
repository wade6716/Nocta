// scripts/high-risk-ui.dom.test.tsx
import assert from 'node:assert/strict';
import test, { after, afterEach, before } from 'node:test';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { installHappyDom, type DomTestContext } from './helpers/domTestEnv.ts';
import { CustomUaRiskModal } from '../src/components/common/CustomUaRiskModal.tsx';
import { ServerSwitcherDropdown } from '../src/components/layout/ServerSwitcherDropdown.tsx';
import { RouteSwitcherDropdown } from '../src/components/layout/RouteSwitcherDropdown.tsx';
import { useAuthStore } from '../src/stores/useAuthStore.ts';
import { useMediaStore } from '../src/stores/useMediaStore.ts';
import { detailPageCache, getPageCacheClearEpoch } from '../src/services/pageCache.ts';

let domCtx: DomTestContext | null = null;
let render: typeof import('@testing-library/react').render;
let fireEvent: typeof import('@testing-library/react').fireEvent;
let act: typeof import('@testing-library/react').act;
let cleanup: typeof import('@testing-library/react').cleanup;

before(async () => {
  domCtx = installHappyDom();
  const rtl = await import('@testing-library/react');
  render = rtl.render;
  fireEvent = rtl.fireEvent;
  act = rtl.act;
  cleanup = rtl.cleanup;
});

afterEach(() => {
  cleanup?.();
});

after(() => {
  domCtx?.teardown();
  domCtx = null;
});

test('CustomUaRiskModal enforces mandatory countdown before unlocking confirm button and cancels cleanly on Escape', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });

  let confirmed = 0;
  let cancelled = 0;

  const view = render(
    <CustomUaRiskModal
      isOpen={true}
      targetUserAgent="Hills/1.2.3 (macOS)"
      countdownSeconds={5}
      onConfirm={() => {
        confirmed += 1;
      }}
      onCancel={() => {
        cancelled += 1;
      }}
    />
  );

  // 初始倒计时 5s：确认按钮必须处于 disabled，点击无效
  const findConfirmBtn = () =>
    Array.from(view.container.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('风险')
    )!;

  const btn0 = findConfirmBtn();
  assert.ok(btn0);
  assert.equal(btn0.disabled, true);
  fireEvent.click(btn0);
  assert.equal(confirmed, 0);

  // 推进 4 秒（剩 1s）：仍处于锁定状态
  act(() => {
    t.mock.timers.tick(4000);
  });
  assert.equal(findConfirmBtn().disabled, true);
  fireEvent.click(findConfirmBtn());
  assert.equal(confirmed, 0);

  // 推进满 5 秒：确认按钮解锁为“我已知晓风险并继续使用”
  act(() => {
    t.mock.timers.tick(1000);
  });
  const unlockedBtn = findConfirmBtn();
  assert.equal(unlockedBtn.disabled, false);
  assert.equal((unlockedBtn.textContent || '').includes('我已知晓风险并继续使用'), true);

  // 按 Escape 触发取消回调
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.equal(cancelled, 1);

  // 主动点击解锁后的确认按钮才触发 onConfirm
  fireEvent.click(unlockedBtn);
  assert.equal(confirmed, 1);
});

test('ServerSwitcherDropdown and RouteSwitcherDropdown switch active server/line, bump cacheVersion, and purge SWR pageCache', () => {
  useAuthStore.getState().importServers(
    [
      {
        id: 'srv-ui-a',
        name: '影院一服',
        url: 'https://srv-a.example.com',
        primaryUrl: 'https://srv-a.example.com',
        primaryLineName: '电信主线',
        primaryProxyMode: 'follow',
        activeLineId: 'primary',
        backupLines: [
          {
            id: 'line-bkp-1',
            name: '联通备用线',
            url: 'https://srv-a-unicom.example.com',
            proxyMode: 'direct',
          },
        ],
        userId: 'u1',
        username: 'demo',
        accessToken: 'tok-a',
        lastActive: 2000,
      },
      {
        id: 'srv-ui-b',
        name: '影院二服',
        url: 'https://srv-b.example.com',
        primaryUrl: 'https://srv-b.example.com',
        primaryLineName: '主线路',
        primaryProxyMode: 'follow',
        activeLineId: 'primary',
        userId: 'u2',
        username: 'demo2',
        accessToken: 'tok-b',
        lastActive: 1000,
      },
    ],
    'replace',
    'srv-ui-a'
  );

  // 1. 测试备用线路切换（RouteSwitcherDropdown）
  detailPageCache.set('detail::srv-ui-a', {
    item: { Id: '1', Name: 'Old', Type: 'Movie' },
    seriesItem: null,
    seasons: [],
    selectedSeasonId: null,
    episodes: [],
    similarItems: [],
  });
  const cacheVerBeforeLine = useMediaStore.getState().cacheVersion;
  const epochBeforeLine = getPageCacheClearEpoch();

  const routeView = render(
    <MemoryRouter initialEntries={['/']}>
      <RouteSwitcherDropdown />
    </MemoryRouter>
  );

  const routeTrigger = routeView.container.querySelector('button[title*="线路"], button')!;
  fireEvent.click(routeTrigger);

  const backupLineBtn = Array.from(
    routeView.container.querySelectorAll<HTMLElement>('button, [role="button"]')
  ).find((el) => (el.textContent || '').includes('联通备用线'));
  assert.ok(backupLineBtn, 'Expected backup line option to render in RouteSwitcherDropdown');
  fireEvent.click(backupLineBtn);

  const activeSrvAfterLine = useAuthStore.getState().getCurrentServer()!;
  assert.equal(activeSrvAfterLine.activeLineId, 'line-bkp-1');
  assert.equal(activeSrvAfterLine.url, 'https://srv-a-unicom.example.com');
  assert.equal(
    useMediaStore.getState().cacheVersion > cacheVerBeforeLine,
    true,
    'Switching backup line must increment cacheVersion'
  );
  assert.equal(
    detailPageCache.get('detail::srv-ui-a'),
    null,
    'Switching backup line must clear SWR detailPageCache'
  );
  assert.equal(getPageCacheClearEpoch() > epochBeforeLine, true);

  cleanup();

  // 2. 测试跨服务器切换（ServerSwitcherDropdown）
  detailPageCache.set('detail::srv-ui-a-2', {
    item: { Id: '2', Name: 'Stale', Type: 'Movie' },
    seriesItem: null,
    seasons: [],
    selectedSeasonId: null,
    episodes: [],
    similarItems: [],
  });
  const cacheVerBeforeSrv = useMediaStore.getState().cacheVersion;

  const srvView = render(
    <MemoryRouter initialEntries={['/search']}>
      <ServerSwitcherDropdown />
    </MemoryRouter>
  );

  const srvTrigger = srvView.container.querySelector('button[title*="切换 Emby 服务器"]')!;
  fireEvent.click(srvTrigger);

  const srvBBtn = Array.from(srvView.container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes('影院二服')
  );
  assert.ok(srvBBtn, 'Expected second server option to render in ServerSwitcherDropdown');
  fireEvent.click(srvBBtn);

  assert.equal(useAuthStore.getState().currentServerId, 'srv-ui-b');
  assert.equal(
    useMediaStore.getState().cacheVersion > cacheVerBeforeSrv,
    true,
    'Switching server must increment cacheVersion'
  );
  assert.equal(
    detailPageCache.get('detail::srv-ui-a-2'),
    null,
    'Switching server must clear SWR detailPageCache'
  );
});
