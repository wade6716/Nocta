// scripts/test-config-merge.ts
// 运行方式: pnpm exec tsx --test scripts/test-config-merge.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeConfigDataWithReport,
  getEmbyServerSemanticKey,
  getDanmuServerSemanticKey,
  type NoctaConfigData,
} from '../src/services/configMerge';
import type { SavedServer } from '../src/stores/useAuthStore';
import type { DanmuServerEntry } from '../src/stores/useDanmuStore';
import {
  DEFAULT_PLAYER_PREFERENCES,
  DEFAULT_SKIP_SETTINGS,
  type DanmakuSettings,
} from '../src/stores/usePlayerStore';

const BASE_DANMAKU_SETTINGS: DanmakuSettings = {
  visible: true,
  opacity: 0.85,
  area: 0.5,
  maxLines: 0,
  speed: 1,
  fontSize: 24,
  fontWeight: 'bold',
  strokeWidth: 2,
  bottomMargin: 48,
  colorMode: 'vibrant',
  blockScroll: false,
  blockTop: false,
  blockBottom: false,
  blockColor: false,
  blockedWords: ['剧透'],
  mergeDuplicates: true,
  showHeatmap: true,
};

function makeServer(overrides: Partial<SavedServer> = {}): SavedServer {
  return {
    id: 'srv-1',
    name: 'Home Emby',
    url: 'https://emby.example.com',
    primaryUrl: 'https://emby.example.com',
    primaryProxyMode: 'follow',
    backupLines: [],
    activeLineId: 'primary',
    userId: 'u-1',
    username: 'wade',
    accessToken: 'tok-old',
    password: 'old-password',
    lastActive: 1000,
    ...overrides,
  };
}

function makeDanmuServer(overrides: Partial<DanmuServerEntry> = {}): DanmuServerEntry {
  return {
    id: 'danmu-1',
    name: '主弹幕节点',
    baseUrl: 'https://danmu.example.com/tok1',
    preferredPlatform: '',
    status: 'ok',
    ...overrides,
  };
}

function makeConfig(overrides: Partial<NoctaConfigData> = {}): NoctaConfigData {
  return {
    servers: [makeServer()],
    currentServerId: 'srv-1',
    danmuServers: [makeDanmuServer()],
    activeDanmuServerId: 'danmu-1',
    danmakuSettings: { ...BASE_DANMAKU_SETTINGS, blockedWords: [...BASE_DANMAKU_SETTINGS.blockedWords] },
    globalProxyConfig: { type: 'system' },
    streamSpeedTestConfig: { durationSec: 60, maxTrafficMB: 0 },
    engineType: 'mpv',
    videoLayouts: {},
    itemOffsets: {},
    danmakuBindings: {},
    skipSegments: {},
    skipSettings: { ...DEFAULT_SKIP_SETTINGS },
    playerPreferences: { ...DEFAULT_PLAYER_PREFERENCES },
    embyCollectedHosts: {},
    embyHostCollectorSettings: { enabled: true, probePlaybackRedirects: true },
    ...overrides,
  };
}

test('核心回归：本地修改 Emby 密码后与旧远端合并时，新密码与新令牌绝不被旧值回滚', () => {
  const local = makeConfig({
    servers: [
      makeServer({
        password: 'new-password-2026',
        accessToken: 'tok-new',
        credentialsUpdatedAt: 5000,
      }),
    ],
  });
  // 远端仍是老版本无时间戳备份或旧时间戳备份
  const remote = makeConfig({
    servers: [
      makeServer({
        password: 'old-password',
        accessToken: 'tok-old',
      }),
    ],
  });

  const report = mergeConfigDataWithReport(local, remote, {
    remoteExportedAt: 2000,
    lastSyncTime: 2000,
    source: 'cloud_sync',
    now: 6000,
  });

  assert.equal(report.merged.servers.length, 1);
  assert.equal(report.merged.servers[0].password, 'new-password-2026');
  assert.equal(report.merged.servers[0].accessToken, 'tok-new');
  assert.equal(report.merged.servers[0].credentialsUpdatedAt, 5000);
  assert.equal(report.remoteChanged, true);
  assert.equal(report.localChanged, false);
  assert.equal(report.serversOrProxyChanged, false);
});

test('多端同步：设备 B 仅执行连接测速/网速测速/切服(lastActive 更晚)时，绝不用旧密码覆盖设备 A 新密码', () => {
  // 设备 B（本地）持有旧密码，但在 T=9000 做了切服与测速
  const deviceBLocal = makeConfig({
    servers: [
      makeServer({
        password: 'old-password',
        accessToken: 'tok-old',
        credentialsUpdatedAt: 1000,
        lastActive: 9000,
        primaryLastTestOk: true,
        primaryLastLatencyMs: 32,
        primaryLastTestAt: 9000,
        primaryLastMaxSpeedBps: 50_000_000,
        primaryLastSpeedTestAt: 9100,
      }),
    ],
  });
  // 远端（设备 A 于 T=5000 修改了密码并推送）
  const remoteFromA = makeConfig({
    servers: [
      makeServer({
        password: 'new-password-from-A',
        accessToken: 'tok-from-A',
        credentialsUpdatedAt: 5000,
        lastActive: 5000,
        primaryLastTestOk: true,
        primaryLastLatencyMs: 80,
        primaryLastTestAt: 4000,
      }),
    ],
  });

  const report = mergeConfigDataWithReport(deviceBLocal, remoteFromA, {
    remoteExportedAt: 5000,
    lastSyncTime: 1000,
    source: 'cloud_sync',
    now: 9200,
  });

  const mergedSrv = report.merged.servers[0];
  assert.equal(mergedSrv.password, 'new-password-from-A');
  assert.equal(mergedSrv.accessToken, 'tok-from-A');
  assert.equal(mergedSrv.credentialsUpdatedAt, 5000);
  // 同时设备 B 最新的测速数据与 lastActive 仍被保留
  assert.equal(mergedSrv.primaryLastLatencyMs, 32);
  assert.equal(mergedSrv.primaryLastMaxSpeedBps, 50_000_000);
  assert.equal(mergedSrv.lastActive, 9000);
  assert.equal(report.localChanged, true);
  assert.equal(report.serversOrProxyChanged, true);
});

test('显式清空密码应生效，而脱敏备份导入绝不清空本地有效凭据', () => {
  // 场景 A：本地显式改为空密码（无密码账号）
  const localPasswordless = makeConfig({
    servers: [
      makeServer({
        password: '',
        accessToken: 'tok-passwordless',
        credentialsUpdatedAt: 7000,
      }),
    ],
  });
  const remoteOld = makeConfig({
    servers: [
      makeServer({
        password: 'old-password',
        accessToken: 'tok-old',
        credentialsUpdatedAt: 2000,
      }),
    ],
  });
  const clearedReport = mergeConfigDataWithReport(localPasswordless, remoteOld, {
    source: 'cloud_sync',
    now: 8000,
  });
  assert.equal(clearedReport.merged.servers[0].password, '');
  assert.equal(clearedReport.merged.servers[0].accessToken, 'tok-passwordless');

  // 场景 B：导入一份较新的脱敏备份（secretsRedacted: true）
  const localValid = makeConfig({
    servers: [
      makeServer({
        password: 'secret-password',
        accessToken: 'secret-token',
        credentialsUpdatedAt: 3000,
      }),
    ],
  });
  const remoteRedacted = makeConfig({
    secretsRedacted: true,
    servers: [
      makeServer({
        password: '',
        accessToken: '',
        credentialsUpdatedAt: 9000,
      }),
    ],
  });
  const redactedReport = mergeConfigDataWithReport(localValid, remoteRedacted, {
    source: 'file_import',
    now: 9500,
  });
  assert.equal(redactedReport.merged.servers[0].password, 'secret-password');
  assert.equal(redactedReport.merged.servers[0].accessToken, 'secret-token');
});

test('删除墓碑防止已删 Emby 服务器与弹幕节点复活，且支持删后重建', () => {
  const srv = makeServer({ id: 'srv-del', credentialsUpdatedAt: 1000, configUpdatedAt: 1000 });
  const danmu = makeDanmuServer({ id: 'danmu-del', updatedAt: 1000 });

  // 本地于 T=4000 删除了该服务器和弹幕节点，远端仍保有旧副本
  const localDeleted = makeConfig({
    servers: [],
    currentServerId: null,
    danmuServers: [],
    tombstones: {
      servers: [{ id: srv.id, key: getEmbyServerSemanticKey(srv), deletedAt: 4000 }],
      danmuServers: [{ id: danmu.id, key: getDanmuServerSemanticKey(danmu), deletedAt: 4000 }],
    },
  });
  const remoteStale = makeConfig({
    servers: [srv],
    danmuServers: [danmu],
  });

  const delReport = mergeConfigDataWithReport(localDeleted, remoteStale, {
    source: 'cloud_sync',
    now: 5000,
  });
  assert.equal(delReport.merged.servers.length, 0);
  assert.equal(delReport.merged.danmuServers.length, 0);
  assert.equal(delReport.merged.tombstones?.servers?.length, 1);

  // 若另一端于 T=6000（晚于删除时间 4000）重新添加同一服务器 -> 应当保留并清理旧墓碑
  const remoteReadded = makeConfig({
    servers: [
      makeServer({
        id: 'srv-del-new-id',
        credentialsUpdatedAt: 6000,
        configUpdatedAt: 6000,
      }),
    ],
  });
  const readdReport = mergeConfigDataWithReport(localDeleted, remoteReadded, {
    source: 'cloud_sync',
    now: 6500,
  });
  assert.equal(readdReport.merged.servers.length, 1);
  assert.equal(readdReport.merged.tombstones?.servers, undefined);
});

test('备用线路删除与改名按 linesUpdatedAt 生效，且保留双方最新线路测速遥测', () => {
  const local = makeConfig({
    servers: [
      makeServer({
        linesUpdatedAt: 5000,
        backupLines: [
          {
            id: 'line-a',
            name: '香港直连（新名）',
            url: 'https://hk.example.com',
            proxyMode: 'direct',
            lastTestAt: 1000,
            lastLatencyMs: 90,
          },
        ],
      }),
    ],
  });
  // 远端还保留着已删除的 line-b，以及对 hk.example.com 更新的测速结果
  const remote = makeConfig({
    servers: [
      makeServer({
        linesUpdatedAt: 2000,
        backupLines: [
          {
            id: 'line-a-remote',
            name: '香港旧名',
            url: 'https://hk.example.com',
            proxyMode: 'follow',
            lastTestAt: 6000,
            lastLatencyMs: 25,
            lastTestOk: true,
          },
          {
            id: 'line-b',
            name: '已废弃线路',
            url: 'https://deprecated.example.com',
            proxyMode: 'proxy',
          },
        ],
      }),
    ],
  });

  const report = mergeConfigDataWithReport(local, remote, { source: 'cloud_sync', now: 7000 });
  const lines = report.merged.servers[0].backupLines || [];
  assert.equal(lines.length, 1);
  assert.equal(lines[0].name, '香港直连（新名）');
  assert.equal(lines[0].proxyMode, 'direct');
  // 融合远端较新的测速延迟
  assert.equal(lines[0].lastLatencyMs, 25);
  assert.equal(lines[0].lastTestAt, 6000);
});

test('修改 Emby 服务器主地址/用户名或弹幕节点 Token 时按 ID 原地合并，不产生重复条目', () => {
  const local = makeConfig({
    servers: [
      makeServer({
        id: 'srv-1',
        url: 'https://new-domain.example.com',
        primaryUrl: 'https://new-domain.example.com',
        username: 'wade_new',
        password: 'pw-new',
        configUpdatedAt: 5000,
        credentialsUpdatedAt: 5000,
      }),
    ],
    danmuServers: [
      makeDanmuServer({
        id: 'danmu-1',
        baseUrl: 'https://danmu.example.com/new-token',
        updatedAt: 5000,
      }),
    ],
  });
  const remote = makeConfig({
    servers: [
      makeServer({
        id: 'srv-1',
        url: 'https://old-domain.example.com',
        primaryUrl: 'https://old-domain.example.com',
        username: 'wade',
        password: 'pw-old',
        configUpdatedAt: 1000,
        credentialsUpdatedAt: 1000,
      }),
    ],
    danmuServers: [
      makeDanmuServer({
        id: 'danmu-1',
        baseUrl: 'https://danmu.example.com/old-token',
        updatedAt: 1000,
      }),
    ],
  });

  const report = mergeConfigDataWithReport(local, remote, { source: 'cloud_sync', now: 6000 });
  assert.equal(report.merged.servers.length, 1);
  assert.equal(report.merged.servers[0].primaryUrl, 'https://new-domain.example.com');
  assert.equal(report.merged.servers[0].username, 'wade_new');
  assert.equal(report.merged.servers[0].password, 'pw-new');
  assert.equal(report.merged.danmuServers.length, 1);
  assert.equal(report.merged.danmuServers[0].baseUrl, 'https://danmu.example.com/new-token');
});

test('遗留无时间戳备份按 remoteExportedAt 与 lastSyncTime 兼容裁决', () => {
  const localLegacy = makeConfig({
    servers: [makeServer({ password: 'local-pw', accessToken: 'local-tok' })],
  });
  const remoteLegacy = makeConfig({
    servers: [makeServer({ password: 'remote-pw', accessToken: 'remote-tok' })],
  });

  // 远端自上次同步后未变化（exportedAt <= lastSyncTime）-> 保留本地
  const keepLocal = mergeConfigDataWithReport(localLegacy, remoteLegacy, {
    remoteExportedAt: 3000,
    lastSyncTime: 3000,
    source: 'cloud_sync',
    now: 4000,
  });
  assert.equal(keepLocal.merged.servers[0].password, 'local-pw');

  // 远端被其他设备更新过（exportedAt > lastSyncTime）-> 采用远端
  const takeRemote = mergeConfigDataWithReport(localLegacy, remoteLegacy, {
    remoteExportedAt: 5000,
    lastSyncTime: 3000,
    source: 'cloud_sync',
    now: 6000,
  });
  assert.equal(takeRemote.merged.servers[0].password, 'remote-pw');
});

test('全局分节配置（代理 / 弹幕偏好 / 屏蔽词 / 播放器偏好 / 引擎）独立按 sectionUpdatedAt 双向合并', () => {
  const local = makeConfig({
    globalProxyConfig: { type: 'manual', serverUrl: 'http://127.0.0.1:7890' },
    engineType: 'html5',
    danmakuSettings: {
      ...BASE_DANMAKU_SETTINGS,
      opacity: 0.6,
      blockedWords: ['新屏蔽词'], // 删除了旧屏蔽词「剧透」
    },
    playerPreferences: { ...DEFAULT_PLAYER_PREFERENCES, autoPlayNext: false },
    sectionUpdatedAt: {
      globalProxyConfig: 1000, // 旧
      engineType: 5000, // 新
      danmakuSettings: 5000, // 新
      playerPreferences: 1000, // 旧
    },
  });

  const remote = makeConfig({
    globalProxyConfig: { type: 'direct' },
    engineType: 'mpv',
    danmakuSettings: {
      ...BASE_DANMAKU_SETTINGS,
      opacity: 0.9,
      blockedWords: ['剧透'],
    },
    playerPreferences: { ...DEFAULT_PLAYER_PREFERENCES, autoPlayNext: true },
    sectionUpdatedAt: {
      globalProxyConfig: 6000, // 新
      engineType: 2000, // 旧
      danmakuSettings: 2000, // 旧
      playerPreferences: 6000, // 新
    },
  });

  const report = mergeConfigDataWithReport(local, remote, { source: 'cloud_sync', now: 7000 });
  assert.deepEqual(report.merged.globalProxyConfig, { type: 'direct' });
  assert.equal(report.merged.engineType, 'html5');
  assert.equal(report.merged.danmakuSettings.opacity, 0.6);
  assert.deepEqual(report.merged.danmakuSettings.blockedWords, ['新屏蔽词']);
  assert.equal(report.merged.playerPreferences?.autoPlayNext, true);
});
