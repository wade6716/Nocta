import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useShallow } from 'zustand/react/shallow';
import {
  Activity,
  Check,
  ChevronDown,
  Globe,
  LoaderCircle,
  Route,
  Settings,
  Shield,
  Zap,
} from 'lucide-react';
import { testServerConnection } from '../../api/embyClient';
import { useAuthStore } from '../../stores/useAuthStore';
import { useMediaStore } from '../../stores/useMediaStore';
import {
  ResolvedServerLine,
  RouteProxyMode,
  formatLineHost,
  getActiveServerLine,
  getRouteProxyModeLabel,
  getServerAllLines,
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
      switchServerLine,
      updateServerLineTestResult,
    } = useAuthStore(
      useShallow((s) => ({
        servers: s.servers,
        currentServerId: s.currentServerId,
        globalProxyConfig: s.globalProxyConfig,
        switchServerLine: s.switchServerLine,
        updateServerLineTestResult: s.updateServerLineTestResult,
      }))
    );
    const clearMediaCache = useMediaStore((s) => s.clearMediaCache);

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

    const handleTestAll = async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (testingAll || allLines.length === 0) return;
      setTestingAll(true);
      try {
        await Promise.allSettled(allLines.map((line) => probeLine(line)));
      } finally {
        setTestingAll(false);
      }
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
          <Route
            className={`w-3.5 h-3.5 flex-shrink-0 ${
              activeLine.lastTestOk === false
                ? 'text-amber-400'
                : overlayMode
                ? 'text-white/85'
                : 'text-[#6E6E73] dark:text-white/75'
            }`}
          />
          <span className="max-w-[96px] truncate font-medium">{activeLine.name}</span>
          {activeLine.proxyMode !== 'follow' && (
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
          )}
          <ChevronDown
            className={`w-3.5 h-3.5 transition-transform duration-200 ${
              overlayMode ? 'text-white/75' : 'text-[#86868B] dark:text-white/60'
            } ${isOpen ? 'rotate-180' : ''}`}
          />
        </button>

        {/* 下拉浮层 */}
        {isOpen && (
          <div className="absolute right-0 mt-2 w-80 rounded-2xl glass-surface z-50 overflow-hidden animate-in fade-in zoom-in-95 duration-150 p-2">
            {/* 头部 */}
            <div className="px-3 py-2 flex items-center justify-between border-b border-black/[0.06] dark:border-white/10 mb-1">
              <div className="flex items-center space-x-1.5 text-xs font-semibold text-[#1D1D1F] dark:text-gray-200">
                <Route className="w-3.5 h-3.5" />
                <span>切换线路</span>
                <span className="text-[11px] font-normal text-[#86868B] dark:text-gray-400 font-mono">
                  ({allLines.length})
                </span>
              </div>
              <button
                type="button"
                onClick={handleTestAll}
                disabled={testingAll}
                className="flex items-center space-x-1 px-2 py-1 rounded-lg bg-black/[0.05] dark:bg-white/10 hover:bg-black/[0.09] dark:hover:bg-white/15 text-[11px] font-medium text-[#3A3A3C] dark:text-gray-200 transition cursor-pointer disabled:opacity-50"
                title="并发测试所有线路延迟"
              >
                {testingAll ? (
                  <LoaderCircle className="w-3 h-3 animate-spin text-primary" />
                ) : (
                  <Activity className="w-3 h-3 text-primary" />
                )}
                <span>{testingAll ? '测速中' : '全部测速'}</span>
              </button>
            </div>

            {/* 线路列表 */}
            <div className="max-h-64 overflow-y-auto space-y-1 py-1 custom-scrollbar">
              {allLines.map((line) => {
                const isSelected = line.id === activeLine.id;
                const isTesting = !!testingIds[line.id];
                return (
                  <button
                    key={line.id}
                    type="button"
                    onClick={() => handleSelectLine(line)}
                    className={`w-full flex items-center justify-between p-2.5 rounded-xl text-left transition cursor-pointer group ${
                      isSelected
                        ? 'bg-black/[0.06] dark:bg-white/[0.12] text-[#1D1D1F] dark:text-white border border-black/[0.08] dark:border-white/20'
                        : 'hover:bg-black/[0.04] dark:hover:bg-white/10 text-[#3A3A3C] dark:text-gray-300 hover:text-[#1D1D1F] dark:hover:text-white border border-transparent'
                    }`}
                  >
                    <div className="flex items-center space-x-2.5 min-w-0 pr-2">
                      <span
                        className={`w-2 h-2 rounded-full flex-shrink-0 ${
                          isTesting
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
                          <span className="text-xs font-medium truncate max-w-[118px]">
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
                      {isTesting ? (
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

                      {isSelected && (
                        <div className="w-5 h-5 rounded-full bg-[#1D1D1F] dark:bg-white text-white dark:text-[#1D1D1F] flex items-center justify-center">
                          <Check className="w-3 h-3 stroke-[2.5]" />
                        </div>
                      )}
                    </div>
                  </button>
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
                  <span>管理备用线路</span>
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
