import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useShallow } from 'zustand/react/shallow';
import {
  Activity,
  Check,
  ChevronDown,
  Gauge,
  Globe,
  LoaderCircle,
  Route,
  Settings,
  Shield,
  Square,
  Zap,
} from 'lucide-react';
import { testServerConnection } from '../../api/embyClient';
import { useAuthStore } from '../../stores/useAuthStore';
import { useMediaStore } from '../../stores/useMediaStore';
import { makeSpeedTestKey, useSpeedTestStore } from '../../stores/useSpeedTestStore';
import {
  ResolvedServerLine,
  RouteProxyMode,
  formatDownloadedBytes,
  formatLineHost,
  formatSpeedBytesPerSec,
  formatSpeedMbps,
  getActiveServerLine,
  getRouteProxyModeLabel,
  getServerAllLines,
  getSpeedTier,
  hasBackupLines,
  resolveLineProxyPolicy,
} from '../../utils/serverLines';

interface RouteSwitcherDropdownProps {
  targetHomePath?: string;
  overlayMode?: boolean;
  onManageRoutes?: (serverId: string) => void;
}

export const RouteSwitcherDropdown: React.FC<RouteSwitcherDropdownProps> = React.memo(
  ({ targetHomePath = '/', overlayMode = false, onManageRoutes }) => {
    const navigate = useNavigate();
    const {
      servers,
      currentServerId,
      globalProxyConfig,
      streamSpeedTestConfig,
      switchServerLine,
      updateServerLineTestResult,
    } = useAuthStore(
      useShallow((s) => ({
        servers: s.servers,
        currentServerId: s.currentServerId,
        globalProxyConfig: s.globalProxyConfig,
        streamSpeedTestConfig: s.streamSpeedTestConfig,
        switchServerLine: s.switchServerLine,
        updateServerLineTestResult: s.updateServerLineTestResult,
      }))
    );
    const clearMediaCache = useMediaStore((s) => s.clearMediaCache);
    const {
      activeSpeedTest,
      speedProgress,
      isBatchRunning,
      batchScope,
      batchIndex,
      batchTotal,
      runSingleLineTest,
      runBatchLinesTest,
      stopActiveTest,
    } = useSpeedTestStore(
      useShallow((s) => ({
        activeSpeedTest: s.active,
        speedProgress: s.progress,
        isBatchRunning: s.isBatchRunning,
        batchScope: s.batchScope,
        batchIndex: s.batchIndex,
        batchTotal: s.batchTotal,
        runSingleLineTest: s.runSingleLineTest,
        runBatchLinesTest: s.runBatchLinesTest,
        stopActiveTest: s.stopActiveTest,
      }))
    );

    const [isOpen, setIsOpen] = useState(false);
    const [testingIds, setTestingIds] = useState<Record<string, boolean>>({});
    const [testingAll, setTestingAll] = useState(false);
    const containerRef = useRef<HTMLDivElement>(null);

    const currentServer = servers.find((s) => s.id === currentServerId) || servers[0] || null;
    const allLines = currentServer ? getServerAllLines(currentServer) : [];
    const activeLine = currentServer ? getActiveServerLine(currentServer) : null;
    const showDropdown = Boolean(currentServer && hasBackupLines(currentServer) && activeLine);

    useEffect(() => {
      if (!isOpen) return;

      const handleClickOutside = (e: MouseEvent) => {
        if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
          setIsOpen(false);
        }
      };

      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          setIsOpen(false);
        }
      };

      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('keydown', handleKeyDown);
      return () => {
        document.removeEventListener('mousedown', handleClickOutside);
        document.removeEventListener('keydown', handleKeyDown);
      };
    }, [isOpen]);

    if (!showDropdown || !currentServer || !activeLine) {
      return null;
    }

    const canRunStreamSpeedTest = Boolean(
      currentServer.accessToken && currentServer.userId && currentServer.userId !== 'pending-auth'
    );
    const isSpeedTestingThisServer = activeSpeedTest?.serverId === currentServer.id;
    const isBatchSpeedTestingThisServer =
      isBatchRunning && batchScope === `routes:${currentServer.id}`;

    const handleSelectLine = (line: ResolvedServerLine) => {
      setIsOpen(false);
      document.getElementById('home-scroll-container')?.scrollTo({ top: 0 });
      document.getElementById('main-scroll-container')?.scrollTo({ top: 0 });
      document.getElementById('music-home-scroll-container')?.scrollTo({ top: 0 });

      if (line.id !== activeLine.id) {
        switchServerLine(currentServer.id, line.id);
      }
      // 无论切换新线路还是点击当前线路，都清理缓存并触发首页刷新
      clearMediaCache();
      navigate(targetHomePath, { replace: true });
    };

    const probeLine = async (line: ResolvedServerLine) => {
      setTestingIds((prev) => ({ ...prev, [line.id]: true }));
      const resolved = resolveLineProxyPolicy(
        line.proxyMode,
        currentServer,
        globalProxyConfig,
        'library'
      );
      const startTime = performance.now();
      try {
        await testServerConnection(line.url, {
          proxy: resolved.proxyConfig,
          userAgent: currentServer.userAgent,
        });
        const latencyMs = Math.max(1, Math.round(performance.now() - startTime));
        updateServerLineTestResult(currentServer.id, line.id, {
          ok: true,
          latencyMs,
        });
      } catch (err: any) {
        updateServerLineTestResult(currentServer.id, line.id, {
          ok: false,
          error: err?.message || '连接失败或超时',
        });
      } finally {
        setTestingIds((prev) => {
          const next = { ...prev };
          delete next[line.id];
          return next;
        });
      }
    };

    const handleTestAllLatency = async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (testingAll || allLines.length === 0) return;
      setTestingAll(true);
      try {
        await Promise.allSettled(allLines.map((line) => probeLine(line)));
      } finally {
        setTestingAll(false);
      }
    };

    const handleToggleBatchSpeedTest = async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (isSpeedTestingThisServer || isBatchSpeedTestingThisServer) {
        await stopActiveTest();
        return;
      }
      if (!canRunStreamSpeedTest || allLines.length === 0) return;
      void runBatchLinesTest(currentServer, allLines);
    };

    const handleSingleLineSpeedTest = async (
      e: React.MouseEvent,
      line: ResolvedServerLine
    ) => {
      e.stopPropagation();
      const key = makeSpeedTestKey(currentServer.id, line.id);
      if (activeSpeedTest?.key === key) {
        await stopActiveTest();
        return;
      }
      if (!canRunStreamSpeedTest) return;
      void runSingleLineTest(currentServer, line);
    };

    const renderModeBadge = (mode: RouteProxyMode) => {
      if (mode === 'direct') {
        return (
          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border border-emerald-500/25 text-[10px] font-medium shrink-0">
            <Shield className="w-2.5 h-2.5" />
            <span>直连</span>
          </span>
        );
      }
      if (mode === 'proxy') {
        return (
          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-600 dark:text-sky-300 border border-sky-500/25 text-[10px] font-medium shrink-0">
            <Globe className="w-2.5 h-2.5" />
            <span>代理</span>
          </span>
        );
      }
      return (
        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-black/[0.05] dark:bg-white/[0.08] text-[#6E6E73] dark:text-gray-400 text-[10px] font-medium shrink-0">
          <Zap className="w-2.5 h-2.5" />
          <span>全局</span>
        </span>
      );
    };

    const renderSpeedBadge = (line: ResolvedServerLine) => {
      if (line.lastMaxSpeedBps && line.lastMaxSpeedBps > 0) {
        const tier = getSpeedTier(line.lastMaxSpeedBps);
        const cls =
          tier === 'excellent'
            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
            : tier === 'good'
            ? 'bg-sky-500/15 text-sky-600 dark:text-sky-300'
            : tier === 'fair'
            ? 'bg-amber-500/15 text-amber-600 dark:text-amber-300'
            : 'bg-red-500/15 text-red-500 dark:text-red-300';
        const tipParts = [
          `实际最大网速：${formatSpeedBytesPerSec(line.lastMaxSpeedBps)}（${formatSpeedMbps(
            line.lastMaxSpeedBps
          )}）`,
        ];
        if (line.lastAvgSpeedBps) {
          tipParts.push(`均值：${formatSpeedBytesPerSec(line.lastAvgSpeedBps)}`);
        }
        if (line.lastSpeedSampleTitle) {
          tipParts.push(`样本：《${line.lastSpeedSampleTitle}》`);
        }
        return (
          <span
            className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md font-medium ${cls}`}
            title={tipParts.join(' · ')}
          >
            {formatSpeedBytesPerSec(line.lastMaxSpeedBps)}
          </span>
        );
      }
      if (line.lastSpeedTestError) {
        return (
          <span
            className="text-[10px] px-1.5 py-0.5 rounded-md bg-red-500/15 text-red-500 dark:text-red-300"
            title={line.lastSpeedTestError}
          >
            测速失败
          </span>
        );
      }
      return null;
    };

    const liveElapsedSec = speedProgress ? Math.floor(speedProgress.elapsedMs / 1000) : 0;
    const liveDurationSec = speedProgress
      ? Math.max(1, Math.round(speedProgress.durationLimitMs / 1000))
      : streamSpeedTestConfig.durationSec;

    return (
      <div className="relative inline-block text-left" ref={containerRef}>
        {/* 顶栏触发胶囊 */}
        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          className={`flex items-center space-x-1.5 px-2.5 h-8 rounded-full text-xs font-medium transition cursor-pointer ${
            overlayMode
              ? `preserve-dark bg-black/25 hover:bg-black/40 backdrop-blur-xl text-white/95 ${
                  isOpen ? 'ring-1 ring-white/35' : ''
                }`
              : isOpen
              ? 'bg-black/[0.07] dark:bg-white/[0.14] text-[#1D1D1F] dark:text-white'
              : 'hover:bg-black/[0.05] dark:hover:bg-white/[0.1] text-[#3A3A3C] dark:text-white/85 hover:text-[#1D1D1F] dark:hover:text-white'
          }`}
          title={`当前线路：${activeLine.name}（${getRouteProxyModeLabel(activeLine.proxyMode)}）· 点击切换备用线路`}
        >
          {isSpeedTestingThisServer ? (
            <Gauge className="w-3.5 h-3.5 flex-shrink-0 text-sky-400 animate-pulse" />
          ) : (
            <Route
              className={`w-3.5 h-3.5 flex-shrink-0 ${
                activeLine.lastTestOk === false
                  ? 'text-amber-400'
                  : overlayMode
                  ? 'text-white/85'
                  : 'text-[#6E6E73] dark:text-white/75'
              }`}
            />
          )}
          <span className="max-w-[96px] truncate font-medium">{activeLine.name}</span>
          {isSpeedTestingThisServer && speedProgress ? (
            <span className="px-1.5 py-[1px] rounded-full text-[10px] font-mono tabular-nums bg-sky-500/20 text-sky-600 dark:text-sky-300 flex-shrink-0">
              {speedProgress.phase === 'downloading'
                ? `${formatSpeedBytesPerSec(speedProgress.currentBytesPerSec)} · ${liveElapsedSec}s`
                : '测速中...'}
            </span>
          ) : (
            activeLine.proxyMode !== 'follow' && (
              <span
                className={`px-1.5 py-[1px] rounded-full text-[10px] font-medium flex-shrink-0 ${
                  activeLine.proxyMode === 'direct'
                    ? overlayMode
                      ? 'bg-emerald-400/25 text-emerald-200'
                      : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                    : overlayMode
                    ? 'bg-sky-400/25 text-sky-200'
                    : 'bg-sky-500/15 text-sky-600 dark:text-sky-300'
                }`}
              >
                {activeLine.proxyMode === 'direct' ? '直连' : '代理'}
              </span>
            )
          )}
          <ChevronDown
            className={`w-3.5 h-3.5 transition-transform duration-200 ${
              overlayMode ? 'text-white/75' : 'text-[#86868B] dark:text-white/60'
            } ${isOpen ? 'rotate-180' : ''}`}
          />
        </button>

        {/* 下拉浮层 */}
        {isOpen && (
          <div className="absolute right-0 mt-2 w-[360px] rounded-2xl glass-surface z-50 overflow-hidden animate-in fade-in zoom-in-95 duration-150 p-2">
            {/* 头部 */}
            <div className="px-2.5 py-2 flex items-center justify-between gap-2 border-b border-black/[0.06] dark:border-white/10 mb-1">
              <div className="flex items-center space-x-1.5 text-xs font-semibold text-[#1D1D1F] dark:text-gray-200 min-w-0">
                <Route className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">切换线路</span>
                <span className="text-[11px] font-normal text-[#86868B] dark:text-gray-400 font-mono">
                  ({allLines.length})
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={handleTestAllLatency}
                  disabled={testingAll}
                  className="flex items-center space-x-1 px-2 py-1 rounded-lg bg-black/[0.05] dark:bg-white/10 hover:bg-black/[0.09] dark:hover:bg-white/15 text-[11px] font-medium text-[#3A3A3C] dark:text-gray-200 transition cursor-pointer disabled:opacity-50"
                  title="并发测试所有线路 API 响应延迟"
                >
                  {testingAll ? (
                    <LoaderCircle className="w-3 h-3 animate-spin text-primary" />
                  ) : (
                    <Activity className="w-3 h-3 text-primary" />
                  )}
                  <span>{testingAll ? '延迟中' : '测延迟'}</span>
                </button>
                {canRunStreamSpeedTest && (
                  <button
                    type="button"
                    onClick={handleToggleBatchSpeedTest}
                    className={`flex items-center space-x-1 px-2 py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                      isSpeedTestingThisServer || isBatchSpeedTestingThisServer
                        ? 'bg-red-500/15 hover:bg-red-500/25 text-red-600 dark:text-red-300 border border-red-500/30'
                        : 'bg-black/[0.05] dark:bg-white/10 hover:bg-black/[0.09] dark:hover:bg-white/15 text-[#3A3A3C] dark:text-gray-200'
                    }`}
                    title={
                      isSpeedTestingThisServer
                        ? '停止当前流媒体网速测试（已测数据将保留）'
                        : `串行拉取真实流媒体测试所有线路最大下载网速（单条 ${streamSpeedTestConfig.durationSec} 秒）`
                    }
                  >
                    {isSpeedTestingThisServer || isBatchSpeedTestingThisServer ? (
                      <>
                        <Square className="w-2.5 h-2.5 fill-current" />
                        <span>
                          停止
                          {isBatchSpeedTestingThisServer && batchTotal > 1
                            ? ` (${batchIndex}/${batchTotal})`
                            : ''}
                        </span>
                      </>
                    ) : (
                      <>
                        <Gauge className="w-3 h-3 text-sky-500 dark:text-sky-400" />
                        <span>测网速</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            {/* 实时流媒体测速状态条 */}
            {isSpeedTestingThisServer && speedProgress && activeSpeedTest && (
              <div className="mx-1 mb-1.5 px-2.5 py-2 rounded-xl bg-sky-500/10 border border-sky-500/20 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] gap-2">
                  <span className="font-medium text-sky-700 dark:text-sky-300 truncate">
                    正在测速：{activeSpeedTest.label}
                  </span>
                  <span className="font-mono tabular-nums text-[10px] text-sky-700/80 dark:text-sky-200/90 shrink-0">
                    {liveElapsedSec}s / {liveDurationSec}s
                  </span>
                </div>
                <div className="h-1 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-sky-500 dark:bg-sky-400 transition-all duration-200"
                    style={{ width: `${Math.max(4, Math.round(speedProgress.progress * 100))}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-[#48484A] dark:text-gray-300">
                  <span>
                    {speedProgress.phase === 'resolving'
                      ? '正在选取原画测试流...'
                      : speedProgress.phase === 'connecting'
                      ? '正在连接流媒体节点...'
                      : `实时 ${formatSpeedBytesPerSec(
                          speedProgress.currentBytesPerSec
                        )} · 峰值 ${formatSpeedBytesPerSec(speedProgress.maxBytesPerSec)}`}
                  </span>
                  {speedProgress.downloadedBytes > 0 && (
                    <span className="text-[#86868B] dark:text-gray-400">
                      已拉取 {formatDownloadedBytes(speedProgress.downloadedBytes)}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* 线路列表 */}
            <div className="max-h-72 overflow-y-auto space-y-1 py-1 custom-scrollbar">
              {allLines.map((line) => {
                const isSelected = line.id === activeLine.id;
                const isTestingLatency = !!testingIds[line.id];
                const lineSpeedKey = makeSpeedTestKey(currentServer.id, line.id);
                const isTestingSpeed = activeSpeedTest?.key === lineSpeedKey;

                return (
                  <div
                    key={line.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => handleSelectLine(line)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectLine(line);
                      }
                    }}
                    className={`w-full flex items-center justify-between p-2.5 rounded-xl text-left transition cursor-pointer group ${
                      isSelected
                        ? 'bg-black/[0.06] dark:bg-white/[0.12] text-[#1D1D1F] dark:text-white border border-black/[0.08] dark:border-white/20'
                        : 'hover:bg-black/[0.04] dark:hover:bg-white/10 text-[#3A3A3C] dark:text-gray-300 hover:text-[#1D1D1F] dark:hover:text-white border border-transparent'
                    }`}
                  >
                    <div className="flex items-center space-x-2.5 min-w-0 pr-2">
                      <span
                        className={`w-2 h-2 rounded-full flex-shrink-0 ${
                          isTestingLatency || isTestingSpeed
                            ? 'bg-sky-400 animate-pulse'
                            : line.lastTestOk === false
                            ? 'bg-amber-400'
                            : line.lastTestOk === true
                            ? 'bg-emerald-400'
                            : 'bg-gray-400 dark:bg-gray-500'
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="flex items-center flex-wrap gap-1.5">
                          <span className="text-xs font-medium truncate max-w-[110px]">
                            {line.name}
                          </span>
                          {line.isPrimary && (
                            <span className="px-1.5 py-[1px] rounded bg-primary/15 text-primary text-[10px] font-semibold shrink-0">
                              主
                            </span>
                          )}
                          {renderModeBadge(line.proxyMode)}
                        </div>
                        <span className="text-[11px] text-[#86868B] dark:text-gray-400 truncate block mt-0.5 font-mono">
                          {formatLineHost(line.url)}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center space-x-1.5 flex-shrink-0">
                      <div className="flex flex-col items-end gap-0.5">
                        <div className="flex items-center gap-1">
                          {isTestingSpeed && speedProgress ? (
                            <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md bg-sky-500/20 text-sky-600 dark:text-sky-300">
                              {speedProgress.phase === 'downloading'
                                ? formatSpeedBytesPerSec(speedProgress.maxBytesPerSec)
                                : '测速中'}
                            </span>
                          ) : (
                            renderSpeedBadge(line)
                          )}

                          {isTestingLatency ? (
                            <LoaderCircle className="w-3.5 h-3.5 animate-spin text-primary" />
                          ) : line.lastTestOk === true && line.lastLatencyMs !== undefined ? (
                            <span
                              className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md ${
                                line.lastLatencyMs < 150
                                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                                  : line.lastLatencyMs < 400
                                  ? 'bg-sky-500/15 text-sky-600 dark:text-sky-300'
                                  : 'bg-amber-500/15 text-amber-600 dark:text-amber-300'
                              }`}
                            >
                              {line.lastLatencyMs}ms
                            </span>
                          ) : line.lastTestOk === false ? (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded-md bg-red-500/15 text-red-500 dark:text-red-300"
                              title={line.lastTestError || '连接失败'}
                            >
                              离线
                            </span>
                          ) : null}
                        </div>
                      </div>

                      {canRunStreamSpeedTest && (
                        <button
                          type="button"
                          onClick={(e) => handleSingleLineSpeedTest(e, line)}
                          title={
                            isTestingSpeed
                              ? '停止测速（保留当前峰值）'
                              : `测试「${line.name}」流媒体最大下载网速（${streamSpeedTestConfig.durationSec}秒）`
                          }
                          className={`p-1 rounded-lg transition cursor-pointer ${
                            isTestingSpeed
                              ? 'bg-red-500/15 text-red-500 dark:text-red-300 hover:bg-red-500/25'
                              : 'bg-black/[0.04] dark:bg-white/[0.06] text-[#6E6E73] dark:text-gray-400 hover:text-sky-500 dark:hover:text-sky-300 hover:bg-black/[0.08] dark:hover:bg-white/15'
                          }`}
                        >
                          {isTestingSpeed ? (
                            <Square className="w-3 h-3 fill-current" />
                          ) : (
                            <Gauge className="w-3.5 h-3.5" />
                          )}
                        </button>
                      )}

                      {isSelected && (
                        <div className="w-5 h-5 rounded-full bg-[#1D1D1F] dark:bg-white text-white dark:text-[#1D1D1F] flex items-center justify-center">
                          <Check className="w-3 h-3 stroke-[2.5]" />
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 底部快捷操作 */}
            {onManageRoutes && (
              <div className="border-t border-black/[0.06] dark:border-white/10 pt-1.5 mt-1">
                <button
                  type="button"
                  onClick={() => {
                    setIsOpen(false);
                    onManageRoutes(currentServer.id);
                  }}
                  className="w-full flex items-center justify-center space-x-1.5 py-2 px-2 rounded-xl bg-black/[0.04] dark:bg-white/5 hover:bg-black/[0.08] dark:hover:bg-white/10 text-[#3A3A3C] dark:text-gray-300 hover:text-[#1D1D1F] dark:hover:text-white text-xs transition cursor-pointer"
                >
                  <Settings className="w-3.5 h-3.5 text-[#86868B] dark:text-gray-400" />
                  <span>管理备用线路与测速设置</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }
);

export default RouteSwitcherDropdown;
