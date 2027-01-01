import fs from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { startMockCinemaCluster, type MockCinemaCluster } from './fixtures/mockServers';

let cluster: MockCinemaCluster;

async function navigateHash(page: Page, hashPath: string) {
  const normalized = hashPath.startsWith('#') ? hashPath : `#${hashPath}`;
  await page.evaluate((h) => {
    window.location.hash = h;
  }, normalized);
}

test.beforeAll(async () => {
  cluster = await startMockCinemaCluster();
});

test.beforeEach(() => {
  cluster.untaggedImageRequests.length = 0;
  for (const key of Object.keys(cluster.reportedPositions)) {
    delete cluster.reportedPositions[key];
  }
});

test.afterAll(async () => {
  await cluster?.close();
});

test('Journey 1 & 2: Cold-start sync recovery shortcut, Mock Emby login, zero untagged-image 500s, and cross-library search penetration', async ({
  page,
}) => {
  await page.goto('/#/');

  // 1. 无服务器冷启动自动进入 #/login 且保留直达 #/settings?tab=sync 的「导入配置」恢复入口
  await expect(page).toHaveURL(/#\/login/);
  const importBtn = page.getByRole('button', { name: '导入配置' });
  await expect(importBtn).toBeVisible();
  await importBtn.click();
  await expect(page).toHaveURL(/#\/settings\?tab=sync/);

  // 2. 返回登录页并连接本地确定性 Mock Emby 服务器
  await navigateHash(page, '/login');
  await page.getByPlaceholder('http://192.168.1.100:8096').fill(cluster.embyUrl);
  await page.getByPlaceholder('用户名').fill('cinema_member');
  await page.getByPlaceholder('密码（留空代表无密码）').fill('e2e-pass');
  await page.getByRole('button', { name: '连接并登录' }).click();

  // 3. 首页海报墙渲染且未刮削无 tag 条目走本地占位，0 次无 tag 图片请求
  await expect(page).toHaveURL(/#\/$/);
  await expect(page.getByText('银翼杀手2049').first()).toBeVisible();
  await expect(page.getByText('未刮削测试原盘').first()).toBeVisible();
  expect(cluster.untaggedImageRequests).toEqual([]);

  // 4. 跨库穿透搜索：检索被管理员排除出全局搜索的「私藏番剧库」中的《星际牛仔》，验证穿透命中并显示所属库标签
  await navigateHash(page, '/search?q=%E6%98%9F%E9%99%85%E7%89%9B%E4%BB%94');
  await expect(page.getByText('私藏番剧库').first()).toBeVisible();
  await expect(page.locator('text=星际牛仔 >> visible=true').first()).toBeVisible();
});

test('Journey 3: Detail -> HTML5 playback with Danmaku Canvas, 4 consecutive fast-forwards without false line-switch alert, and resume sync on exit', async ({
  page,
}) => {
  await page.addInitScript(
    ({ embyUrl, embyBackupUrl, danmuUrl }) => {
      localStorage.setItem(
        'emby_auth_store',
        JSON.stringify([
          {
            id: 'mock-emby-srv-1',
            name: 'Nocta 模拟影院服',
            url: embyUrl,
            primaryUrl: embyUrl,
            primaryLineName: '电信主线',
            primaryProxyMode: 'direct',
            activeLineId: 'primary',
            backupLines: [
              {
                id: 'line-backup-e2e',
                name: '联通备用线',
                url: embyBackupUrl,
                proxyMode: 'direct',
              },
            ],
            userId: 'u-e2e',
            username: 'cinema_member',
            accessToken: 'e2e-mock-token',
            lastActive: Date.now(),
          },
        ])
      );
      localStorage.setItem('emby_current_server_id', 'mock-emby-srv-1');
      localStorage.setItem('emby_player_engine_type', 'html5');
      localStorage.setItem(
        'nocta_player_preferences',
        JSON.stringify({ seekStepSeconds: 2, autoPlayNext: false })
      );
      localStorage.setItem(
        'emby_danmu_servers_v2',
        JSON.stringify([{ id: 'dm-e2e', name: 'Mock 弹幕源', baseUrl: danmuUrl }])
      );
      localStorage.setItem('emby_active_danmu_server_id', 'dm-e2e');
    },
    {
      embyUrl: cluster.embyUrl,
      embyBackupUrl: cluster.embyBackupUrl,
      danmuUrl: cluster.danmuUrl,
    }
  );

  await page.goto('/#/detail/ser-bebop');
  await expect(page.getByText('星际牛仔').first()).toBeVisible();

  const playBtn = page.getByRole('button', { name: /播放\s*第\s*1\s*集/ });
  await expect(playBtn).toBeVisible();
  await playBtn.click();

  // 进入播放页，验证 HTML5 <video>、弹幕匹配（顶栏 "4 弹幕"）与 Danmaku <canvas> 舞台均正常挂载
  await expect(page).toHaveURL(/#\/player\/ep-bebop-1/);
  await expect(page.locator('video')).toBeVisible();
  await expect(page.getByText('4 弹幕')).toBeVisible();
  await expect
    .poll(async () => page.locator('canvas').count(), { timeout: 8_000 })
    .toBeGreaterThan(0);

  // 连续按 4 次右方向键快进（触发 4 次 Seek），严格验证绝不误弹“可测速择优热切备用线路”提醒！
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(220);
  }
  await page.waitForTimeout(600);
  await expect(page.getByText(/可测速择优热切备用线路/)).toHaveCount(0);

  // 点击左上角返回详情页，验证播放进度已上报至服务端
  await page.locator('button[title*="返回详情页"]').click();
  await expect(page).toHaveURL(/#\/detail\/(?:ser-bebop|ep-bebop-1)/);
  await expect
    .poll(() => cluster.reportedPositions['ep-bebop-1'] || 0, { timeout: 5_000 })
    .toBeGreaterThan(0);
});

test('Journey 4: Dual-space strict isolation (Music Space excludes video items and auto-pauses when entering video player)', async ({
  page,
}) => {
  await page.addInitScript(
    ({ embyUrl }) => {
      localStorage.setItem(
        'emby_auth_store',
        JSON.stringify([
          {
            id: 'mock-emby-srv-1',
            name: 'Nocta 模拟影院服',
            url: embyUrl,
            userId: 'u-e2e',
            username: 'cinema_member',
            accessToken: 'e2e-mock-token',
            lastActive: Date.now(),
          },
        ])
      );
      localStorage.setItem('emby_current_server_id', 'mock-emby-srv-1');
    },
    { embyUrl: cluster.embyUrl }
  );

  // 直接进入音乐空间（未挂载影视首页保活标签页），验证音乐空间自身绝不混入任何视频条目
  await page.goto('/#/music');
  await expect(page).toHaveURL(/#\/music/);

  await expect(page.getByText('Tank! 太空爵士原声集').first()).toBeVisible();
  await expect(page.getByText('银翼杀手2049')).toHaveCount(0);

  // 点击专辑并点击「播放全部」，确认 <audio> 真实进入播放态后，再切入视频播放页验证音乐自动暂停让位
  await page.getByText('Tank! 太空爵士原声集').first().click();
  const playAllBtn = page.getByRole('button', { name: '播放全部' });
  await expect(playAllBtn).toBeVisible();
  await playAllBtn.click();
  await expect
    .poll(
      async () =>
        page.evaluate(() => Array.from(document.querySelectorAll('audio')).some((a) => !a.paused)),
      { timeout: 6_000 }
    )
    .toBe(true);

  await navigateHash(page, '/detail/ser-bebop');
  const playVideoBtn = page.getByRole('button', { name: /播放\s*第\s*1\s*集/ });
  await expect(playVideoBtn).toBeVisible();
  await playVideoBtn.click();
  await expect(page).toHaveURL(/#\/player\/ep-bebop-1/);

  await expect
    .poll(async () =>
      page.evaluate(() => Array.from(document.querySelectorAll('audio')).every((a) => a.paused))
    )
    .toBe(true);
});

test('Journey 5: Encrypted config backup download, reset, and full encrypted import restoration', async ({
  page,
}) => {
  await page.addInitScript(
    ({ embyUrl, embyBackupUrl }) => {
      if (!sessionStorage.getItem('e2e_seeded_once')) {
        sessionStorage.setItem('e2e_seeded_once', '1');
        localStorage.setItem(
          'emby_auth_store',
          JSON.stringify([
            {
              id: 'srv-vault-e2e',
              name: '加密备份测试服',
              url: embyUrl,
              primaryUrl: embyUrl,
              backupLines: [
                { id: 'bkp-1', name: '加密备用线', url: embyBackupUrl, proxyMode: 'proxy' },
              ],
              userId: 'u-e2e',
              username: 'vault_user',
              password: 'vault-secret-password',
              accessToken: 'e2e-mock-token',
              lastActive: Date.now(),
            },
          ])
        );
        localStorage.setItem('emby_current_server_id', 'srv-vault-e2e');
      }
    },
    { embyUrl: cluster.embyUrl, embyBackupUrl: cluster.embyBackupUrl }
  );

  await page.goto('/#/settings?tab=sync');

  // 1. 设置密码并导出 AES-GCM 加密 JSON 备份文件
  const exportPassInput = page.getByPlaceholder('设置密码以加密备份文件（留空则不加密）');
  await expect(exportPassInput).toBeVisible();
  await exportPassInput.fill('E2E-Passphrase-2027');

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载备份文件' }).click();
  const download = await downloadPromise;
  const downloadedPath = await download.path();
  expect(downloadedPath).toBeTruthy();

  const rawBackupText = fs.readFileSync(downloadedPath!, 'utf8');
  const parsedBackup = JSON.parse(rawBackupText);
  expect(parsedBackup.encrypted).toBe(true);
  expect(rawBackupText.includes('vault-secret-password')).toBe(false);

  // 2. 清空当前浏览器中的服务器列表并刷新，模拟重装/新设备恢复
  await page.evaluate(() => {
    localStorage.removeItem('emby_auth_store');
    localStorage.removeItem('emby_current_server_id');
  });
  await page.reload();

  // 3. 以标准 .json 文件名导入刚导出的加密备份文件，填写解密密码并以“全量覆盖”模式恢复
  await page.locator('input[type="file"]').setInputFiles({
    name: 'nocta-e2e-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(rawBackupText, 'utf8'),
  });
  await expect(page.getByText('该文件为加密备份，需输入密码解密')).toBeVisible();
  await page.getByPlaceholder('输入该备份文件的加密密码').fill('E2E-Passphrase-2027');
  await page.getByRole('button', { name: /全量覆盖/ }).click();
  await page.getByRole('button', { name: '确认执行导入' }).click();

  // 4. 校验服务器、账号密码与备用线路已 100% 解密还原到 localStorage 与 Store
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const raw = localStorage.getItem('emby_auth_store');
        const list = raw ? JSON.parse(raw) : [];
        return list[0]?.name || '';
      })
    )
    .toBe('加密备份测试服');

  const restoredPassword = await page.evaluate(() => {
    const list = JSON.parse(localStorage.getItem('emby_auth_store') || '[]');
    return list[0]?.password;
  });
  expect(restoredPassword).toBe('vault-secret-password');
});
