// scripts/test-webdav-sync.ts
// 运行方式: pnpm exec tsx --test scripts/test-webdav-sync.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { WebDavSyncDriver } from '../src/api/sync/webdav';

function withMockFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<void>
): Promise<void> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { fetch: handler };
  return fn().finally(() => {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
}

test('WebDavSyncDriver preserves original HTTP error when HTTPS probe also fails', async () => {
  const requestedUrls: string[] = [];
  const upgradedUrls: string[] = [];

  await withMockFetch(
    async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith('http://')) {
        throw 'error sending request for url (http://192.0.2.10:5005/nocta/nocta-sync.json)';
      }
      throw 'error sending request for url (https://192.0.2.10:5005/nocta/nocta-sync.json)';
    },
    async () => {
      const driver = new WebDavSyncDriver(
        {
          url: 'http://192.0.2.10:5005/nocta',
          username: 'demo-user',
          password: 'demo-password',
        },
        {
          onUrlUpgraded: (nextUrl) => upgradedUrls.push(nextUrl),
        }
      );

      const res = await driver.testConnection();
      assert.equal(res.ok, false);
      assert.equal(
        res.error,
        'error sending request for url (http://192.0.2.10:5005/nocta/nocta-sync.json)'
      );
      assert.deepEqual(requestedUrls, [
        'http://192.0.2.10:5005/nocta/nocta-sync.json',
        'https://192.0.2.10:5005/nocta/nocta-sync.json',
      ]);
      assert.deepEqual(upgradedUrls, []);
    }
  );
});

test('WebDavSyncDriver upgrades http:// to https:// when HTTPS probe succeeds after HTTP failure', async () => {
  const upgradedUrls: string[] = [];

  await withMockFetch(
    async (input) => {
      const url = String(input);
      if (url.startsWith('http://')) {
        throw new Error('http connection reset');
      }
      return new Response(null, { status: 200, statusText: 'OK' });
    },
    async () => {
      const driver = new WebDavSyncDriver(
        {
          url: 'http://192.0.2.10:5006/nocta',
          username: 'demo-user',
          password: 'demo-password',
        },
        {
          onUrlUpgraded: (nextUrl) => upgradedUrls.push(nextUrl),
        }
      );

      const res = await driver.testConnection();
      assert.equal(res.ok, true);
      assert.equal(res.fileExists, true);
      assert.equal(res.upgradedUrl, 'https://192.0.2.10:5006/nocta');
      assert.deepEqual(upgradedUrls, ['https://192.0.2.10:5006/nocta']);
    }
  );
});

test('WebDavSyncDriver upgrades on HTTP 400 HTTPS hint and preserves 400 when HTTPS retry fails', async () => {
  const upgradedUrls: string[] = [];

  await withMockFetch(
    async (input) => {
      const url = String(input);
      if (url.startsWith('http://')) {
        return new Response('400 The plain HTTP request was sent to HTTPS port', {
          status: 400,
          statusText: 'Bad Request',
        });
      }
      return new Response(null, { status: 404, statusText: 'Not Found' });
    },
    async () => {
      const driver = new WebDavSyncDriver(
        {
          url: 'http://192.0.2.10:5006/nocta',
          username: 'demo-user',
          password: 'demo-password',
        },
        {
          onUrlUpgraded: (nextUrl) => upgradedUrls.push(nextUrl),
        }
      );

      const res = await driver.testConnection();
      assert.equal(res.ok, true);
      assert.equal(res.fileExists, false);
      assert.equal(res.upgradedUrl, 'https://192.0.2.10:5006/nocta');
      assert.deepEqual(upgradedUrls, ['https://192.0.2.10:5006/nocta']);
    }
  );

  await withMockFetch(
    async (input) => {
      const url = String(input);
      if (url.startsWith('http://')) {
        return new Response('400 plain HTTP rejected', {
          status: 400,
          statusText: 'Bad Request',
        });
      }
      throw 'tls handshake failed';
    },
    async () => {
      const driver = new WebDavSyncDriver({
        url: 'http://192.0.2.10:5005/nocta',
        username: 'demo-user',
        password: 'demo-password',
      });

      const res = await driver.testConnection();
      assert.equal(res.ok, false);
      assert.match(res.error || '', /HTTP 400/);
    }
  );
});

test('WebDavSyncDriver.download sends no-cache headers and syncNow re-uploads concurrent password edits', async () => {
  const storageMap = new Map<string, string>();
  const prevLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
  const mockStorage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => {
      storageMap.set(k, String(v));
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    clear: () => {
      storageMap.clear();
    },
    key: (idx: number) => Array.from(storageMap.keys())[idx] ?? null,
    get length() {
      return storageMap.size;
    },
  } as Storage;
  (globalThis as { localStorage?: Storage }).localStorage = mockStorage;

  const getHeadersSeen: Record<string, string>[] = [];
  const uploadedPayloads: any[] = [];
  let remoteBody = JSON.stringify({
    version: 1,
    exportedAt: 1000,
    clientVersion: '0.3.17',
    deviceId: 'remote-dev',
    encrypted: false,
    data: {
      servers: [
        {
          id: 'srv-1',
          name: 'Demo Emby',
          url: 'https://emby.example.com',
          primaryUrl: 'https://emby.example.com',
          primaryProxyMode: 'follow',
          backupLines: [],
          activeLineId: 'primary',
          userId: 'u-1',
          username: 'demo-user',
          accessToken: 'tok-old',
          password: 'old-password',
          credentialsUpdatedAt: 1000,
          lastActive: 1000,
        },
      ],
      currentServerId: 'srv-1',
      danmuServers: [],
      activeDanmuServerId: '',
      danmakuSettings: { blockedWords: [] },
      globalProxyConfig: { type: 'system' },
      engineType: 'mpv',
      videoLayouts: {},
      itemOffsets: {},
      danmakuBindings: {},
      skipSegments: {},
      skipSettings: {},
    },
  });

  try {
    const [{ useAuthStore }, { useSyncStore }] = await Promise.all([
      import('../src/stores/useAuthStore'),
      import('../src/stores/useSyncStore'),
    ]);

    useAuthStore.getState().importServers(
      [
        {
          id: 'srv-1',
          name: 'Demo Emby',
          url: 'https://emby.example.com',
          primaryUrl: 'https://emby.example.com',
          primaryProxyMode: 'follow',
          backupLines: [],
          activeLineId: 'primary',
          userId: 'u-1',
          username: 'demo-user',
          accessToken: 'tok-mid',
          password: 'mid-password',
          credentialsUpdatedAt: 2000,
          lastActive: 2000,
        },
      ],
      'replace',
      'srv-1'
    );

    useSyncStore.getState().updateWebDavConfig({
      url: 'https://dav.example.com/nocta',
      username: 'demo-user',
      password: 'dav-password',
      fileName: 'nocta-sync.json',
    });
    useSyncStore.getState().updateSyncConfig({
      enabled: true,
      provider: 'webdav',
      autoSyncOnStartup: true,
      autoSyncOnChange: false,
      encryptionPassphrase: '',
    });

    await withMockFetch(
      async (_input, init) => {
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'GET') {
          getHeadersSeen.push((init?.headers as Record<string, string>) || {});
          return new Response(remoteBody, { status: 200, statusText: 'OK' });
        }
        if (method === 'PUT') {
          const bodyStr = String(init?.body || '');
          const parsed = JSON.parse(bodyStr);
          uploadedPayloads.push(parsed);
          remoteBody = bodyStr;
          // 模拟首次上传在途时用户修改了 Emby 密码
          if (uploadedPayloads.length === 1) {
            useAuthStore.getState().updateServer('srv-1', {
              password: 'latest-password-during-upload',
              accessToken: 'tok-latest',
            });
          }
          return new Response(null, { status: 204, statusText: 'No Content' });
        }
        return new Response(null, { status: 405 });
      },
      async () => {
        const res = await useSyncStore.getState().syncNow('smart_merge');
        assert.equal(res.success, true);
      }
    );

    assert.ok(getHeadersSeen.length >= 1);
    assert.equal(getHeadersSeen[0]['Cache-Control'], 'no-cache, no-store');
    assert.equal(getHeadersSeen[0]['Pragma'], 'no-cache');

    // 第 1 次上传 mid-password，检测到在途密码变更后立即补跑第 2 轮把 latest-password-during-upload 写入远端
    assert.equal(uploadedPayloads.length, 2);
    assert.equal(uploadedPayloads[0].data.servers[0].password, 'mid-password');
    assert.equal(uploadedPayloads[1].data.servers[0].password, 'latest-password-during-upload');
    assert.equal(useAuthStore.getState().servers[0].password, 'latest-password-during-upload');
  } finally {
    if (prevLocalStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
    }
  }
});

test('S3SyncDriver Path-Style always appends /{bucket} even when bucket matches leading subdomain, while Virtual-Host deduplicates', async () => {
  const { S3SyncDriver } = await import('../src/api/sync/s3');
  const seenUrls: string[] = [];

  await withMockFetch(
    async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      return new Response('{}', { status: 200, statusText: 'OK' });
    },
    async () => {
      // 1. Path-Style (explicit true) with bucket matching leading subdomain ("minio")
      const minioPathStyle = new S3SyncDriver({
        endpoint: 'https://minio.example.com',
        region: 'us-east-1',
        bucket: 'minio',
        accessKeyId: 'ak-test',
        secretAccessKey: 'sk-test',
        prefix: 'nocta/',
        fileName: 'nocta-sync.json',
        forcePathStyle: true,
      });
      await minioPathStyle.download();

      // 2. Path-Style (default undefined) with bucket matching leading subdomain ("s3")
      const defaultPathStyle = new S3SyncDriver({
        endpoint: 'https://s3.example.com',
        region: 'auto',
        bucket: 's3',
        accessKeyId: 'ak-test',
        secretAccessKey: 'sk-test',
        prefix: 'nocta/',
        fileName: 'nocta-sync.json',
      });
      await defaultPathStyle.download();

      // 3. Virtual-Host (forcePathStyle: false) without bucket in hostname -> prepends bucket subdomain
      const vhostPlain = new S3SyncDriver({
        endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
        region: 'oss-cn-hangzhou',
        bucket: 'my-vault',
        accessKeyId: 'ak-test',
        secretAccessKey: 'sk-test',
        prefix: 'nocta/',
        fileName: 'nocta-sync.json',
        forcePathStyle: false,
      });
      await vhostPlain.download();

      // 4. Virtual-Host (forcePathStyle: false) with bucket already in hostname -> no duplicate prefix
      const vhostPrefixed = new S3SyncDriver({
        endpoint: 'https://my-vault.oss-cn-hangzhou.aliyuncs.com',
        region: 'oss-cn-hangzhou',
        bucket: 'my-vault',
        accessKeyId: 'ak-test',
        secretAccessKey: 'sk-test',
        prefix: 'nocta/',
        fileName: 'nocta-sync.json',
        forcePathStyle: false,
      });
      await vhostPrefixed.download();
    }
  );

  assert.equal(seenUrls.length, 4);
  assert.equal(seenUrls[0], 'https://minio.example.com/minio/nocta/nocta-sync.json');
  assert.equal(seenUrls[1], 'https://s3.example.com/s3/nocta/nocta-sync.json');
  assert.equal(seenUrls[2], 'https://my-vault.oss-cn-hangzhou.aliyuncs.com/nocta/nocta-sync.json');
  assert.equal(seenUrls[3], 'https://my-vault.oss-cn-hangzhou.aliyuncs.com/nocta/nocta-sync.json');
});

test('syncIfNeeded pushes persisted dirty skipSegments across devices via WebDAV and clears dirty marker on completion', async () => {
  const storageMap = new Map<string, string>();
  const prevLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
  const mockStorage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => {
      storageMap.set(k, String(v));
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    clear: () => {
      storageMap.clear();
    },
    key: (idx: number) => Array.from(storageMap.keys())[idx] ?? null,
    get length() {
      return storageMap.size;
    },
  } as Storage;
  (globalThis as { localStorage?: Storage }).localStorage = mockStorage;

  let remoteCloudFile: string | null = null;
  let putCount = 0;
  let getCount = 0;

  try {
    const [{ usePlayerStore }, { useSyncStore }] = await Promise.all([
      import('../src/stores/usePlayerStore'),
      import('../src/stores/useSyncStore'),
    ]);

    // 配置 WebDAV（暂时关闭 autoSyncOnChange 定时器以避免与测试手动触发竞争，验证 dirty 标记与 syncIfNeeded 行为）
    useSyncStore.getState().updateWebDavConfig({
      url: 'https://dav.example.com/nocta-multi',
      username: 'sync-user',
      password: 'sync-password',
      fileName: 'nocta-sync.json',
    });
    useSyncStore.getState().updateSyncConfig({
      enabled: true,
      provider: 'webdav',
      autoSyncOnStartup: true,
      autoSyncOnChange: false,
      encryptionPassphrase: '',
    });

    // 1. 设备 A 标记了某剧第 1 季片头片尾 -> 应立即落盘持久化 dirty 时间戳
    usePlayerStore.getState().setSkipSegment('series_777::S1', {
      itemId: 'ep-777-1',
      introEnd: 92,
      outroStart: 1340,
      outroOffsetFromEnd: 85,
      canonicalKey: 'series:tmdb:209867::s1',
      seriesName: '葬送的芙莉莲',
      seasonNumber: 1,
      seriesProviderIds: { tmdb: '209867' },
    });
    assert.ok(useSyncStore.getState().pendingLocalDirtyAt !== null);
    assert.ok(storageMap.get('nocta_sync_dirty_at_v1'));

    // 重新允许 autoSyncOnChange，模拟上次关窗未完成上传后新启动执行 syncIfNeeded
    useSyncStore.getState().updateSyncConfig({ autoSyncOnChange: true });

    await withMockFetch(
      async (_input, init) => {
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'GET') {
          getCount += 1;
          if (!remoteCloudFile) {
            return new Response(null, { status: 404, statusText: 'Not Found' });
          }
          return new Response(remoteCloudFile, { status: 200, statusText: 'OK' });
        }
        if (method === 'PUT') {
          putCount += 1;
          remoteCloudFile = String(init?.body || '');
          return new Response(null, { status: 201, statusText: 'Created' });
        }
        return new Response(null, { status: 405 });
      },
      async () => {
        await useSyncStore.getState().syncIfNeeded({ minIntervalMs: 0, reason: 'app_startup' });
        assert.equal(putCount, 1);
        assert.equal(useSyncStore.getState().pendingLocalDirtyAt, null);
        assert.equal(storageMap.get('nocta_sync_dirty_at_v1'), undefined);
        assert.match(useSyncStore.getState().lastSyncMessage || '', /首次全量上传/);

        // 冷却窗口内无新脏数据时，重复窗口聚焦不会制造多余 WebDAV 请求
        const prevGetCount = getCount;
        await useSyncStore.getState().syncIfNeeded({
          minIntervalMs: 60_000,
          reason: 'window_focus',
        });
        assert.equal(getCount, prevGetCount);

        // 2. 模拟设备 B 本地尚无该剧片头片尾，唤醒窗口过冷却期后自动拉取 WebDAV 配置
        useSyncStore.getState().updateSyncConfig({ autoSyncOnChange: false });
        usePlayerStore.getState().importPlayerConfigs({ skipSegments: {} }, 'replace');
        assert.equal(usePlayerStore.getState().skipSegments['series_777::S1'], undefined);

        await useSyncStore.getState().syncIfNeeded({
          minIntervalMs: 0,
          reason: 'enter_player',
        });

        const pulled = usePlayerStore.getState().skipSegments['series_777::S1'];
        assert.ok(pulled);
        assert.equal(pulled.introEnd, 92);
        assert.equal(pulled.outroOffsetFromEnd, 85);
        assert.equal(pulled.seasonNumber, 1);
        assert.deepEqual(pulled.seriesProviderIds, { tmdb: '209867' });
        assert.match(useSyncStore.getState().lastSyncMessage || '', /条片头片尾/);
      }
    );
  } finally {
    if (prevLocalStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
    }
  }
});
