import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useShallow } from 'zustand/react/shallow';
import {
  Globe,
  Plus,
  Trash2,
  Edit2,
  CheckCircle2,
  AlertCircle,
  Eye,
  EyeOff,
  Activity,
  RefreshCw,
  Cloud,
} from 'lucide-react';
import { useAuthStore, SavedServer, getServerLibraryProxyConfig } from '../../stores/useAuthStore';
import { EmbyHostsModal } from '../../components/settings/EmbyHostsModal';
import { BackupLinesEditor } from '../../components/settings/BackupLinesEditor';
import {
  ActiveServersSpeedBanner,
  BatchServersSpeedTestButton,
  ServerRowSpeedBadge,
  ServerRowSpeedButton,
  StreamSpeedTestSettingsBar,
} from '../../components/settings/StreamSpeedTestControls';
import { InfoHint } from '../../components/common/InfoHint';
import {
  RouteProxyMode,
  ServerBackupLine,
  getActiveServerLine,
  getServerAllLines,
  getServerPrimaryUrl,
  hasBackupLines,
  normalizeRouteProxyMode,
  resolveLineProxyPolicy,
  sanitizeBackupLines,
} from '../../utils/serverLines';
import { useMediaStore } from '../../stores/useMediaStore';
import { useSyncStore } from '../../stores/useSyncStore';
import { getEmbyServerSemanticKey } from '../../services/configMerge';
import {
  testServerConnection,
  authenticateByName,
  normalizeServerUrl,
  DEFAULT_EMBY_USER_AGENT,
  EMBY_USER_AGENT_PRESETS,
  isCustomClientUserAgent,
  resolveEmbyClientName,
} from '../../api/embyClient';
import { CustomUaRiskModal } from '../../components/common/CustomUaRiskModal';
import { ServerHostsCount } from './ServerHostsCount';

export const ServersTab: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    servers: embyServers,
    currentServerId,
    setCurrentServer,
    addOrUpdateServer,
    updateServer: updateEmbyServer,
    removeServer: removeEmbyServer,
    globalProxyConfig,
  } = useAuthStore(
    useShallow((s) => ({
      servers: s.servers,
      currentServerId: s.currentServerId,
      setCurrentServer: s.setCurrentServer,
      addOrUpdateServer: s.addOrUpdateServer,
      updateServer: s.updateServer,
      removeServer: s.removeServer,
      globalProxyConfig: s.globalProxyConfig,
    }))
  );
  const clearMediaCache = useMediaStore((s) => s.clearMediaCache);
  const syncStore = useSyncStore(
    useShallow((s) => ({
      enabled: s.enabled,
      isSyncing: s.isSyncing,
      lastSyncStatus: s.lastSyncStatus,
      lastSyncMessage: s.lastSyncMessage,
      autoSyncOnChange: s.autoSyncOnChange,
      updateSyncConfig: s.updateSyncConfig,
      syncNow: s.syncNow,
    }))
  );
  const [hostsModalServer, setHostsModalServer] = useState<SavedServer | null>(null);

  // Emby 编辑/新增状态
  const [editingEmbyServer, setEditingEmbyServer] = useState<SavedServer | null>(null);
  const [isAddingEmby, setIsAddingEmby] = useState(false);
  const [embyFormName, setEmbyFormName] = useState('');
  const [embyFormUrl, setEmbyFormUrl] = useState('');
  const [embyFormUser, setEmbyFormUser] = useState('');
  const [embyFormPass, setEmbyFormPass] = useState('');
  const [embyFormUserAgent, setEmbyFormUserAgent] = useState('');
  const [embyFormDirectLibrary, setEmbyFormDirectLibrary] = useState(false);
  const [embyFormDirectPlayback, setEmbyFormDirectPlayback] = useState(false);
  const [embyFormPrimaryProxyMode, setEmbyFormPrimaryProxyMode] = useState<RouteProxyMode>('follow');
  const [embyFormBackupLines, setEmbyFormBackupLines] = useState<ServerBackupLine[]>([]);
  const [embyFormError, setEmbyFormError] = useState<string | null>(null);
  const [embyTesting, setEmbyTesting] = useState(false);
  const [showEmbyFormPass, setShowEmbyFormPass] = useState(false);
  const [testingEmbyServerIds, setTestingEmbyServerIds] = useState<Record<string, boolean>>({});
  const [testingAllEmby, setTestingAllEmby] = useState(false);
  const [embyFormTestResult, setEmbyFormTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [revealedPasswords, setRevealedPasswords] = useState<Record<string, boolean>>({});
  const [confirmingDeleteServerId, setConfirmingDeleteServerId] = useState<string | null>(null);
  const [confirmedEmbyFormUa, setConfirmedEmbyFormUa] = useState<string | null>(null);
  const [uaRiskPrompt, setUaRiskPrompt] = useState<{
    targetUa: string;
    onConfirmAction: () => void;
  } | null>(null);

  // 支持通过 ?tab=servers&editServer=<id> 从顶栏线路菜单直达对应服务器的线路编辑表单
  useEffect(() => {
    const editServerId = searchParams.get('editServer');
    if (!editServerId) return;
    const target = embyServers.find((s) => s.id === editServerId);
    if (!target) return;
    setEditingEmbyServer(target);
    setEmbyFormName(target.name);
    setEmbyFormUrl(getServerPrimaryUrl(target));
    setEmbyFormUser(target.username);
    setEmbyFormPass(target.password || '');
    setEmbyFormUserAgent(target.userAgent || '');
    setEmbyFormDirectLibrary(Boolean(target.directLibrary));
    setEmbyFormDirectPlayback(Boolean(target.directPlayback));
    setEmbyFormPrimaryProxyMode(normalizeRouteProxyMode(target.primaryProxyMode));
    setEmbyFormBackupLines(sanitizeBackupLines(target.backupLines));
    setEmbyFormError(null);
    setShowEmbyFormPass(false);
    setEmbyFormTestResult(null);
    setConfirmedEmbyFormUa(null);
    setUaRiskPrompt(null);
    setIsAddingEmby(false);
    setSearchParams({ tab: 'servers' }, { replace: true });
  }, [searchParams, embyServers, setSearchParams]);

  const currentEmbyServer = embyServers.find((s) => s.id === currentServerId) || embyServers[0] || null;

  // 密码可见性切换
  const togglePasswordReveal = (id: string) => {
    setRevealedPasswords((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const needsEmbyUaRiskConfirm = (targetUa: string, originalUa?: string): boolean => {
    const clean = targetUa.trim();
    if (!isCustomClientUserAgent(clean)) return false;
    if (clean === (originalUa || '').trim()) return false;
    if (clean === (confirmedEmbyFormUa || '').trim()) return false;
    return true;
  };

  const handleSelectEmbyUaPreset = (presetValue: string) => {
    const clean = presetValue.trim();
    if (clean === embyFormUserAgent.trim()) return;
    if (needsEmbyUaRiskConfirm(clean, editingEmbyServer?.userAgent)) {
      setUaRiskPrompt({
        targetUa: clean,
        onConfirmAction: () => {
          setConfirmedEmbyFormUa(clean);
          setEmbyFormUserAgent(clean);
        },
      });
      return;
    }
    setEmbyFormUserAgent(presetValue);
  };

  // 根据快照解析当前 Store 中最新的目标服务器（避免启动/后台同步触发规范 ID 收敛后按旧 ID 更新静默失效）
  const resolveLiveEditingServer = (snapshot: SavedServer): SavedServer | undefined => {
    const latestList = useAuthStore.getState().servers;
    const byId = latestList.find((s) => s.id === snapshot.id);
    if (byId) return byId;
    const key = getEmbyServerSemanticKey(snapshot);
    return latestList.find((s) => getEmbyServerSemanticKey(s) === key);
  };

  // 保存 Emby 表单
  const executeSaveEmbyServer = async () => {
    if (!embyFormUrl.trim() || !embyFormUser.trim()) {
      setEmbyFormError('请填写完整的服务器地址和用户名');
      return;
    }

    setEmbyTesting(true);
    setEmbyFormError(null);

    const cleanUrl = normalizeServerUrl(embyFormUrl);
    const cleanUser = embyFormUser.trim();
    const cleanUa = embyFormUserAgent.trim() || undefined;
    const cleanBackupLines = sanitizeBackupLines(embyFormBackupLines);
    const initialLiveTarget = editingEmbyServer
      ? resolveLiveEditingServer(editingEmbyServer) || editingEmbyServer
      : null;
    const formProxy = resolveLineProxyPolicy(
      embyFormPrimaryProxyMode,
      { directLibrary: embyFormDirectLibrary, proxyConfig: initialLiveTarget?.proxyConfig },
      globalProxyConfig,
      'library'
    ).proxyConfig;

    if (initialLiveTarget) {
      const urlChanged = getServerPrimaryUrl(initialLiveTarget) !== cleanUrl;
      const userChanged = initialLiveTarget.username.trim() !== cleanUser;
      const passwordChanged =
        initialLiveTarget.password === undefined
          ? embyFormPass.length > 0
          : embyFormPass !== initialLiveTarget.password;
      const needReauth =
        !initialLiveTarget.accessToken || urlChanged || userChanged || passwordChanged;

      // 仅修改显示名称、User-Agent、直连选项或备用线路时直接就地更新，不强制重新登录（不自动换取新会话令牌）
      if (!needReauth) {
        const directLibChanged = Boolean(initialLiveTarget.directLibrary) !== embyFormDirectLibrary;
        const uaChanged = (initialLiveTarget.userAgent || '').trim() !== (cleanUa || '');
        const lineConfigChanged =
          normalizeRouteProxyMode(initialLiveTarget.primaryProxyMode) !== embyFormPrimaryProxyMode ||
          JSON.stringify(sanitizeBackupLines(initialLiveTarget.backupLines)) !==
            JSON.stringify(cleanBackupLines);
        updateEmbyServer(initialLiveTarget.id, {
          name: embyFormName.trim() || initialLiveTarget.name || 'Emby Server',
          primaryUrl: cleanUrl,
          primaryProxyMode: embyFormPrimaryProxyMode,
          backupLines: cleanBackupLines,
          userAgent: cleanUa,
          directLibrary: embyFormDirectLibrary,
          directPlayback: embyFormDirectPlayback,
        });
        if (
          (directLibChanged || uaChanged || lineConfigChanged) &&
          initialLiveTarget.id === currentServerId
        ) {
          clearMediaCache();
        }
        setEmbyTesting(false);
        setIsAddingEmby(false);
        setEditingEmbyServer(null);
        setConfirmedEmbyFormUa(null);
        return;
      }
    }

    let authRes;
    const authStartTime = performance.now();

    try {
      authRes = await authenticateByName(cleanUrl, cleanUser, embyFormPass, {
        userAgent: embyFormUserAgent.trim(),
        proxy: formProxy,
      });
    } catch (err: any) {
      console.warn('保存服务器时连通验证失败，但仍然记录', err);
    }
    const saveLatencyMs = authRes ? Math.max(1, Math.round(performance.now() - authStartTime)) : undefined;
    const nowTs = Date.now();

    if (editingEmbyServer) {
      // 异步校验完成后重新按 ID / 语义键解析最新条目，避免后台同步收敛 ID 导致更新静默丢失
      const liveTarget = resolveLiveEditingServer(editingEmbyServer);
      const refTarget = liveTarget || editingEmbyServer;
      const urlChanged = getServerPrimaryUrl(refTarget) !== cleanUrl;
      const nextPassword =
        refTarget.password === undefined && !embyFormPass ? undefined : embyFormPass;
      if (liveTarget) {
        updateEmbyServer(liveTarget.id, {
          name: embyFormName.trim() || 'Emby Server',
          url: cleanUrl,
          primaryUrl: cleanUrl,
          primaryProxyMode: embyFormPrimaryProxyMode,
          backupLines: cleanBackupLines,
          username: cleanUser,
          password: nextPassword,
          userAgent: cleanUa,
          directLibrary: embyFormDirectLibrary,
          directPlayback: embyFormDirectPlayback,
          userId: authRes?.User?.Id ?? (urlChanged ? '' : liveTarget.userId),
          accessToken: authRes?.AccessToken ?? (urlChanged ? '' : liveTarget.accessToken),
          lastTestOk: !!authRes,
          lastLatencyMs: saveLatencyMs,
          lastTestError: authRes ? undefined : '连接或登录校验未通过',
          lastTestAt: nowTs,
          primaryLastTestOk: !!authRes,
          primaryLastLatencyMs: saveLatencyMs,
          primaryLastTestError: authRes ? undefined : '连接或登录校验未通过',
          primaryLastTestAt: nowTs,
        });
        if (liveTarget.id === useAuthStore.getState().currentServerId) {
          clearMediaCache();
        }
      } else {
        addOrUpdateServer({
          id: refTarget.id || crypto.randomUUID(),
          name: embyFormName.trim() || 'Emby Server',
          url: cleanUrl,
          primaryUrl: cleanUrl,
          primaryProxyMode: embyFormPrimaryProxyMode,
          backupLines: cleanBackupLines,
          userId: authRes?.User?.Id ?? (urlChanged ? '' : refTarget.userId),
          username: cleanUser,
          accessToken: authRes?.AccessToken ?? (urlChanged ? '' : refTarget.accessToken),
          password: nextPassword,
          userAgent: cleanUa,
          directLibrary: embyFormDirectLibrary,
          directPlayback: embyFormDirectPlayback,
          lastTestOk: !!authRes,
          lastLatencyMs: saveLatencyMs,
          lastTestError: authRes ? undefined : '连接或登录校验未通过',
          lastTestAt: nowTs,
          primaryLastTestOk: !!authRes,
          primaryLastLatencyMs: saveLatencyMs,
          primaryLastTestError: authRes ? undefined : '连接或登录校验未通过',
          primaryLastTestAt: nowTs,
        });
        clearMediaCache();
      }
    } else {
      addOrUpdateServer({
        id: crypto.randomUUID(),
        name: embyFormName.trim() || 'Emby Server',
        url: cleanUrl,
        primaryUrl: cleanUrl,
        primaryProxyMode: embyFormPrimaryProxyMode,
        backupLines: cleanBackupLines,
        userId: authRes?.User?.Id || 'pending-auth',
        username: cleanUser,
        accessToken: authRes?.AccessToken || '',
        password: embyFormPass,
        userAgent: cleanUa,
        directLibrary: embyFormDirectLibrary,
        directPlayback: embyFormDirectPlayback,
        lastTestOk: !!authRes,
        lastLatencyMs: saveLatencyMs,
        lastTestError: authRes ? undefined : '连接或登录校验未通过',
        lastTestAt: nowTs,
        primaryLastTestOk: !!authRes,
        primaryLastLatencyMs: saveLatencyMs,
        primaryLastTestError: authRes ? undefined : '连接或登录校验未通过',
        primaryLastTestAt: nowTs,
      });
      clearMediaCache();
    }

    setEmbyTesting(false);
    setIsAddingEmby(false);
    setEditingEmbyServer(null);
    setShowEmbyFormPass(false);
    setEmbyFormTestResult(null);
    setConfirmedEmbyFormUa(null);
  };

  const handleSaveEmbyServer = (e: React.FormEvent) => {
    e.preventDefault();
    if (!embyFormUrl.trim() || !embyFormUser.trim()) {
      setEmbyFormError('请填写完整的服务器地址和用户名');
      return;
    }
    if (needsEmbyUaRiskConfirm(embyFormUserAgent, editingEmbyServer?.userAgent)) {
      const clean = embyFormUserAgent.trim();
      setUaRiskPrompt({
        targetUa: clean,
        onConfirmAction: () => {
          setConfirmedEmbyFormUa(clean);
          void executeSaveEmbyServer();
        },
      });
      return;
    }
    void executeSaveEmbyServer();
  };

  // 单台 Emby 服务器延迟与通断探测
  const handleTestEmbyServer = async (server: SavedServer) => {
    setTestingEmbyServerIds((prev) => ({ ...prev, [server.id]: true }));
    const startTime = performance.now();
    try {
      await testServerConnection(normalizeServerUrl(server.url), {
        userAgent: server.userAgent ?? '',
        proxy: getServerLibraryProxyConfig(server),
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - startTime));
      updateEmbyServer(server.id, {
        lastTestOk: true,
        lastLatencyMs: latencyMs,
        lastTestError: undefined,
        lastTestAt: Date.now(),
      });
    } catch (err: any) {
      updateEmbyServer(server.id, {
        lastTestOk: false,
        lastLatencyMs: undefined,
        lastTestError: err?.message || '连接失败或超时',
        lastTestAt: Date.now(),
      });
    } finally {
      setTestingEmbyServerIds((prev) => {
        const next = { ...prev };
        delete next[server.id];
        return next;
      });
    }
  };

  // 全部 Emby 服务器并行测速
  const handleTestAllEmbyServers = async () => {
    if (testingAllEmby || embyServers.length === 0) return;
    setTestingAllEmby(true);
    try {
      await Promise.allSettled(embyServers.map((srv) => handleTestEmbyServer(srv)));
    } finally {
      setTestingAllEmby(false);
    }
  };

  // 新增/编辑表单内测试连接（测速 + 可选账号校验）
  const executeTestEmbyFormConnection = async () => {
    const rawUrl = embyFormUrl.trim();
    if (!rawUrl) {
      setEmbyFormTestResult({ ok: false, text: '请先填写服务器地址' });
      return;
    }

    const cleanUrl = normalizeServerUrl(rawUrl);
    const cleanUser = embyFormUser.trim();
    const explicitUa = embyFormUserAgent.trim();
    const proxyCfg = resolveLineProxyPolicy(
      embyFormPrimaryProxyMode,
      { directLibrary: embyFormDirectLibrary, proxyConfig: editingEmbyServer?.proxyConfig },
      globalProxyConfig,
      'library'
    ).proxyConfig;

    setEmbyTesting(true);
    setEmbyFormTestResult(null);
    const startTime = performance.now();

    try {
      const info = await testServerConnection(cleanUrl, {
        userAgent: explicitUa,
        proxy: proxyCfg,
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - startTime));
      const serverLabel = info.ServerName || cleanUrl;

      if (!cleanUser) {
        setEmbyFormTestResult({
          ok: true,
          text: `服务器可达 · ${serverLabel} · ${latencyMs} ms（未填写账号，跳过登录验证）`,
        });
        return;
      }

      try {
        await authenticateByName(cleanUrl, cleanUser, embyFormPass, {
          userAgent: explicitUa,
          proxy: proxyCfg,
        });
        setEmbyFormTestResult({
          ok: true,
          text: `服务器可达 · ${serverLabel} · ${latencyMs} ms，登录校验通过`,
        });
      } catch (authErr: any) {
        setEmbyFormTestResult({
          ok: false,
          text: `服务器可达 · ${serverLabel} · ${latencyMs} ms，但登录校验失败：${
            authErr?.message || '账号或密码错误'
          }`,
        });
      }
    } catch (err: any) {
      setEmbyFormTestResult({
        ok: false,
        text: `无法连接到服务器：${err?.message || '请检查地址、端口或网络代理'}`,
      });
    } finally {
      setEmbyTesting(false);
    }
  };

  const handleTestEmbyFormConnection = () => {
    const rawUrl = embyFormUrl.trim();
    if (!rawUrl) {
      setEmbyFormTestResult({ ok: false, text: '请先填写服务器地址' });
      return;
    }
    if (needsEmbyUaRiskConfirm(embyFormUserAgent, editingEmbyServer?.userAgent)) {
      const clean = embyFormUserAgent.trim();
      setUaRiskPrompt({
        targetUa: clean,
        onConfirmAction: () => {
          setConfirmedEmbyFormUa(clean);
          void executeTestEmbyFormConnection();
        },
      });
      return;
    }
    void executeTestEmbyFormConnection();
  };

  return (
    <>
            <div className="space-y-6">
              <div className="flex items-center justify-between border-b border-white/10 pb-4">
                <div>
                  <h2 className="text-base font-bold text-white">Emby / Jellyfin 服务器管理</h2>
                  <p className="text-xs text-gray-400 mt-0.5">
                    管理多个 Emby / Jellyfin 服务器并检测连接状态
                  </p>
                </div>
                {!isAddingEmby && !editingEmbyServer && (
                  <div className="flex items-center space-x-2">
                    {embyServers.length > 0 && (
                      <>
                        <button
                          type="button"
                          onClick={handleTestAllEmbyServers}
                          disabled={testingAllEmby}
                          className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-gray-200 hover:text-white text-xs font-medium transition cursor-pointer disabled:opacity-50"
                          title="并发测试全部服务器连接延迟"
                        >
                          {testingAllEmby ? (
                            <RefreshCw className="w-3.5 h-3.5 animate-spin text-primary" />
                          ) : (
                            <Activity className="w-3.5 h-3.5 text-primary" />
                          )}
                          <span>{testingAllEmby ? '测延迟中...' : '全部测延迟'}</span>
                        </button>
                        <BatchServersSpeedTestButton servers={embyServers} />
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setEmbyFormName('');
                        setEmbyFormUrl('');
                        setEmbyFormUser('');
                        setEmbyFormPass('');
                        setEmbyFormUserAgent('');
                        setEmbyFormDirectLibrary(false);
                        setEmbyFormDirectPlayback(false);
                        setEmbyFormPrimaryProxyMode('follow');
                        setEmbyFormBackupLines([]);
                        setEmbyFormError(null);
                        setShowEmbyFormPass(false);
                        setEmbyFormTestResult(null);
                        setConfirmedEmbyFormUa(null);
                        setIsAddingEmby(true);
                      }}
                      className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-primary hover:bg-primary/90 text-white text-xs font-medium transition cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>添加服务器</span>
                    </button>
                  </div>
                )}
              </div>

              {/* 流媒体下载测速参数设置（测速时长默认 60s，可选流量上限） */}
              <StreamSpeedTestSettingsBar />

              {/* 流媒体测速实时进度横幅 */}
              {!isAddingEmby && !editingEmbyServer && <ActiveServersSpeedBanner />}

              {/* 多端同步状态提示（修改服务器密码/线路后及时反馈远端同步状态或一键补同步） */}
              {syncStore.enabled &&
                (syncStore.isSyncing ||
                  syncStore.lastSyncStatus === 'error' ||
                  !syncStore.autoSyncOnChange) && (() => {
                  const bannerText = syncStore.isSyncing
                    ? '正在将最新服务器与密码变更同步至远端…'
                    : syncStore.lastSyncStatus === 'error'
                    ? `上次远端同步失败（${syncStore.lastSyncMessage || '请检查网络或配置'}），本机新密码仍已保留`
                    : '已启用配置同步，但未开启「变更时自动同步」，修改密码后需手动同步才会写入远端';
                  return (
                    <div
                      className={`rounded-xl px-3.5 py-2.5 border text-xs flex flex-wrap items-center justify-between gap-2 ${
                        syncStore.isSyncing
                          ? 'bg-primary/10 border-primary/25 text-sky-300'
                          : syncStore.lastSyncStatus === 'error'
                          ? 'bg-red-500/10 border-red-500/25 text-red-300'
                          : 'bg-amber-500/10 border-amber-500/25 text-amber-300'
                      }`}
                    >
                      <div className="flex items-center space-x-2 min-w-0">
                        {syncStore.isSyncing ? (
                          <RefreshCw className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
                        ) : (
                          <Cloud className="w-3.5 h-3.5 flex-shrink-0" />
                        )}
                        <span className="truncate" title={bannerText}>
                          {bannerText}
                        </span>
                      </div>
                      {!syncStore.isSyncing && (
                        <div className="flex items-center space-x-2 flex-shrink-0">
                          {!syncStore.autoSyncOnChange && (
                            <button
                              type="button"
                              onClick={() => {
                                syncStore.updateSyncConfig({ autoSyncOnChange: true });
                                void syncStore.syncNow('smart_merge');
                              }}
                              className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition cursor-pointer"
                            >
                              开启自动同步并推送
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void syncStore.syncNow('smart_merge')}
                            className="px-2.5 py-1 rounded-lg bg-primary/80 hover:bg-primary text-white text-[11px] font-medium transition cursor-pointer"
                          >
                            {syncStore.lastSyncStatus === 'error' ? '重试同步' : '立即同步'}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })()}

              {/* 新增或编辑表单 */}
              {(isAddingEmby || editingEmbyServer) && (
                <form
                  onSubmit={handleSaveEmbyServer}
                  className="bg-black/30 border border-white/10 rounded-xl p-4 space-y-4"
                >
                  <h3 className="text-sm font-semibold text-white">
                    {editingEmbyServer ? '编辑服务器' : '添加新服务器'}
                  </h3>
                  {embyFormError && (
                    <div className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 p-2.5 rounded-lg">
                      {embyFormError}
                    </div>
                  )}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="text-[11px] text-gray-400 block mb-1">服务器名称</label>
                      <input
                        type="text"
                        value={embyFormName}
                        onChange={(e) => setEmbyFormName(e.target.value)}
                        placeholder="如：家中 NAS、影音库"
                        className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-gray-400 block mb-1">
                        服务地址 (含端口与 http/https)
                      </label>
                      <input
                        type="text"
                        value={embyFormUrl}
                        onChange={(e) => setEmbyFormUrl(e.target.value)}
                        placeholder="如：http://192.168.1.100:8096"
                        className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-gray-400 block mb-1">用户名</label>
                      <input
                        type="text"
                        value={embyFormUser}
                        onChange={(e) => setEmbyFormUser(e.target.value)}
                        placeholder="登录账号"
                        className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-gray-400 block mb-1">密码</label>
                      <div className="relative flex items-center">
                        <input
                          type={showEmbyFormPass ? 'text' : 'password'}
                          value={embyFormPass}
                          onChange={(e) => setEmbyFormPass(e.target.value)}
                          placeholder="密码（保存在本地方便免密重连）"
                          className="w-full px-3 pr-9 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                        />
                        <button
                          type="button"
                          onClick={() => setShowEmbyFormPass((v) => !v)}
                          className="absolute right-2 p-1 rounded-md text-gray-400 hover:text-white hover:bg-white/10 transition cursor-pointer"
                          title={showEmbyFormPass ? '隐藏密码' : '查看密码'}
                        >
                          {showEmbyFormPass ? (
                            <EyeOff className="w-3.5 h-3.5" />
                          ) : (
                            <Eye className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-[11px] text-gray-400 flex items-center gap-1.5">
                      <span>自定义 User-Agent（可选）</span>
                      <InfoHint
                        align="left"
                        content="部分公益服或 CDN 可能会拦截默认请求头，遇到无法加载时可在此自定义。"
                      />
                    </label>
                    <input
                      type="text"
                      value={embyFormUserAgent}
                      onChange={(e) => setEmbyFormUserAgent(e.target.value)}
                      placeholder={`留空默认: ${DEFAULT_EMBY_USER_AGENT}`}
                      className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white font-mono placeholder-gray-500 focus:outline-none focus:border-primary"
                    />
                    <div className="flex flex-wrap gap-1.5">
                      {EMBY_USER_AGENT_PRESETS.map((preset) => {
                        const isSelected = embyFormUserAgent.trim() === preset.value;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => handleSelectEmbyUaPreset(preset.value)}
                            className={`px-2 py-1 rounded-lg text-[11px] border transition cursor-pointer ${
                              isSelected
                                ? 'bg-primary/20 border-primary/50 text-primary font-medium'
                                : 'bg-white/5 border-white/10 text-gray-400 hover:text-white hover:bg-white/10'
                            }`}
                            title={preset.value || DEFAULT_EMBY_USER_AGENT}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-[11px] text-amber-300/80 leading-relaxed">
                      风险提示：模拟其他客户端可能违反部分服务器规则并导致封号；程序绝不会自动为您切换 UA。
                    </p>
                  </div>

                  <div className="space-y-2 pt-1">
                    <div className="flex items-center gap-1.5 text-[11px] text-gray-400">
                      <span>强制直连（不走代理）</span>
                      <InfoHint
                        align="left"
                        content="开启后对应连接将跳过全局或系统代理，适合局域网或无需代理的服务器。"
                      />
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                      <div className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl bg-white/[0.04] border border-white/10">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs font-medium text-gray-200 truncate">媒体库直连</span>
                          <InfoHint
                            align="left"
                            content="浏览媒体库、搜索、加载海报封面与测试连接时不使用代理。"
                          />
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={embyFormDirectLibrary}
                          onClick={() => setEmbyFormDirectLibrary((v) => !v)}
                          className={`relative w-10 h-5 flex-shrink-0 rounded-full transition cursor-pointer ${
                            embyFormDirectLibrary ? 'bg-primary' : 'bg-black/20 dark:bg-white/15'
                          }`}
                          title="媒体库强制直连"
                        >
                          <span
                            className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${
                              embyFormDirectLibrary ? 'translate-x-5' : 'translate-x-0'
                            }`}
                          />
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl bg-white/[0.04] border border-white/10">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs font-medium text-gray-200 truncate">视频播放直连</span>
                          <InfoHint
                            align="left"
                            content="播放视频与预加载下一集时不使用代理。"
                          />
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={embyFormDirectPlayback}
                          onClick={() => setEmbyFormDirectPlayback((v) => !v)}
                          className={`relative w-10 h-5 flex-shrink-0 rounded-full transition cursor-pointer ${
                            embyFormDirectPlayback ? 'bg-primary' : 'bg-black/20 dark:bg-white/15'
                          }`}
                          title="视频播放强制直连"
                        >
                          <span
                            className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${
                              embyFormDirectPlayback ? 'translate-x-5' : 'translate-x-0'
                            }`}
                          />
                        </button>
                      </div>
                    </div>
                  </div>

                  {(() => {
                    const primaryLine = editingEmbyServer
                      ? getServerAllLines(editingEmbyServer)[0]
                      : undefined;
                    return (
                      <BackupLinesEditor
                        variant="settings"
                        primaryUrl={embyFormUrl}
                        primaryProxyMode={embyFormPrimaryProxyMode}
                        onPrimaryProxyModeChange={setEmbyFormPrimaryProxyMode}
                        backupLines={embyFormBackupLines}
                        onBackupLinesChange={setEmbyFormBackupLines}
                        serverContext={{
                          serverId: editingEmbyServer?.id,
                          userId: editingEmbyServer?.userId,
                          accessToken: editingEmbyServer?.accessToken,
                          directLibrary: embyFormDirectLibrary,
                          directPlayback: embyFormDirectPlayback,
                          proxyConfig: editingEmbyServer?.proxyConfig,
                          userAgent: embyFormUserAgent.trim() || undefined,
                          primaryLastMaxSpeedBps: primaryLine?.lastMaxSpeedBps,
                          primaryLastAvgSpeedBps: primaryLine?.lastAvgSpeedBps,
                          primaryLastSpeedSampleTitle: primaryLine?.lastSpeedSampleTitle,
                          primaryLastSpeedTestError: primaryLine?.lastSpeedTestError,
                        }}
                      />
                    );
                  })()}

                  {embyFormTestResult && (
                    <div
                      className={`text-xs p-2.5 rounded-lg border flex items-start space-x-2 ${
                        embyFormTestResult.ok
                          ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                          : 'bg-amber-500/10 border-amber-500/25 text-amber-300'
                      }`}
                    >
                      {embyFormTestResult.ok ? (
                        <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                      ) : (
                        <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                      )}
                      <span>{embyFormTestResult.text}</span>
                    </div>
                  )}

                  <div className="flex items-center justify-between pt-2">
                    <button
                      type="button"
                      onClick={handleTestEmbyFormConnection}
                      disabled={embyTesting}
                      className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-gray-200 hover:text-white text-xs font-medium transition cursor-pointer flex items-center space-x-1.5 disabled:opacity-50"
                    >
                      {embyTesting ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin text-primary" />
                      ) : (
                        <Activity className="w-3.5 h-3.5 text-primary" />
                      )}
                      <span>{embyTesting ? '正在测试...' : '测试连接'}</span>
                    </button>

                    <div className="flex items-center space-x-2">
                      <button
                        type="button"
                        onClick={() => {
                          setIsAddingEmby(false);
                          setEditingEmbyServer(null);
                          setShowEmbyFormPass(false);
                          setConfirmedEmbyFormUa(null);
                          setEmbyFormTestResult(null);
                        }}
                        className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300 text-xs transition cursor-pointer"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        disabled={embyTesting}
                        className="px-4 py-1.5 rounded-xl bg-primary hover:bg-primary/90 text-white text-xs font-medium transition cursor-pointer flex items-center space-x-1.5 disabled:opacity-50"
                      >
                        {embyTesting && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                        <span>保存服务器</span>
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {/* 服务器列表卡片 */}
              <div className="space-y-3">
                {embyServers.map((server) => {
                  const isCurrent = server.id === currentServerId;
                  const isPassRevealed = !!revealedPasswords[server.id];
                  const isTestingRow = !!testingEmbyServerIds[server.id];
                  return (
                    <div
                      key={server.id}
                      className={`p-4 rounded-xl border transition ${
                        isCurrent
                          ? 'bg-primary/10 border-primary/40'
                          : 'bg-white/5 border-white/10 hover:border-white/20'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center space-x-3 min-w-0">
                          <span
                            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                              isTestingRow
                                ? 'bg-primary animate-pulse'
                                : server.lastTestOk === false
                                ? 'bg-amber-400'
                                : server.lastTestOk === true
                                ? 'bg-emerald-400'
                                : 'bg-gray-500'
                            }`}
                          />
                          <div className="min-w-0">
                            <div className="flex items-center flex-wrap gap-2">
                              <h3 className="text-sm font-semibold text-white">{server.name}</h3>
                              {isCurrent && (
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-primary/30 text-primary font-medium">
                                  当前活跃
                                </span>
                              )}
                              {isTestingRow ? (
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 border border-sky-500/30 text-sky-300 font-mono">
                                  测速中...
                                </span>
                              ) : server.lastTestOk === true ? (
                                server.lastLatencyMs !== undefined ? (
                                  <span
                                    className={`text-[10px] px-2 py-0.5 rounded-full border font-mono tabular-nums ${
                                      server.lastLatencyMs < 150
                                        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                                        : server.lastLatencyMs < 400
                                        ? 'bg-sky-500/15 border-sky-500/30 text-sky-300'
                                        : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                                    }`}
                                    title="最近一次连通测速延迟"
                                  >
                                    {server.lastLatencyMs} ms
                                  </span>
                                ) : (
                                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                                    连接正常
                                  </span>
                                )
                              ) : server.lastTestOk === false ? (
                                <span
                                  className="text-[10px] px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/30 text-red-300"
                                  title={server.lastTestError || '连接失败或超时'}
                                >
                                  离线
                                </span>
                              ) : null}
                              <ServerRowSpeedBadge server={server} />
                              {hasBackupLines(server) && (() => {
                                const activeLine = getActiveServerLine(server);
                                return (
                                  <span
                                    className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 border border-sky-500/30 text-sky-300 font-medium"
                                    title="当前激活线路与已配置备用线路数"
                                  >
                                    {activeLine ? `${activeLine.name} · ` : ''}
                                    {sanitizeBackupLines(server.backupLines).length} 条备用
                                  </span>
                                );
                              })()}
                            </div>
                            <div className="text-xs text-gray-400 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono">
                              <span>{server.url}</span>
                              <span className="text-gray-500">·</span>
                              <span>账号: {server.username}</span>
                              <span className="text-gray-500">·</span>
                              {server.password ? (
                                <span className="inline-flex items-center">
                                  <span>
                                    密码: {isPassRevealed ? server.password : '••••••'}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => togglePasswordReveal(server.id)}
                                    className="text-gray-400 hover:text-white inline-flex items-center ml-1.5 p-0.5 rounded hover:bg-white/10 transition cursor-pointer"
                                    title={isPassRevealed ? '隐藏密码' : '查看密码'}
                                  >
                                    {isPassRevealed ? (
                                      <EyeOff className="w-3.5 h-3.5" />
                                    ) : (
                                      <Eye className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                </span>
                              ) : (
                                <span className="text-gray-500">密码: 未保存</span>
                              )}
                              {server.userAgent && (
                                <>
                                  <span className="text-gray-500">·</span>
                                  <span
                                    className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/25 text-[10px] font-sans"
                                    title={server.userAgent}
                                  >
                                    自定义 UA
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center space-x-2 shrink-0">
                          {!isCurrent && (
                            <button
                              type="button"
                              onClick={() => {
                                clearMediaCache();
                                setCurrentServer(server.id);
                                window.dispatchEvent(
                                  new CustomEvent('nocta:toast', {
                                    detail: {
                                      message: `已切换当前服务器为「${server.name}」`,
                                      type: 'success',
                                    },
                                  })
                                );
                              }}
                              className="px-2.5 py-1.5 rounded-lg bg-primary/15 hover:bg-primary/25 border border-primary/30 text-[11px] font-medium text-primary transition cursor-pointer"
                              title="切换为当前使用的 Emby 服务器"
                            >
                              设为当前
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setHostsModalServer(server)}
                            className="px-2 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 hover:text-primary transition cursor-pointer flex items-center space-x-1 text-[11px]"
                            title="查看已收集域名与生成代理分流规则"
                          >
                            <Globe className="w-3.5 h-3.5" />
                            <ServerHostsCount serverId={server.id} />
                          </button>

                          <button
                            type="button"
                            onClick={() => handleTestEmbyServer(server)}
                            disabled={isTestingRow}
                            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-400 hover:text-primary transition cursor-pointer disabled:opacity-50"
                            title="测试连接延迟"
                          >
                            {isTestingRow ? (
                              <RefreshCw className="w-3.5 h-3.5 animate-spin text-primary" />
                            ) : (
                              <Activity className="w-3.5 h-3.5" />
                            )}
                          </button>
                          <ServerRowSpeedButton server={server} />
                          <button
                            type="button"
                            onClick={() => {
                              setEditingEmbyServer(server);
                              setEmbyFormName(server.name);
                              setEmbyFormUrl(getServerPrimaryUrl(server));
                              setEmbyFormUser(server.username);
                              setEmbyFormPass(server.password || '');
                              setEmbyFormUserAgent(server.userAgent || '');
                              setEmbyFormDirectLibrary(Boolean(server.directLibrary));
                              setEmbyFormDirectPlayback(Boolean(server.directPlayback));
                              setEmbyFormPrimaryProxyMode(normalizeRouteProxyMode(server.primaryProxyMode));
                              setEmbyFormBackupLines(sanitizeBackupLines(server.backupLines));
                              setEmbyFormError(null);
                              setShowEmbyFormPass(false);
                              setEmbyFormTestResult(null);
                              setConfirmedEmbyFormUa(null);
                              setConfirmingDeleteServerId(null);
                              setIsAddingEmby(false);
                            }}
                            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-400 hover:text-white transition cursor-pointer"
                            title="编辑"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                          {confirmingDeleteServerId === server.id ? (
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => {
                                  if (server.id === currentServerId) {
                                    clearMediaCache();
                                  }
                                  removeEmbyServer(server.id);
                                  setConfirmingDeleteServerId(null);
                                  window.dispatchEvent(
                                    new CustomEvent('nocta:toast', {
                                      detail: {
                                        message: `已移除服务器「${server.name}」`,
                                        type: 'info',
                                      },
                                    })
                                  );
                                }}
                                className="px-2 py-1 rounded-lg bg-red-500/80 hover:bg-red-500 text-white text-[11px] font-medium transition cursor-pointer"
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmingDeleteServerId(null)}
                                className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-300 text-[11px] transition cursor-pointer"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmingDeleteServerId(server.id)}
                              className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-gray-400 hover:text-red-400 transition cursor-pointer"
                              title="删除服务器"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="mt-3 pt-2.5 border-t border-white/5 flex flex-wrap items-center gap-x-5 gap-y-2">
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] text-gray-400">媒体库直连</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={Boolean(server.directLibrary)}
                            onClick={() => {
                              updateEmbyServer(server.id, { directLibrary: !server.directLibrary });
                              if (isCurrent) {
                                clearMediaCache();
                              }
                            }}
                            className={`relative w-9 h-5 flex-shrink-0 rounded-full transition cursor-pointer ${
                              server.directLibrary ? 'bg-primary' : 'bg-black/20 dark:bg-white/15'
                            }`}
                            title="切换该服务器媒体库强制直连（不走代理）"
                          >
                            <span
                              className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${
                                server.directLibrary ? 'translate-x-4' : 'translate-x-0'
                              }`}
                            />
                          </button>
                        </div>

                        <div className="flex items-center gap-2">
                          <span className="text-[11px] text-gray-400">视频播放直连</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={Boolean(server.directPlayback)}
                            onClick={() =>
                              updateEmbyServer(server.id, { directPlayback: !server.directPlayback })
                            }
                            className={`relative w-9 h-5 flex-shrink-0 rounded-full transition cursor-pointer ${
                              server.directPlayback ? 'bg-primary' : 'bg-black/20 dark:bg-white/15'
                            }`}
                            title="切换该服务器视频播放强制直连（不走代理）"
                          >
                            <span
                              className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${
                                server.directPlayback ? 'translate-x-4' : 'translate-x-0'
                              }`}
                            />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
      <EmbyHostsModal
        isOpen={Boolean(hostsModalServer)}
        onClose={() => setHostsModalServer(null)}
        server={hostsModalServer}
      />

      <CustomUaRiskModal
        isOpen={uaRiskPrompt !== null}
        targetUserAgent={uaRiskPrompt?.targetUa || ''}
        targetClientName={resolveEmbyClientName(uaRiskPrompt?.targetUa || undefined)}
        onCancel={() => setUaRiskPrompt(null)}
        onConfirm={() => {
          const action = uaRiskPrompt?.onConfirmAction;
          setUaRiskPrompt(null);
          action?.();
        }}
      />
    </>
  );
};
