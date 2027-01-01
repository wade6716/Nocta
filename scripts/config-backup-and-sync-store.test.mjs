import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyConfigToStores,
  exportLocalConfig,
  getLocalConfigSnapshot,
  parseBackupPayload,
} from '../src/services/configBackupService.ts';
import {
  getLocalConfigMutationSeq,
  registerLocalConfigMutationListener,
} from '../src/services/configSyncMeta.ts';
import { useAuthStore } from '../src/stores/useAuthStore.ts';
import { useDanmuStore } from '../src/stores/useDanmuStore.ts';
import { useEmbyHostsStore } from '../src/stores/useEmbyHostsStore.ts';
import { usePlayerStore } from '../src/stores/usePlayerStore.ts';
import { withIsolatedStorage } from './helpers/mockHarness.ts';

test('exportLocalConfig + parseBackupPayload round-trips AES-GCM encrypted backups and scrubs secrets when includeSecrets=false', async () => {
  await withIsolatedStorage({}, async () => {
    const auth = useAuthStore.getState();
    auth.importServers(
      [
        {
          id: 'srv-enc-1',
          name: '主力影院服',
          url: 'https://emby.example.com:8443',
          primaryUrl: 'https://emby.example.com:8443',
          primaryLineName: '主线路',
          primaryProxyMode: 'follow',
          activeLineId: 'primary',
          backupLines: [
            {
              id: 'line-hk',
              name: '备用加速线',
              url: 'https://hk-emby.example.com',
              proxyMode: 'proxy',
            },
          ],
          userId: 'user-01',
          username: 'demo_member',
          password: 'super-secret-password',
          accessToken: 'emby-secret-token-xyz',
          proxyConfig: {
            type: 'http',
            serverUrl: 'http://proxyuser:proxypass@127.0.0.1:7890',
            password: 'inline-proxy-password',
          },
          lastActive: 1700000000000,
        },
      ],
      'replace',
      'srv-enc-1'
    );
    useDanmuStore.getState().importServers(
      [
        {
          id: 'dm-1',
          name: '自建弹幕节点',
          baseUrl: 'https://danmu.example.com/my_private_path_token_999',
        },
      ],
      'dm-1',
      'replace'
    );

    // 1. 脱敏快照校验：密码、Token、代理内嵌账号密码与弹幕路径 Token 必须全部擦除
    const scrubbed = getLocalConfigSnapshot({ includeSecrets: false });
    assert.equal(scrubbed.secretsRedacted, true);
    assert.equal(scrubbed.servers[0].password, '');
    assert.equal(scrubbed.servers[0].accessToken, '');
    assert.equal(scrubbed.servers[0].proxyConfig?.password, '');
    assert.equal(
      scrubbed.servers[0].proxyConfig?.serverUrl?.includes('proxypass'),
      false,
      'Proxy URL credentials must be scrubbed'
    );
    assert.equal(
      scrubbed.danmuServers[0].baseUrl.includes('my_private_path_token_999'),
      false,
      'Danmu path token must be scrubbed'
    );

    // 2. AES-GCM 加密导出与错误密码拒绝
    const encryptedPayload = await exportLocalConfig({
      includeSecrets: true,
      passphrase: 'Strong-Vault-Key-2027',
    });
    assert.equal(encryptedPayload.encrypted, true);
    assert.equal(encryptedPayload.data, undefined);
    assert.ok(encryptedPayload.ciphertext && encryptedPayload.iv && encryptedPayload.salt);

    await assert.rejects(
      () => parseBackupPayload(JSON.stringify(encryptedPayload), 'Wrong-Key'),
      'Decrypting with wrong passphrase must throw'
    );

    // 3. 清空本地 Store 后使用正确密码解密并恢复完整配置（含密码与备用线路）
    auth.importServers([], 'replace', null);
    assert.equal(useAuthStore.getState().servers.length, 0);

    const { data: decryptedData } = await parseBackupPayload(
      JSON.stringify(encryptedPayload),
      'Strong-Vault-Key-2027'
    );
    const stats = applyConfigToStores(decryptedData, 'replace');
    assert.equal(stats.serverCount, 1);

    const restoredSrv = useAuthStore.getState().servers[0];
    assert.equal(restoredSrv.password, 'super-secret-password');
    assert.equal(restoredSrv.accessToken, 'emby-secret-token-xyz');
    assert.equal(restoredSrv.backupLines?.length, 1);
    assert.equal(restoredSrv.backupLines?.[0].url, 'https://hk-emby.example.com');
  });
});

test('applyConfigToStores runs inside sync suppression and passive speedtest/host updates never trigger autoSyncOnChange mutations', async () => {
  await withIsolatedStorage({}, async () => {
    const mutationReasons = [];
    const unlisten = registerLocalConfigMutationListener((reason) => {
      mutationReasons.push(reason);
    });

    try {
      const initialSnapshot = getLocalConfigSnapshot({ includeSecrets: true });
      const seqBeforeApply = getLocalConfigMutationSeq();

      // 1. 同步落盘 applyConfigToStores 期间严禁触发 notifyLocalConfigMutated（防止多端无限同步乒乓）
      applyConfigToStores(initialSnapshot, 'replace');
      assert.equal(getLocalConfigMutationSeq(), seqBeforeApply);
      assert.deepEqual(mutationReasons, []);

      // 2. 先准备一台服务器（属于用户主动变更，触发 1 次通知）
      useAuthStore.getState().addOrUpdateServer({
        id: 'srv-passive-check',
        name: '测试服',
        url: 'https://passive.example.com',
        userId: 'u1',
        username: 'tester',
        accessToken: 'tok',
      });
      mutationReasons.length = 0;
      const seqAfterSetup = getLocalConfigMutationSeq();

      // 3. 被动测速遥测写回与被动域名收集事件绝不能触发 autoSyncOnChange
      useAuthStore
        .getState()
        .updateServerLineSpeedResult('srv-passive-check', 'primary', {
          ok: true,
          maxSpeedBps: 50 * 1024 * 1024,
          avgSpeedBps: 42 * 1024 * 1024,
          sampleTitle: 'Sample 4K',
        });
      useEmbyHostsStore
        .getState()
        .recordUrl('srv-passive-check', 'https://cdn-edge.example.com/video.mkv', 'playback');
      useEmbyHostsStore.getState().clearServerHosts('srv-passive-check');

      assert.equal(
        getLocalConfigMutationSeq(),
        seqAfterSetup,
        'Passive speedtest results and host collection must never bump config mutation seq'
      );
      assert.deepEqual(mutationReasons, []);

      // 4. 用户主动修改播放器偏好时正常触发变更通知
      usePlayerStore.getState().updatePlayerPreferences({ seekStepSeconds: 15 });
      assert.equal(mutationReasons.includes('player_preferences'), true);
    } finally {
      unlisten();
    }
  });
});
