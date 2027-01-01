// scripts/test-config-merge.ts
// 运行方式: pnpm exec tsx --test scripts/test-config-merge.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CURRENT_CONFIG_SCHEMA_VERSION,
  mergeConfigDataWithReport,
  normalizeIncomingConfigSchema,
  resolveConfigSchemaVersion,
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

test('B1 回归：新设备首次同步(lastSyncTime=null)合并遗留云端备份时，保留云端全局设置不被出厂默认值覆盖', () => {
  // 新设备出厂默认配置（无任何本地修改时间戳）
  const freshDevice = makeConfig({
    servers: [],
    currentServerId: null,
    globalProxyConfig: { type: 'system' },
    danmakuSettings: { ...BASE_DANMAKU_SETTINGS, opacity: 0.85 },
    playerPreferences: { ...DEFAULT_PLAYER_PREFERENCES, autoPlayNext: true },
  });
  // 云端存量遗留备份（无 sectionUpdatedAt）
  const legacyCloud = makeConfig({
    servers: [makeServer({ password: 'cloud-pw' })],
    globalProxyConfig: { type: 'manual', serverUrl: 'http://127.0.0.1:7890' },
    danmakuSettings: { ...BASE_DANMAKU_SETTINGS, opacity: 0.55, fontSize: 30 },
    playerPreferences: { ...DEFAULT_PLAYER_PREFERENCES, autoPlayNext: false },
  });

  const report = mergeConfigDataWithReport(freshDevice, legacyCloud, {
    remoteExportedAt: 5000,
    lastSyncTime: null,
    source: 'cloud_sync',
    now: 6000,
  });

  assert.deepEqual(report.merged.globalProxyConfig, {
    type: 'manual',
    serverUrl: 'http://127.0.0.1:7890',
  });
  assert.equal(report.merged.danmakuSettings.opacity, 0.55);
  assert.equal(report.merged.danmakuSettings.fontSize, 30);
  assert.equal(report.merged.playerPreferences?.autoPlayNext, false);
  assert.equal(report.merged.servers.length, 1);
  assert.equal(report.merged.servers[0].password, 'cloud-pw');
});

test('M2 回归：导入较新脱敏备份时不虚高本地旧凭据的 credentialsUpdatedAt，后续仍可同步真新密码', () => {
  const localOld = makeConfig({
    servers: [
      makeServer({
        password: 'pw-v1',
        accessToken: 'tok-v1',
        credentialsUpdatedAt: 3000,
      }),
    ],
  });
  const redactedNew = makeConfig({
    secretsRedacted: true,
    servers: [
      makeServer({
        password: '',
        accessToken: '',
        credentialsUpdatedAt: 9000,
      }),
    ],
  });

  const afterRedacted = mergeConfigDataWithReport(localOld, redactedNew, {
    source: 'file_import',
    now: 9500,
  });
  assert.equal(afterRedacted.merged.servers[0].password, 'pw-v1');
  // 关键断言：credentialsUpdatedAt 必须保持 3000，不能被脱敏备份虚高成 9000
  assert.equal(afterRedacted.merged.servers[0].credentialsUpdatedAt, 3000);

  // 随后与另一设备在 T=7000 修改的真实新密码合并，新密码必须胜出
  const realUpdateFromOtherDevice = makeConfig({
    servers: [
      makeServer({
        password: 'pw-v2-real',
        accessToken: 'tok-v2-real',
        credentialsUpdatedAt: 7000,
      }),
    ],
  });
  const afterRealSync = mergeConfigDataWithReport(afterRedacted.merged, realUpdateFromOtherDevice, {
    remoteExportedAt: 7000,
    lastSyncTime: 3000,
    source: 'cloud_sync',
    now: 10000,
  });
  assert.equal(afterRealSync.merged.servers[0].password, 'pw-v2-real');
  assert.equal(afterRealSync.merged.servers[0].credentialsUpdatedAt, 7000);
});

test('M3 回归：重置画面布局、解绑弹幕、清空片头片尾后双向同步不会从远端复活', () => {
  const localDeleted = makeConfig({
    videoLayouts: {},
    danmakuBindings: {},
    skipSegments: {},
    mapEntryUpdatedAt: {
      videoLayouts: { 'series-1': 5000 },
      danmakuBindings: { 'item-1': 5000 },
      skipSegments: { 'series-1': 5000 },
    },
  });
  const remoteOld = makeConfig({
    videoLayouts: { 'series-1': { bottomAlign: true, verticalOffset: 80 } },
    danmakuBindings: {
      'item-1': {
        itemId: 'item-1',
        animeTitle: '测试番剧',
        episodeId: 101,
        episodeTitle: '第1集',
        commentCount: 500,
        boundAt: 2000,
      },
    },
    skipSegments: {
      'series-1': {
        itemId: 'item-1',
        introEnd: 90,
        updatedAt: 2000,
      },
    },
    mapEntryUpdatedAt: {
      videoLayouts: { 'series-1': 2000 },
    },
  });

  const report = mergeConfigDataWithReport(localDeleted, remoteOld, {
    source: 'cloud_sync',
    now: 6000,
  });

  assert.equal('series-1' in report.merged.videoLayouts, false);
  assert.equal('item-1' in report.merged.danmakuBindings, false);
  assert.equal('series-1' in report.merged.skipSegments, false);
  assert.equal(report.merged.mapEntryUpdatedAt?.videoLayouts?.['series-1'], 5000);
  assert.equal(report.merged.mapEntryUpdatedAt?.danmakuBindings?.['item-1'], 5000);
  assert.equal(report.merged.mapEntryUpdatedAt?.skipSegments?.['series-1'], 5000);
});

test('片头片尾字段级 LWW 合并：双端分别标记片头与片尾时互相保留且二次同步幂等', () => {
  const deviceA = makeConfig({
    skipSegments: {
      series_42: {
        itemId: 'ep1',
        introEnd: 92,
        introUpdatedAt: 3000,
        canonicalKey: 'series:title:测试剧集',
        seriesName: '测试剧集',
        updatedAt: 3000,
      },
    },
  });
  const deviceB = makeConfig({
    skipSegments: {
      series_42: {
        itemId: 'ep2',
        outroStart: 1410,
        outroOffsetFromEnd: 95,
        outroUpdatedAt: 3500,
        canonicalKey: 'series:title:测试剧集',
        seriesName: '测试剧集',
        updatedAt: 3500,
      },
    },
  });

  const first = mergeConfigDataWithReport(deviceA, deviceB, {
    source: 'cloud_sync',
    now: 4000,
  });
  assert.equal(first.merged.skipSegments.series_42.introEnd, 92);
  assert.equal(first.merged.skipSegments.series_42.outroStart, 1410);
  assert.equal(first.merged.skipSegments.series_42.outroOffsetFromEnd, 95);

  const second = mergeConfigDataWithReport(first.merged, first.merged, {
    source: 'cloud_sync',
    now: 4500,
  });
  assert.equal(second.localChanged, false);
  assert.equal(second.remoteChanged, false);
});

test('片头片尾并发全清自动转为删除墓碑（无空壳残留、不触发同步乒乓）', () => {
  // 设备 A 清除了片头（仅剩片尾），设备 B 并发清除了片尾（仅剩片头）
  const deviceA = makeConfig({
    skipSegments: {
      series_42: {
        itemId: 'ep1',
        outroStart: 1300,
        introUpdatedAt: 2000,
        outroUpdatedAt: 1000,
        updatedAt: 2000,
      },
    },
  });
  const deviceB = makeConfig({
    skipSegments: {
      series_42: {
        itemId: 'ep1',
        introEnd: 90,
        introUpdatedAt: 1000,
        outroUpdatedAt: 2500,
        updatedAt: 2500,
      },
    },
  });

  const first = mergeConfigDataWithReport(deviceA, deviceB, {
    source: 'cloud_sync',
    now: 3000,
  });
  assert.equal('series_42' in first.merged.skipSegments, false);
  assert.equal(first.merged.mapEntryUpdatedAt?.skipSegments?.series_42, 2500);

  // 二次同步保持完全幂等
  const second = mergeConfigDataWithReport(first.merged, first.merged, {
    source: 'cloud_sync',
    now: 3500,
  });
  assert.equal(second.localChanged, false);
  assert.equal(second.remoteChanged, false);
});

test('修改旧版片头片尾单字段时不虚高另一未修改字段的 LWW 时间戳', () => {
  // 模拟设备 B 持有旧版记录（无字段时间戳，updatedAt=1000），仅改片头 -> setSkipSegment 回填 outroUpdatedAt=1000
  const deviceA = makeConfig({
    skipSegments: {
      series_legacy: {
        itemId: 'ep1',
        introEnd: 90,
        outroStart: 1350,
        introUpdatedAt: 1000,
        outroUpdatedAt: 1500,
        updatedAt: 1500,
      },
    },
  });
  const deviceB = makeConfig({
    skipSegments: {
      series_legacy: {
        itemId: 'ep1',
        introEnd: 85,
        outroStart: 1300,
        introUpdatedAt: 2000,
        outroUpdatedAt: 1000,
        updatedAt: 2000,
      },
    },
  });

  const merged = mergeConfigDataWithReport(deviceA, deviceB, {
    source: 'cloud_sync',
    now: 3000,
  }).merged;
  assert.equal(merged.skipSegments.series_legacy.introEnd, 85);
  assert.equal(merged.skipSegments.series_legacy.outroStart, 1350);
});

test('M4 回归：双端同服/同弹幕节点不同 ID 合并收敛到同一规范 ID，且二次同步幂等无乒乓上传', () => {
  const deviceA = makeConfig({
    servers: [makeServer({ id: 'uuid-a', credentialsUpdatedAt: 3000 })],
    currentServerId: 'uuid-a',
    danmuServers: [makeDanmuServer({ id: 'danmu-a', status: 'ok', latency: 20 })],
    activeDanmuServerId: 'danmu-a',
  });
  const deviceB = makeConfig({
    servers: [makeServer({ id: 'uuid-b', credentialsUpdatedAt: 3000 })],
    currentServerId: 'uuid-b',
    danmuServers: [makeDanmuServer({ id: 'danmu-b', status: 'error', latency: 500 })],
    activeDanmuServerId: 'danmu-b',
  });

  const syncA = mergeConfigDataWithReport(deviceA, deviceB, { source: 'cloud_sync', now: 4000 });
  const syncB = mergeConfigDataWithReport(deviceB, deviceA, { source: 'cloud_sync', now: 4000 });

  // 双端收敛到同一个规范 ID（字典序较小者 uuid-a / danmu-a），且 currentServerId 自动重映射
  assert.equal(syncA.merged.servers[0].id, 'uuid-a');
  assert.equal(syncB.merged.servers[0].id, 'uuid-a');
  assert.equal(syncB.merged.currentServerId, 'uuid-a');
  assert.equal(syncA.merged.danmuServers[0].id, 'danmu-a');
  assert.equal(syncB.merged.danmuServers[0].id, 'danmu-a');
  assert.equal(syncB.merged.activeDanmuServerId, 'danmu-a');

  // 即使两台设备本机测速延迟/状态不同，二次同步也不会触发乒乓回写（remoteChanged === false）
  const secondSyncFromB = mergeConfigDataWithReport(
    {
      ...syncB.merged,
      danmuServers: [{ ...syncB.merged.danmuServers[0], status: 'ok', latency: 12 }],
    },
    syncA.merged,
    { source: 'cloud_sync', now: 5000 }
  );
  assert.equal(secondSyncFromB.remoteChanged, false);
});

test('m2 回归：胜出方 password=undefined（遗留未记密码）且同账号时不抹除败方已记住的密码', () => {
  const local = makeConfig({
    servers: [
      makeServer({
        password: undefined,
        accessToken: 'tok-refreshed',
        credentialsUpdatedAt: 6000,
      }),
    ],
  });
  const remote = makeConfig({
    servers: [
      makeServer({
        password: 'remembered-password',
        accessToken: 'tok-old',
        credentialsUpdatedAt: 2000,
      }),
    ],
  });

  const report = mergeConfigDataWithReport(local, remote, { source: 'cloud_sync', now: 7000 });
  assert.equal(report.merged.servers[0].password, 'remembered-password');
  assert.equal(report.merged.servers[0].accessToken, 'tok-refreshed');
});

test('m1 & m4 & m5 & 墓碑 TTL 回归：改址旧键清理、仅 lastActive 重排不误清缓存、清空语言偏好不回渗、过期墓碑清理', () => {
  // m1: 本地将 srv-1 从 old.example.com 改址到 new.example.com，同时远端另有一台独立服务器复用 old.example.com
  const local = makeConfig({
    servers: [
      makeServer({
        id: 'srv-1',
        url: 'https://new.example.com',
        primaryUrl: 'https://new.example.com',
        configUpdatedAt: 5000,
        lastActive: 1000,
      }),
      makeServer({
        id: 'srv-2',
        url: 'https://other.example.com',
        primaryUrl: 'https://other.example.com',
        lastActive: 500,
      }),
    ],
    playerPreferences: {
      ...DEFAULT_PLAYER_PREFERENCES,
      preferredAudioLang: undefined,
      preferredSubLang: undefined,
    },
    sectionUpdatedAt: { playerPreferences: 5000 },
  });
  const remote = makeConfig({
    servers: [
      makeServer({
        id: 'srv-1',
        url: 'https://old.example.com',
        primaryUrl: 'https://old.example.com',
        configUpdatedAt: 1000,
        lastActive: 1000,
      }),
      makeServer({
        id: 'srv-reuse-old-url',
        url: 'https://old.example.com',
        primaryUrl: 'https://old.example.com',
        configUpdatedAt: 3000,
        lastActive: 200,
      }),
      makeServer({
        id: 'srv-2',
        url: 'https://other.example.com',
        primaryUrl: 'https://other.example.com',
        lastActive: 9000, // 仅 lastActive 更晚导致顺序变化
      }),
    ],
    playerPreferences: {
      ...DEFAULT_PLAYER_PREFERENCES,
      preferredAudioLang: 'jpn',
      preferredSubLang: 'chi',
    },
    sectionUpdatedAt: { playerPreferences: 1000 },
    tombstones: {
      servers: [
        {
          id: 'very-old-deleted',
          key: 'https://ancient.example.com___wade',
          deletedAt: 1000, // 超过 90 天将被清理
        },
      ],
    },
  });

  const nowAfter100Days = 1000 + 100 * 24 * 60 * 60 * 1000;
  const report = mergeConfigDataWithReport(local, remote, {
    source: 'cloud_sync',
    now: nowAfter100Days,
  });

  // m1: srv-reuse-old-url 独立保留，未被错误合并进 srv-1
  assert.equal(report.merged.servers.length, 3);
  assert.equal(
    report.merged.servers.find((s) => s.id === 'srv-1')?.primaryUrl,
    'https://new.example.com'
  );
  assert.equal(
    report.merged.servers.find((s) => s.id === 'srv-reuse-old-url')?.primaryUrl,
    'https://old.example.com'
  );
  // m5: 清空的偏好语言不从旧远端回渗
  assert.equal(report.merged.playerPreferences?.preferredAudioLang, undefined);
  assert.equal(report.merged.playerPreferences?.preferredSubLang, undefined);
  // 超过 90 天 TTL 的墓碑自动清理
  assert.equal(report.merged.tombstones?.servers, undefined);

  // m4: 仅 lastActive 变化引起排序不同，但连接指纹完全一致时 serversOrProxyChanged 必须为 false
  const localOrder = makeConfig({
    servers: [
      makeServer({ id: 'srv-a', primaryUrl: 'https://a.example.com', url: 'https://a.example.com', lastActive: 2000 }),
      makeServer({ id: 'srv-b', primaryUrl: 'https://b.example.com', url: 'https://b.example.com', lastActive: 1000 }),
    ],
  });
  const remoteOrder = makeConfig({
    servers: [
      makeServer({ id: 'srv-a', primaryUrl: 'https://a.example.com', url: 'https://a.example.com', lastActive: 2000 }),
      makeServer({ id: 'srv-b', primaryUrl: 'https://b.example.com', url: 'https://b.example.com', lastActive: 9000 }),
    ],
  });
  const orderReport = mergeConfigDataWithReport(localOrder, remoteOrder, {
    source: 'cloud_sync',
    now: 10000,
  });
  assert.equal(orderReport.merged.servers[0].id, 'srv-b');
  assert.equal(orderReport.serversOrProxyChanged, false);
});

test('activeLineId LWW 与激活备用线路被删除后安全回退主线路', () => {
  // 远端在 T=3000 切到备用线路 line-del；但本地在 T=5000 删除了 line-del
  const local = makeConfig({
    servers: [
      makeServer({
        backupLines: [],
        linesUpdatedAt: 5000,
        activeLineId: 'primary',
        activeLineUpdatedAt: 1000,
      }),
    ],
  });
  const remote = makeConfig({
    servers: [
      makeServer({
        backupLines: [{ id: 'line-del', name: '旧备线', url: 'https://bak.example.com', proxyMode: 'follow' }],
        linesUpdatedAt: 1000,
        activeLineId: 'line-del',
        activeLineUpdatedAt: 3000,
      }),
    ],
  });

  const report = mergeConfigDataWithReport(local, remote, { source: 'cloud_sync', now: 6000 });
  assert.equal(report.merged.servers[0].backupLines?.length, 0);
  assert.equal(report.merged.servers[0].activeLineId, 'primary');
  assert.equal(report.merged.servers[0].url, 'https://emby.example.com');
});

test('playbackSyncSettings 与 watchHistoryLedger 双向 LWW 合并与删除墓碑防复活', () => {
  const now = 10_000;
  const local = makeConfig({
    playbackSyncSettings: {
      enabled: true,
      syncViaCloud: true,
      promptMode: 'prompt',
      syncEpisodes: true,
      syncMovies: true,
    },
    watchHistoryLedger: {
      'series:tmdb:1399': {
        key: 'series:tmdb:1399',
        mediaKind: 'Episode',
        title: 'Game of Thrones',
        providerIds: { tmdb: '1399' },
        seasonNumber: 1,
        episodeNumber: 2,
        positionSeconds: 600,
        played: false,
        sourceServerName: 'A服',
        sourceServerKey: 'https://a.example.com___u1',
        updatedAt: 2000,
      },
      'movie:tmdb:777': {
        key: 'movie:tmdb:777',
        mediaKind: 'Movie',
        title: 'Old Movie',
        providerIds: { tmdb: '777' },
        positionSeconds: 1200,
        played: false,
        sourceServerName: 'A服',
        sourceServerKey: 'https://a.example.com___u1',
        updatedAt: 3000,
      },
    },
    sectionUpdatedAt: { playbackSyncSettings: 2000 },
  });

  const remote = makeConfig({
    playbackSyncSettings: {
      enabled: true,
      syncViaCloud: true,
      promptMode: 'auto',
      syncEpisodes: true,
      syncMovies: false,
    },
    watchHistoryLedger: {
      'series:tmdb:1399': {
        key: 'series:tmdb:1399',
        mediaKind: 'Episode',
        title: '权力的游戏',
        providerIds: { tmdb: '1399', imdb: 'tt0944947' },
        seasonNumber: 1,
        episodeNumber: 5,
        positionSeconds: 1500,
        played: false,
        sourceServerName: 'B服',
        sourceServerKey: 'https://b.example.com___u1',
        updatedAt: 6000,
      },
    },
    sectionUpdatedAt: { playbackSyncSettings: 5000 },
    mapEntryUpdatedAt: {
      watchHistory: {
        'movie:tmdb:777': 5000,
      },
    },
  });

  const report = mergeConfigDataWithReport(local, remote, { source: 'cloud_sync', now });
  assert.equal(report.merged.playbackSyncSettings?.promptMode, 'auto');
  assert.equal(report.merged.playbackSyncSettings?.syncMovies, false);
  assert.equal(report.merged.watchHistoryLedger?.['series:tmdb:1399']?.episodeNumber, 5);
  assert.equal(report.merged.watchHistoryLedger?.['series:tmdb:1399']?.positionSeconds, 1500);
  // 远端在 T=5000 删除了 movie:tmdb:777，合并后不得从本地 T=3000 复活
  assert.equal(report.merged.watchHistoryLedger?.['movie:tmdb:777'], undefined);
  assert.equal(report.merged.mapEntryUpdatedAt?.watchHistory?.['movie:tmdb:777'], 5000);
});

test('syncViaCloud=false 时隔离本地账本与墓碑：不永真 localChanged、不污染远端、远端关闭时不上传本地记录', () => {
  const now = 20_000;
  // 场景 1：本地关闭 syncViaCloud 且无 watchHistoryLedger，远端有账本 -> localChanged & remoteChanged 均为 false，且保留远端账本
  const localOff = makeConfig({
    playbackSyncSettings: {
      enabled: true,
      syncViaCloud: false,
      promptMode: 'prompt',
      syncEpisodes: true,
      syncMovies: true,
    },
    sectionUpdatedAt: { playbackSyncSettings: 5000 },
  });
  const remoteWithLedger = makeConfig({
    playbackSyncSettings: {
      enabled: true,
      syncViaCloud: false,
      promptMode: 'prompt',
      syncEpisodes: true,
      syncMovies: true,
    },
    watchHistoryLedger: {
      'movie:tmdb:888': {
        key: 'movie:tmdb:888',
        mediaKind: 'Movie',
        title: 'Remote Movie',
        providerIds: { tmdb: '888' },
        positionSeconds: 900,
        played: false,
        sourceServerName: 'B服',
        sourceServerKey: 'https://b.example.com___u1',
        updatedAt: 4000,
      },
    },
    sectionUpdatedAt: { playbackSyncSettings: 5000 },
  });
  const offReport = mergeConfigDataWithReport(localOff, remoteWithLedger, {
    source: 'cloud_sync',
    now,
  });
  assert.equal(offReport.localChanged, false);
  assert.equal(offReport.remoteChanged, false);
  assert.ok(offReport.merged.watchHistoryLedger?.['movie:tmdb:888']);

  // 场景 2：本地开启 syncViaCloud(旧) 带本地记录，远端关闭 syncViaCloud(新) 无记录 -> 不得把本地账本上传到远端
  const localOnOlder = makeConfig({
    playbackSyncSettings: {
      enabled: true,
      syncViaCloud: true,
      promptMode: 'prompt',
      syncEpisodes: true,
      syncMovies: true,
    },
    watchHistoryLedger: {
      'movie:tmdb:999': {
        key: 'movie:tmdb:999',
        mediaKind: 'Movie',
        title: 'Local Private Movie',
        providerIds: { tmdb: '999' },
        positionSeconds: 700,
        played: false,
        sourceServerName: 'A服',
        sourceServerKey: 'https://a.example.com___u1',
        updatedAt: 3000,
      },
    },
    sectionUpdatedAt: { playbackSyncSettings: 2000 },
  });
  const remoteOffNewer = makeConfig({
    playbackSyncSettings: {
      enabled: true,
      syncViaCloud: false,
      promptMode: 'prompt',
      syncEpisodes: true,
      syncMovies: true,
    },
    sectionUpdatedAt: { playbackSyncSettings: 8000 },
  });
  const disableReport = mergeConfigDataWithReport(localOnOlder, remoteOffNewer, {
    source: 'cloud_sync',
    now,
  });
  assert.equal(disableReport.merged.playbackSyncSettings?.syncViaCloud, false);
  assert.equal(disableReport.merged.watchHistoryLedger, undefined);
  assert.equal(disableReport.remoteChanged, false);
  assert.equal(disableReport.localChanged, true);
});

test('本地同服多 ID 重复条目合并时应按凭据时间戳去重收敛，绝不保留旧密码残留副本', () => {
  const localWithDuplicate = makeConfig({
    currentServerId: 'emby-server-id-new',
    servers: [
      makeServer({
        id: 'emby-server-id-new',
        username: 'alice',
        password: 'new-password-after-relogin',
        accessToken: 'tok-new',
        credentialsUpdatedAt: 9000,
        lastActive: 9000,
      }),
      makeServer({
        id: 'uuid-legacy-old',
        username: 'alice',
        password: 'old-password-stale',
        accessToken: 'tok-old',
        credentialsUpdatedAt: 2000,
        lastActive: 2000,
      }),
    ],
  });
  const remoteLegacy = makeConfig({
    currentServerId: 'uuid-legacy-old',
    servers: [
      makeServer({
        id: 'uuid-legacy-old',
        username: 'alice',
        password: 'old-password-stale',
        accessToken: 'tok-old',
        credentialsUpdatedAt: 2000,
        lastActive: 2000,
      }),
    ],
  });

  const report = mergeConfigDataWithReport(localWithDuplicate, remoteLegacy, {
    remoteExportedAt: 2000,
    lastSyncTime: 2000,
    source: 'cloud_sync',
    now: 10000,
  });

  assert.equal(report.merged.servers.length, 1);
  assert.equal(report.merged.servers[0].password, 'new-password-after-relogin');
  assert.equal(report.merged.servers[0].accessToken, 'tok-new');
  assert.equal(report.merged.servers[0].credentialsUpdatedAt, 9000);
  assert.equal(report.merged.currentServerId, report.merged.servers[0].id);
  assert.equal(report.remoteChanged, true);

  // 多跳 ID 收敛链：本地 id-z + id-m（当前选中 id-z），远端为 id-a，外加另一台服务器 srv-other
  // 合并后 id-z -> id-m -> id-a，currentServerId 必须准确跟随 id-a 而不回退到 srv-other
  const multiHopLocal = makeConfig({
    currentServerId: 'id-z',
    servers: [
      makeServer({
        id: 'srv-other',
        url: 'https://other.example.com',
        primaryUrl: 'https://other.example.com',
        username: 'bob',
        lastActive: 99999,
      }),
      makeServer({
        id: 'id-z',
        username: 'alice',
        password: 'pw-latest',
        credentialsUpdatedAt: 9000,
        lastActive: 5000,
      }),
      makeServer({
        id: 'id-m',
        username: 'alice',
        password: 'pw-older',
        credentialsUpdatedAt: 3000,
        lastActive: 3000,
      }),
    ],
  });
  const multiHopRemote = makeConfig({
    currentServerId: 'srv-other',
    servers: [
      makeServer({
        id: 'srv-other',
        url: 'https://other.example.com',
        primaryUrl: 'https://other.example.com',
        username: 'bob',
        lastActive: 99999,
      }),
      makeServer({
        id: 'id-a',
        username: 'alice',
        password: 'pw-oldest',
        credentialsUpdatedAt: 1000,
        lastActive: 1000,
      }),
    ],
  });
  const multiHopReport = mergeConfigDataWithReport(multiHopLocal, multiHopRemote, {
    source: 'cloud_sync',
    now: 12000,
  });
  assert.equal(multiHopReport.merged.servers.length, 2);
  assert.equal(multiHopReport.merged.currentServerId, 'id-a');
  const mergedAlice = multiHopReport.merged.servers.find((s) => s.id === 'id-a');
  assert.equal(mergedAlice?.password, 'pw-latest');
});

test('useAuthStore：静默刷新令牌不抬高 credentialsUpdatedAt，且按语义键重新登录原地更新不产生重复条目', async () => {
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

  try {
    const [{ useAuthStore }, { getLocalConfigMutationSeq }] = await Promise.all([
      import('../src/stores/useAuthStore'),
      import('../src/services/configSyncMeta'),
    ]);

    useAuthStore.getState().importServers(
      [
        makeServer({
          id: 'srv-uuid-original',
          username: 'alice',
          password: 'old-password',
          accessToken: 'tok-old',
          credentialsUpdatedAt: 3000,
        }),
      ],
      'replace',
      'srv-uuid-original'
    );

    const seqBeforeSilent = getLocalConfigMutationSeq();
    useAuthStore.getState().updateServer(
      'srv-uuid-original',
      { userId: 'u-1', accessToken: 'tok-refreshed-on-401' },
      { silent: true }
    );
    const afterSilent = useAuthStore.getState().servers[0];
    assert.equal(afterSilent.accessToken, 'tok-refreshed-on-401');
    assert.equal(afterSilent.credentialsUpdatedAt, 3000);
    assert.equal(getLocalConfigMutationSeq(), seqBeforeSilent);

    // 通过 LoginPage 等路径以不同 serverId 重新登录同主地址+同账号时，应原地更新并抬高凭据时间戳
    const seqBeforeRelogin = getLocalConfigMutationSeq();
    useAuthStore.getState().addOrUpdateServer({
      id: 'emby-server-id-different',
      name: 'Home Emby',
      url: 'https://emby.example.com',
      primaryUrl: 'https://emby.example.com',
      userId: 'u-1',
      username: 'alice',
      accessToken: 'tok-new-login',
      password: 'new-password-relogin',
    });

    const serversAfterRelogin = useAuthStore.getState().servers;
    assert.equal(serversAfterRelogin.length, 1);
    assert.equal(serversAfterRelogin[0].id, 'srv-uuid-original');
    assert.equal(serversAfterRelogin[0].password, 'new-password-relogin');
    assert.equal(serversAfterRelogin[0].accessToken, 'tok-new-login');
    assert.ok((serversAfterRelogin[0].credentialsUpdatedAt || 0) > 3000);
    assert.ok(getLocalConfigMutationSeq() > seqBeforeRelogin);
  } finally {
    if (prevLocalStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
    }
  }
});

test('rebaseMediaSourceForServerUrl 将绝对 DirectStreamUrl 重写至备用线路 origin', async () => {
  const { rebaseMediaSourceForServerUrl } = await import('../src/api/emby/streams');
  const absSource = {
    Id: 'ms1',
    DirectStreamUrl:
      'https://primary.example.com:8920/emby/Videos/42/stream.mkv?static=true&MediaSourceId=ms1',
  };
  const rebased = rebaseMediaSourceForServerUrl(absSource, 'https://backup.example.com:9443');
  assert.equal(
    rebased.DirectStreamUrl,
    'https://backup.example.com:9443/emby/Videos/42/stream.mkv?static=true&MediaSourceId=ms1'
  );

  const relSource = {
    Id: 'ms2',
    DirectStreamUrl: '/emby/Videos/42/stream.mkv?static=true',
  };
  assert.equal(rebaseMediaSourceForServerUrl(relSource, 'https://backup.example.com'), relSource);
});

test('seriesOffsets 与 seriesDanmakuBindings 支持逐条目 LWW、解绑墓碑防复活及脱敏 URL 保护', () => {
  const now = 20_000;
  const local = makeConfig({
    seriesOffsets: {
      'ser-1': -2.5,
      'ser-2': 1.0,
    },
    seriesDanmakuBindings: {
      'ser-1::S1': {
        seriesId: 'ser-1',
        animeId: '1001',
        animeTitle: '三体',
        episodes: [{ episodeId: 101, episodeTitle: '第1集', episodeNumber: 1 }],
        danmuServerBaseUrl: 'https://danmu.example.com/mySecretTok',
        boundAt: 4000,
      },
      'ser-old::S1': {
        seriesId: 'ser-old',
        animeId: '2002',
        animeTitle: '旧番',
        episodes: [],
        boundAt: 3000,
      },
    },
    mapEntryUpdatedAt: {
      seriesOffsets: { 'ser-1': 8000, 'ser-2': 2000 },
    },
  });

  const remote = makeConfig({
    secretsRedacted: true,
    seriesOffsets: {
      'ser-1': 0.5,
      'ser-2': 3.5,
    },
    seriesDanmakuBindings: {
      'ser-1::S1': {
        seriesId: 'ser-1',
        animeId: '1001',
        animeTitle: '三体（新版）',
        episodes: [{ episodeId: 101, episodeTitle: '第1集', episodeNumber: 1 }],
        danmuServerBaseUrl: 'https://danmu.example.com/****',
        boundAt: 6000,
      },
    },
    mapEntryUpdatedAt: {
      seriesOffsets: { 'ser-1': 4000, 'ser-2': 9000 },
      seriesDanmakuBindings: { 'ser-old::S1': 7000 },
    },
  });

  const report = mergeConfigDataWithReport(local, remote, { source: 'cloud_sync', now });
  assert.equal(report.merged.seriesOffsets?.['ser-1'], -2.5);
  assert.equal(report.merged.seriesOffsets?.['ser-2'], 3.5);
  // ser-1::S1 取远端较新标题，但保留本机未脱敏的 danmuServerBaseUrl
  assert.equal(report.merged.seriesDanmakuBindings?.['ser-1::S1']?.animeTitle, '三体（新版）');
  assert.equal(
    report.merged.seriesDanmakuBindings?.['ser-1::S1']?.danmuServerBaseUrl,
    'https://danmu.example.com/mySecretTok'
  );
  // ser-old::S1 在远端 T=7000 解绑，合并后不得从本地 T=3000 复活
  assert.equal(report.merged.seriesDanmakuBindings?.['ser-old::S1'], undefined);
  assert.equal(report.merged.mapEntryUpdatedAt?.seriesDanmakuBindings?.['ser-old::S1'], 7000);
});

test('时钟偏移场景下删节点/解绑弹幕/清空片头片尾须写入因果墓碑 (entityTs + 1) 防复活', async () => {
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

  try {
    const [
      { useDanmuStore },
      { usePlayerStore },
      { getMapEntryTimestampsSnapshot, getTombstonesSnapshot, replaceSyncMetaSnapshots },
    ] = await Promise.all([
      import('../src/stores/useDanmuStore'),
      import('../src/stores/usePlayerStore'),
      import('../src/services/configSyncMeta'),
    ]);

    replaceSyncMetaSnapshots({ sectionUpdatedAt: {}, mapEntryUpdatedAt: {}, tombstones: {} });

    const futureTs = Date.now() + 120_000;

    // 1. 弹幕节点被时钟偏快的另一台设备在 futureTs 编辑过 -> 本机删除后合并不得复活
    const futureDanmu = makeDanmuServer({
      id: 'danmu-skew',
      baseUrl: 'https://skew-danmu.example.com/tok',
      updatedAt: futureTs,
    });
    useDanmuStore.getState().importServers(
      [makeDanmuServer({ id: 'danmu-keep', baseUrl: 'https://keep.example.com/tok' }), futureDanmu],
      'danmu-keep',
      'replace'
    );
    useDanmuStore.getState().removeServer('danmu-skew');

    const tombs = getTombstonesSnapshot(futureTs + 1000);
    const danmuTomb = tombs.danmuServers?.find((t) => t.id === 'danmu-skew');
    assert.ok(danmuTomb && danmuTomb.deletedAt > futureTs);

    // 2. 播放器单集/剧集弹幕绑定与跳过段带有 futureTs -> 本机解绑/清空后写入 > futureTs 的因果时间戳
    usePlayerStore.getState().importPlayerConfigs(
      {
        danmakuBindings: {
          'ep-skew': {
            itemId: 'ep-skew',
            animeTitle: 'Skew Anime',
            episodeId: 1,
            episodeTitle: 'EP1',
            commentCount: 100,
            boundAt: futureTs,
          },
        },
        seriesDanmakuBindings: {
          'ser-skew::S1': {
            seriesId: 'ser-skew',
            animeId: '99',
            animeTitle: 'Skew Series',
            episodes: [],
            boundAt: futureTs,
          },
        },
        skipSegments: {
          series_skew: {
            itemId: 'ep-skew',
            introEnd: 90,
            updatedAt: futureTs,
          },
        },
      },
      'replace'
    );

    usePlayerStore.getState().unbindDanmaku('ep-skew');
    usePlayerStore.getState().unbindSeriesDanmaku('ser-skew::S1');
    usePlayerStore.getState().clearSkipSegment('series_skew', 'introEnd');

    const mapTs = getMapEntryTimestampsSnapshot(futureTs + 1000);
    assert.ok((mapTs.danmakuBindings?.['ep-skew'] || 0) > futureTs);
    assert.ok((mapTs.seriesDanmakuBindings?.['ser-skew::S1'] || 0) > futureTs);
    assert.ok((mapTs.skipSegments?.series_skew || 0) > futureTs);

    // 3. 用这些因果墓碑与携带 futureTs 条目的远端配置合并，全部应保持已删除状态
    const localAfterDelete = makeConfig({
      danmuServers: useDanmuStore.getState().servers,
      activeDanmuServerId: useDanmuStore.getState().activeServerId,
      danmakuBindings: usePlayerStore.getState().danmakuBindings,
      seriesDanmakuBindings: usePlayerStore.getState().seriesDanmakuBindings,
      skipSegments: usePlayerStore.getState().skipSegments,
      mapEntryUpdatedAt: mapTs,
      tombstones: tombs,
    });
    const remoteFuture = makeConfig({
      danmuServers: [makeDanmuServer({ id: 'danmu-keep', baseUrl: 'https://keep.example.com/tok' }), futureDanmu],
      activeDanmuServerId: 'danmu-keep',
      danmakuBindings: {
        'ep-skew': {
          itemId: 'ep-skew',
          animeTitle: 'Skew Anime',
          episodeId: 1,
          episodeTitle: 'EP1',
          commentCount: 100,
          boundAt: futureTs,
        },
      },
      seriesDanmakuBindings: {
        'ser-skew::S1': {
          seriesId: 'ser-skew',
          animeId: '99',
          animeTitle: 'Skew Series',
          episodes: [],
          boundAt: futureTs,
        },
      },
      skipSegments: {
        series_skew: {
          itemId: 'ep-skew',
          introEnd: 90,
          updatedAt: futureTs,
        },
      },
    });

    const report = mergeConfigDataWithReport(localAfterDelete, remoteFuture, {
      source: 'cloud_sync',
      now: futureTs + 1000,
    });
    assert.equal(report.merged.danmuServers.some((s) => s.id === 'danmu-skew'), false);
    assert.equal(report.merged.danmakuBindings['ep-skew'], undefined);
    assert.equal(report.merged.seriesDanmakuBindings?.['ser-skew::S1'], undefined);
    assert.equal(report.merged.skipSegments.series_skew, undefined);

    replaceSyncMetaSnapshots({ sectionUpdatedAt: {}, mapEntryUpdatedAt: {}, tombstones: {} });
  } finally {
    if (prevLocalStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
    }
  }
});

test('删除服务器后合并应裁剪 embyCollectedHosts 孤儿键，避免残留域名或无限 localChanged', () => {
  const now = 30_000;
  const keepSrv = makeServer({
    id: 'srv-keep',
    url: 'https://keep.example.com',
    primaryUrl: 'https://keep.example.com',
    username: 'alice',
    configUpdatedAt: 2000,
  });
  const deletedSrv = makeServer({
    id: 'srv-del',
    url: 'https://deleted.example.com',
    primaryUrl: 'https://deleted.example.com',
    username: 'alice',
    configUpdatedAt: 2000,
  });
  const keepKey = getEmbyServerSemanticKey(keepSrv);
  const deletedKey = getEmbyServerSemanticKey(deletedSrv);

  const local = makeConfig({
    servers: [keepSrv],
    currentServerId: 'srv-keep',
    embyCollectedHosts: {
      [keepKey]: [
        {
          host: 'cdn-keep.example.com',
          kind: 'domain',
          rootDomain: 'example.com',
          categories: ['api'],
          ports: [443],
          firstSeenAt: 1000,
          lastSeenAt: 5000,
          hitCount: 3,
        },
      ],
    },
    tombstones: {
      servers: [{ id: 'srv-del', key: deletedKey, deletedAt: 10_000 }],
    },
  });

  const remote = makeConfig({
    servers: [keepSrv, deletedSrv],
    currentServerId: 'srv-keep',
    embyCollectedHosts: {
      [keepKey]: [
        {
          host: 'cdn-keep.example.com',
          kind: 'domain',
          rootDomain: 'example.com',
          categories: ['api'],
          ports: [443],
          firstSeenAt: 1000,
          lastSeenAt: 5000,
          hitCount: 3,
        },
      ],
      [deletedKey]: [
        {
          host: 'cdn-orphan.example.com',
          kind: 'domain',
          rootDomain: 'example.com',
          categories: ['redirect'],
          ports: [443],
          firstSeenAt: 1000,
          lastSeenAt: 4000,
          hitCount: 5,
        },
      ],
    },
  });

  const first = mergeConfigDataWithReport(local, remote, { source: 'cloud_sync', now });
  assert.equal(first.merged.servers.length, 1);
  assert.equal(first.merged.servers[0].id, 'srv-keep');
  assert.ok(first.merged.embyCollectedHosts?.[keepKey]);
  assert.equal(first.merged.embyCollectedHosts?.[deletedKey], undefined);
  assert.equal(first.remoteChanged, true);

  // 合并结果同步至双方后，再次合并必须完全收敛（localChanged === false && remoteChanged === false）
  const converged = mergeConfigDataWithReport(first.merged, first.merged, {
    source: 'cloud_sync',
    now: now + 1000,
  });
  assert.equal(converged.localChanged, false);
  assert.equal(converged.remoteChanged, false);
});

test('3 端片头片尾遗留字段合并与中间时刻清除不复活（含 seriesYear 保留）', () => {
  // 设备 A：遗留 v1 记录，仅有片尾与条目级 updatedAt=1000（无 outroUpdatedAt）
  const deviceA = makeConfig({
    skipSegments: {
      series_remake: {
        itemId: 'ep1',
        outroStart: 1320,
        outroOffsetFromEnd: 90,
        canonicalKey: 'series:title:测试剧集',
        seriesName: '测试剧集',
        seriesYear: 2020,
        updatedAt: 1000,
      },
    },
  });

  // 设备 B：v2 记录，在 T=1500 标记了片头
  const deviceB = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    skipSegments: {
      series_remake: {
        itemId: 'ep2',
        introEnd: 90,
        introUpdatedAt: 1500,
        canonicalKey: 'series:title:测试剧集',
        seriesName: '测试剧集',
        updatedAt: 1500,
      },
    },
  });

  const mergedAB = mergeConfigDataWithReport(deviceA, deviceB, {
    source: 'cloud_sync',
    now: 2000,
  });
  const segAB = mergedAB.merged.skipSegments.series_remake;
  assert.equal(mergedAB.merged.schemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
  assert.equal(segAB.introEnd, 90);
  assert.equal(segAB.outroStart, 1320);
  assert.equal(segAB.outroUpdatedAt, 1000);
  assert.equal(segAB.seriesYear, 2020);

  // 设备 C：在 T=1200 显式清除了片尾（无片头数据），与 A+B 合并后片尾必须保持清除而不被 T=1500 复活
  const deviceC = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    skipSegments: {
      series_remake: {
        itemId: 'ep3',
        outroUpdatedAt: 1200,
        canonicalKey: 'series:title:测试剧集',
        seriesName: '测试剧集',
        updatedAt: 1200,
      },
    },
  });

  const mergedABC = mergeConfigDataWithReport(mergedAB.merged, deviceC, {
    source: 'cloud_sync',
    now: 2500,
  });
  const segABC = mergedABC.merged.skipSegments.series_remake;
  assert.equal(segABC.introEnd, 90);
  assert.equal(segABC.outroStart, undefined);
  assert.equal(segABC.outroOffsetFromEnd, undefined);
  assert.equal(segABC.outroUpdatedAt, 1200);
  assert.equal(segABC.seriesYear, 2020);

  // 二次同步完全幂等
  const idempotent = mergeConfigDataWithReport(mergedABC.merged, mergedABC.merged, {
    source: 'cloud_sync',
    now: 3000,
  });
  assert.equal(idempotent.localChanged, false);
  assert.equal(idempotent.remoteChanged, false);
});

test('配置 Schema 版本演进：v1(无 schemaVersion) 与 v2 无缝兼容、规范化入站且零乒乓上传', () => {
  // 1. resolveConfigSchemaVersion & normalizeIncomingConfigSchema
  const legacyV1 = makeConfig({
    skipSegments: {
      series_legacy: {
        itemId: 'ep1',
        introEnd: 85,
        updatedAt: 0,
      },
      broken_empty: {
        itemId: 'ep2',
        updatedAt: 0,
      },
    },
  });
  assert.equal(resolveConfigSchemaVersion(legacyV1), 1);

  const normalized = normalizeIncomingConfigSchema(legacyV1);
  assert.equal(normalized.schemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
  assert.equal(normalized.skipSegments.series_legacy.updatedAt, 1);
  assert.equal('broken_empty' in normalized.skipSegments, false);
  // 不修改原对象
  assert.equal(legacyV1.schemaVersion, undefined);
  assert.equal(legacyV1.skipSegments.series_legacy.updatedAt, 0);

  // 2. 相同业务内容的 v2 本地与 v1 远端合并：输出标注 v2，但绝不因纯版本号差异触发乒乓上传
  const identicalV2Local = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
  });
  const identicalV1Remote = makeConfig();
  const sameDataReport = mergeConfigDataWithReport(identicalV2Local, identicalV1Remote, {
    source: 'cloud_sync',
    now: 10_000,
  });
  assert.equal(sameDataReport.merged.schemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
  assert.equal(sameDataReport.localChanged, false);
  assert.equal(sameDataReport.remoteChanged, false);

  // 3. v1 远端携带更新内容合并至 v2 本地：正常拉取并输出 v2，且二次同步幂等
  const v1RemoteWithNewSkip = makeConfig({
    skipSegments: {
      series_99: {
        itemId: 'ep-99',
        introEnd: 75,
        updatedAt: 5000,
      },
    },
  });
  const pullReport = mergeConfigDataWithReport(identicalV2Local, v1RemoteWithNewSkip, {
    source: 'cloud_sync',
    now: 10_000,
  });
  assert.equal(pullReport.merged.schemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
  assert.equal(pullReport.merged.skipSegments.series_99.introEnd, 75);
  assert.equal(pullReport.localChanged, true);
  assert.equal(pullReport.remoteChanged, false);

  // 4. 未来更高版本号（如 v4）在规范化与合并中保持向上兼容不降级
  const futureV4 = makeConfig({ schemaVersion: 4 });
  assert.equal(normalizeIncomingConfigSchema(futureV4).schemaVersion, 4);
  const futureReport = mergeConfigDataWithReport(identicalV2Local, futureV4, {
    source: 'cloud_sync',
    now: 11_000,
  });
  assert.equal(futureReport.merged.schemaVersion, 4);
});

test('M3a：skipSegments 全清墓碑与离线单字段编辑合并时按字段折叠，不复活旧字段且较新全清仍转墓碑', () => {
  // 场景 1：设备 A 在 t=2000 全清双字段写入墓碑；离线设备 B 仅在 t=3000 修改 introEnd=95，保留旧 outroStart=1200 (t=1000)
  const deviceAClear = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    skipSegments: {},
    mapEntryUpdatedAt: {
      skipSegments: {
        series_m3a: 2000,
      },
    },
  });
  const deviceBEditIntro = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    skipSegments: {
      series_m3a: {
        itemId: 'ep-1',
        introEnd: 95,
        outroStart: 1200,
        outroOffsetFromEnd: 90,
        introUpdatedAt: 3000,
        outroUpdatedAt: 1000,
        canonicalKey: 'series:title:测试番剧',
        seriesName: '测试番剧',
        updatedAt: 3000,
      },
    },
  });

  const partialMerge = mergeConfigDataWithReport(deviceAClear, deviceBEditIntro, {
    source: 'cloud_sync',
    now: 5000,
  });
  const seg = partialMerge.merged.skipSegments.series_m3a;
  assert.ok(seg);
  assert.equal(seg.introEnd, 95);
  assert.equal(seg.introUpdatedAt, 3000);
  // 旧 outro (t=1000 < delTs=2000) 必须被墓碑折叠清除且保留 outroUpdatedAt=2000，绝不复活
  assert.equal(seg.outroStart, undefined);
  assert.equal(seg.outroOffsetFromEnd, undefined);
  assert.equal(seg.outroUpdatedAt, 2000);
  assert.equal(seg.updatedAt, 3000);
  assert.equal(partialMerge.merged.mapEntryUpdatedAt?.skipSegments?.series_m3a, undefined);

  // 合并结果再次与设备 A（仍携 delTs=2000）合并必须完全幂等
  const remergeWithA = mergeConfigDataWithReport(partialMerge.merged, deviceAClear, {
    source: 'cloud_sync',
    now: 5500,
  });
  assert.equal(remergeWithA.localChanged, false);
  assert.equal(remergeWithA.merged.skipSegments.series_m3a.introEnd, 95);
  assert.equal(remergeWithA.merged.skipSegments.series_m3a.outroStart, undefined);
  assert.equal(remergeWithA.merged.skipSegments.series_m3a.outroUpdatedAt, 2000);

  // 场景 2：设备 A 在 t=4000 (> 3000) 全清双字段 -> 折叠后条目全空，转为全量删除墓碑 4000
  const deviceANewerClear = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    skipSegments: {},
    mapEntryUpdatedAt: {
      skipSegments: {
        series_m3a: 4000,
      },
    },
  });
  const fullDeleteMerge = mergeConfigDataWithReport(deviceBEditIntro, deviceANewerClear, {
    source: 'cloud_sync',
    now: 5000,
  });
  assert.equal(fullDeleteMerge.merged.skipSegments.series_m3a, undefined);
  assert.equal(fullDeleteMerge.merged.mapEntryUpdatedAt?.skipSegments?.series_m3a, 4000);
});

test('M3b & M2：跨键迁移保留旧字段时间戳（即使主键含旧清除时间戳）且 updateTracks 同步重映射次字幕轨道', async () => {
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

  try {
    const [{ usePlayerStore }, { resolveSkipSegmentsForItem }] = await Promise.all([
      import('../src/stores/usePlayerStore'),
      import('../src/player/skipSegmentsUtils'),
    ]);

    // --- M3b 场景 1：主键 directExisting 已带旧清除时间戳 outroUpdatedAt=1200，单集键携 outroStart(2000) ---
    usePlayerStore.getState().importPlayerConfigs(
      {
        skipSegments: {
          series_m3b: {
            itemId: 'ep-1',
            introEnd: 80,
            introUpdatedAt: 1500,
            outroUpdatedAt: 1200,
            updatedAt: 1500,
          },
          item_ep_m3b: {
            itemId: 'ep_m3b',
            outroStart: 1320,
            outroOffsetFromEnd: 90,
            outroUpdatedAt: 2000,
            updatedAt: 2000,
          },
        },
      },
      'replace'
    );

    const item = { Id: 'ep_m3b', Type: 'Episode', SeriesId: 'm3b', SeriesName: '迁移测试剧' };
    const directExisting = usePlayerStore.getState().skipSegments.series_m3b;
    const existingSegments = resolveSkipSegmentsForItem(
      usePlayerStore.getState().skipSegments,
      item
    )?.segments;
    assert.ok(existingSegments);

    const migratedOutroTs =
      existingSegments.outroUpdatedAt ??
      (existingSegments.updatedAt && existingSegments.updatedAt > 0
        ? existingSegments.updatedAt
        : undefined);
    const shouldMigrateOutro =
      (directExisting?.outroStart === undefined && existingSegments.outroStart !== undefined) ||
      (directExisting?.outroOffsetFromEnd === undefined &&
        existingSegments.outroOffsetFromEnd !== undefined);
    assert.equal(shouldMigrateOutro, true);

    usePlayerStore.getState().setSkipSegment('series_m3b', {
      itemId: item.Id,
      introEnd: 92,
      ...(directExisting?.outroStart === undefined && existingSegments.outroStart !== undefined
        ? { outroStart: existingSegments.outroStart }
        : {}),
      ...(directExisting?.outroOffsetFromEnd === undefined &&
      existingSegments.outroOffsetFromEnd !== undefined
        ? { outroOffsetFromEnd: existingSegments.outroOffsetFromEnd }
        : {}),
      ...(shouldMigrateOutro && migratedOutroTs !== undefined
        ? { outroUpdatedAt: Math.max(directExisting?.outroUpdatedAt ?? 0, migratedOutroTs) }
        : {}),
    });

    const afterMigrateOutro = usePlayerStore.getState().skipSegments.series_m3b;
    assert.equal(afterMigrateOutro.introEnd, 92);
    assert.equal(afterMigrateOutro.outroStart, 1320);
    assert.equal(afterMigrateOutro.outroOffsetFromEnd, 90);
    // 关键：迁移片尾的时间戳必须保持原值 2000，绝不可虚高到 Date.now()
    assert.equal(afterMigrateOutro.outroUpdatedAt, 2000);
    assert.ok((afterMigrateOutro.introUpdatedAt || 0) > 2000);

    // 远端设备在 t=2500 清除了片尾，合并后片尾应被清除而不被虚高时间戳复活
    const mergedAfterRemoteOutroClear = mergeConfigDataWithReport(
      makeConfig({
        schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
        skipSegments: { series_m3b: afterMigrateOutro },
      }),
      makeConfig({
        schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
        skipSegments: {
          series_m3b: {
            itemId: 'ep_m3b',
            outroUpdatedAt: 2500,
            updatedAt: 2500,
          },
        },
      }),
      { source: 'cloud_sync', now: Date.now() + 1000 }
    );
    assert.equal(mergedAfterRemoteOutroClear.merged.skipSegments.series_m3b.introEnd, 92);
    assert.equal(mergedAfterRemoteOutroClear.merged.skipSegments.series_m3b.outroStart, undefined);
    assert.equal(mergedAfterRemoteOutroClear.merged.skipSegments.series_m3b.outroUpdatedAt, 2500);

    // --- M3b 场景 2（对称）：主键 directExisting 已带旧清除时间戳 introUpdatedAt=1200，单集键携 introEnd(2000) ---
    usePlayerStore.getState().importPlayerConfigs(
      {
        skipSegments: {
          series_m3b_sym: {
            itemId: 'ep-2',
            outroStart: 1300,
            outroOffsetFromEnd: 85,
            introUpdatedAt: 1200,
            outroUpdatedAt: 1500,
            updatedAt: 1500,
          },
          item_ep_m3b_sym: {
            itemId: 'ep_m3b_sym',
            introEnd: 88,
            introUpdatedAt: 2000,
            updatedAt: 2000,
          },
        },
      },
      'replace'
    );

    const itemSym = { Id: 'ep_m3b_sym', Type: 'Episode', SeriesId: 'm3b_sym' };
    const directExistingSym = usePlayerStore.getState().skipSegments.series_m3b_sym;
    const existingSym = resolveSkipSegmentsForItem(
      usePlayerStore.getState().skipSegments,
      itemSym
    )?.segments;
    assert.ok(existingSym);

    const migratedIntroTs =
      existingSym.introUpdatedAt ??
      (existingSym.updatedAt && existingSym.updatedAt > 0 ? existingSym.updatedAt : undefined);
    const shouldMigrateIntro =
      directExistingSym?.introEnd === undefined && existingSym.introEnd !== undefined;
    assert.equal(shouldMigrateIntro, true);

    usePlayerStore.getState().setSkipSegment('series_m3b_sym', {
      itemId: itemSym.Id,
      outroStart: 1350,
      outroOffsetFromEnd: 80,
      ...(directExistingSym?.introEnd === undefined && existingSym.introEnd !== undefined
        ? { introEnd: existingSym.introEnd }
        : {}),
      ...(shouldMigrateIntro && migratedIntroTs !== undefined
        ? { introUpdatedAt: Math.max(directExistingSym?.introUpdatedAt ?? 0, migratedIntroTs) }
        : {}),
    });

    const afterMigrateIntro = usePlayerStore.getState().skipSegments.series_m3b_sym;
    assert.equal(afterMigrateIntro.introEnd, 88);
    assert.equal(afterMigrateIntro.introUpdatedAt, 2000);
    assert.equal(afterMigrateIntro.outroStart, 1350);

    // --- M2：updateTracks 重映射 selectedSecondarySubtitleId，并避免与主字幕冲突或残留失效 ID ---
    usePlayerStore.getState().resetPlayer();
    usePlayerStore.getState().updateTracks(
      [],
      [
        { id: 'emby-sub-1', type: 'subtitle', title: '简体中文', language: 'chi', isDefault: true, isExternal: false, mpvId: 1, originalIndex: 1 },
        { id: 'emby-sub-2', type: 'subtitle', title: 'English', language: 'eng', isDefault: false, isExternal: false, mpvId: 2, originalIndex: 2 },
      ]
    );
    usePlayerStore.getState().selectSubtitleTrack('emby-sub-1');
    usePlayerStore.getState().selectSecondarySubtitleTrack('emby-sub-2');

    // MPV 轨道刷新后 ID 变为 mpv-sub-*，应按 mpvId 精准重映射次字幕 ID
    usePlayerStore.getState().updateTracks(
      [],
      [
        { id: 'mpv-sub-1', type: 'subtitle', title: '简体中文', language: 'chi', isDefault: true, isExternal: false, mpvId: 1, originalIndex: 1 },
        { id: 'mpv-sub-2', type: 'subtitle', title: 'English', language: 'eng', isDefault: false, isExternal: false, mpvId: 2, originalIndex: 2 },
      ]
    );
    assert.equal(usePlayerStore.getState().selectedSubtitleId, 'mpv-sub-1');
    assert.equal(usePlayerStore.getState().selectedSecondarySubtitleId, 'mpv-sub-2');

    // 次字幕轨道消失或与主字幕重合时自动清空为 null
    usePlayerStore.getState().updateTracks(
      [],
      [
        { id: 'mpv-sub-1', type: 'subtitle', title: '简体中文', language: 'chi', isDefault: true, isExternal: false, mpvId: 1, originalIndex: 1 },
      ]
    );
    assert.equal(usePlayerStore.getState().selectedSecondarySubtitleId, null);

    usePlayerStore.getState().selectSecondarySubtitleTrack('mpv-sub-1');
    usePlayerStore.getState().updateTracks(
      [],
      [
        { id: 'mpv-sub-1', type: 'subtitle', title: '简体中文', language: 'chi', isDefault: true, isExternal: false, mpvId: 1, originalIndex: 1 },
      ]
    );
    assert.equal(usePlayerStore.getState().selectedSecondarySubtitleId, null);
  } finally {
    if (prevLocalStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
    }
  }
});

test('Schema v3：复合配置分节逐字段 LWW（含 colorAdjust.* 子路径与 v2→v3 __base 基线兼容）', () => {
  const deviceA = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    playerPreferences: {
      ...DEFAULT_PLAYER_PREFERENCES,
      subScale: 1.35,
      preferredAudioLang: 'jpn',
    },
    skipSettings: {
      ...DEFAULT_SKIP_SETTINGS,
      skipIntroEnabled: false,
    },
    sectionUpdatedAt: {
      playerPreferences: 2000,
      skipSettings: 2100,
    },
    fieldUpdatedAt: {
      playerPreferences: {
        __base: 1000,
        subScale: 2000,
        preferredAudioLang: 2000,
      },
      skipSettings: {
        __base: 1000,
        skipIntroEnabled: 2100,
      },
    },
  });

  const deviceB = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    playerPreferences: {
      ...DEFAULT_PLAYER_PREFERENCES,
      bufferDurationSeconds: 180,
      showRemainingTime: true,
      colorAdjust: {
        ...DEFAULT_PLAYER_PREFERENCES.colorAdjust,
        contrast: 14,
      },
    },
    skipSettings: {
      ...DEFAULT_SKIP_SETTINGS,
      skipOutroAction: 'ask',
    },
    sectionUpdatedAt: {
      playerPreferences: 2500,
      skipSettings: 2600,
    },
    fieldUpdatedAt: {
      playerPreferences: {
        __base: 1000,
        bufferDurationSeconds: 2500,
        showRemainingTime: 2500,
        'colorAdjust.contrast': 2500,
      },
      skipSettings: {
        __base: 1000,
        skipOutroAction: 2600,
      },
    },
  });

  const ab = mergeConfigDataWithReport(deviceA, deviceB, {
    source: 'cloud_sync',
    now: 3000,
  });
  const ba = mergeConfigDataWithReport(deviceB, deviceA, {
    source: 'cloud_sync',
    now: 3000,
  });

  // 交换律：A⊕B 与 B⊕A 完全收敛，且双端各自修改的不同字段全部保留
  assert.deepEqual(ab.merged.playerPreferences, ba.merged.playerPreferences);
  assert.deepEqual(ab.merged.skipSettings, ba.merged.skipSettings);
  assert.equal(ab.merged.playerPreferences?.subScale, 1.35);
  assert.equal(ab.merged.playerPreferences?.preferredAudioLang, 'jpn');
  assert.equal(ab.merged.playerPreferences?.bufferDurationSeconds, 180);
  assert.equal(ab.merged.playerPreferences?.showRemainingTime, true);
  assert.equal(ab.merged.playerPreferences?.colorAdjust?.contrast, 14);
  assert.equal(ab.merged.skipSettings.skipIntroEnabled, false);
  assert.equal(ab.merged.skipSettings.skipOutroAction, 'ask');
  assert.equal(ab.localChanged, true);
  assert.equal(ab.remoteChanged, true);

  // 混合版本兼容：旧 v2 快照（整节时间戳 1500，改了 subBold=true）与 v3 快照（__base=1000，仅改 bufferDurationSeconds=240@2000）
  const legacyV2 = makeConfig({
    schemaVersion: 2,
    playerPreferences: {
      ...DEFAULT_PLAYER_PREFERENCES,
      subBold: true,
    },
    sectionUpdatedAt: {
      playerPreferences: 1500,
    },
  });
  const upgradedV3 = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    playerPreferences: {
      ...DEFAULT_PLAYER_PREFERENCES,
      bufferDurationSeconds: 240,
    },
    sectionUpdatedAt: {
      playerPreferences: 2000,
    },
    fieldUpdatedAt: {
      playerPreferences: {
        __base: 1000,
        bufferDurationSeconds: 2000,
      },
    },
  });
  const mixed = mergeConfigDataWithReport(upgradedV3, legacyV2, {
    source: 'cloud_sync',
    now: 3000,
  });
  assert.equal(mixed.merged.playerPreferences?.subBold, true);
  assert.equal(mixed.merged.playerPreferences?.bufferDurationSeconds, 240);

  const idempotent = mergeConfigDataWithReport(mixed.merged, mixed.merged, {
    source: 'cloud_sync',
    now: 3500,
  });
  assert.equal(idempotent.localChanged, false);
  assert.equal(idempotent.remoteChanged, false);
});

test('Schema v3：弹幕设置逐字段合并 + blockedWords 因果 OR-Set（按 D 键切开关绝不覆盖或复活屏蔽词）', () => {
  const now = 10_000;
  // 设备 A：在 t=2000 新增 "刷屏"，在 t=2100 删除存量词 "打卡"
  const deviceA = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    danmakuSettings: {
      ...BASE_DANMAKU_SETTINGS,
      visible: true,
      opacity: 0.7,
      blockedWords: ['剧透', '刷屏'],
    },
    sectionUpdatedAt: { danmakuSettings: 2100 },
    fieldUpdatedAt: {
      danmakuSettings: {
        __base: 1000,
        opacity: 1900,
        blockedWords: 2100,
      },
    },
    blockedWordUpdatedAt: {
      剧透: { state: 'added', updatedAt: 1000 },
      打卡: { state: 'removed', updatedAt: 2100 },
      刷屏: { state: 'added', updatedAt: 2000 },
    },
  });

  // 设备 B：在 t=2200 新增 "前方高能"，随后在 t=3000 按 D 键关闭弹幕开关（此时 B 的屏蔽词列表仍含旧词 "打卡"@1000）
  const deviceB = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    danmakuSettings: {
      ...BASE_DANMAKU_SETTINGS,
      visible: false,
      fontSize: 30,
      blockedWords: ['剧透', '打卡', '前方高能'],
    },
    sectionUpdatedAt: { danmakuSettings: 3000 },
    fieldUpdatedAt: {
      danmakuSettings: {
        __base: 1000,
        fontSize: 2300,
        blockedWords: 2200,
        visible: 3000,
      },
    },
    blockedWordUpdatedAt: {
      剧透: { state: 'added', updatedAt: 1000 },
      打卡: { state: 'added', updatedAt: 1000 },
      前方高能: { state: 'added', updatedAt: 2200 },
    },
  });

  const report = mergeConfigDataWithReport(deviceA, deviceB, {
    source: 'cloud_sync',
    now,
  });

  assert.equal(report.merged.danmakuSettings.visible, false);
  assert.equal(report.merged.danmakuSettings.opacity, 0.7);
  assert.equal(report.merged.danmakuSettings.fontSize, 30);
  // 并发新增的 "刷屏" 与 "前方高能" 求并集保留（按更新的 listTs=2200 侧顺序收敛）；已被 A 在 t=2100 删除的 "打卡" 绝不被 B 的 t=3000 开关动作复活
  assert.deepEqual(report.merged.danmakuSettings.blockedWords, [
    '剧透',
    '前方高能',
    '刷屏',
  ]);
  assert.equal(report.merged.blockedWordUpdatedAt?.['打卡']?.state, 'removed');

  // 严格对称性：B 合并已上传的 report.merged 时同样无乒乓回写
  const remergeFromB = mergeConfigDataWithReport(deviceB, report.merged, {
    source: 'cloud_sync',
    now: now + 500,
  });
  assert.equal(remergeFromB.remoteChanged, false);
  assert.deepEqual(
    remergeFromB.merged.danmakuSettings.blockedWords,
    report.merged.danmakuSettings.blockedWords
  );
});

test('Schema v3：Emby 服务器配置逐字段合并、备用线路逐实体 LWW/墓碑与同时间戳静默续期 Token 保活', () => {
  const now = 20_000;
  // 设备 A：改了 userAgent@2000，新增备用线路 cdn3@2050，删除旧线路 cdn1@2100，且在 401 时静默换取了新 Token（credentialsUpdatedAt 保持 1000）
  const serverA = makeServer({
    name: '旧名称',
    userAgent: 'SenPlayer/5.8.2',
    directLibrary: false,
    accessToken: 'tok-fresh-refreshed',
    credentialsUpdatedAt: 1000,
    configUpdatedAt: 2000,
    configFieldUpdatedAt: {
      __base: 1000,
      userAgent: 2000,
    },
    linesUpdatedAt: 2100,
    backupLines: [
      { id: 'line-2', name: '线路二', url: 'https://cdn2.example.com', proxyMode: 'follow', updatedAt: 1000 },
      { id: 'line-3', name: '线路三', url: 'https://cdn3.example.com', proxyMode: 'proxy', updatedAt: 2050 },
    ],
    deletedBackupLines: [
      { id: 'line-1', key: 'https://cdn1.example.com', deletedAt: 2100 },
    ],
  });

  // 设备 B：改了 name@2500 与 directLibrary@2500，新增备用线路 cdn4@2600（仍残留旧 cdn1@1000 与旧 tok-old@1000）
  const serverB = makeServer({
    name: '主力家庭影院',
    userAgent: '',
    directLibrary: true,
    accessToken: 'tok-old-expired',
    credentialsUpdatedAt: 1000,
    configUpdatedAt: 2500,
    configFieldUpdatedAt: {
      __base: 1000,
      name: 2500,
      directLibrary: 2500,
    },
    linesUpdatedAt: 2600,
    backupLines: [
      { id: 'line-1', name: '线路一', url: 'https://cdn1.example.com', proxyMode: 'follow', updatedAt: 1000 },
      { id: 'line-2', name: '线路二', url: 'https://cdn2.example.com', proxyMode: 'follow', updatedAt: 1000 },
      { id: 'line-4', name: '线路四', url: 'https://cdn4.example.com', proxyMode: 'direct', updatedAt: 2600 },
    ],
  });

  const report = mergeConfigDataWithReport(
    makeConfig({ schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION, servers: [serverA] }),
    makeConfig({ schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION, servers: [serverB] }),
    {
      source: 'cloud_sync',
      remoteExportedAt: 5000,
      lastSyncTime: 1000,
      now,
    }
  );

  const mergedSrv = report.merged.servers[0];
  assert.equal(mergedSrv.name, '主力家庭影院');
  assert.equal(mergedSrv.directLibrary, true);
  assert.equal(mergedSrv.userAgent, 'SenPlayer/5.8.2');
  // 尽管远端 exportedAt(5000) > lastSyncTime(1000)，同 credentialsUpdatedAt 下本机刚静默续期的有效 Token 绝不被旧 Token 降级
  assert.equal(mergedSrv.accessToken, 'tok-fresh-refreshed');
  assert.deepEqual(
    (mergedSrv.backupLines || []).map((l) => l.url),
    [
      'https://cdn2.example.com',
      'https://cdn4.example.com',
      'https://cdn3.example.com',
    ]
  );

  // 严格对称性：B 侧拉取合并后的快照绝不因数组顺序差异产生乒乓回写
  const remergeFromServerB = mergeConfigDataWithReport(
    makeConfig({ schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION, servers: [serverB] }),
    report.merged,
    {
      source: 'cloud_sync',
      now: now + 50,
    }
  );
  assert.equal(remergeFromServerB.remoteChanged, false);

  const idempotent = mergeConfigDataWithReport(report.merged, report.merged, {
    source: 'cloud_sync',
    now: now + 100,
  });
  assert.equal(idempotent.localChanged, false);
  assert.equal(idempotent.remoteChanged, false);
});

test('Schema v3：skipSegments 跨服规范化清除墓碑穿透 (canon::*) 与同服旧键 series_<id> → series_<id>::S1 自动收敛', () => {
  const now = 30_000;
  // 1. 跨服规范化墓碑：服 1 存有 TMDB=95479 的 S1(t=1500) 与 S2(t=1500)；服 2 在 t=2500 清除了同一剧 S1 片头片尾
  const server1Local = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    skipSegments: {
      'series_srv1::S1': {
        itemId: 'ep-s1',
        introEnd: 88,
        introUpdatedAt: 1500,
        seasonNumber: 1,
        seriesName: '跨服测试剧',
        seriesProviderIds: { tmdb: '95479' },
        canonicalKey: 'series:ext:tmdb:95479::s1',
        updatedAt: 1500,
      },
      'series_srv1::S2': {
        itemId: 'ep-s2',
        introEnd: 95,
        introUpdatedAt: 1500,
        seasonNumber: 2,
        seriesName: '跨服测试剧',
        seriesProviderIds: { tmdb: '95479' },
        canonicalKey: 'series:ext:tmdb:95479::s2',
        updatedAt: 1500,
      },
      // 同服残留的旧无季号键 series_legacy (t=1000)，而新键 series_legacy::S1 (t=2200) 已升级
      series_legacy: {
        itemId: 'ep-leg-1',
        introEnd: 70,
        introUpdatedAt: 1000,
        updatedAt: 1000,
      },
    },
  });

  const server2Remote = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    skipSegments: {
      'series_legacy::S1': {
        itemId: 'ep-leg-1',
        introEnd: 92,
        introUpdatedAt: 2200,
        seasonNumber: 1,
        updatedAt: 2200,
      },
    },
    mapEntryUpdatedAt: {
      skipSegments: {
        'series_srv2::S1': 2500,
        'canon::series:ext:tmdb:95479::s1': 2500,
      },
    },
  });

  const merged = mergeConfigDataWithReport(server1Local, server2Remote, {
    source: 'cloud_sync',
    now,
  });

  // S1 被跨服规范墓碑清除，不留孤儿旧条目；S2 完全不受影响
  assert.equal(merged.merged.skipSegments['series_srv1::S1'], undefined);
  assert.equal(merged.merged.skipSegments['series_srv1::S2']?.introEnd, 95);
  // 旧无季号键 series_legacy 已收敛折入 series_legacy::S1，不再污染 S2 回退链
  assert.equal(merged.merged.skipSegments.series_legacy, undefined);
  assert.equal(merged.merged.skipSegments['series_legacy::S1']?.introEnd, 92);

  const idempotent = mergeConfigDataWithReport(merged.merged, merged.merged, {
    source: 'cloud_sync',
    now: now + 100,
  });
  assert.equal(idempotent.localChanged, false);
  assert.equal(idempotent.remoteChanged, false);
});

test('Schema v3：因果单调时钟防快钟墓碑误杀重添条目，且超容量上限字典与 Store 往返零乒乓收敛', async () => {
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

  try {
    const [
      { useAuthStore },
      { useDanmuStore },
      { usePlaybackSyncStore },
      { getLocalConfigSnapshot, applyConfigToStores },
      { PLAYER_DICTIONARY_CAPS },
    ] = await Promise.all([
      import('../src/stores/useAuthStore'),
      import('../src/stores/useDanmuStore'),
      import('../src/stores/usePlaybackSyncStore'),
      import('../src/services/configBackupService'),
      import('../src/utils/storageAdapter'),
    ]);

    const fastFutureTombTs = Date.now() + 60_000;
    const cap = PLAYER_DICTIONARY_CAPS.seriesOffsets;
    const overflowCount = cap + 15;
    const manySeriesOffsets: Record<string, number> = {};
    const manySeriesOffsetsTs: Record<string, number> = {};
    for (let i = 1; i <= overflowCount; i++) {
      manySeriesOffsets[`series_${i}`] = (i % 10) + 0.5;
      manySeriesOffsetsTs[`series_${i}`] = 1000 + i;
    }

    // 远端快钟设备 (+60s) 曾删除过一个 Emby 服、一个弹幕节点与一条观看记录，并携带超出上限的 seriesOffsets
    const remoteWithFastTombstones = makeConfig({
      schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
      seriesOffsets: manySeriesOffsets,
      playbackSyncSettings: {
        enabled: true,
        syncViaCloud: true,
        promptMode: 'prompt',
        syncEpisodes: true,
        syncMovies: true,
      },
      watchHistoryLedger: {},
      mapEntryUpdatedAt: {
        seriesOffsets: manySeriesOffsetsTs,
        watchHistory: {
          'movie:tmdb:8888': fastFutureTombTs,
        },
      },
      tombstones: {
        servers: [
          { id: 'srv-fast-old', key: 'https://fast.example.com___demo-user', deletedAt: fastFutureTombTs },
        ],
        danmuServers: [
          { id: 'danmu-fast-old', key: 'https://danmu-fast.example.com/tok', deletedAt: fastFutureTombTs },
        ],
      },
    });

    // 先将远端快照应用到本地 Store（模拟已拉取到快钟墓碑）
    const firstMerge = mergeConfigDataWithReport(
      makeConfig({ schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION }),
      remoteWithFastTombstones,
      { source: 'cloud_sync' }
    );
    assert.equal(Object.keys(firstMerge.merged.seriesOffsets || {}).length, cap);
    // 最旧的 15 条记录被确定性淘汰，最新的记录保留
    assert.equal(firstMerge.merged.seriesOffsets?.series_1, undefined);
    assert.ok(firstMerge.merged.seriesOffsets?.[`series_${overflowCount}`] !== undefined);
    applyConfigToStores(firstMerge.merged, 'replace');

    // 验证字典裁剪后 Store 快照再次与合并快照比较时零乒乓（不会因裁剪差反复触发上传）
    const snapAfterCap = getLocalConfigSnapshot({ includeSecrets: true });
    const capConverge = mergeConfigDataWithReport(snapAfterCap, firstMerge.merged, {
      source: 'cloud_sync',
    });
    assert.equal(capConverge.localChanged, false);
    assert.equal(capConverge.remoteChanged, false);

    // 用户在本机（时钟比远端慢 60s）重新添加刚才被删除的 Emby 服务器、弹幕节点与观看进度
    useAuthStore.getState().addOrUpdateServer({
      id: 'srv-fast-reborn',
      name: '重添影院',
      url: 'https://fast.example.com',
      userId: 'u-fast',
      username: 'demo-user',
      accessToken: 'tok-reborn',
    });
    useDanmuStore.getState().addServer({
      name: '重添弹幕源',
      baseUrl: 'https://danmu-fast.example.com/tok',
      preferredPlatform: '',
    });
    usePlaybackSyncStore.getState().upsertRecord({
      key: 'movie:tmdb:8888',
      mediaKind: 'Movie',
      title: '重播测试电影',
      providerIds: { tmdb: '8888' },
      positionSeconds: 600,
      durationSeconds: 3600,
      played: false,
      sourceServerName: 'Home Emby',
      sourceServerKey: 'https://emby.example.com___demo-user',
      sourceItemId: 'ep-fast',
      updatedAt: Date.now(),
    });

    const localReaddedSnap = getLocalConfigSnapshot({ includeSecrets: true });
    const syncAgainstFastRemote = mergeConfigDataWithReport(
      localReaddedSnap,
      remoteWithFastTombstones,
      { source: 'cloud_sync' }
    );

    assert.equal(
      syncAgainstFastRemote.merged.servers.some(
        (s) => getEmbyServerSemanticKey(s) === 'https://fast.example.com___demo-user'
      ),
      true
    );
    assert.equal(
      syncAgainstFastRemote.merged.danmuServers.some(
        (d) => getDanmuServerSemanticKey(d) === 'https://danmu-fast.example.com/tok'
      ),
      true
    );
    assert.ok(syncAgainstFastRemote.merged.watchHistoryLedger?.['movie:tmdb:8888']);
  } finally {
    if (prevLocalStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
    }
  }
});

test('Code Review 回归：双端独立 401 静默续期 Token 零乒乓、脱敏全局代理保留密码、未追踪基线词/线路删后不复活、同名翻拍剧年份墓碑隔离', () => {
  const now = 50_000;

  // 1. Blocker 1：双端在相同 credentialsUpdatedAt=1000 下各自静默刷新出不同 accessToken，互相同步绝不乒乓上传
  const devATokenOnly = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    servers: [makeServer({ accessToken: 'tok-device-a', credentialsUpdatedAt: 1000 })],
  });
  const devBTokenOnly = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    servers: [makeServer({ accessToken: 'tok-device-b', credentialsUpdatedAt: 1000 })],
  });
  const aWithB = mergeConfigDataWithReport(devATokenOnly, devBTokenOnly, {
    source: 'cloud_sync',
    now,
  });
  assert.equal(aWithB.merged.servers[0].accessToken, 'tok-device-a');
  assert.equal(aWithB.localChanged, false);
  assert.equal(aWithB.remoteChanged, false);

  const bWithA = mergeConfigDataWithReport(devBTokenOnly, devATokenOnly, {
    source: 'cloud_sync',
    now,
  });
  assert.equal(bWithA.merged.servers[0].accessToken, 'tok-device-b');
  assert.equal(bWithA.localChanged, false);
  assert.equal(bWithA.remoteChanged, false);

  // 若远端 accessToken 为空串，仍应触发 remoteChanged=true 修复远端
  const emptyRemoteToken = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    servers: [makeServer({ accessToken: '', credentialsUpdatedAt: 1000 })],
  });
  const healRemote = mergeConfigDataWithReport(devATokenOnly, emptyRemoteToken, {
    source: 'cloud_sync',
    now,
  });
  assert.equal(healRemote.remoteChanged, true);

  // 2. Major 3：本地含完整全局代理密码（且在 t=2000 改过 username），合并较新/导入的脱敏配置时绝不清空密码也不虚高密码时间戳
  const unredactedLocalProxy = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    globalProxyConfig: {
      type: 'http',
      server: 'proxy.example.com',
      port: 8080,
      username: 'proxy-user-new',
      password: 'real-proxy-secret',
      serverUrl: 'http://proxy-user:real-proxy-secret@proxy.example.com:8080',
    },
    sectionUpdatedAt: { globalProxyConfig: 2000 },
    fieldUpdatedAt: {
      globalProxyConfig: {
        __base: 1000,
        username: 2000,
      },
    },
  });
  const redactedImportProxy = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    secretsRedacted: true,
    globalProxyConfig: {
      type: 'socks5',
      server: 'proxy.example.com',
      port: 8080,
      username: 'proxy-user-old',
      password: '',
      serverUrl: 'http://proxy.example.com:8080',
    },
    sectionUpdatedAt: { globalProxyConfig: 1500 },
    fieldUpdatedAt: {
      globalProxyConfig: {
        __base: 1500,
        type: 1500,
        password: 1500,
        serverUrl: 1500,
      },
    },
  });
  const proxyMerge = mergeConfigDataWithReport(unredactedLocalProxy, redactedImportProxy, {
    source: 'file_import',
    now,
  });
  assert.equal(proxyMerge.merged.globalProxyConfig.type, 'socks5');
  assert.equal(proxyMerge.merged.globalProxyConfig.username, 'proxy-user-new');
  assert.equal(proxyMerge.merged.globalProxyConfig.password, 'real-proxy-secret');
  assert.equal(
    proxyMerge.merged.globalProxyConfig.serverUrl,
    'http://proxy-user:real-proxy-secret@proxy.example.com:8080'
  );
  // 密码字段时间戳必须精确钉在未脱敏侧的真实基线 1000，绝不继承脱敏侧的 __base=1500 造成虚高
  assert.equal(proxyMerge.merged.fieldUpdatedAt?.globalProxyConfig?.password, 1000);

  // 3. Major 4A & 4B：未显式写入元数据的存量基线屏蔽词与存量备用线路，在对端已删除、本端离线新增无关项时绝不虚高复活
  const devAOfflineAddOther = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    danmakuSettings: {
      ...BASE_DANMAKU_SETTINGS,
      blockedWords: ['剧透', '新词A'],
    },
    sectionUpdatedAt: { danmakuSettings: 2500 },
    fieldUpdatedAt: {
      danmakuSettings: {
        __base: 1000,
        blockedWords: 2500,
      },
    },
    blockedWordUpdatedAt: {
      新词A: { state: 'added', updatedAt: 2500 },
    },
    servers: [
      makeServer({
        linesUpdatedAt: 5000,
        backupLines: [
          { id: 'legacy-1', name: '旧线1', url: 'https://legacy1.example.com', proxyMode: 'follow' },
          { id: 'new-2', name: '新线2', url: 'https://new2.example.com', proxyMode: 'direct', updatedAt: 5000 },
        ],
      }),
    ],
  });
  const devBDeletedBaseline = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    danmakuSettings: {
      ...BASE_DANMAKU_SETTINGS,
      blockedWords: [],
    },
    sectionUpdatedAt: { danmakuSettings: 2000 },
    fieldUpdatedAt: {
      danmakuSettings: {
        __base: 1000,
        blockedWords: 2000,
      },
    },
    blockedWordUpdatedAt: {
      剧透: { state: 'removed', updatedAt: 2000 },
    },
    servers: [
      makeServer({
        linesUpdatedAt: 3000,
        backupLines: [],
        deletedBackupLines: [
          { id: 'legacy-1', key: 'https://legacy1.example.com', deletedAt: 3000 },
        ],
      }),
    ],
  });
  const noResurrectMerge = mergeConfigDataWithReport(devAOfflineAddOther, devBDeletedBaseline, {
    source: 'cloud_sync',
    now,
  });
  assert.deepEqual(noResurrectMerge.merged.danmakuSettings.blockedWords, ['新词A']);
  assert.deepEqual(
    (noResurrectMerge.merged.servers[0].backupLines || []).map((l) => l.url),
    ['https://new2.example.com']
  );

  // 4. Minor 5A：清空已刮削剧或旧版年份剧的片头片尾，绝不跨年份误杀未刮削同名翻拍剧
  const unscraped2019Remake = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    skipSegments: {
      'series_remake2019::S1': {
        itemId: 'ep-2019',
        introEnd: 89,
        introUpdatedAt: 1500,
        seasonNumber: 1,
        seriesName: '白色巨塔',
        seriesYear: 2019,
        canonicalKey: 'series:title:白色巨塔::s1',
        updatedAt: 1500,
      },
    },
  });
  const cleared2003Original = makeConfig({
    schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
    skipSegments: {},
    mapEntryUpdatedAt: {
      skipSegments: {
        'canon::series:title:白色巨塔:2003::s1': 2500,
        'canon::series:tmdb:12345::s1': 2500,
      },
    },
  });
  const remakeSafeMerge = mergeConfigDataWithReport(unscraped2019Remake, cleared2003Original, {
    source: 'cloud_sync',
    now,
  });
  assert.equal(remakeSafeMerge.merged.skipSegments['series_remake2019::S1']?.introEnd, 89);
});
