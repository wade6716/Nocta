import assert from 'node:assert/strict';
import test from 'node:test';
import {
  registerExternalSpeedTestCanceller,
  useSpeedTestStore,
} from '../src/stores/useSpeedTestStore.ts';
import { useAuthStore } from '../src/stores/useAuthStore.ts';
import { jsonResponse, withIsolatedStorage, withMockHttp } from './helpers/mockHarness.ts';

test('useSpeedTestStore enforces global single-task mutual exclusion and never reports Emby playback history', async () => {
  await withIsolatedStorage({}, async () => {
    useAuthStore.getState().updateStreamSpeedTestConfig({
      durationSec: 5,
      maxTrafficMB: 1,
    });

    const mockServer = {
      id: 'srv-speed-1',
      name: '测速服务器',
      url: 'http://speed-emby.example.com',
      primaryUrl: 'http://speed-emby.example.com',
      primaryLineName: '主线路',
      primaryProxyMode: 'direct',
      activeLineId: 'primary',
      backupLines: [
        {
          id: 'line-2',
          name: '备用二线',
          url: 'http://speed-emby-2.example.com',
          proxyMode: 'direct',
        },
      ],
      userId: 'u-speed',
      username: 'speed_user',
      accessToken: 'tok-speed',
      lastActive: Date.now(),
    };

    let externalCancelCount = 0;
    registerExternalSpeedTestCanceller(() => {
      externalCancelCount += 1;
    });

    try {
      await withMockHttp(
        async (url, init) => {
          const parsed = new URL(url);
          if (parsed.pathname.includes('/Items') && !parsed.pathname.includes('/PlaybackInfo')) {
            return jsonResponse({
              Items: [
                // 混入 Audio 音频条目，验证测速采样器仅选视频条目
                {
                  Id: 'audio-ignore',
                  Name: 'Lossless Song',
                  Type: 'Audio',
                  MediaSources: [{ Id: 'ms-aud', Size: 99_000_000 }],
                },
                {
                  Id: 'movie-sample-1',
                  Name: '4K Test Remux',
                  Type: 'Movie',
                  MediaSources: [
                    {
                      Id: 'ms-vid-1',
                      Container: 'mkv',
                      Size: 8_000_000_000,
                      Bitrate: 40_000_000,
                    },
                  ],
                },
              ],
            });
          }

          if (parsed.pathname.endsWith('/PlaybackInfo')) {
            return jsonResponse({
              PlaySessionId: 'ps-speed',
              MediaSources: [
                {
                  Id: 'ms-vid-1',
                  Container: 'mkv',
                  SupportsDirectPlay: true,
                  SupportsDirectStream: true,
                  DirectStreamUrl: '/Videos/movie-sample-1/stream.mkv?static=true',
                },
              ],
            });
          }

          if (parsed.pathname.includes('/Videos/movie-sample-1/stream.mkv')) {
            // 第一条线路模拟长连接流，直到被第二条线路抢占取消
            if (parsed.host === 'speed-emby.example.com') {
              await new Promise((_, reject) => {
                init?.signal?.addEventListener(
                  'abort',
                  () => {
                    const err = new Error('Aborted');
                    err.name = 'AbortError';
                    reject(err);
                  },
                  { once: true }
                );
              });
            }

            // 第二条线路返回 1 MiB 数据块触发 maxTrafficMB=1 正常完成
            const chunk = new Uint8Array(1024 * 1024);
            return new Response(chunk, {
              status: 200,
              headers: { 'content-type': 'video/x-matroska' },
            });
          }

          return jsonResponse({}, 404);
        },
        async (calls) => {
          const line1 = {
            id: 'primary',
            name: '主线路',
            url: 'http://speed-emby.example.com',
            proxyMode: 'direct',
            isPrimary: true,
          };
          const line2 = {
            id: 'line-2',
            name: '备用二线',
            url: 'http://speed-emby-2.example.com',
            proxyMode: 'direct',
            isPrimary: false,
          };

          // 先启动线路 1 测速（同时应当自动取消外部弹窗已注册的局部测速器）
          const task1 = useSpeedTestStore
            .getState()
            .runSingleLineTest(mockServer, line1);

          await new Promise((r) => setTimeout(r, 40));
          assert.equal(externalCancelCount >= 1, true, 'Starting store speedtest must cancel external modal speedtest');

          // 线路 1 尚未结束时立即启动线路 2 测速 -> 线路 1 必须被立即互斥取消！
          const outcome2 = await useSpeedTestStore
            .getState()
            .runSingleLineTest(mockServer, line2);
          const outcome1 = await task1;

          assert.equal(outcome1.cancelled, true, 'Preempted speedtest task 1 must be cancelled');
          assert.equal(outcome2.ok, true, 'Speedtest task 2 should complete cleanly');
          assert.equal(outcome2.downloadedBytes, 1024 * 1024);
          assert.equal(outcome2.sampleTitle, '4K Test Remux');

          // 硬性红线校验：测速全过程绝不向 Emby 上报任何观看记录
          const historyReportCalls = calls.filter((c) => /\/Sessions\/Playing/i.test(c.url));
          assert.deepEqual(
            historyReportCalls,
            [],
            'Stream speed test must never report Emby playback session history'
          );
        }
      );
    } finally {
      registerExternalSpeedTestCanceller(null);
    }
  });
});
