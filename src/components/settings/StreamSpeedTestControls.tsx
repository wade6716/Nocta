import React, { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Gauge, Square } from 'lucide-react';
import { SavedServer, getActiveServerLine, useAuthStore } from '../../stores/useAuthStore';
import { makeSpeedTestKey, useSpeedTestStore } from '../../stores/useSpeedTestStore';
import {
  SPEED_TEST_DURATION_PRESETS_SEC,
  SPEED_TEST_TRAFFIC_PRESETS_MB,
  formatDownloadedBytes,
  formatSpeedBytesPerSec,
  formatSpeedMbps,
  getSpeedTier,
} from '../../utils/serverLines';
import { InfoHint } from '../common/InfoHint';

function formatTrafficPresetLabel(mb: number): string {
  if (mb <= 0) return '不限';
  if (mb >= 1024) return `${mb / 1024} GB`;
  return `${mb} MB`;
}

/**
 * 流媒体下载测速参数设置卡片（时长默认 60 秒、可选流量上限），独立订阅 Store 避免触发父页面重渲染。
 */
export const StreamSpeedTestSettingsBar: React.FC = React.memo(() => {
  const { config, updateConfig } = useAuthStore(
    useShallow((s) => ({
      config: s.streamSpeedTestConfig,
      updateConfig: s.updateStreamSpeedTestConfig,
    }))
  );
  const [customDurationText, setCustomDurationText] = useState(String(config.durationSec));

  useEffect(() => {
    setCustomDurationText(String(config.durationSec));
  }, [config.durationSec]);

  const commitCustomDuration = () => {
    const parsed = Number(customDurationText);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setCustomDurationText(String(config.durationSec));
      return;
    }
    const clamped = Math.max(5, Math.min(180, Math.round(parsed)));
    updateConfig({ durationSec: clamped });
    setCustomDurationText(String(clamped));
  };

  return (
    <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/10 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-200">
          <Gauge className="w-3.5 h-3.5 text-sky-400" />
          <span>流媒体下载测速设置</span>
          <InfoHint
            align="left"
            content="拉取服务器真实视频原画直链（不计入观看历史，完全遵循对应线路的直连/代理与 302 策略），通过 1 秒滑动窗口测量实际最大下载网速。文件较小时会自动循环续测直至跑满设定时长。"
          />
        </div>
        <span className="text-[11px] text-gray-400 font-mono tabular-nums">
          当前：{config.durationSec} 秒 · 流量上限{' '}
          {formatTrafficPresetLabel(config.maxTrafficMB)}
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {/* 测速时长 */}
        <div className="space-y-1.5">
          <label className="text-[11px] text-gray-400 block">单次测速时长（秒）</label>
          <div className="flex flex-wrap items-center gap-1.5">
            {SPEED_TEST_DURATION_PRESETS_SEC.map((sec) => {
              const active = config.durationSec === sec;
              return (
                <button
                  key={sec}
                  type="button"
                  onClick={() => updateConfig({ durationSec: sec })}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-medium font-mono tabular-nums border transition cursor-pointer ${
                    active
                      ? 'bg-primary/20 border-primary/40 text-primary'
                      : 'bg-white/5 border-white/10 text-gray-300 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  {sec}s
                </button>
              );
            })}
            <div className="inline-flex items-center gap-1 ml-1">
              <input
                type="number"
                min={5}
                max={180}
                value={customDurationText}
                onChange={(e) => setCustomDurationText(e.target.value)}
                onBlur={commitCustomDuration}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitCustomDuration();
                  }
                }}
                aria-label="自定义测速秒数"
                className="w-16 px-2 py-1 rounded-lg bg-white/5 border border-white/10 text-[11px] font-mono tabular-nums text-white focus:outline-none focus:border-primary"
              />
              <span className="text-[11px] text-gray-400">秒</span>
            </div>
          </div>
        </div>

        {/* 流量上限 */}
        <div className="space-y-1.5">
          <label className="text-[11px] text-gray-400 block">单次流量保护上限（代理线路可选）</label>
          <div className="flex flex-wrap items-center gap-1.5">
            {SPEED_TEST_TRAFFIC_PRESETS_MB.map((mb) => {
              const active = config.maxTrafficMB === mb;
              return (
                <button
                  key={mb}
                  type="button"
                  onClick={() => updateConfig({ maxTrafficMB: mb })}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition cursor-pointer ${
                    active
                      ? 'bg-sky-500/20 border-sky-500/40 text-sky-600 dark:text-sky-300'
                      : 'bg-white/5 border-white/10 text-gray-300 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  {formatTrafficPresetLabel(mb)}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
});

/**
 * 服务器列表顶部「全部测网速 / 停止」按钮（串行逐台测当前激活线路）
 */
export const BatchServersSpeedTestButton: React.FC<{ servers: SavedServer[] }> = React.memo(
  ({ servers }) => {
    const durationSec = useAuthStore((s) => s.streamSpeedTestConfig.durationSec);
    const { active, isBatchRunning, batchScope, batchIndex, batchTotal, runBatchServersTest, stopActiveTest } =
      useSpeedTestStore(
        useShallow((s) => ({
          active: s.active,
          isBatchRunning: s.isBatchRunning,
          batchScope: s.batchScope,
          batchIndex: s.batchIndex,
          batchTotal: s.batchTotal,
          runBatchServersTest: s.runBatchServersTest,
          stopActiveTest: s.stopActiveTest,
        }))
      );

    const hasTestable = servers.some(
      (srv) => srv.accessToken && srv.userId && srv.userId !== 'pending-auth'
    );
    if (!hasTestable) return null;

    const isRunningBatchServers = isBatchRunning && batchScope === 'servers';
    const isRunningAny = Boolean(active);

    return (
      <button
        type="button"
        onClick={() => {
          if (isRunningAny) {
            void stopActiveTest();
          } else {
            void runBatchServersTest(servers);
          }
        }}
        className={`flex items-center space-x-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium transition cursor-pointer ${
          isRunningAny
            ? 'bg-red-500/15 hover:bg-red-500/25 border-red-500/30 text-red-600 dark:text-red-300'
            : 'bg-white/5 hover:bg-white/10 border-white/10 text-gray-200 hover:text-white'
        }`}
        title={
          isRunningAny
            ? '停止当前流媒体下载测速（已测得的有效峰值将保留）'
            : `串行测试全部已登录服务器的流媒体最大下载网速（单台 ${durationSec} 秒）`
        }
      >
        {isRunningAny ? (
          <>
            <Square className="w-3 h-3 fill-current" />
            <span>
              停止测网速
              {isRunningBatchServers && batchTotal > 1 ? ` (${batchIndex}/${batchTotal})` : ''}
            </span>
          </>
        ) : (
          <>
            <Gauge className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
            <span>全部测网速</span>
          </>
        )}
      </button>
    );
  }
);

/**
 * 服务器列表顶部实时测速横幅（仅在测速进行中显示）
 */
export const ActiveServersSpeedBanner: React.FC = React.memo(() => {
  const { active, progress, stopActiveTest } = useSpeedTestStore(
    useShallow((s) => ({
      active: s.active,
      progress: s.progress,
      stopActiveTest: s.stopActiveTest,
    }))
  );
  const servers = useAuthStore((s) => s.servers);

  if (!active || !progress) return null;
  const targetServer = servers.find((s) => s.id === active.serverId);
  const elapsedSec = Math.floor(progress.elapsedMs / 1000);
  const limitSec = Math.max(1, Math.round(progress.durationLimitMs / 1000));

  return (
    <div className="p-3 rounded-xl bg-sky-500/10 border border-sky-500/25 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <Gauge className="w-4 h-4 text-sky-500 dark:text-sky-400 animate-pulse shrink-0" />
          <span className="font-medium text-sky-700 dark:text-sky-200 truncate">
            正在测试「{targetServer?.name || active.label}」
            {active.label && targetServer && active.label !== targetServer.name
              ? ` · ${active.label}`
              : ''}
          </span>
          {progress.sampleTitle && (
            <span className="text-[11px] text-gray-500 dark:text-gray-400 truncate max-w-[220px]">
              样本：《{progress.sampleTitle}》
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void stopActiveTest()}
          className="px-2 py-0.5 rounded-lg bg-red-500/20 hover:bg-red-500/30 border border-red-500/30 text-red-600 dark:text-red-300 text-[11px] font-medium transition cursor-pointer flex items-center gap-1"
        >
          <Square className="w-2.5 h-2.5 fill-current" />
          <span>停止</span>
        </button>
      </div>

      <div className="h-1.5 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
        <div
          className="h-full bg-sky-500 dark:bg-sky-400 transition-all duration-200"
          style={{ width: `${Math.max(3, Math.round(progress.progress * 100))}%` }}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-gray-300">
        <span>
          {progress.phase === 'resolving'
            ? '正在选取原画视频测试流...'
            : progress.phase === 'connecting'
            ? '正在连接流媒体节点（等待首字节）...'
            : `实时 ${formatSpeedBytesPerSec(
                progress.currentBytesPerSec
              )} · 最大 ${formatSpeedBytesPerSec(
                progress.maxBytesPerSec
              )} (${formatSpeedMbps(progress.maxBytesPerSec)}) · 均值 ${formatSpeedBytesPerSec(
                progress.avgBytesPerSec
              )}`}
        </span>
        <span className="text-gray-400">
          {elapsedSec}s / {limitSec}s
          {progress.downloadedBytes > 0
            ? ` · 已拉取 ${formatDownloadedBytes(progress.downloadedBytes)}`
            : ''}
        </span>
      </div>
    </div>
  );
});

/**
 * 单台服务器行的流媒体峰值网速徽章（测速中实时展示当前峰值，平时展示持久化峰值）
 */
export const ServerRowSpeedBadge: React.FC<{ server: SavedServer }> = React.memo(({ server }) => {
  const activeLine = getActiveServerLine(server);
  const rowKey = activeLine ? makeSpeedTestKey(server.id, activeLine.id) : '';
  const { isTesting, progress } = useSpeedTestStore(
    useShallow((s) => ({
      isTesting: Boolean(rowKey && s.active?.key === rowKey),
      progress: rowKey && s.active?.key === rowKey ? s.progress : null,
    }))
  );

  if (isTesting && progress) {
    const sec = Math.floor(progress.elapsedMs / 1000);
    const limitSec = Math.max(1, Math.round(progress.durationLimitMs / 1000));
    return (
      <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 border border-sky-500/30 text-sky-300 font-mono tabular-nums flex-shrink-0">
        {progress.phase === 'downloading'
          ? `测网速 ${formatSpeedBytesPerSec(progress.currentBytesPerSec)} · ${sec}/${limitSec}s`
          : '连接测试流...'}
      </span>
    );
  }

  const maxBps = activeLine?.lastMaxSpeedBps ?? server.lastMaxSpeedBps;
  const avgBps = activeLine?.lastAvgSpeedBps ?? server.lastAvgSpeedBps;
  const sampleTitle = activeLine?.lastSpeedSampleTitle ?? server.lastSpeedSampleTitle;
  const errText = activeLine?.lastSpeedTestError ?? server.lastSpeedTestError;

  if (maxBps && maxBps > 0) {
    const tier = getSpeedTier(maxBps);
    const cls =
      tier === 'excellent'
        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
        : tier === 'good'
        ? 'bg-sky-500/15 border-sky-500/30 text-sky-300'
        : tier === 'fair'
        ? 'bg-amber-500/15 border-amber-500/30 text-amber-300'
        : 'bg-red-500/15 border-red-500/30 text-red-300';
    const tipParts = [
      `实际最大下载网速：${formatSpeedBytesPerSec(maxBps)}（${formatSpeedMbps(maxBps)}）`,
    ];
    if (avgBps) tipParts.push(`均值：${formatSpeedBytesPerSec(avgBps)}`);
    if (sampleTitle) tipParts.push(`样本：《${sampleTitle}》`);

    return (
      <span
        className={`text-[10px] px-2 py-0.5 rounded-full border font-mono tabular-nums flex-shrink-0 ${cls}`}
        title={tipParts.join(' · ')}
      >
        峰值 {formatSpeedBytesPerSec(maxBps)}
      </span>
    );
  }

  if (errText) {
    return (
      <span
        className="text-[10px] px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/30 text-red-300 flex-shrink-0"
        title={errText}
      >
        网速测速失败
      </span>
    );
  }

  return null;
});

/**
 * 单台服务器行的流媒体最大网速测试按钮（独立订阅 Store）
 */
export const ServerRowSpeedButton: React.FC<{ server: SavedServer }> = React.memo(({ server }) => {
  const durationSec = useAuthStore((s) => s.streamSpeedTestConfig.durationSec);
  const activeLine = getActiveServerLine(server);
  const rowKey = activeLine ? makeSpeedTestKey(server.id, activeLine.id) : '';
  const { isTesting, runSingleLineTest, stopActiveTest } = useSpeedTestStore(
    useShallow((s) => ({
      isTesting: Boolean(rowKey && s.active?.key === rowKey),
      runSingleLineTest: s.runSingleLineTest,
      stopActiveTest: s.stopActiveTest,
    }))
  );

  const disabled =
    !activeLine || !server.accessToken || !server.userId || server.userId === 'pending-auth';

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => {
        if (!activeLine) return;
        if (isTesting) {
          void stopActiveTest();
        } else {
          void runSingleLineTest(server, activeLine);
        }
      }}
      className={`p-1.5 rounded-lg transition cursor-pointer disabled:opacity-40 ${
        isTesting
          ? 'bg-red-500/20 text-red-300 hover:bg-red-500/30'
          : 'bg-white/5 hover:bg-white/10 text-gray-400 hover:text-sky-300'
      }`}
      title={
        disabled
          ? '该服务器尚未登录鉴权，无法测试流媒体下载速度'
          : isTesting
          ? '停止流媒体测速（保留当前峰值）'
          : `测试真实流媒体最大下载网速（${durationSec}秒）`
      }
    >
      {isTesting ? (
        <Square className="w-3.5 h-3.5 fill-current" />
      ) : (
        <Gauge className="w-3.5 h-3.5" />
      )}
    </button>
  );
});
