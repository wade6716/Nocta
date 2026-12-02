import React, { useRef, useState } from 'react';
import {
  Activity,
  Globe,
  LoaderCircle,
  Plus,
  Route,
  Shield,
  Trash2,
  Zap,
} from 'lucide-react';
import { ProxyConfig } from '../../api/http';
import { testServerConnection } from '../../api/embyClient';
import { useAuthStore } from '../../stores/useAuthStore';
import {
  PRIMARY_LINE_ID,
  RouteProxyMode,
  ServerBackupLine,
  normalizeLineUrl,
  resolveLineProxyPolicy,
} from '../../utils/serverLines';
import { InfoHint } from '../common/InfoHint';

export interface BackupLinesEditorProps {
  primaryUrl: string;
  primaryProxyMode: RouteProxyMode;
  onPrimaryProxyModeChange: (mode: RouteProxyMode) => void;
  backupLines: ServerBackupLine[];
  onBackupLinesChange: (lines: ServerBackupLine[]) => void;
  serverContext?: {
    directLibrary?: boolean;
    proxyConfig?: ProxyConfig;
    userAgent?: string;
  };
  variant?: 'modal' | 'settings';
}

const PROXY_MODE_OPTIONS: Array<{
  value: RouteProxyMode;
  label: string;
  title: string;
}> = [
  { value: 'follow', label: '跟随全局', title: '遵循全局网络代理及服务器直连配置' },
  { value: 'direct', label: '直连', title: '该线路强制直连，不走任何代理' },
  { value: 'proxy', label: '代理', title: '该线路强制走代理（复用全局代理通道）' },
];

export const BackupLinesEditor: React.FC<BackupLinesEditorProps> = ({
  primaryUrl,
  primaryProxyMode,
  onPrimaryProxyModeChange,
  backupLines,
  onBackupLinesChange,
  serverContext,
  variant = 'settings',
}) => {
  const globalProxyConfig = useAuthStore((s) => s.globalProxyConfig);
  const [testingLineIds, setTestingLineIds] = useState<Record<string, boolean>>({});
  const [testingAll, setTestingAll] = useState(false);
  const [primaryTestState, setPrimaryTestState] = useState<{
    ok: boolean;
    latencyMs?: number;
    error?: string;
  } | null>(null);

  const backupLinesRef = useRef(backupLines);
  backupLinesRef.current = backupLines;
  const primaryUrlRef = useRef(primaryUrl);
  primaryUrlRef.current = primaryUrl;

  const isModal = variant === 'modal';
  const surfaceClass = isModal
    ? 'bg-black/30 border-white/10 rounded-lg'
    : 'bg-white/[0.04] border-white/10 rounded-xl';
  const inputClass = isModal
    ? 'bg-black/40 border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary'
    : 'bg-white/5 border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary';

  const handleAddLine = () => {
    const newId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `line-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    onBackupLinesChange([
      ...backupLinesRef.current,
      {
        id: newId,
        name: `备用线路 ${backupLinesRef.current.length + 1}`,
        url: '',
        proxyMode: 'follow',
      },
    ]);
  };

  const handleUpdateLine = (id: string, patch: Partial<ServerBackupLine>) => {
    onBackupLinesChange(
      backupLinesRef.current.map((line) => (line.id === id ? { ...line, ...patch } : line))
    );
  };

  const handleRemoveLine = (id: string) => {
    onBackupLinesChange(backupLinesRef.current.filter((line) => line.id !== id));
  };

  const probeSingleLine = async (
    lineId: string,
    rawUrl: string,
    proxyMode: RouteProxyMode
  ): Promise<{ ok: boolean; latencyMs?: number; error?: string }> => {
    const cleanUrl = normalizeLineUrl(rawUrl);
    if (!cleanUrl) {
      return { ok: false, error: '请先填写线路地址' };
    }

    const resolved = resolveLineProxyPolicy(
      proxyMode,
      {
        directLibrary: serverContext?.directLibrary,
        proxyConfig: serverContext?.proxyConfig,
      },
      globalProxyConfig,
      'library'
    );

    const startTime = performance.now();
    try {
      await testServerConnection(cleanUrl, {
        proxy: resolved.proxyConfig,
        userAgent: serverContext?.userAgent,
      });
      return {
        ok: true,
        latencyMs: Math.max(1, Math.round(performance.now() - startTime)),
      };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message || '连接失败',
      };
    } finally {
      setTestingLineIds((prev) => {
        const next = { ...prev };
        delete next[lineId];
        return next;
      });
    }
  };

  const handleTestBackupLine = async (line: ServerBackupLine) => {
    const probedUrl = line.url;
    setTestingLineIds((prev) => ({ ...prev, [line.id]: true }));
    const res = await probeSingleLine(line.id, probedUrl, line.proxyMode);
    const latest = backupLinesRef.current;
    // 仅当该线路未被删除且地址未在测速期间被修改时回写测速结果，避免陈旧闭包覆盖编辑
    if (!latest.some((item) => item.id === line.id && item.url === probedUrl)) {
      return;
    }
    onBackupLinesChange(
      latest.map((item) =>
        item.id === line.id
          ? {
              ...item,
              lastTestOk: res.ok,
              lastLatencyMs: res.ok ? res.latencyMs : undefined,
              lastTestError: res.ok ? undefined : res.error,
              lastTestAt: Date.now(),
            }
          : item
      )
    );
  };

  const handleTestPrimaryLine = async () => {
    const probedPrimaryUrl = primaryUrl;
    setTestingLineIds((prev) => ({ ...prev, [PRIMARY_LINE_ID]: true }));
    const res = await probeSingleLine(PRIMARY_LINE_ID, probedPrimaryUrl, primaryProxyMode);
    if (primaryUrlRef.current === probedPrimaryUrl) {
      setPrimaryTestState(res);
    }
  };

  const handleTestAllLines = async () => {
    if (testingAll) return;
    setTestingAll(true);
    try {
      const probedPrimaryUrl = primaryUrl;
      const snapshot = backupLinesRef.current.map((line) => ({
        id: line.id,
        url: line.url,
        proxyMode: line.proxyMode,
      }));

      const nextTesting: Record<string, boolean> = {};
      if (probedPrimaryUrl.trim()) {
        nextTesting[PRIMARY_LINE_ID] = true;
      }
      for (const line of snapshot) {
        if (line.url.trim()) {
          nextTesting[line.id] = true;
        }
      }
      setTestingLineIds((prev) => ({ ...prev, ...nextTesting }));

      const [primaryRes, ...backupResults] = await Promise.all([
        probedPrimaryUrl.trim()
          ? probeSingleLine(PRIMARY_LINE_ID, probedPrimaryUrl, primaryProxyMode)
          : Promise.resolve(null),
        ...snapshot.map(async (line) => {
          if (!line.url.trim()) return { id: line.id, url: line.url, res: null };
          const res = await probeSingleLine(line.id, line.url, line.proxyMode);
          return { id: line.id, url: line.url, res };
        }),
      ]);

      if (primaryRes && primaryUrlRef.current === probedPrimaryUrl) {
        setPrimaryTestState(primaryRes);
      }

      const resultById = new Map(
        backupResults
          .filter(
            (
              item
            ): item is {
              id: string;
              url: string;
              res: { ok: boolean; latencyMs?: number; error?: string };
            } => Boolean(item.res)
          )
          .map((item) => [item.id, item])
      );

      if (resultById.size > 0) {
        const now = Date.now();
        onBackupLinesChange(
          backupLinesRef.current.map((line) => {
            const entry = resultById.get(line.id);
            if (!entry || line.url !== entry.url) return line;
            return {
              ...line,
              lastTestOk: entry.res.ok,
              lastLatencyMs: entry.res.ok ? entry.res.latencyMs : undefined,
              lastTestError: entry.res.ok ? undefined : entry.res.error,
              lastTestAt: now,
            };
          })
        );
      }
    } finally {
      setTestingAll(false);
    }
  };

  const renderProxyModeSelector = (
    value: RouteProxyMode,
    onChange: (next: RouteProxyMode) => void
  ) => (
    <div className="inline-flex items-center p-0.5 rounded-lg bg-black/25 border border-white/10 shrink-0">
      {PROXY_MODE_OPTIONS.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            title={opt.title}
            className={`px-2 py-1 rounded-md text-[11px] font-medium transition cursor-pointer flex items-center gap-1 ${
              active
                ? opt.value === 'direct'
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                  : opt.value === 'proxy'
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/30'
                  : 'bg-primary/25 text-primary border border-primary/35'
                : 'text-gray-400 hover:text-white border border-transparent'
            }`}
          >
            {opt.value === 'direct' ? (
              <Shield className="w-3 h-3" />
            ) : opt.value === 'proxy' ? (
              <Globe className="w-3 h-3" />
            ) : (
              <Zap className="w-3 h-3" />
            )}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );

  const renderLatencyBadge = (state?: {
    ok?: boolean;
    latencyMs?: number;
    error?: string;
  }) => {
    if (!state || state.ok === undefined) return null;
    if (state.ok) {
      const ms = state.latencyMs;
      return (
        <span
          className={`px-1.5 py-0.5 rounded-md border text-[10px] font-mono tabular-nums shrink-0 ${
            ms !== undefined && ms < 150
              ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
              : ms !== undefined && ms < 400
              ? 'bg-sky-500/15 border-sky-500/30 text-sky-300'
              : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
          }`}
        >
          {ms !== undefined ? `${ms} ms` : '可达'}
        </span>
      );
    }
    return (
      <span
        className="px-1.5 py-0.5 rounded-md border bg-red-500/15 border-red-500/30 text-red-300 text-[10px] shrink-0"
        title={state.error || '连接失败'}
      >
        失败
      </span>
    );
  };

  return (
    <div className="space-y-3 pt-1">
      {/* 标题与快捷操作 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-gray-300">
          <Route className="w-3.5 h-3.5 text-primary" />
          <span>线路连接方式与备用线路 ({backupLines.length})</span>
          <InfoHint
            align="left"
            content="可为同一服务器添加多条反代/CDN/直连备用地址（共享账号与令牌）。每条线路均可单独设置直连、代理或跟随全局；选择「代理」时将复用全局代理通道。配置备用线路后可在首页顶栏一键切换。"
          />
        </div>
        <div className="flex items-center gap-1.5">
          {(backupLines.some((l) => l.url.trim()) || primaryUrl.trim()) && (
            <button
              type="button"
              onClick={handleTestAllLines}
              disabled={testingAll}
              className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-gray-300 hover:text-white text-[11px] font-medium transition cursor-pointer flex items-center gap-1 disabled:opacity-50"
              title="并发测试主线路与所有备用线路延迟"
            >
              {testingAll ? (
                <LoaderCircle className="w-3 h-3 animate-spin text-primary" />
              ) : (
                <Activity className="w-3 h-3 text-primary" />
              )}
              <span>{testingAll ? '测速中' : '全部测速'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleAddLine}
            className="px-2.5 py-1 rounded-lg bg-primary/15 hover:bg-primary/25 border border-primary/30 text-primary text-[11px] font-medium transition cursor-pointer flex items-center gap-1"
          >
            <Plus className="w-3 h-3" />
            <span>添加备用线路</span>
          </button>
        </div>
      </div>

      {/* 主线路连接方式 */}
      <div className={`px-3 py-2.5 border flex flex-wrap items-center justify-between gap-2 ${surfaceClass}`}>
        <div className="flex items-center gap-2 min-w-0">
          <span className="px-1.5 py-0.5 rounded bg-primary/20 text-primary text-[10px] font-semibold shrink-0">
            主线路
          </span>
          <span className="text-xs text-gray-300 font-mono truncate">
            {primaryUrl.trim() || '请先在上方填写主服务器地址'}
          </span>
          {renderLatencyBadge(primaryTestState || undefined)}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {renderProxyModeSelector(primaryProxyMode, onPrimaryProxyModeChange)}
          <button
            type="button"
            onClick={handleTestPrimaryLine}
            disabled={!!testingLineIds[PRIMARY_LINE_ID] || !primaryUrl.trim()}
            title="测试主线路延迟"
            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 hover:text-primary transition cursor-pointer disabled:opacity-40"
          >
            {testingLineIds[PRIMARY_LINE_ID] ? (
              <LoaderCircle className="w-3.5 h-3.5 animate-spin text-primary" />
            ) : (
              <Activity className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* 备用线路列表 */}
      {backupLines.length === 0 ? (
        <div className={`px-3 py-3 border border-dashed text-center text-[11px] text-gray-500 ${surfaceClass}`}>
          暂未添加备用线路；如需多节点/反代切换，可点击右上角「添加备用线路」。
        </div>
      ) : (
        <div className="space-y-2">
          {backupLines.map((line, index) => {
            const isTesting = !!testingLineIds[line.id];
            return (
              <div
                key={line.id}
                className={`p-3 border space-y-2 ${surfaceClass}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-1 min-w-[140px]">
                    <span className="text-[10px] font-mono text-gray-500 shrink-0">
                      #{index + 1}
                    </span>
                    <input
                      type="text"
                      value={line.name}
                      onChange={(e) => handleUpdateLine(line.id, { name: e.target.value })}
                      placeholder={`备用线路 ${index + 1}（如：香港反代 / CF）`}
                      className={`w-full ${inputClass}`}
                    />
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {renderProxyModeSelector(line.proxyMode, (mode) =>
                      handleUpdateLine(line.id, { proxyMode: mode })
                    )}
                    <button
                      type="button"
                      onClick={() => handleTestBackupLine(line)}
                      disabled={isTesting || !line.url.trim()}
                      title="测试该备用线路延迟"
                      className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 hover:text-primary transition cursor-pointer disabled:opacity-40"
                    >
                      {isTesting ? (
                        <LoaderCircle className="w-3.5 h-3.5 animate-spin text-primary" />
                      ) : (
                        <Activity className="w-3.5 h-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemoveLine(line.id)}
                      title="删除该备用线路"
                      className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-gray-400 hover:text-red-400 transition cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={line.url}
                    onChange={(e) =>
                      handleUpdateLine(line.id, {
                        url: e.target.value,
                        lastTestOk: undefined,
                        lastLatencyMs: undefined,
                        lastTestError: undefined,
                      })
                    }
                    placeholder="https://backup.example.com:8096"
                    className={`flex-1 font-mono ${inputClass}`}
                  />
                  {renderLatencyBadge({
                    ok: line.lastTestOk,
                    latencyMs: line.lastLatencyMs,
                    error: line.lastTestError,
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default BackupLinesEditor;
