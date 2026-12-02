import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Gauge,
  Globe,
  LoaderCircle,
  Plus,
  Route,
  Shield,
  Square,
  Trash2,
  Zap,
} from 'lucide-react';
import { ProxyConfig } from '../../api/http';
import { testServerConnection } from '../../api/embyClient';
import {
  StreamSpeedTestProgressEvent,
  cancelStreamSpeedTestById,
  runStreamSpeedTestForLine,
} from '../../services/streamSpeedTestService';
import { useAuthStore } from '../../stores/useAuthStore';
import {
  registerExternalSpeedTestCanceller,
  useSpeedTestStore,
} from '../../stores/useSpeedTestStore';
import {
  PRIMARY_LINE_ID,
  RouteProxyMode,
  ServerBackupLine,
  formatDownloadedBytes,
  formatSpeedBytesPerSec,
  formatSpeedMbps,
  getServerAllLines,
  getSpeedTier,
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
    serverId?: string;
    userId?: string;
    accessToken?: string;
    directLibrary?: boolean;
    directPlayback?: boolean;
    proxyConfig?: ProxyConfig;
    userAgent?: string;
    primaryLastMaxSpeedBps?: number;
    primaryLastAvgSpeedBps?: number;
    primaryLastSpeedSampleTitle?: string;
    primaryLastSpeedTestError?: string;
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
  const streamSpeedTestConfig = useAuthStore((s) => s.streamSpeedTestConfig);
  const updateServerLineSpeedResult = useAuthStore((s) => s.updateServerLineSpeedResult);

  const [testingLineIds, setTestingLineIds] = useState<Record<string, boolean>>({});
  const [testingAll, setTestingAll] = useState(false);
  const [primaryTestState, setPrimaryTestState] = useState<{
    ok: boolean;
    latencyMs?: number;
    error?: string;
  } | null>(null);

  const [primarySpeedState, setPrimarySpeedState] = useState<{
    maxSpeedBps?: number;
    avgSpeedBps?: number;
    sampleTitle?: string;
    error?: string;
  } | null>(
    serverContext?.primaryLastMaxSpeedBps || serverContext?.primaryLastSpeedTestError
      ? {
          maxSpeedBps: serverContext.primaryLastMaxSpeedBps,
          avgSpeedBps: serverContext.primaryLastAvgSpeedBps,
          sampleTitle: serverContext.primaryLastSpeedSampleTitle,
          error: serverContext.primaryLastSpeedTestError,
        }
      : null
  );

  // 编辑器内流媒体下载测速状态（串行单任务，组件卸载时自动取消）
  const [activeSpeedLineId, setActiveSpeedLineId] = useState<string | null>(null);
  const [speedProgress, setSpeedProgress] = useState<StreamSpeedTestProgressEvent | null>(null);
  const [speedBatchStatus, setSpeedBatchStatus] = useState<{ index: number; total: number } | null>(
    null
  );
  const activeSpeedTestIdRef = useRef<string | null>(null);
  const speedBatchSeqRef = useRef(0);

  const backupLinesRef = useRef(backupLines);
  backupLinesRef.current = backupLines;
  const primaryUrlRef = useRef(primaryUrl);
  primaryUrlRef.current = primaryUrl;
  const primaryProxyModeRef = useRef(primaryProxyMode);
  primaryProxyModeRef.current = primaryProxyMode;

  useEffect(() => {
    setPrimarySpeedState(
      serverContext?.primaryLastMaxSpeedBps || serverContext?.primaryLastSpeedTestError
        ? {
            maxSpeedBps: serverContext.primaryLastMaxSpeedBps,
            avgSpeedBps: serverContext.primaryLastAvgSpeedBps,
            sampleTitle: serverContext.primaryLastSpeedSampleTitle,
            error: serverContext.primaryLastSpeedTestError,
          }
        : null
    );
  }, [
    serverContext?.serverId,
    serverContext?.primaryLastMaxSpeedBps,
    serverContext?.primaryLastAvgSpeedBps,
    serverContext?.primaryLastSpeedSampleTitle,
    serverContext?.primaryLastSpeedTestError,
  ]);

  useEffect(() => {
    return () => {
      speedBatchSeqRef.current += 1;
      if (activeSpeedTestIdRef.current) {
        void cancelStreamSpeedTestById(activeSpeedTestIdRef.current);
        activeSpeedTestIdRef.current = null;
        registerExternalSpeedTestCanceller(null);
      }
    };
  }, []);

  const canRunStreamSpeed = Boolean(
    serverContext?.userId &&
      serverContext?.accessToken &&
      serverContext.userId !== 'pending-auth'
  );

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

  const stopEditorSpeedTest = async () => {
    speedBatchSeqRef.current += 1;
    setSpeedBatchStatus(null);
    const id = activeSpeedTestIdRef.current;
    if (id) {
      await cancelStreamSpeedTestById(id);
    }
    registerExternalSpeedTestCanceller(null);
  };

  /**
   * 仅当编辑器内线路的规范化 URL 与 proxyMode 均与已持久化服务器记录完全一致时，
   * 才即时同步写回 useAuthStore；若用户改了未保存的 URL 则只更新表单本地态，避免取消编辑时污染旧数据。
   */
  const canSyncSpeedResultToSavedServer = (
    serverId: string | undefined,
    lineId: string,
    cleanUrl: string,
    proxyMode: RouteProxyMode
  ): boolean => {
    if (!serverId) return false;
    const saved = useAuthStore.getState().servers.find((s) => s.id === serverId);
    if (!saved) return false;
    const savedLine = getServerAllLines(saved).find((l) => l.id === lineId);
    if (!savedLine) return false;
    return (
      normalizeLineUrl(savedLine.url).toLowerCase() === cleanUrl.toLowerCase() &&
      savedLine.proxyMode === proxyMode
    );
  };

  const runSingleEditorSpeedTest = async (
    lineId: string,
    rawUrl: string,
    proxyMode: RouteProxyMode
  ): Promise<{ cancelled: boolean }> => {
    if (!canRunStreamSpeed || !serverContext?.userId || !serverContext?.accessToken) {
      return { cancelled: false };
    }
    const cleanUrl = normalizeLineUrl(rawUrl);
    if (!cleanUrl) return { cancelled: false };

    // 若全局顶栏/设置页后台正在跑测速，先中止以防双流并发抢占带宽
    const globalSpeedState = useSpeedTestStore.getState();
    if (globalSpeedState.active || globalSpeedState.isBatchRunning) {
      await globalSpeedState.stopActiveTest();
    }

    const testId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `ed-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    activeSpeedTestIdRef.current = testId;
    registerExternalSpeedTestCanceller(() => stopEditorSpeedTest());
    setActiveSpeedLineId(lineId);
    setSpeedProgress({
      testId,
      phase: 'resolving',
      downloadedBytes: 0,
      elapsedMs: 0,
      durationLimitMs: streamSpeedTestConfig.durationSec * 1000,
      currentBytesPerSec: 0,
      maxBytesPerSec: 0,
      avgBytesPerSec: 0,
      progress: 0,
    });

    const outcome = await runStreamSpeedTestForLine(
      {
        serverId: serverContext.serverId,
        lineId,
        lineUrl: cleanUrl,
        proxyMode,
        userId: serverContext.userId,
        accessToken: serverContext.accessToken,
        userAgent: serverContext.userAgent,
        directLibrary: serverContext.directLibrary,
        directPlayback: serverContext.directPlayback,
        serverProxyConfig: serverContext.proxyConfig,
      },
      {
        testId,
        onProgress: (evt) => {
          if (activeSpeedTestIdRef.current !== testId) return;
          setSpeedProgress(evt);
        },
      }
    );

    if (activeSpeedTestIdRef.current === testId) {
      activeSpeedTestIdRef.current = null;
      setActiveSpeedLineId(null);
      setSpeedProgress(null);
      registerExternalSpeedTestCanceller(null);
    }

    const shouldPersistToStore = canSyncSpeedResultToSavedServer(
      serverContext.serverId,
      lineId,
      cleanUrl,
      proxyMode
    );

    if (lineId === PRIMARY_LINE_ID) {
      if (primaryUrlRef.current === rawUrl) {
        if (outcome.ok) {
          setPrimarySpeedState({
            maxSpeedBps: outcome.maxBytesPerSec,
            avgSpeedBps: outcome.avgBytesPerSec,
            sampleTitle: outcome.sampleTitle,
            error: undefined,
          });
          if (shouldPersistToStore && serverContext.serverId) {
            updateServerLineSpeedResult(serverContext.serverId, PRIMARY_LINE_ID, {
              ok: true,
              maxSpeedBps: outcome.maxBytesPerSec,
              avgSpeedBps: outcome.avgBytesPerSec,
              sampleTitle: outcome.sampleTitle,
            });
          }
        } else if (!outcome.cancelled && outcome.error) {
          setPrimarySpeedState({ error: outcome.error });
        }
      }
    } else {
      const latest = backupLinesRef.current;
      if (latest.some((item) => item.id === lineId && item.url === rawUrl)) {
        const now = Date.now();
        if (outcome.ok) {
          onBackupLinesChange(
            latest.map((item) =>
              item.id === lineId
                ? {
                    ...item,
                    lastMaxSpeedBps: outcome.maxBytesPerSec,
                    lastAvgSpeedBps: outcome.avgBytesPerSec,
                    lastSpeedTestAt: now,
                    lastSpeedSampleTitle: outcome.sampleTitle,
                    lastSpeedTestError: undefined,
                  }
                : item
            )
          );
          if (shouldPersistToStore && serverContext.serverId) {
            updateServerLineSpeedResult(serverContext.serverId, lineId, {
              ok: true,
              maxSpeedBps: outcome.maxBytesPerSec,
              avgSpeedBps: outcome.avgBytesPerSec,
              sampleTitle: outcome.sampleTitle,
            });
          }
        } else if (!outcome.cancelled && outcome.error) {
          onBackupLinesChange(
            latest.map((item) =>
              item.id === lineId
                ? {
                    ...item,
                    lastSpeedTestAt: now,
                    lastSpeedTestError: outcome.error,
                  }
                : item
            )
          );
        }
      }
    }

    return { cancelled: outcome.cancelled };
  };

  const handleToggleSingleSpeedTest = async (
    lineId: string,
    rawUrl: string,
    proxyMode: RouteProxyMode
  ) => {
    if (activeSpeedLineId === lineId) {
      await stopEditorSpeedTest();
      return;
    }
    if (activeSpeedLineId) {
      await stopEditorSpeedTest();
    }
    const seq = ++speedBatchSeqRef.current;
    const globalSpeedState = useSpeedTestStore.getState();
    if (globalSpeedState.active || globalSpeedState.isBatchRunning) {
      await globalSpeedState.stopActiveTest();
    }
    if (seq !== speedBatchSeqRef.current) return;
    void runSingleEditorSpeedTest(lineId, rawUrl, proxyMode);
  };

  const handleToggleAllSpeedTests = async () => {
    if (activeSpeedLineId || speedBatchStatus) {
      await stopEditorSpeedTest();
      return;
    }
    const targets: Array<{ id: string; url: string; proxyMode: RouteProxyMode }> = [];
    if (primaryUrlRef.current.trim()) {
      targets.push({
        id: PRIMARY_LINE_ID,
        url: primaryUrlRef.current,
        proxyMode: primaryProxyModeRef.current,
      });
    }
    for (const line of backupLinesRef.current) {
      if (line.url.trim()) {
        targets.push({ id: line.id, url: line.url, proxyMode: line.proxyMode });
      }
    }
    if (targets.length === 0) return;

    const seq = ++speedBatchSeqRef.current;
    const globalSpeedState = useSpeedTestStore.getState();
    if (globalSpeedState.active || globalSpeedState.isBatchRunning) {
      await globalSpeedState.stopActiveTest();
    }
    try {
      for (let i = 0; i < targets.length; i++) {
        if (seq !== speedBatchSeqRef.current) break;
        setSpeedBatchStatus({ index: i + 1, total: targets.length });
        const { cancelled } = await runSingleEditorSpeedTest(
          targets[i].id,
          targets[i].url,
          targets[i].proxyMode
        );
        if (cancelled || seq !== speedBatchSeqRef.current) break;
      }
    } finally {
      if (seq === speedBatchSeqRef.current) {
        setSpeedBatchStatus(null);
      }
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

  const renderSpeedBadge = (
    lineId: string,
    state?: {
      maxSpeedBps?: number;
      avgSpeedBps?: number;
      sampleTitle?: string;
      error?: string;
    }
  ) => {
    if (activeSpeedLineId === lineId && speedProgress) {
      const sec = Math.floor(speedProgress.elapsedMs / 1000);
      const totalSec = Math.max(1, Math.round(speedProgress.durationLimitMs / 1000));
      return (
        <span className="px-1.5 py-0.5 rounded-md border bg-sky-500/15 border-sky-500/30 text-sky-300 text-[10px] font-mono tabular-nums shrink-0">
          {speedProgress.phase === 'downloading'
            ? `峰值 ${formatSpeedBytesPerSec(speedProgress.maxBytesPerSec)} · ${sec}/${totalSec}s`
            : '连接流中...'}
        </span>
      );
    }
    if (state?.maxSpeedBps && state.maxSpeedBps > 0) {
      const tier = getSpeedTier(state.maxSpeedBps);
      const cls =
        tier === 'excellent'
          ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
          : tier === 'good'
          ? 'bg-sky-500/15 border-sky-500/30 text-sky-300'
          : tier === 'fair'
          ? 'bg-amber-500/15 border-amber-500/30 text-amber-300'
          : 'bg-red-500/15 border-red-500/30 text-red-300';
      const tips = [
        `最大网速 ${formatSpeedBytesPerSec(state.maxSpeedBps)} (${formatSpeedMbps(
          state.maxSpeedBps
        )})`,
      ];
      if (state.avgSpeedBps) tips.push(`均值 ${formatSpeedBytesPerSec(state.avgSpeedBps)}`);
      if (state.sampleTitle) tips.push(`样本《${state.sampleTitle}》`);
      return (
        <span
          className={`px-1.5 py-0.5 rounded-md border text-[10px] font-mono tabular-nums shrink-0 ${cls}`}
          title={tips.join(' · ')}
        >
          {formatSpeedBytesPerSec(state.maxSpeedBps)}
        </span>
      );
    }
    if (state?.error) {
      return (
        <span
          className="px-1.5 py-0.5 rounded-md border bg-red-500/15 border-red-500/30 text-red-300 text-[10px] shrink-0"
          title={state.error}
        >
          测速失败
        </span>
      );
    }
    return null;
  };

  return (
    <div className="space-y-3 pt-1">
      {/* 标题与快捷操作 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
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
            <>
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
                <span>{testingAll ? '测延迟中' : '测延迟'}</span>
              </button>

              {canRunStreamSpeed && (
                <button
                  type="button"
                  onClick={handleToggleAllSpeedTests}
                  className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium transition cursor-pointer flex items-center gap-1 ${
                    activeSpeedLineId
                      ? 'bg-red-500/15 hover:bg-red-500/25 border-red-500/30 text-red-300'
                      : 'bg-white/5 hover:bg-white/10 border-white/10 text-gray-300 hover:text-white'
                  }`}
                  title={
                    activeSpeedLineId
                      ? '停止当前流媒体测速（保留已测得峰值）'
                      : `串行测试主/备线路真实流媒体最大网速（每条 ${streamSpeedTestConfig.durationSec} 秒）`
                  }
                >
                  {activeSpeedLineId ? (
                    <>
                      <Square className="w-2.5 h-2.5 fill-current" />
                      <span>
                        停止
                        {speedBatchStatus
                          ? ` (${speedBatchStatus.index}/${speedBatchStatus.total})`
                          : ''}
                      </span>
                    </>
                  ) : (
                    <>
                      <Gauge className="w-3 h-3 text-sky-400" />
                      <span>测网速</span>
                    </>
                  )}
                </button>
              )}
            </>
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

      {/* 编辑器内实时测速进度条 */}
      {activeSpeedLineId && speedProgress && (
        <div className="px-3 py-2 rounded-lg bg-sky-500/10 border border-sky-500/25 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-sky-300 font-mono tabular-nums">
            <span>
              {speedProgress.phase === 'resolving'
                ? '正在选取视频原画直链...'
                : speedProgress.phase === 'connecting'
                ? '正在建立流媒体下载连接...'
                : `实时 ${formatSpeedBytesPerSec(
                    speedProgress.currentBytesPerSec
                  )} · 最大 ${formatSpeedBytesPerSec(
                    speedProgress.maxBytesPerSec
                  )} · 均值 ${formatSpeedBytesPerSec(speedProgress.avgBytesPerSec)}`}
            </span>
            <span>
              {Math.floor(speedProgress.elapsedMs / 1000)}s /{' '}
              {Math.max(1, Math.round(speedProgress.durationLimitMs / 1000))}s
              {speedProgress.downloadedBytes > 0
                ? ` · ${formatDownloadedBytes(speedProgress.downloadedBytes)}`
                : ''}
            </span>
          </div>
          <div className="h-1 rounded-full bg-white/10 overflow-hidden">
            <div
              className="h-full bg-sky-400 transition-all duration-200"
              style={{ width: `${Math.max(4, Math.round(speedProgress.progress * 100))}%` }}
            />
          </div>
        </div>
      )}

      {/* 主线路连接方式 */}
      <div className={`px-3 py-2.5 border flex flex-wrap items-center justify-between gap-2 ${surfaceClass}`}>
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <span className="px-1.5 py-0.5 rounded bg-primary/20 text-primary text-[10px] font-semibold shrink-0">
            主线路
          </span>
          <span className="text-xs text-gray-300 font-mono truncate">
            {primaryUrl.trim() || '请先在上方填写主服务器地址'}
          </span>
          {renderSpeedBadge(PRIMARY_LINE_ID, primarySpeedState || undefined)}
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
          {canRunStreamSpeed && (
            <button
              type="button"
              onClick={() =>
                handleToggleSingleSpeedTest(PRIMARY_LINE_ID, primaryUrl, primaryProxyMode)
              }
              disabled={!primaryUrl.trim()}
              title={
                activeSpeedLineId === PRIMARY_LINE_ID
                  ? '停止主线路流媒体测速'
                  : `测试主线路真实流媒体最大网速（${streamSpeedTestConfig.durationSec}秒）`
              }
              className={`p-1.5 rounded-lg transition cursor-pointer disabled:opacity-40 ${
                activeSpeedLineId === PRIMARY_LINE_ID
                  ? 'bg-red-500/20 text-red-300 hover:bg-red-500/30'
                  : 'bg-white/5 hover:bg-white/10 text-gray-300 hover:text-sky-300'
              }`}
            >
              {activeSpeedLineId === PRIMARY_LINE_ID ? (
                <Square className="w-3.5 h-3.5 fill-current" />
              ) : (
                <Gauge className="w-3.5 h-3.5" />
              )}
            </button>
          )}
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
            const isSpeedTesting = activeSpeedLineId === line.id;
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
                    {canRunStreamSpeed && (
                      <button
                        type="button"
                        onClick={() =>
                          handleToggleSingleSpeedTest(line.id, line.url, line.proxyMode)
                        }
                        disabled={!line.url.trim()}
                        title={
                          isSpeedTesting
                            ? '停止该线路流媒体测速'
                            : `测试该备用线路真实流媒体最大网速（${streamSpeedTestConfig.durationSec}秒）`
                        }
                        className={`p-1.5 rounded-lg transition cursor-pointer disabled:opacity-40 ${
                          isSpeedTesting
                            ? 'bg-red-500/20 text-red-300 hover:bg-red-500/30'
                            : 'bg-white/5 hover:bg-white/10 text-gray-300 hover:text-sky-300'
                        }`}
                      >
                        {isSpeedTesting ? (
                          <Square className="w-3.5 h-3.5 fill-current" />
                        ) : (
                          <Gauge className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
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
                        lastMaxSpeedBps: undefined,
                        lastAvgSpeedBps: undefined,
                        lastSpeedTestAt: undefined,
                        lastSpeedSampleTitle: undefined,
                        lastSpeedTestError: undefined,
                      })
                    }
                    placeholder="https://backup.example.com:8096"
                    className={`flex-1 font-mono ${inputClass}`}
                  />
                  {renderSpeedBadge(line.id, {
                    maxSpeedBps: line.lastMaxSpeedBps,
                    avgSpeedBps: line.lastAvgSpeedBps,
                    sampleTitle: line.lastSpeedSampleTitle,
                    error: line.lastSpeedTestError,
                  })}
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
