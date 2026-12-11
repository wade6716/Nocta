import React, { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowLeft,
  Server,
  MessagesSquare,
  Sliders,
  PlaySquare,
  Globe,
  Info,
  Plus,
  Trash2,
  Edit2,
  Check,
  CheckCircle2,
  AlertCircle,
  Eye,
  EyeOff,
  Activity,
  Zap,
  RefreshCw,
  ExternalLink,
  Shield,
  Palette,
  Volume2,
  Cpu,
  FolderSync,
  Download,
  Upload,
  Copy,
  Lock,
  Unlock,
  FileText,
  CheckCheck,
  HardDrive,
  Cloud,
  Network,
  ShieldCheck,
  ArrowUpDown,
  FolderOpen,
  X,
  SkipForward,
  Clock,
  RotateCcw,
  Sparkles,
  Headphones,
  Sun,
  Moon,
  Monitor,
} from 'lucide-react';
import { useAuthStore, SavedServer, getServerLibraryProxyConfig } from '../stores/useAuthStore';
import { useDanmuStore, DanmuServerEntry } from '../stores/useDanmuStore';
import { usePlayerStore, DanmakuColorMode } from '../stores/usePlayerStore';
import { useEmbyHostsStore } from '../stores/useEmbyHostsStore';
import { useThemeStore, ThemeMode } from '../stores/useThemeStore';
import { EmbyHostsModal } from '../components/settings/EmbyHostsModal';
import { BackupLinesEditor } from '../components/settings/BackupLinesEditor';
import {
  ActiveServersSpeedBanner,
  BatchServersSpeedTestButton,
  ServerRowSpeedBadge,
  ServerRowSpeedButton,
  StreamSpeedTestSettingsBar,
} from '../components/settings/StreamSpeedTestControls';
import { CrossServerSyncPanel } from '../components/settings/CrossServerSyncPanel';
import { InfoHint } from '../components/common/InfoHint';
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
} from '../utils/serverLines';
import {
  BUFFER_DURATION_PRESETS_SEC,
  MEMORY_CAP_PRESETS_MB,
  PRELOAD_TRIGGER_MODE_OPTIONS,
  TRIGGER_BUFFER_PRESETS_SEC,
  TRIGGER_PROGRESS_PRESETS_PCT,
  TRIGGER_REMAINING_PRESETS_SEC,
  formatMemoryCapLabel,
  formatMinutesLabel,
  formatShortMinutesLabel,
} from '../player/preloadUtils';
import { useMediaStore } from '../stores/useMediaStore';
import { useSyncStore, SyncProviderType } from '../stores/useSyncStore';
import {
  formatUpdateBytes,
  formatUpdateSpeed,
  hasUnignoredUpdate,
  useUpdaterStore,
} from '../stores/useUpdaterStore';
import { getEmbyServerSemanticKey } from '../services/configMerge';
import {
  exportLocalConfig,
  parseBackupPayload,
  applyConfigToStores,
  downloadBackupFile,
  revealBackupInFileManager,
  copyBackupToClipboard,
  NoctaBackupPayload,
  BackupFileDownloadResult,
  ConfigStats,
} from '../services/configBackupService';
import {
  testServerConnection,
  authenticateByName,
  normalizeServerUrl,
  DEFAULT_EMBY_USER_AGENT,
  EMBY_USER_AGENT_PRESETS,
  isCustomClientUserAgent,
  resolveEmbyClientName,
} from '../api/embyClient';
import { CustomUaRiskModal } from '../components/common/CustomUaRiskModal';
import { ProxyConfig, ProxyType, formatHttpErrorMessage } from '../api/http';
import { ReleaseNotesContent } from '../components/common/UpdateBannerModal';

type TabKey = 'appearance' | 'servers' | 'danmu' | 'danmaku_pref' | 'playback' | 'network' | 'sync' | 'about';

const ServerHostsCount: React.FC<{ serverId: string }> = React.memo(({ serverId }) => {
  const count = useEmbyHostsStore((s) => (s.hostsByServerId[serverId] || []).length);
  return <span>{count}</span>;
});

export const SettingsPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = (searchParams.get('tab') as TabKey) || 'appearance';
  const [activeTab, setActiveTab] = useState<TabKey>(initialTab);

  useEffect(() => {
    const tabParam = searchParams.get('tab') as TabKey;
    if (tabParam && ['appearance', 'servers', 'danmu', 'danmaku_pref', 'playback', 'network', 'sync', 'about'].includes(tabParam)) {
      setActiveTab(tabParam);
    }
  }, [searchParams]);

  const handleTabChange = (tab: TabKey) => {
    setActiveTab(tab);
    setSearchParams({ tab }, { replace: true });
  };

  // Stores
  const {
    servers: embyServers,
    currentServerId,
    addOrUpdateServer,
    updateServer: updateEmbyServer,
    removeServer: removeEmbyServer,
    globalProxyConfig,
    updateGlobalProxyConfig,
    testProxyConnection,
  } = useAuthStore(
    useShallow((s) => ({
      servers: s.servers,
      currentServerId: s.currentServerId,
      addOrUpdateServer: s.addOrUpdateServer,
      updateServer: s.updateServer,
      removeServer: s.removeServer,
      globalProxyConfig: s.globalProxyConfig,
      updateGlobalProxyConfig: s.updateGlobalProxyConfig,
      testProxyConnection: s.testProxyConnection,
    }))
  );

  const clearMediaCache = useMediaStore((s) => s.clearMediaCache);
  const [hostsModalServer, setHostsModalServer] = useState<SavedServer | null>(null);
  const updater = useUpdaterStore(
    useShallow((s) => ({
      autoCheckOnStartup: s.autoCheckOnStartup,
      channel: s.channel,
      checkForUpdates: s.checkForUpdates,
      clearIgnoredVersion: s.clearIgnoredVersion,
      error: s.error,
      ignoredVersion: s.ignoredVersion,
      installUpdate: s.installUpdate,
      lastCheckedAt: s.lastCheckedAt,
      mirrorPrefix: s.mirrorPrefix,
      platformTarget: s.platformTarget,
      progress: s.progress,
      relaunchToApply: s.relaunchToApply,
      runtimeVersion: s.runtimeVersion,
      setDetailsModalOpen: s.setDetailsModalOpen,
      status: s.status,
      updateInfo: s.updateInfo,
      updatePreferences: s.updatePreferences,
    }))
  );
  const hasPendingUpdateBadge = useUpdaterStore(hasUnignoredUpdate);
  const themeMode = useThemeStore((s) => s.mode);
  const resolvedTheme = useThemeStore((s) => s.resolvedTheme);
  const setThemeMode = useThemeStore((s) => s.setMode);
  const nativeGlass = useThemeStore((s) => s.nativeGlass);
  const setNativeGlass = useThemeStore((s) => s.setNativeGlass);

  const {
    servers: danmuServers,
    activeServerId: activeDanmuServerId,
    addServer: addDanmuServer,
    updateServer: updateDanmuServer,
    removeServer: removeDanmuServer,
    setActiveServer: setActiveDanmuServer,
    testServerConnection: testDanmuServer,
  } = useDanmuStore(
    useShallow((s) => ({
      servers: s.servers,
      activeServerId: s.activeServerId,
      addServer: s.addServer,
      updateServer: s.updateServer,
      removeServer: s.removeServer,
      setActiveServer: s.setActiveServer,
      testServerConnection: s.testServerConnection,
    }))
  );

  const {
    danmakuSettings,
    updateDanmakuSettings,
    engineType,
    setEngineType,
    skipSettings,
    updateSkipSettings,
    playerPreferences,
    updatePlayerPreferences,
  } = usePlayerStore(
    useShallow((s) => ({
      danmakuSettings: s.danmakuSettings,
      updateDanmakuSettings: s.updateDanmakuSettings,
      engineType: s.engineType,
      setEngineType: s.setEngineType,
      skipSettings: s.skipSettings,
      updateSkipSettings: s.updateSkipSettings,
      playerPreferences: s.playerPreferences,
      updatePlayerPreferences: s.updatePlayerPreferences,
    }))
  );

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
    setActiveTab('servers');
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

  // 弹幕节点 编辑/新增状态
  const [editingDanmu, setEditingDanmu] = useState<DanmuServerEntry | null>(null);
  const [isAddingDanmu, setIsAddingDanmu] = useState(false);
  const [danmuFormName, setDanmuFormName] = useState('');
  const [danmuFormUrl, setDanmuFormUrl] = useState('');
  const [danmuFormPlatform, setDanmuFormPlatform] = useState('');
  const [danmuFormError, setDanmuFormError] = useState<string | null>(null);

  // 屏蔽词状态
  const [newBlockedWord, setNewBlockedWord] = useState('');

  // 代理配置表单状态
  const [proxyType, setProxyType] = useState<ProxyType>(globalProxyConfig.type || 'system');
  const [proxyUrl, setProxyUrl] = useState(globalProxyConfig.serverUrl || 'http://127.0.0.1:7890');
  const [proxyTesting, setProxyTesting] = useState(false);
  const [proxyTestResult, setProxyTestResult] = useState<{ ok: boolean; latency?: number; error?: string } | null>(null);
  type ProxyTestTarget = 'google' | 'emby' | 'custom';
  const [proxyTestTarget, setProxyTestTarget] = useState<ProxyTestTarget>('google');
  const [customProxyTestUrl, setCustomProxyTestUrl] = useState('');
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

  // 保存 弹幕节点 表单
  const handleSaveDanmuServer = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = danmuFormUrl.trim();
    if (!cleanUrl) {
      setDanmuFormError('请输入服务地址');
      return;
    }
    if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
      setDanmuFormError('服务地址必须以 http:// 或 https:// 开头');
      return;
    }

    const cleanName = danmuFormName.trim() || 'Danmu API 节点';

    if (editingDanmu) {
      updateDanmuServer(editingDanmu.id, {
        name: cleanName,
        baseUrl: cleanUrl,
        preferredPlatform: danmuFormPlatform.trim(),
      });
      testDanmuServer(editingDanmu.id);
    } else {
      const newId = addDanmuServer({
        name: cleanName,
        baseUrl: cleanUrl,
        preferredPlatform: danmuFormPlatform.trim(),
      });
      testDanmuServer(newId);
    }

    setIsAddingDanmu(false);
    setEditingDanmu(null);
  };

  // 添加屏蔽词
  const handleAddBlockedWord = (e: React.FormEvent) => {
    e.preventDefault();
    const word = newBlockedWord.trim();
    if (!word) return;
    if (danmakuSettings.blockedWords.includes(word)) {
      setNewBlockedWord('');
      return;
    }
    updateDanmakuSettings({
      blockedWords: [...danmakuSettings.blockedWords, word],
    });
    setNewBlockedWord('');
  };

  // 移除屏蔽词
  const handleRemoveBlockedWord = (word: string) => {
    updateDanmakuSettings({
      blockedWords: danmakuSettings.blockedWords.filter((w) => w !== word),
    });
  };

  // 保存全局代理
  const handleSaveProxy = (newType: ProxyType, newUrl?: string) => {
    setProxyType(newType);
    const cfg: ProxyConfig = {
      type: newType,
      serverUrl: newType === 'manual' || newType === 'http' || newType === 'socks5' ? newUrl || proxyUrl : undefined,
    };
    updateGlobalProxyConfig(cfg);
  };

  // 测试代理
  const handleTestProxy = async () => {
    let target = 'https://www.google.com/generate_204';
    if (proxyTestTarget === 'emby') {
      if (!currentEmbyServer) {
        setProxyTestResult({ ok: false, error: '未找到当前连接的 Emby 服务器' });
        return;
      }
      target = `${currentEmbyServer.url}/emby/System/Info/Public`;
    } else if (proxyTestTarget === 'custom') {
      const url = customProxyTestUrl.trim();
      if (!url) {
        setProxyTestResult({ ok: false, error: '请输入有效的自定义测试网址' });
        return;
      }
      target = url;
    }

    setProxyTesting(true);
    setProxyTestResult(null);
    try {
      const res = await testProxyConnection(
        {
          type: proxyType,
          serverUrl:
            proxyType === 'manual' || proxyType === 'http' || proxyType === 'socks5'
              ? proxyUrl
              : undefined,
        },
        target
      );
      setProxyTestResult(res);
    } catch (err: any) {
      setProxyTestResult({ ok: false, error: err?.message || '测试失败' });
    } finally {
      setProxyTesting(false);
    }
  };

  // 导出导入与多端同步状态
  const syncStore = useSyncStore(
    useShallow((s) => ({
      autoSyncOnStartup: s.autoSyncOnStartup,
      autoSyncOnChange: s.autoSyncOnChange,
      enabled: s.enabled,
      encryptionPassphrase: s.encryptionPassphrase,
      isSyncing: s.isSyncing,
      lastSyncMessage: s.lastSyncMessage,
      lastSyncStatus: s.lastSyncStatus,
      lastSyncTime: s.lastSyncTime,
      provider: s.provider,
      s3: s.s3,
      smb: s.smb,
      syncNow: s.syncNow,
      testConnection: s.testConnection,
      updateS3Config: s.updateS3Config,
      updateSmbConfig: s.updateSmbConfig,
      updateSyncConfig: s.updateSyncConfig,
      updateWebDavConfig: s.updateWebDavConfig,
      webdav: s.webdav,
    }))
  );
  const [exportIncludeSecrets, setExportIncludeSecrets] = useState(true);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exporting, setExporting] = useState(false);
  const [copiedToast, setCopiedToast] = useState(false);

  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [importFileText, setImportFileText] = useState<string | null>(null);
  const [importFileName, setImportFileName] = useState<string>('');
  const [importPayloadPreview, setImportPayloadPreview] = useState<NoctaBackupPayload | null>(null);
  const [importPassphrase, setImportPassphrase] = useState('');
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [importError, setImportError] = useState<string | null>(null);
  const [importSuccessMsg, setImportSuccessMsg] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const [syncTesting, setSyncTesting] = useState(false);
  const [syncTestResult, setSyncTestResult] = useState<{
    ok: boolean;
    fileExists: boolean;
    latency: number;
    error?: string;
  } | null>(null);
  const [syncActionMsg, setSyncActionMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [showSyncPassphrase, setShowSyncPassphrase] = useState(false);
  const [showSmbPassword, setShowSmbPassword] = useState(false);
  const [showWebDavPassword, setShowWebDavPassword] = useState(false);
  const [showS3Secret, setShowS3Secret] = useState(false);
  const [downloadResult, setDownloadResult] = useState<BackupFileDownloadResult | null>(null);
  const downloadToastTimerRef = React.useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (downloadToastTimerRef.current) {
        clearTimeout(downloadToastTimerRef.current);
      }
    };
  }, []);

  const handleDownloadExport = async () => {
    try {
      setExporting(true);
      const payload = await exportLocalConfig({
        includeSecrets: exportIncludeSecrets,
        passphrase: exportPassphrase.trim() || undefined,
      });
      const result = await downloadBackupFile(payload);
      setDownloadResult(result);

      if (downloadToastTimerRef.current) {
        clearTimeout(downloadToastTimerRef.current);
      }
      downloadToastTimerRef.current = window.setTimeout(() => {
        setDownloadResult(null);
      }, 7000);
    } catch (e: any) {
      alert(`导出备份文件失败: ${e.message}`);
    } finally {
      setExporting(false);
    }
  };

  const handleCopyExport = async () => {
    try {
      setExporting(true);
      const payload = await exportLocalConfig({
        includeSecrets: exportIncludeSecrets,
        passphrase: exportPassphrase.trim() || undefined,
      });
      await copyBackupToClipboard(payload);
      setCopiedToast(true);
      setTimeout(() => setCopiedToast(false), 2000);
    } catch (e: any) {
      alert(`复制失败: ${e.message}`);
    } finally {
      setExporting(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFileName(file.name);
    setImportError(null);
    setImportSuccessMsg(null);

    const reader = new FileReader();
    reader.onload = (event) => {
      const content = event.target?.result as string;
      setImportFileText(content);
      try {
        const parsed = JSON.parse(content);
        setImportPayloadPreview(parsed);
      } catch {
        setImportError('所选文件格式无效');
      }
    };
    reader.readAsText(file);
  };

  const handleExecuteImport = async () => {
    if (!importFileText) {
      setImportError('请先选择备份文件');
      return;
    }
    setImporting(true);
    setImportError(null);
    setImportSuccessMsg(null);

    try {
      const { payload, data } = await parseBackupPayload(
        importFileText,
        importPassphrase.trim() || undefined
      );
      const stats = applyConfigToStores(data, importMode, {
        remoteExportedAt: payload.exportedAt,
        source: 'file_import',
      });
      setImportSuccessMsg(
        `导入成功！已应用 ${stats.serverCount} 个服务器、${stats.danmuServerCount} 个弹幕节点、${stats.bindingCount} 个弹幕绑定`
      );
    } catch (err: any) {
      setImportError(err.message || '导入配置失败');
    } finally {
      setImporting(false);
    }
  };

  const handleTestSync = async () => {
    setSyncTesting(true);
    setSyncTestResult(null);
    setSyncActionMsg(null);
    try {
      const res = await syncStore.testConnection();
      setSyncTestResult(res);
    } catch (err: unknown) {
      setSyncTestResult({
        ok: false,
        fileExists: false,
        latency: 0,
        error: formatHttpErrorMessage(err, '测试失败'),
      });
    } finally {
      setSyncTesting(false);
    }
  };

  const handleSyncNow = async (mode: 'smart_merge' | 'upload_only' | 'download_only') => {
    setSyncActionMsg(null);
    const res = await syncStore.syncNow(mode);
    setSyncActionMsg({ text: res.message, ok: res.success });
  };

  return (
    <div className="w-full min-h-full py-6 px-8 select-none">
      {/* 顶部标题栏 */}
      <div className="flex items-center space-x-4 mb-8">
        <button
          onClick={() => navigate('/')}
          className="p-2.5 rounded-full bg-surface hover:bg-white/10 text-gray-300 hover:text-white transition cursor-pointer flex-shrink-0"
          title="返回媒体库"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-[#1D1D1F] dark:text-white flex items-center space-x-2">
            <span>系统设置</span>
          </h1>
          <p className="text-xs text-gray-400 mt-0.5">
            管理服务器、弹幕、播放与网络偏好
          </p>
        </div>
      </div>

      {/* 主体双栏布局 */}
      <div className="flex flex-col md:flex-row gap-6 max-w-6xl mx-auto">
        {/* 左侧导航栏 */}
        <div className="w-full md:w-60 flex-shrink-0 space-y-1">
          {[
            { id: 'appearance', label: '外观与主题', icon: Palette },
            { id: 'servers', label: 'Emby 服务器', icon: Server },
            { id: 'danmu', label: '弹幕服务', icon: MessagesSquare },
            { id: 'danmaku_pref', label: '弹幕偏好', icon: Sliders },
            { id: 'playback', label: '播放设置', icon: PlaySquare },
            { id: 'network', label: '网络与代理', icon: Globe },
            { id: 'sync', label: '配置同步与备份', icon: FolderSync },
            { id: 'about', label: '关于与更新', icon: Info, hasBadge: hasPendingUpdateBadge },
          ].map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => handleTabChange(item.id as TabKey)}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-xs font-medium transition cursor-pointer text-left ${
                  isActive
                    ? 'bg-primary text-white shadow-lg shadow-primary/20'
                    : 'text-gray-400 hover:text-white hover:bg-white/5'
                }`}
              >
                <span className="flex items-center space-x-3">
                  <Icon className="w-4 h-4 flex-shrink-0" />
                  <span>{item.label}</span>
                </span>
                {item.hasBadge && (
                  <span
                    className={`w-2 h-2 rounded-full ${
                      isActive ? 'bg-white' : 'bg-[#38BDF8] animate-pulse'
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>

        {/* 右侧面板容器 */}
        <div className="flex-1 glass-surface rounded-2xl p-6 min-h-[520px]">
          {/* 0. 外观与主题设置面板 */}
          {activeTab === 'appearance' && (
            <div className="space-y-6">
              <div>
                <h2 className="text-lg font-bold text-[#1D1D1F] dark:text-white flex items-center space-x-2">
                  <Palette className="w-5 h-5 text-primary" />
                  <span>外观与主题</span>
                </h2>
                <p className="text-xs text-gray-400 mt-1">
                  切换应用主题外观与窗口背景效果
                </p>
              </div>

              {/* 三选一主题模式卡片 */}
              <div className="space-y-3">
                <div className="text-xs font-semibold text-gray-300">主题模式</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  {(
                    [
                      {
                        id: 'light',
                        title: '亮色模式',
                        desc: '明亮通透的浅色界面',
                        icon: Sun,
                        previewBg: 'bg-gradient-to-br from-[#F5F5F7] via-[#FFFFFF] to-[#EAEAEF]',
                        previewCard: 'bg-white/95 border-black/10',
                        previewBar: 'bg-[#1D1D1F]',
                      },
                      {
                        id: 'dark',
                        title: '暗色模式',
                        desc: '低眩光的沉浸深色界面',
                        icon: Moon,
                        previewBg: 'bg-gradient-to-br from-[#0A0A0C] via-[#161618] to-[#0A0A0C]',
                        previewCard: 'bg-[#1C1C1E]/95 border-white/15',
                        previewBar: 'bg-[#F5F5F7]',
                      },
                      {
                        id: 'system',
                        title: '跟随系统',
                        desc: `自动匹配系统偏好（当前：${resolvedTheme === 'light' ? '亮色' : '暗色'}）`,
                        icon: Monitor,
                        previewBg:
                          'bg-gradient-to-r from-[#F5F5F7] via-[#F5F5F7] 50% to-[#0A0A0C] 50%',
                        previewCard: 'bg-white/50 border-black/15',
                        previewBar: 'bg-[#1D1D1F]',
                      },
                    ] as Array<{
                      id: ThemeMode;
                      title: string;
                      desc: string;
                      icon: typeof Sun;
                      previewBg: string;
                      previewCard: string;
                      previewBar: string;
                    }>
                  ).map((opt) => {
                    const Icon = opt.icon;
                    const isSelected = themeMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setThemeMode(opt.id)}
                        className={`text-left p-3.5 rounded-2xl border transition-all cursor-pointer flex flex-col gap-3 ${
                          isSelected
                            ? 'bg-primary/15 border-primary ring-2 ring-primary/25 shadow-lg shadow-primary/10'
                            : 'bg-white/[0.04] border-white/[0.08] hover:bg-white/[0.08] hover:border-white/20'
                        }`}
                      >
                        <div
                          className={`preserve-dark w-full h-20 rounded-xl border border-black/10 dark:border-white/10 overflow-hidden p-2.5 flex flex-col justify-between ${opt.previewBg}`}
                        >
                          <div className="flex items-center justify-between">
                            <span className={`w-8 h-1.5 rounded-full ${opt.previewBar}`} />
                            <span className="w-2 h-2 rounded-full bg-emerald-400" />
                          </div>
                          <div className={`h-8 rounded-lg border px-2 flex items-center gap-1.5 ${opt.previewCard}`}>
                            <span className="w-4 h-4 rounded bg-sky-400/40" />
                            <span className="w-12 h-1.5 rounded-full bg-slate-400/50" />
                          </div>
                        </div>

                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-1.5 text-sm font-bold text-white">
                              <Icon className="w-4 h-4 text-primary" />
                              <span>{opt.title}</span>
                            </div>
                            <p className="text-[11px] text-gray-400 mt-1 leading-relaxed">
                              {opt.desc}
                            </p>
                          </div>
                          {isSelected && (
                            <span className="w-5 h-5 rounded-full bg-primary text-white flex items-center justify-center shrink-0">
                              <Check className="w-3 h-3 stroke-[3]" />
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 系统桌面透视毛玻璃开关 */}
              <div className="p-4 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-white">
                    <Sparkles className="w-4 h-4 text-primary" />
                    <span>窗口透明毛玻璃</span>
                  </div>
                  <p className="text-xs text-gray-400 leading-relaxed">
                    macOS 透出桌面背景，Windows 11 使用云母材质；关闭可获得最高界面响应速度，播放视频时自动关闭
                  </p>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={nativeGlass}
                  onClick={() => setNativeGlass(!nativeGlass)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                    nativeGlass ? 'bg-primary' : 'bg-black/15 dark:bg-white/20'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                      nativeGlass ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>
          )}

          {/* 1. Emby 服务器设置面板 */}
          {activeTab === 'servers' && (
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
                            <span
                              className="px-2 py-1 rounded-md bg-white/[0.04] text-[11px] text-gray-500"
                              title="仅支持在首页顶部切换当前 Emby 服务器"
                            >
                              请于首页切换
                            </span>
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
                              setIsAddingEmby(false);
                            }}
                            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-400 hover:text-white transition cursor-pointer"
                            title="编辑"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                          {embyServers.length > 1 && (
                            <button
                              onClick={() => {
                                if (confirm(`确定要移除「${server.name}」吗？`)) {
                                  if (server.id === currentServerId) {
                                    clearMediaCache();
                                  }
                                  removeEmbyServer(server.id);
                                }
                              }}
                              className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-gray-400 hover:text-red-400 transition cursor-pointer"
                              title="删除"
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
          )}

          {/* 2. 弹幕 API 节点设置面板 */}
          {activeTab === 'danmu' && (
            <div className="space-y-6">
              <div className="flex items-center justify-between border-b border-white/10 pb-4">
                <div>
                  <h2 className="text-base font-bold text-white">弹幕服务设置</h2>
                  <div className="text-xs text-gray-400 mt-0.5 flex items-center gap-1.5">
                    <span>管理第三方弹幕服务地址</span>
                    <InfoHint
                      align="left"
                      placement="bottom"
                      content="若服务端开启了 Token 保护，请直接将 Token 附在地址末尾（如 http://host:9321/token）。"
                    />
                  </div>
                </div>
                {!isAddingDanmu && !editingDanmu && (
                  <button
                    onClick={() => {
                      setDanmuFormName('');
                      setDanmuFormUrl('http://127.0.0.1:9321/87654321');
                      setDanmuFormPlatform('');
                      setDanmuFormError(null);
                      setIsAddingDanmu(true);
                    }}
                    className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-primary hover:bg-primary/90 text-white text-xs font-medium transition cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>添加节点</span>
                  </button>
                )}
              </div>

              {/* 节点表单 */}
              {(isAddingDanmu || editingDanmu) && (
                <form
                  onSubmit={handleSaveDanmuServer}
                  className="bg-black/30 border border-white/10 rounded-xl p-4 space-y-4"
                >
                  <h3 className="text-sm font-semibold text-white">
                    {editingDanmu ? '编辑弹幕节点' : '添加弹幕节点'}
                  </h3>
                  {danmuFormError && (
                    <div className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 p-2.5 rounded-lg">
                      {danmuFormError}
                    </div>
                  )}
                  <div className="space-y-3">
                    <div>
                      <label className="text-[11px] text-gray-400 block mb-1">节点名称</label>
                      <input
                        type="text"
                        value={danmuFormName}
                        onChange={(e) => setDanmuFormName(e.target.value)}
                        placeholder="如：本地 Danmu API、VPS 节点"
                        className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-gray-400 block mb-1">
                        服务地址
                      </label>
                      <input
                        type="text"
                        value={danmuFormUrl}
                        onChange={(e) => setDanmuFormUrl(e.target.value)}
                        placeholder="如：http://127.0.0.1:9321/87654321 或 http://vps:9321/my_token"
                        className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-gray-400 block mb-1">
                        首选匹配平台 (可选)
                      </label>
                      <select
                        value={danmuFormPlatform}
                        onChange={(e) => setDanmuFormPlatform(e.target.value)}
                        className="w-full px-3 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-primary"
                      >
                        <option value="">自动最优匹配 (推荐)</option>
                        <option value="bilibili1">哔哩哔哩 (Bilibili)</option>
                        <option value="qiyi">爱奇艺 (iQiyi)</option>
                        <option value="qq">腾讯视频 (Tencent)</option>
                        <option value="youku">优酷视频 (Youku)</option>
                        <option value="bahamut">巴哈姆特动画疯</option>
                      </select>
                    </div>
                  </div>

                  <div className="flex items-center justify-end space-x-2 pt-2">
                    <button
                      type="button"
                      onClick={() => {
                        setIsAddingDanmu(false);
                        setEditingDanmu(null);
                      }}
                      className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300 text-xs transition cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="px-4 py-1.5 rounded-xl bg-primary hover:bg-primary/90 text-white text-xs font-medium transition cursor-pointer"
                    >
                      保存节点
                    </button>
                  </div>
                </form>
              )}

              {/* 节点列表 */}
              <div className="space-y-3">
                {danmuServers.map((server) => {
                  const isActive = server.id === activeDanmuServerId;
                  return (
                    <div
                      key={server.id}
                      className={`p-4 rounded-xl border transition ${
                        isActive
                          ? 'bg-primary/10 border-primary/40'
                          : 'bg-white/5 border-white/10 hover:border-white/20'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex items-center space-x-3">
                          <span
                            className={`w-2.5 h-2.5 rounded-full ${
                              server.status === 'ok'
                                ? 'bg-emerald-400'
                                : server.status === 'error'
                                ? 'bg-red-400'
                                : 'bg-gray-500'
                            }`}
                          />
                          <div>
                            <div className="flex items-center space-x-2">
                              <h3 className="text-sm font-semibold text-white">{server.name}</h3>
                              {isActive && (
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-primary/30 text-primary font-medium">
                                  使用中
                                </span>
                              )}
                              {server.latency !== undefined && (
                                <span className="text-[10px] text-gray-400 font-mono">
                                  {server.latency} ms
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-gray-400 mt-0.5 font-mono">
                              {server.baseUrl}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center space-x-2">
                          <button
                            onClick={() => testDanmuServer(server.id)}
                            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-gray-300 hover:text-white transition cursor-pointer"
                            title="测速"
                          >
                            <Activity className="w-3.5 h-3.5 inline mr-1" />
                            测速
                          </button>
                          {!isActive && (
                            <button
                              onClick={() => setActiveDanmuServer(server.id)}
                              className="px-2.5 py-1.5 rounded-lg bg-primary/80 hover:bg-primary text-xs text-white transition cursor-pointer"
                            >
                              启用
                            </button>
                          )}
                          <button
                            onClick={() => {
                              setEditingDanmu(server);
                              setDanmuFormName(server.name);
                              setDanmuFormUrl(server.baseUrl);
                              setDanmuFormPlatform(server.preferredPlatform || '');
                              setDanmuFormError(null);
                              setIsAddingDanmu(false);
                            }}
                            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-400 hover:text-white transition cursor-pointer"
                            title="编辑"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                          {danmuServers.length > 1 && (
                            <button
                              onClick={() => {
                                if (confirm(`确定要移除「${server.name}」吗？`)) {
                                  removeDanmuServer(server.id);
                                }
                              }}
                              className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-gray-400 hover:text-red-400 transition cursor-pointer"
                              title="删除"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* 3. 弹幕外观与偏好面板 */}
          {activeTab === 'danmaku_pref' && (
            <div className="space-y-6">
              <div className="border-b border-white/10 pb-4">
                <h2 className="text-base font-bold text-white">弹幕显示偏好</h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  个性化配置全屏弹幕透明度、字号、滚动速度与色彩过滤
                </p>
              </div>

              {/* 弹幕常规参数 */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-2">
                  <div className="flex justify-between text-xs text-gray-300">
                    <span>不透明度</span>
                    <span className="font-mono">{Math.round(danmakuSettings.opacity * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min="10"
                    max="100"
                    value={Math.round(danmakuSettings.opacity * 100)}
                    onChange={(e) =>
                      updateDanmakuSettings({ opacity: Number(e.target.value) / 100 })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                </div>

                <div className="space-y-2">
                  <div className="flex justify-between text-xs text-gray-300">
                    <span>字体大小</span>
                    <span className="font-mono">{danmakuSettings.fontSize} px</span>
                  </div>
                  <input
                    type="range"
                    min="16"
                    max="36"
                    value={danmakuSettings.fontSize}
                    onChange={(e) =>
                      updateDanmakuSettings({ fontSize: Number(e.target.value) })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                </div>

                <div className="space-y-2">
                  <div className="flex justify-between text-xs text-gray-300">
                    <span>滚动速度</span>
                    <span className="font-mono">{danmakuSettings.speed}x</span>
                  </div>
                  <input
                    type="range"
                    min="0.5"
                    max="2.0"
                    step="0.1"
                    value={danmakuSettings.speed}
                    onChange={(e) =>
                      updateDanmakuSettings({ speed: Number(e.target.value) })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                </div>

                <div className="space-y-2">
                  <div className="flex justify-between text-xs text-gray-300">
                    <span>底部字幕避让间距</span>
                    <span className="font-mono">{danmakuSettings.bottomMargin} px</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="120"
                    step="8"
                    value={danmakuSettings.bottomMargin}
                    onChange={(e) =>
                      updateDanmakuSettings({ bottomMargin: Number(e.target.value) })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                </div>
              </div>

              {/* 色彩模式 */}
              <div className="space-y-3 pt-2">
                <label className="text-xs font-semibold text-white block">弹幕色彩模式</label>
                <div className="grid grid-cols-3 gap-3">
                  {(
                    [
                      { id: 'vibrant', label: '绚丽彩色', desc: '保留原始彩色' },
                      { id: 'monochrome', label: '纯净白字', desc: '统一显示为白色' },
                      { id: 'blocked', label: '屏蔽彩弹', desc: '仅显示白色弹幕' },
                    ] as const
                  ).map((m) => {
                    const isSelected = danmakuSettings.colorMode === m.id;
                    return (
                      <button
                        key={m.id}
                        onClick={() => updateDanmakuSettings({ colorMode: m.id as DanmakuColorMode })}
                        className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                          isSelected
                            ? 'bg-primary/20 border-primary text-white'
                            : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                        }`}
                      >
                        <div className="text-xs font-semibold">{m.label}</div>
                        <div className="text-[10px] text-gray-400 mt-0.5">{m.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 屏蔽词管理 */}
              <div className="space-y-3 pt-4 border-t border-white/10">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-white">屏蔽词管理</label>
                  <span className="text-[11px] text-gray-400 font-mono">
                    已设 {danmakuSettings.blockedWords.length} 条
                  </span>
                </div>

                <form onSubmit={handleAddBlockedWord} className="flex gap-2">
                  <input
                    type="text"
                    value={newBlockedWord}
                    onChange={(e) => setNewBlockedWord(e.target.value)}
                    placeholder="输入要屏蔽的关键词并回车添加"
                    className="flex-1 px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                  />
                  <button
                    type="submit"
                    className="px-4 py-2 bg-white/10 hover:bg-white/20 text-white rounded-xl text-xs font-medium transition cursor-pointer"
                  >
                    添加
                  </button>
                </form>

                <div className="flex flex-wrap gap-2 max-h-36 overflow-y-auto pt-1">
                  {danmakuSettings.blockedWords.map((word) => (
                    <span
                      key={word}
                      className="inline-flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-xs text-gray-300"
                    >
                      <span>{word}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveBlockedWord(word)}
                        className="text-gray-500 hover:text-red-400 cursor-pointer"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {danmakuSettings.blockedWords.length === 0 && (
                    <span className="text-xs text-gray-500 italic">暂无屏蔽词</span>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 4. 播放器内核与渲染面板 */}
          {activeTab === 'playback' && (
            <div className="space-y-6">
              <div className="border-b border-white/10 pb-4">
                <h2 className="text-base font-bold text-white">播放设置</h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  配置播放引擎、缓冲、预加载与跳过偏好
                </p>
              </div>

              {/* 播放引擎切换 */}
              <div className="space-y-3">
                <label className="text-xs font-semibold text-white block">播放引擎</label>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div
                    onClick={() => setEngineType('mpv')}
                    className={`p-4 rounded-xl border transition cursor-pointer ${
                      engineType === 'mpv'
                        ? 'bg-primary/15 border-primary text-white shadow-lg shadow-primary/15'
                        : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center space-x-2">
                        <Zap className="w-4 h-4 text-primary" />
                        <span className="text-sm font-bold">MPV 原生播放器（推荐）</span>
                      </div>
                      {engineType === 'mpv' && <CheckCircle2 className="w-4 h-4 text-primary" />}
                    </div>
                    <p className="text-xs text-gray-400 mt-2 leading-relaxed">
                      支持 4K HDR、多声道与绝大多数视频格式，硬件解码更流畅。
                    </p>
                  </div>

                  <div
                    onClick={() => setEngineType('html5')}
                    className={`p-4 rounded-xl border transition cursor-pointer ${
                      engineType === 'html5'
                        ? 'bg-primary/15 border-primary text-white shadow-lg shadow-primary/15'
                        : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center space-x-2">
                        <Cpu className="w-4 h-4 text-gray-400" />
                        <span className="text-sm font-bold">内置兼容播放器</span>
                      </div>
                      {engineType === 'html5' && <CheckCircle2 className="w-4 h-4 text-primary" />}
                    </div>
                    <p className="text-xs text-gray-400 mt-2 leading-relaxed">
                      适合常见 MP4 / H.264 视频；遇不支持格式可随时切回 MPV。
                    </p>
                  </div>
                </div>
              </div>

              {/* 缓冲与下一集预加载 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-sky-500/15 border border-sky-400/25 text-sky-400 flex items-center justify-center">
                      <Clock className="w-4 h-4" />
                    </div>
                    <div>
                      <h3 className="text-xs font-semibold text-white flex items-center gap-1.5">
                        <span>缓冲与下一集预加载</span>
                        <InfoHint
                          align="left"
                          placement="bottom"
                          content="缓存仅保存在临时内存中，不会写入硬盘；切换剧集时会自动停止并释放旧缓存。"
                        />
                      </h3>
                      <p className="text-[11px] text-gray-400 mt-0.5 leading-relaxed">
                        提前缓存视频以减少卡顿
                      </p>
                    </div>
                  </div>
                </div>

                {/* 提前缓冲时长 */}
                <div className="p-3.5 rounded-xl bg-black/25 border border-white/5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="text-xs font-medium text-gray-200 block">提前缓冲时长</span>
                      <span className="text-[11px] text-gray-500">
                        预先缓冲后续画面以减少卡顿（仅 MPV 生效）
                      </span>
                    </div>
                    <span className="text-xs font-mono font-bold text-primary">
                      {formatMinutesLabel(playerPreferences.bufferDurationSeconds)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min="60"
                    max="1800"
                    step="60"
                    value={playerPreferences.bufferDurationSeconds}
                    onChange={(e) =>
                      updatePlayerPreferences({ bufferDurationSeconds: Number(e.target.value) })
                    }
                    className="w-full accent-primary cursor-pointer"
                  />
                  <div className="flex flex-wrap gap-1.5">
                    {BUFFER_DURATION_PRESETS_SEC.map((sec) => {
                      const active = playerPreferences.bufferDurationSeconds === sec;
                      return (
                        <button
                          key={sec}
                          type="button"
                          onClick={() => updatePlayerPreferences({ bufferDurationSeconds: sec })}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                            active
                              ? 'bg-primary text-white shadow-sm'
                              : 'bg-white/5 hover:bg-white/10 text-gray-300'
                          }`}
                        >
                          {formatMinutesLabel(sec)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 最大缓存占用 */}
                <div className="p-3.5 rounded-xl bg-black/25 border border-white/5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-gray-200 flex items-center gap-1.5">
                      <span>最大缓存占用</span>
                      <InfoHint
                        align="left"
                        content="限制单集缓冲可占用的内存上限，防止高码率影片占用过多内存。"
                      />
                    </span>
                    <span className="text-xs font-mono font-bold text-sky-300">
                      {formatMemoryCapLabel(playerPreferences.cacheMemoryCapMB)}
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-2">
                    {MEMORY_CAP_PRESETS_MB.map((cap) => {
                      const active = playerPreferences.cacheMemoryCapMB === cap.mb;
                      return (
                        <button
                          key={cap.mb}
                          type="button"
                          onClick={() => updatePlayerPreferences({ cacheMemoryCapMB: cap.mb })}
                          className={`py-1.5 rounded-lg text-xs font-mono font-semibold border transition cursor-pointer ${
                            active
                              ? 'bg-primary/20 border-primary text-white shadow-sm'
                              : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                          }`}
                        >
                          {cap.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 预加载下一集 */}
                <div className="p-3.5 rounded-xl bg-black/25 border border-white/5 space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <p className="text-xs font-medium text-gray-200">
                        预加载下一集
                      </p>
                      <p className="text-[11px] text-gray-500 mt-0.5 leading-relaxed">
                        提前缓存下一集开头实现秒切（自动跳过已标记片头）
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={playerPreferences.preloadNextEnabled}
                      onClick={() =>
                        updatePlayerPreferences({
                          preloadNextEnabled: !playerPreferences.preloadNextEnabled,
                        })
                      }
                      className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                        playerPreferences.preloadNextEnabled ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                      }`}
                      title="预加载下一集"
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                          playerPreferences.preloadNextEnabled ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>

                  {playerPreferences.preloadNextEnabled && (
                    <div className="space-y-4 pt-3 border-t border-white/10">
                      {/* 预加载时长 */}
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-medium text-gray-300">下一集预加载时长</span>
                          <span className="text-xs font-mono font-bold text-primary">
                            {formatMinutesLabel(playerPreferences.preloadNextDurationSeconds)}
                          </span>
                        </div>
                        <input
                          type="range"
                          min="60"
                          max="1800"
                          step="60"
                          value={playerPreferences.preloadNextDurationSeconds}
                          onChange={(e) =>
                            updatePlayerPreferences({
                              preloadNextDurationSeconds: Number(e.target.value),
                            })
                          }
                          className="w-full accent-primary cursor-pointer"
                        />
                        <div className="flex flex-wrap gap-1.5">
                          {BUFFER_DURATION_PRESETS_SEC.map((sec) => {
                            const active = playerPreferences.preloadNextDurationSeconds === sec;
                            return (
                              <button
                                key={sec}
                                type="button"
                                onClick={() =>
                                  updatePlayerPreferences({ preloadNextDurationSeconds: sec })
                                }
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                                  active
                                    ? 'bg-primary text-white shadow-sm'
                                    : 'bg-white/5 hover:bg-white/10 text-gray-300'
                                }`}
                              >
                                {formatMinutesLabel(sec)}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* 预加载触发时机模式 */}
                      <div className="space-y-2.5 pt-3 border-t border-white/10">
                        <label className="text-xs font-semibold text-white block">
                          预加载触发时机
                        </label>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          {PRELOAD_TRIGGER_MODE_OPTIONS.map((opt) => {
                            const active = playerPreferences.preloadTriggerMode === opt.id;
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() =>
                                  updatePlayerPreferences({ preloadTriggerMode: opt.id })
                                }
                                className={`p-3 rounded-lg border text-left transition cursor-pointer ${
                                  active
                                    ? 'bg-primary/15 border-primary/50 text-white'
                                    : 'bg-white/[0.03] border-white/10 text-gray-300 hover:border-white/20'
                                }`}
                              >
                                <span className="text-xs font-semibold block">{opt.label}</span>
                                <span className="text-[10px] text-gray-400 mt-0.5 block leading-relaxed">
                                  {opt.desc}
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        {/* 对应触发阈值调节 */}
                        <div className="grid grid-cols-1 gap-3 pt-1">
                          {(playerPreferences.preloadTriggerMode === 'smart' ||
                            playerPreferences.preloadTriggerMode === 'buffer_ready') && (
                            <div className="p-3 rounded-lg bg-white/[0.03] border border-white/5 space-y-2">
                              <div className="flex items-center justify-between text-[11px]">
                                <span className="text-gray-300 font-medium">
                                  当前集缓冲达到
                                </span>
                                <span className="font-mono text-sky-300 font-semibold">
                                  {playerPreferences.preloadTriggerBufferSeconds} 秒
                                </span>
                              </div>
                              <input
                                type="range"
                                min="10"
                                max="300"
                                step="5"
                                value={playerPreferences.preloadTriggerBufferSeconds}
                                onChange={(e) =>
                                  updatePlayerPreferences({
                                    preloadTriggerBufferSeconds: Number(e.target.value),
                                  })
                                }
                                className="w-full accent-primary cursor-pointer"
                              />
                              <div className="flex flex-wrap gap-1.5">
                                {TRIGGER_BUFFER_PRESETS_SEC.map((sec) => (
                                  <button
                                    key={sec}
                                    type="button"
                                    onClick={() =>
                                      updatePlayerPreferences({ preloadTriggerBufferSeconds: sec })
                                    }
                                    className={`px-2 py-0.5 rounded text-[11px] font-mono transition cursor-pointer ${
                                      playerPreferences.preloadTriggerBufferSeconds === sec
                                        ? 'bg-primary text-white'
                                        : 'bg-white/5 hover:bg-white/10 text-gray-300'
                                    }`}
                                  >
                                    {sec}秒
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}

                          {(playerPreferences.preloadTriggerMode === 'smart' ||
                            playerPreferences.preloadTriggerMode === 'remaining_time') && (
                            <div className="p-3 rounded-lg bg-white/[0.03] border border-white/5 space-y-2">
                              <div className="flex items-center justify-between text-[11px]">
                                <span className="text-gray-300 font-medium">
                                  距本集结束剩余
                                </span>
                                <span className="font-mono text-sky-300 font-semibold">
                                  剩余 &le;{' '}
                                  {playerPreferences.preloadTriggerRemainingSeconds >= 60
                                    ? formatMinutesLabel(
                                        playerPreferences.preloadTriggerRemainingSeconds
                                      )
                                    : `${playerPreferences.preloadTriggerRemainingSeconds} 秒`}
                                </span>
                              </div>
                              <input
                                type="range"
                                min="30"
                                max="900"
                                step="30"
                                value={playerPreferences.preloadTriggerRemainingSeconds}
                                onChange={(e) =>
                                  updatePlayerPreferences({
                                    preloadTriggerRemainingSeconds: Number(e.target.value),
                                  })
                                }
                                className="w-full accent-primary cursor-pointer"
                              />
                              <div className="flex flex-wrap gap-1.5">
                                {TRIGGER_REMAINING_PRESETS_SEC.map((sec) => (
                                  <button
                                    key={sec}
                                    type="button"
                                    onClick={() =>
                                      updatePlayerPreferences({
                                        preloadTriggerRemainingSeconds: sec,
                                      })
                                    }
                                    className={`px-2 py-0.5 rounded text-[11px] font-mono transition cursor-pointer ${
                                      playerPreferences.preloadTriggerRemainingSeconds === sec
                                        ? 'bg-primary text-white'
                                        : 'bg-white/5 hover:bg-white/10 text-gray-300'
                                    }`}
                                  >
                                    {formatShortMinutesLabel(sec)}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}

                          {(playerPreferences.preloadTriggerMode === 'smart' ||
                            playerPreferences.preloadTriggerMode === 'progress') && (
                            <div className="p-3 rounded-lg bg-white/[0.03] border border-white/5 space-y-2">
                              <div className="flex items-center justify-between text-[11px]">
                                <span className="text-gray-300 font-medium">
                                  本集播放进度达到
                                </span>
                                <span className="font-mono text-sky-300 font-semibold">
                                  &ge; {playerPreferences.preloadTriggerProgressPercent}%
                                </span>
                              </div>
                              <input
                                type="range"
                                min="10"
                                max="95"
                                step="5"
                                value={playerPreferences.preloadTriggerProgressPercent}
                                onChange={(e) =>
                                  updatePlayerPreferences({
                                    preloadTriggerProgressPercent: Number(e.target.value),
                                  })
                                }
                                className="w-full accent-primary cursor-pointer"
                              />
                              <div className="flex flex-wrap gap-1.5">
                                {TRIGGER_PROGRESS_PRESETS_PCT.map((pct) => (
                                  <button
                                    key={pct}
                                    type="button"
                                    onClick={() =>
                                      updatePlayerPreferences({
                                        preloadTriggerProgressPercent: pct,
                                      })
                                    }
                                    className={`px-2 py-0.5 rounded text-[11px] font-mono transition cursor-pointer ${
                                      playerPreferences.preloadTriggerProgressPercent === pct
                                        ? 'bg-primary text-white'
                                        : 'bg-white/5 hover:bg-white/10 text-gray-300'
                                    }`}
                                  >
                                    {pct}%
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* 耳机与系统媒体控制 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center">
                    <Headphones className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-semibold text-white">耳机与系统媒体控制</h3>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      支持系统媒体快捷键，耳机断开时自动暂停播放。
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-black/20 border border-white/5">
                  <div>
                    <p className="text-xs font-medium text-gray-200">耳机摘下 / 断开自动暂停</p>
                    <p className="text-[11px] text-gray-500 mt-0.5">
                      蓝牙或有线耳机断开时自动暂停，防止声音外放。
                    </p>
                  </div>
                  <button
                    role="switch"
                    aria-checked={playerPreferences.pauseOnHeadphoneDisconnect}
                    onClick={() =>
                      updatePlayerPreferences({
                        pauseOnHeadphoneDisconnect: !playerPreferences.pauseOnHeadphoneDisconnect,
                      })
                    }
                    className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                      playerPreferences.pauseOnHeadphoneDisconnect ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                    }`}
                    title="耳机摘下 / 断开自动暂停"
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                        playerPreferences.pauseOnHeadphoneDisconnect ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* 快进 / 快退按钮步长 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center">
                      <RotateCcw className="w-4 h-4" />
                    </div>
                    <div>
                      <h3 className="text-xs font-semibold text-white">快进 / 快退按钮步长</h3>
                      <p className="text-[11px] text-gray-400 mt-0.5">
                        控制播放器底部快退 / 快进按钮每次跳转的秒数，与播放页步长选择器保持同步
                      </p>
                    </div>
                  </div>
                  <span className="text-xs font-mono font-bold text-primary shrink-0">
                    {playerPreferences.seekStepSeconds} 秒
                  </span>
                </div>

                <div className="grid grid-cols-5 gap-2">
                  {[5, 10, 15, 30, 60].map((sec) => {
                    const active = playerPreferences.seekStepSeconds === sec;
                    return (
                      <button
                        key={sec}
                        type="button"
                        onClick={() => updatePlayerPreferences({ seekStepSeconds: sec })}
                        className={`py-1.5 rounded-lg text-xs font-mono font-semibold border transition cursor-pointer ${
                          active
                            ? 'bg-primary/20 border-primary text-white shadow-sm'
                            : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                        }`}
                      >
                        {sec} 秒
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 片头片尾自动跳过 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-4">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center">
                    <SkipForward className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-semibold text-white">片头片尾自动跳过</h3>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      在播放器中标记时间点后，下次播放会自动生效
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-black/20 border border-white/5">
                    <div>
                      <p className="text-xs font-medium text-gray-200">自动跳过片头</p>
                      <p className="text-[11px] text-gray-500 mt-0.5">
                        播放到片头时自动跳至正片
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={skipSettings.skipIntroEnabled}
                      onClick={() =>
                        updateSkipSettings({
                          skipIntroEnabled: !skipSettings.skipIntroEnabled,
                        })
                      }
                      className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                        skipSettings.skipIntroEnabled ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                      }`}
                      title="自动跳过片头"
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                          skipSettings.skipIntroEnabled ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-black/20 border border-white/5">
                    <div>
                      <p className="text-xs font-medium text-gray-200">片尾自动跳过与提示</p>
                      <p className="text-[11px] text-gray-500 mt-0.5">
                        默认在到达片尾标记前 5 秒弹出倒计时并自动跳过，可随时取消
                      </p>
                    </div>
                    <button
                      role="switch"
                      aria-checked={skipSettings.skipOutroEnabled}
                      onClick={() =>
                        updateSkipSettings({
                          skipOutroEnabled: !skipSettings.skipOutroEnabled,
                        })
                      }
                      className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                        skipSettings.skipOutroEnabled ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                      }`}
                      title="片尾自动跳过与提示"
                    >
                      <span
                        className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                          skipSettings.skipOutroEnabled ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-[11px] font-semibold text-gray-300 block">
                    片尾倒计时结束后
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      {
                        id: 'auto' as const,
                        label: '自动跳过',
                        desc: '到达片尾前 5 秒弹出倒计时，5 秒后自动跳过',
                      },
                      {
                        id: 'ask' as const,
                        label: '仅提示',
                        desc: '到达片尾时弹出提示，倒计时结束不自动跳过',
                      },
                    ].map((option) => (
                      <button
                        key={option.id}
                        onClick={() => updateSkipSettings({ skipOutroAction: option.id })}
                        className={`p-3 rounded-lg border text-left transition cursor-pointer ${
                          skipSettings.skipOutroAction === option.id
                            ? 'bg-primary/15 border-primary/50 text-white'
                            : 'bg-black/20 border-white/5 text-gray-300 hover:border-white/15'
                        }`}
                      >
                        <span className="text-xs font-semibold block">{option.label}</span>
                        <span className="text-[10px] text-gray-500 mt-0.5 block">
                          {option.desc}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* 宽银幕画面沉浸贴底 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 flex-shrink-0 rounded-xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center">
                    <PlaySquare className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-semibold text-white">
                      宽银幕画面贴底
                    </h3>
                    <p className="text-[11px] text-gray-400 mt-0.5 leading-relaxed">
                      将宽银幕画面下移贴底，在顶部黑边区域显示弹幕，减少遮挡。
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-black/20 border border-white/5">
                  <div>
                    <p className="text-xs font-medium text-gray-200">默认开启画面贴底</p>
                    <p className="text-[11px] text-gray-500 mt-0.5">
                      对所有影片默认启用，播放时可随时为单部影片单独调整。
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={playerPreferences.defaultBottomAlign}
                    onClick={() =>
                      updatePlayerPreferences({
                        defaultBottomAlign: !playerPreferences.defaultBottomAlign,
                      })
                    }
                    className={`relative w-11 h-6 flex-shrink-0 rounded-full transition cursor-pointer ${
                      playerPreferences.defaultBottomAlign ? 'bg-primary' : 'bg-black/15 dark:bg-white/15'
                    }`}
                    title="默认开启画面沉浸贴底"
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                        playerPreferences.defaultBottomAlign ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 5. 网络与代理面板 */}
          {activeTab === 'network' && (
            <div className="space-y-6">
              <div className="border-b border-white/10 pb-4">
                <h2 className="text-base font-bold text-white">网络与代理</h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  配置应用访问网络时使用的代理方式
                </p>
              </div>

              <div className="space-y-3">
                <label className="text-xs font-semibold text-white flex items-center gap-1.5">
                  <span>代理模式</span>
                  <InfoHint
                    align="left"
                    content="直连例外会自动遵循系统的跳过代理设置。"
                  />
                </label>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {[
                    { id: 'system', label: '跟随系统代理', desc: '自动使用系统代理设置' },
                    { id: 'direct', label: '直连模式', desc: '不使用代理，直接连接' },
                    { id: 'manual', label: '手动指定代理', desc: '自定义代理地址与端口' },
                  ].map((m) => {
                    const isSelected = proxyType === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => handleSaveProxy(m.id as ProxyType)}
                        className={`p-3.5 rounded-xl border text-left transition cursor-pointer ${
                          isSelected
                            ? 'bg-primary/20 border-primary text-white'
                            : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                        }`}
                      >
                        <div className="text-xs font-semibold">{m.label}</div>
                        <div className="text-[10px] text-gray-400 mt-1">{m.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {proxyType === 'manual' && (
                <div className="space-y-2 pt-2">
                  <label className="text-xs text-gray-300 block">代理服务器地址与端口 (如 HTTP / SOCKS5)</label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={proxyUrl}
                      onChange={(e) => setProxyUrl(e.target.value)}
                      placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:10808"
                      className="flex-1 px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                    />
                    <button
                      onClick={() => handleSaveProxy('manual', proxyUrl)}
                      className="px-4 py-2 bg-primary hover:bg-primary/90 text-white rounded-xl text-xs font-medium transition cursor-pointer"
                    >
                      保存
                    </button>
                  </div>
                </div>
              )}

              {/* 连通性测试 */}
              <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-gray-300">代理网络连通测试</span>
                  <button
                    onClick={handleTestProxy}
                    disabled={proxyTesting}
                    className="px-3.5 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-xs text-white font-medium transition cursor-pointer flex items-center space-x-1.5 disabled:opacity-50"
                  >
                    {proxyTesting && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                    <span>测试连接</span>
                  </button>
                </div>

                {/* 测速目标选择下拉框与自定义输入 */}
                <div className="space-y-2 pt-1">
                  <label className="text-xs text-gray-400 block">测试目标网址</label>
                  <select
                    value={proxyTestTarget}
                    onChange={(e) => setProxyTestTarget(e.target.value as ProxyTestTarget)}
                    className="w-full px-3 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-primary cursor-pointer"
                  >
                    <option value="google" className="bg-white text-[#1D1D1F] dark:bg-[#161922] dark:text-white">
                      1. Google (全球外网连通性)
                    </option>
                    <option
                      value="emby"
                      disabled={!currentEmbyServer}
                      className="bg-white text-[#1D1D1F] dark:bg-[#161922] dark:text-white"
                    >
                      2. 当前 Emby 服务器 {currentEmbyServer ? `(${currentEmbyServer.name || currentEmbyServer.url})` : '(尚未添加)'}
                    </option>
                    <option value="custom" className="bg-white text-[#1D1D1F] dark:bg-[#161922] dark:text-white">
                      3. 自定义网址
                    </option>
                  </select>

                  {proxyTestTarget === 'custom' && (
                    <div className="pt-1">
                      <input
                        type="text"
                        value={customProxyTestUrl}
                        onChange={(e) => setCustomProxyTestUrl(e.target.value)}
                        placeholder="请输入测试网址，例如 https://api.github.com"
                        className="w-full px-3 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                      />
                    </div>
                  )}
                </div>

                {proxyTestResult && (
                  <div
                    className={`text-xs p-2.5 rounded-lg border ${
                      proxyTestResult.ok
                        ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
                        : 'bg-red-500/10 border-red-500/20 text-red-400'
                    }`}
                  >
                    {proxyTestResult.ok
                      ? `代理连通正常 · 延迟 ${proxyTestResult.latency ?? 0} ms`
                      : `连接失败：${proxyTestResult.error || '无法连接'}`}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 6. 配置同步与备份面板 */}
          {activeTab === 'sync' && (
            <div className="space-y-8">
              {/* 顶部标题区 */}
              <div className="border-b border-white/10 pb-4">
                <h2 className="text-base font-bold text-white flex items-center space-x-2">
                  <FolderSync className="w-5 h-5 text-primary" />
                  <span>配置同步与备份</span>
                </h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  导出或导入本地备份文件、通过云端与 NAS 在多台设备间同步配置，以及在多个 Emby 服务器之间同步同剧集播放进度。
                </p>
              </div>

              {/* 模块 1：本地文件备份与还原 */}
              <div className="space-y-4">
                <div className="flex items-center space-x-2 text-xs font-semibold text-white">
                  <HardDrive className="w-4 h-4 text-primary" />
                  <span>本地文件备份与恢复</span>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {/* 导出卡片 */}
                  <div className="bg-white/5 border border-white/10 rounded-xl p-4 flex flex-col justify-between space-y-4">
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center space-x-2">
                          <Download className="w-4 h-4 text-primary" />
                          <h3 className="text-sm font-semibold text-white">导出配置</h3>
                        </div>
                      </div>

                      <p className="text-xs text-gray-400">
                        导出服务器、弹幕偏好与播放设置等全部配置。
                      </p>

                      <div className="p-2.5 rounded-lg bg-black/30 border border-white/5 space-y-1.5 text-[11px] text-gray-400">
                        <div className="flex justify-between">
                          <span>包含数据概览：</span>
                          <span className="text-gray-300 font-mono">
                            {embyServers.length} 个服务器 · {danmuServers.length} 个弹幕源
                          </span>
                        </div>
                      </div>

                      {/* 脱敏开关 */}
                      <label className="flex items-center space-x-2 text-xs text-gray-300 cursor-pointer pt-1">
                        <input
                          type="checkbox"
                          checked={exportIncludeSecrets}
                          onChange={(e) => setExportIncludeSecrets(e.target.checked)}
                          className="rounded border-white/20 text-primary focus:ring-primary accent-primary"
                        />
                        <span>包含账号密码与登录凭据（取消勾选将移除敏感信息）</span>
                      </label>

                      {/* 可选密码加密 */}
                      <div>
                        <label className="text-[11px] text-gray-400 block mb-1">
                          加密密码（可选）
                        </label>
                        <input
                          type="password"
                          value={exportPassphrase}
                          onChange={(e) => setExportPassphrase(e.target.value)}
                          placeholder="设置密码以加密备份文件（留空则不加密）"
                          className="w-full px-3 py-1.5 bg-black/30 border border-white/10 rounded-lg text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                        />
                      </div>
                    </div>

                    <div className="flex items-center space-x-2 pt-2 border-t border-white/5">
                      <button
                        onClick={handleDownloadExport}
                        disabled={exporting}
                        className={`flex-1 flex items-center justify-center space-x-1.5 px-3 py-2 rounded-lg text-white text-xs font-medium transition cursor-pointer ${
                          downloadResult
                            ? 'bg-emerald-600 hover:bg-emerald-500'
                            : 'bg-primary hover:bg-primary/90'
                        }`}
                      >
                        {downloadResult ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-white" />
                            <span>已导出</span>
                          </>
                        ) : (
                          <>
                            <Download className="w-3.5 h-3.5" />
                            <span>下载备份文件</span>
                          </>
                        )}
                      </button>
                      <button
                        onClick={handleCopyExport}
                        disabled={exporting}
                        className="px-3 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-gray-300 hover:text-white text-xs font-medium transition cursor-pointer flex items-center space-x-1"
                        title="复制配置内容"
                      >
                        {copiedToast ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                            <span className="text-emerald-400">已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>复制</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  {/* 导入卡片 */}
                  <div className="bg-white/5 border border-white/10 rounded-xl p-4 flex flex-col justify-between space-y-4">
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center space-x-2">
                          <Upload className="w-4 h-4 text-primary" />
                          <h3 className="text-sm font-semibold text-white">导入配置</h3>
                        </div>
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/10 text-gray-400">
                          本地恢复
                        </span>
                      </div>

                      {/* 隐藏的 input[file] */}
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".json,application/json"
                        onChange={handleFileChange}
                        className="hidden"
                      />

                      {/* 文件选择区 */}
                      {!importFileText ? (
                        <div
                          onClick={() => fileInputRef.current?.click()}
                          className="border border-dashed border-white/20 hover:border-primary/60 rounded-xl p-5 text-center cursor-pointer transition bg-black/20 hover:bg-black/30 flex flex-col items-center justify-center space-y-2"
                        >
                          <FileText className="w-6 h-6 text-gray-400" />
                          <div className="text-xs text-gray-300">
                            点击选择备份文件，或将 <span className="text-primary font-mono">.json</span> 拖入此处
                          </div>
                          <div className="text-[10px] text-gray-500">仅支持 Nocta 导出的有效配置备份文件</div>
                        </div>
                      ) : (
                        <div className="space-y-3 bg-black/30 border border-white/10 rounded-xl p-3">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center space-x-2 truncate">
                              <FileText className="w-4 h-4 text-primary flex-shrink-0" />
                              <span className="text-xs text-white truncate font-medium">
                                {importFileName}
                              </span>
                            </div>
                            <button
                              onClick={() => {
                                setImportFileText(null);
                                setImportFileName('');
                                setImportPayloadPreview(null);
                                setImportError(null);
                                setImportSuccessMsg(null);
                              }}
                              className="text-[11px] text-gray-400 hover:text-white underline cursor-pointer"
                            >
                              重选
                            </button>
                          </div>

                          {importPayloadPreview?.encrypted && (
                            <div className="flex items-center space-x-1.5 text-xs text-amber-400 bg-amber-500/10 border border-amber-500/20 p-2 rounded-lg">
                              <Lock className="w-3.5 h-3.5 flex-shrink-0" />
                              <span>该文件为加密备份，需输入密码解密</span>
                            </div>
                          )}

                          {importPayloadPreview?.encrypted && (
                            <div>
                              <label className="text-[11px] text-gray-400 block mb-1">解密密码</label>
                              <input
                                type="password"
                                value={importPassphrase}
                                onChange={(e) => setImportPassphrase(e.target.value)}
                                placeholder="输入该备份文件的加密密码"
                                className="w-full px-3 py-1.5 bg-white/5 border border-white/10 rounded-lg text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                              />
                            </div>
                          )}

                          {/* 导入模式 */}
                          <div className="space-y-1 pt-1">
                            <label className="text-[11px] text-gray-400 block">导入模式</label>
                            <div className="grid grid-cols-2 gap-2 text-xs">
                              <button
                                type="button"
                                onClick={() => setImportMode('merge')}
                                className={`px-2.5 py-1.5 rounded-lg border text-left transition cursor-pointer ${
                                  importMode === 'merge'
                                    ? 'bg-primary/20 border-primary text-white'
                                    : 'bg-white/5 border-white/10 text-gray-400 hover:text-white'
                                }`}
                              >
                                <div className="font-semibold text-[11px]">智能合并 (推荐)</div>
                                <div className="text-[9px] text-gray-400 mt-0.5">保留并整合现有项</div>
                              </button>
                              <button
                                type="button"
                                onClick={() => setImportMode('replace')}
                                className={`px-2.5 py-1.5 rounded-lg border text-left transition cursor-pointer ${
                                  importMode === 'replace'
                                    ? 'bg-red-500/20 border-red-500 text-white'
                                    : 'bg-white/5 border-white/10 text-gray-400 hover:text-white'
                                }`}
                              >
                                <div className="font-semibold text-[11px]">全量覆盖</div>
                                <div className="text-[9px] text-gray-400 mt-0.5">彻底替换本机全部项</div>
                              </button>
                            </div>
                          </div>
                        </div>
                      )}

                      {importError && (
                        <div className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 p-2.5 rounded-lg">
                          {importError}
                        </div>
                      )}
                      {importSuccessMsg && (
                        <div className="text-xs text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 p-2.5 rounded-lg">
                          {importSuccessMsg}
                        </div>
                      )}
                    </div>

                    <div className="pt-2 border-t border-white/5">
                      <button
                        onClick={handleExecuteImport}
                        disabled={!importFileText || importing}
                        className={`w-full flex items-center justify-center space-x-1.5 px-3 py-2 rounded-lg text-xs font-medium transition cursor-pointer ${
                          importFileText
                            ? 'bg-primary hover:bg-primary/90 text-white'
                            : 'bg-white/5 text-gray-500 cursor-not-allowed'
                        }`}
                      >
                        {importing ? (
                          <>
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            <span>正在导入...</span>
                          </>
                        ) : (
                          <>
                            <CheckCheck className="w-3.5 h-3.5" />
                            <span>确认执行导入</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* 模块 2：多端远程同步 (WebDAV / S3 / SMB) */}
              <div className="space-y-4 pt-2">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-white/10 pt-6">
                  <div>
                    <div className="flex items-center space-x-2 text-xs font-semibold text-white">
                      <Cloud className="w-4 h-4 text-primary" />
                      <span>多端远程同步</span>
                    </div>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      通过网盘、对象存储或局域网 NAS 在多台设备间同步配置；冲突按分项修改时间保留最新，删除操作不复活
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    <label
                      className="flex items-center space-x-2 text-xs text-gray-300 cursor-pointer"
                      title="应用启动时自动执行一次双向智能合并"
                    >
                      <input
                        type="checkbox"
                        checked={syncStore.autoSyncOnStartup}
                        onChange={(e) =>
                          syncStore.updateSyncConfig({ autoSyncOnStartup: e.target.checked })
                        }
                        className="rounded border-white/20 text-primary focus:ring-primary accent-primary"
                      />
                      <span>启动时自动同步</span>
                    </label>

                    <label
                      className="flex items-center space-x-2 text-xs text-gray-300 cursor-pointer"
                      title="修改服务器密码/线路/弹幕节点后立即合并并推送至远端，其余偏好设置延迟 4 秒自动推送"
                    >
                      <input
                        type="checkbox"
                        checked={syncStore.autoSyncOnChange}
                        onChange={(e) =>
                          syncStore.updateSyncConfig({ autoSyncOnChange: e.target.checked })
                        }
                        className="rounded border-white/20 text-primary focus:ring-primary accent-primary"
                      />
                      <span>变更时自动同步</span>
                    </label>

                    <label className="flex items-center space-x-2 text-xs text-gray-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={syncStore.enabled}
                        onChange={(e) => syncStore.updateSyncConfig({ enabled: e.target.checked })}
                        className="rounded border-white/20 text-primary focus:ring-primary accent-primary"
                      />
                      <span className="font-semibold text-white">启用配置同步</span>
                    </label>
                  </div>
                </div>

                {/* 协议选择标签页 */}
                <div className="flex items-center space-x-2 border-b border-white/10 pb-2">
                  {[
                    { id: 'webdav', label: 'WebDAV 网盘', desc: '坚果云 / Nextcloud / Alist' },
                    { id: 's3', label: 'S3 对象存储', desc: 'AWS / Cloudflare R2 / MinIO' },
                    { id: 'smb', label: 'SMB 局域网共享', desc: '家庭 NAS / Windows 共享' },
                  ].map((tab) => {
                    const isSelected = syncStore.provider === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() =>
                          syncStore.updateSyncConfig({ provider: tab.id as SyncProviderType })
                        }
                        className={`px-3.5 py-2 rounded-xl text-xs font-medium transition cursor-pointer text-left ${
                          isSelected
                            ? 'bg-primary text-white shadow-md shadow-primary/20'
                            : 'bg-white/5 text-gray-400 hover:text-white hover:bg-white/10'
                        }`}
                      >
                        <div className="font-semibold">{tab.label}</div>
                        <div className={`text-[9px] mt-0.5 ${isSelected ? 'text-white/80' : 'text-gray-500'}`}>
                          {tab.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* 对应协议表单 */}
                <div className="bg-black/30 border border-white/10 rounded-xl p-5 space-y-4">
                  {/* WebDAV 表单 */}
                  {syncStore.provider === 'webdav' && (
                    <div className="space-y-4">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div className="md:col-span-2">
                          <label className="text-[11px] text-gray-400 block mb-1">
                            WebDAV 目录地址 (URL)
                          </label>
                          <input
                            type="text"
                            value={syncStore.webdav.url}
                            onChange={(e) => syncStore.updateWebDavConfig({ url: e.target.value })}
                            placeholder="如：https://dav.jianguoyun.com/dav/nocta/ 或 http://192.168.1.100:5244/dav/nocta/"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">用户名 / 账号</label>
                          <input
                            type="text"
                            value={syncStore.webdav.username}
                            onChange={(e) =>
                              syncStore.updateWebDavConfig({ username: e.target.value })
                            }
                            placeholder="如：user@example.com"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                          />
                        </div>
                        <div>
                          <div className="flex justify-between items-center mb-1">
                            <label className="text-[11px] text-gray-400">密码 / 应用专有密码</label>
                            <button
                              type="button"
                              onClick={() => setShowWebDavPassword(!showWebDavPassword)}
                              className="text-[10px] text-gray-400 hover:text-white"
                            >
                              {showWebDavPassword ? '隐藏' : '显示'}
                            </button>
                          </div>
                          <input
                            type={showWebDavPassword ? 'text' : 'password'}
                            value={syncStore.webdav.password || ''}
                            onChange={(e) =>
                              syncStore.updateWebDavConfig({ password: e.target.value })
                            }
                            placeholder="网盘密码或 WebDAV 授权密码"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">远端同步文件名</label>
                          <input
                            type="text"
                            value={syncStore.webdav.fileName || 'nocta-sync.json'}
                            onChange={(e) =>
                              syncStore.updateWebDavConfig({ fileName: e.target.value })
                            }
                            placeholder="nocta-sync.json"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* S3 表单 */}
                  {syncStore.provider === 's3' && (
                    <div className="space-y-4">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div className="md:col-span-2">
                          <label className="text-[11px] text-gray-400 block mb-1">
                            S3 服务端点 (Endpoint URL)
                          </label>
                          <input
                            type="text"
                            value={syncStore.s3.endpoint}
                            onChange={(e) => syncStore.updateS3Config({ endpoint: e.target.value })}
                            placeholder="如：https://<account>.r2.cloudflarestorage.com 或 http://192.168.1.100:9000"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">Bucket 存储桶名称</label>
                          <input
                            type="text"
                            value={syncStore.s3.bucket}
                            onChange={(e) => syncStore.updateS3Config({ bucket: e.target.value })}
                            placeholder="如：nocta-sync"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">区域 (Region)</label>
                          <input
                            type="text"
                            value={syncStore.s3.region || 'auto'}
                            onChange={(e) => syncStore.updateS3Config({ region: e.target.value })}
                            placeholder="auto 或 us-east-1"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">Access Key ID</label>
                          <input
                            type="text"
                            value={syncStore.s3.accessKeyId}
                            onChange={(e) =>
                              syncStore.updateS3Config({ accessKeyId: e.target.value })
                            }
                            placeholder="S3 访问密钥 ID"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <div className="flex justify-between items-center mb-1">
                            <label className="text-[11px] text-gray-400">Secret Access Key</label>
                            <button
                              type="button"
                              onClick={() => setShowS3Secret(!showS3Secret)}
                              className="text-[10px] text-gray-400 hover:text-white"
                            >
                              {showS3Secret ? '隐藏' : '显示'}
                            </button>
                          </div>
                          <input
                            type={showS3Secret ? 'text' : 'password'}
                            value={syncStore.s3.secretAccessKey}
                            onChange={(e) =>
                              syncStore.updateS3Config({ secretAccessKey: e.target.value })
                            }
                            placeholder="S3 私有访问秘钥"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">路径前缀 (Prefix，可选)</label>
                          <input
                            type="text"
                            value={syncStore.s3.prefix || 'nocta/'}
                            onChange={(e) => syncStore.updateS3Config({ prefix: e.target.value })}
                            placeholder="nocta/"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">远端同步文件名</label>
                          <input
                            type="text"
                            value={syncStore.s3.fileName || 'nocta-sync.json'}
                            onChange={(e) => syncStore.updateS3Config({ fileName: e.target.value })}
                            placeholder="nocta-sync.json"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* SMB 表单 */}
                  {syncStore.provider === 'smb' && (
                    <div className="space-y-4">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">主机名或 IP 地址</label>
                          <input
                            type="text"
                            value={syncStore.smb.host}
                            onChange={(e) => syncStore.updateSmbConfig({ host: e.target.value })}
                            placeholder="如：192.168.1.100 或 nas.local"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">共享文件夹名称 (Share)</label>
                          <input
                            type="text"
                            value={syncStore.smb.share}
                            onChange={(e) => syncStore.updateSmbConfig({ share: e.target.value })}
                            placeholder="如：share 或 media 或 backup"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">子目录相对路径 (Path，可选)</label>
                          <input
                            type="text"
                            value={syncStore.smb.path || 'nocta'}
                            onChange={(e) => syncStore.updateSmbConfig({ path: e.target.value })}
                            placeholder="nocta"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">用户名 (可选，匿名可留空)</label>
                          <input
                            type="text"
                            value={syncStore.smb.username || ''}
                            onChange={(e) =>
                              syncStore.updateSmbConfig({ username: e.target.value })
                            }
                            placeholder="NAS 账号或 Windows 账号"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                          />
                        </div>
                        <div>
                          <div className="flex justify-between items-center mb-1">
                            <label className="text-[11px] text-gray-400">密码 (可选)</label>
                            <button
                              type="button"
                              onClick={() => setShowSmbPassword(!showSmbPassword)}
                              className="text-[10px] text-gray-400 hover:text-white"
                            >
                              {showSmbPassword ? '隐藏' : '显示'}
                            </button>
                          </div>
                          <input
                            type={showSmbPassword ? 'text' : 'password'}
                            value={syncStore.smb.password || ''}
                            onChange={(e) =>
                              syncStore.updateSmbConfig({ password: e.target.value })
                            }
                            placeholder="SMB 共享登录密码"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] text-gray-400 block mb-1">远端同步文件名</label>
                          <input
                            type="text"
                            value={syncStore.smb.fileName || 'nocta-sync.json'}
                            onChange={(e) => syncStore.updateSmbConfig({ fileName: e.target.value })}
                            placeholder="nocta-sync.json"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* 端到端加密设置 (全协议共享) */}
                  <div className="border-t border-white/10 pt-4 space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center space-x-1.5 text-xs font-semibold text-white">
                        <ShieldCheck className="w-4 h-4 text-emerald-400" />
                        <span>同步加密密码（推荐）</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowSyncPassphrase(!showSyncPassphrase)}
                        className="text-[11px] text-gray-400 hover:text-white"
                      >
                        {showSyncPassphrase ? '隐藏' : '显示'}
                      </button>
                    </div>

                    <p className="text-[11px] text-gray-400">
                      上传前会在本地加密配置，多台设备需填写相同密码。
                    </p>

                    <input
                      type={showSyncPassphrase ? 'text' : 'password'}
                      value={syncStore.encryptionPassphrase}
                      onChange={(e) =>
                        syncStore.updateSyncConfig({ encryptionPassphrase: e.target.value })
                      }
                      placeholder="输入加密密码（留空则不加密）"
                      className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                    />
                  </div>
                </div>

                {/* 测试连接反馈与操作控制台 */}
                <div className="bg-white/5 border border-white/10 rounded-xl p-4 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                    <div className="space-y-1">
                      <div className="flex items-center space-x-2">
                        <span className="text-gray-400">同步状态：</span>
                        {syncStore.lastSyncStatus === 'success' && (
                          <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 text-[10px] font-semibold">
                            同步正常
                          </span>
                        )}
                        {syncStore.lastSyncStatus === 'error' && (
                          <span className="px-2 py-0.5 rounded-full bg-red-500/20 text-red-400 text-[10px] font-semibold">
                            上次失败
                          </span>
                        )}
                        {syncStore.lastSyncStatus === 'syncing' && (
                          <span className="px-2 py-0.5 rounded-full bg-primary/20 text-primary text-[10px] font-semibold animate-pulse">
                            正在同步
                          </span>
                        )}
                        {syncStore.lastSyncStatus === 'idle' && (
                          <span className="px-2 py-0.5 rounded-full bg-gray-500/20 text-gray-400 text-[10px]">
                            尚未同步
                          </span>
                        )}
                        {syncStore.lastSyncTime && (
                          <span className="text-[10px] text-gray-500">
                            {new Date(syncStore.lastSyncTime).toLocaleString()}
                          </span>
                        )}
                      </div>
                      {syncStore.lastSyncMessage && (
                        <div className="text-[11px] text-gray-400">{syncStore.lastSyncMessage}</div>
                      )}
                    </div>

                    <button
                      onClick={handleTestSync}
                      disabled={syncTesting}
                      className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-white transition cursor-pointer flex items-center space-x-1.5 self-start sm:self-center"
                    >
                      {syncTesting ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Activity className="w-3.5 h-3.5" />
                      )}
                      <span>测试远程连接</span>
                    </button>
                  </div>

                  {syncTestResult && (
                    <div
                      className={`text-xs p-3 rounded-lg border ${
                        syncTestResult.ok
                          ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
                          : 'bg-red-500/10 border-red-500/20 text-red-400'
                      }`}
                    >
                      {syncTestResult.ok
                        ? `连接成功 · 延迟 ${syncTestResult.latency} ms · 远程文件：${
                            syncTestResult.fileExists ? '已存在' : '尚未创建 (首次同步将自动初始化)'
                          }`
                        : `连接失败：${syncTestResult.error}`}
                    </div>
                  )}

                  {syncActionMsg && (
                    <div
                      className={`text-xs p-3 rounded-lg border ${
                        syncActionMsg.ok
                          ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
                          : 'bg-red-500/10 border-red-500/20 text-red-400'
                      }`}
                    >
                      {syncActionMsg.text}
                    </div>
                  )}

                  {/* 核心同步操作按钮栏 */}
                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-white/5">
                    <button
                      onClick={() => handleSyncNow('smart_merge')}
                      disabled={syncStore.isSyncing}
                      className="flex-1 min-w-[180px] flex items-center justify-center space-x-2 px-4 py-2 rounded-xl bg-primary hover:bg-primary/90 text-white text-xs font-semibold shadow-lg shadow-primary/25 transition cursor-pointer"
                    >
                      {syncStore.isSyncing ? (
                        <RefreshCw className="w-4 h-4 animate-spin" />
                      ) : (
                        <ArrowUpDown className="w-4 h-4" />
                      )}
                      <span>立即同步 (双向智能合并)</span>
                    </button>

                    <button
                      onClick={() => {
                        if (confirm('确定要将本机配置上传并覆盖远程备份吗？')) {
                          handleSyncNow('upload_only');
                        }
                      }}
                      disabled={syncStore.isSyncing}
                      className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300 hover:text-white text-xs font-medium transition cursor-pointer flex items-center space-x-1.5"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>上传覆盖远程</span>
                    </button>

                    <button
                      onClick={() => {
                        if (confirm('确定要从远端下载并覆盖本机所有配置吗？')) {
                          handleSyncNow('download_only');
                        }
                      }}
                      disabled={syncStore.isSyncing}
                      className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300 hover:text-white text-xs font-medium transition cursor-pointer flex items-center space-x-1.5"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>从远程下载覆盖</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* 模块 3：跨 Emby 服务器播放进度同步 */}
              <CrossServerSyncPanel />
            </div>
          )}

          {/* 7. 关于与更新面板 */}
          {activeTab === 'about' && (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/10 pb-6">
                <div className="flex items-center space-x-4">
                  <img
                    src="/app-icon.svg"
                    alt="Nocta"
                    className="w-16 h-16 rounded-2xl p-1 bg-white/5 border border-white/10"
                  />
                  <div>
                    <h2 className="text-xl font-bold text-[#1D1D1F] dark:text-white flex flex-wrap items-center gap-2">
                      <span>Nocta · 诺塔</span>
                      <span className="text-xs px-2 py-0.5 rounded-full bg-black/[0.06] dark:bg-white/10 text-[#48484A] dark:text-gray-200 font-mono font-normal">
                        v{updater.runtimeVersion}
                      </span>
                      {updater.platformTarget && (
                        <InfoHint
                          align="left"
                          placement="bottom"
                          content={`当前系统架构：${updater.platformTarget}`}
                        />
                      )}
                    </h2>
                    <p className="text-xs text-gray-400 mt-1">
                      私人影院客户端 · 支持 Emby / Jellyfin 媒体库与弹幕播放
                    </p>
                    <p className="text-[11px] text-gray-500 mt-1 flex items-center space-x-1.5">
                      <Clock className="w-3 h-3" />
                      <span>
                        上次检查：
                        {updater.lastCheckedAt
                          ? new Date(updater.lastCheckedAt).toLocaleString()
                          : '尚未检查'}
                      </span>
                    </p>
                  </div>
                </div>

                <button
                  onClick={() => updater.checkForUpdates({ silent: false })}
                  disabled={
                    updater.status === 'checking' ||
                    updater.status === 'downloading' ||
                    updater.status === 'installing'
                  }
                  className="px-4 py-2 rounded-xl bg-primary hover:bg-primary-hover text-slate-950 font-semibold text-xs inline-flex items-center space-x-2 transition cursor-pointer disabled:opacity-50 self-start sm:self-center shadow-lg shadow-sky-500/20"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${updater.status === 'checking' ? 'animate-spin' : ''}`}
                  />
                  <span>
                    {updater.status === 'checking' ? '正在检查更新...' : '检查更新'}
                  </span>
                </button>
              </div>

              {/* 更新状态展示卡 */}
              {updater.status === 'up_to_date' && (
                <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center space-x-2.5 text-xs text-emerald-200">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                  <span>当前 v{updater.runtimeVersion} 已是所选通道的最新版本。</span>
                </div>
              )}

              {updater.status === 'error' && updater.error && (
                <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 flex items-start justify-between gap-3 text-xs text-red-200">
                  <div className="flex items-start space-x-2.5 min-w-0">
                    <AlertCircle className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" />
                    <div className="space-y-1 min-w-0">
                      <p className="font-medium break-words">{updater.error}</p>
                      <p className="text-[11px] text-red-300/80">
                        请检查网络或代理设置，也可在下方填写下载加速镜像地址。
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={() => updater.checkForUpdates({ silent: false })}
                    className="px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-100 text-[11px] font-medium shrink-0 transition cursor-pointer"
                  >
                    重试
                  </button>
                </div>
              )}

              {updater.updateInfo &&
                (updater.status === 'available' ||
                  updater.status === 'downloading' ||
                  updater.status === 'installing' ||
                  updater.status === 'ready_to_restart') && (
                  <div className="p-4 rounded-2xl bg-sky-500/[0.08] border border-sky-400/30 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center space-x-2">
                        <Sparkles className="w-4 h-4 text-sky-400" />
                        <span className="text-sm font-bold text-[#1D1D1F] dark:text-white">
                          发现新版本 v{updater.updateInfo.version}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                            updater.updateInfo.channel === 'prerelease'
                              ? 'bg-amber-500/15 border-amber-400/30 text-amber-300'
                              : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
                          }`}
                        >
                          {updater.updateInfo.channel === 'prerelease' ? '预发布' : '正式版'}
                        </span>
                      </div>

                      <div className="flex items-center space-x-2">
                        <button
                          onClick={() => updater.setDetailsModalOpen(true)}
                          className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-slate-200 text-xs transition cursor-pointer"
                        >
                          完整详情
                        </button>
                        {updater.status === 'ready_to_restart' ? (
                          <button
                            onClick={() => updater.relaunchToApply()}
                            className="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs inline-flex items-center space-x-1.5 transition cursor-pointer"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>立即重启更新</span>
                          </button>
                        ) : (
                          <button
                            onClick={() => updater.installUpdate()}
                            disabled={
                              updater.status === 'downloading' || updater.status === 'installing'
                            }
                            className="px-3.5 py-1.5 rounded-lg bg-[#38BDF8] hover:bg-[#0ea5e9] text-slate-950 font-bold text-xs inline-flex items-center space-x-1.5 transition cursor-pointer disabled:opacity-60"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>
                              {updater.status === 'installing'
                                ? '正在安装...'
                                : updater.status === 'downloading'
                                ? '正在下载...'
                                : '下载并安装'}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>

                    {updater.updateInfo.body && (
                      <div className="max-h-40 overflow-y-auto custom-scrollbar rounded-xl bg-black/30 border border-white/[0.07] p-3 text-xs text-slate-300 leading-relaxed">
                        <ReleaseNotesContent body={updater.updateInfo.body} />
                      </div>
                    )}

                    {(updater.status === 'downloading' || updater.status === 'installing') && (
                      <div className="space-y-1.5 pt-1">
                        <div className="w-full h-2 rounded-full bg-black/40 overflow-hidden">
                          <div
                            className="h-full bg-gradient-to-r from-sky-400 to-cyan-300 transition-all duration-150"
                            style={{
                              width: `${
                                typeof updater.progress?.percent === 'number'
                                  ? Math.max(0, Math.min(100, Math.round(updater.progress.percent)))
                                  : 12
                              }%`,
                            }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono tabular-nums">
                          <span>
                            {formatUpdateBytes(updater.progress?.downloadedBytes)}
                            {updater.progress?.totalBytes
                              ? ` / ${formatUpdateBytes(updater.progress.totalBytes)}`
                              : ''}
                          </span>
                          <span>
                            {[
                              typeof updater.progress?.percent === 'number'
                                ? `${Math.round(updater.progress.percent)}%`
                                : null,
                              formatUpdateSpeed(updater.progress?.speedBps),
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}

              {/* 自动更新偏好设置 */}
              <div className="p-4 rounded-xl bg-white/[0.03] border border-white/10 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white">启动时自动检查更新</h3>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      在后台静默检查新版本，观影期间不打扰。
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer flex-shrink-0">
                    <input
                      type="checkbox"
                      checked={updater.autoCheckOnStartup}
                      onChange={(e) =>
                        updater.updatePreferences({ autoCheckOnStartup: e.target.checked })
                      }
                      className="sr-only peer"
                    />
                    <div className="w-10 h-5 bg-black/15 dark:bg-white/15 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:shadow-sm after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-primary" />
                  </label>
                </div>

                <div className="border-t border-white/[0.06] pt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white">更新通道</h3>
                    <p className="text-[11px] text-gray-400 mt-0.5">
                      正式版更稳定，预发布版可抢先体验新功能。
                    </p>
                  </div>
                  <div className="inline-flex rounded-xl bg-black/40 p-1 border border-white/10 self-start">
                    {(
                      [
                        { id: 'stable', label: '正式版' },
                        { id: 'prerelease', label: '预发布版' },
                      ] as const
                    ).map((opt) => {
                      const active = updater.channel === opt.id;
                      return (
                        <button
                          key={opt.id}
                          onClick={() => updater.updatePreferences({ channel: opt.id })}
                          className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                            active
                              ? 'bg-primary text-slate-950 font-semibold shadow'
                              : 'text-gray-400 hover:text-white'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="border-t border-white/[0.06] pt-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white flex items-center gap-1.5">
                      <span>更新下载加速镜像（可选）</span>
                      <InfoHint
                        align="left"
                        content="安装包均经过安全校验，镜像仅用于加速下载。"
                      />
                    </h3>
                    {updater.ignoredVersion && (
                      <div className="flex items-center space-x-2 text-[11px] text-amber-300">
                        <span>已忽略 v{updater.ignoredVersion}</span>
                        <button
                          onClick={() => updater.clearIgnoredVersion()}
                          className="text-sky-400 hover:underline cursor-pointer"
                        >
                          恢复提醒
                        </button>
                      </div>
                    )}
                  </div>
                  <input
                    type="text"
                    value={updater.mirrorPrefix}
                    onChange={(e) => updater.updatePreferences({ mirrorPrefix: e.target.value })}
                    onBlur={(e) =>
                      updater.updatePreferences({ mirrorPrefix: e.target.value.trim() })
                    }
                    placeholder="例如 https://gh-proxy.example.com/ （留空则直接连接或走全局代理）"
                    className="w-full px-3 py-2 rounded-xl bg-black/40 border border-white/10 focus:border-sky-400/60 focus:outline-none text-xs text-gray-200 placeholder:text-gray-500 font-mono"
                  />
                </div>
              </div>

              {/* 快捷键速查表 */}
              <div className="space-y-3">
                <h3 className="text-xs font-semibold text-[#1D1D1F] dark:text-white">快捷键指南</h3>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-2.5 text-xs">
                  {[
                    { key: '空格 (Space)', desc: '播放 / 暂停' },
                    { key: 'D', desc: '弹幕显示 / 隐藏' },
                    { key: 'F', desc: '全屏模式切换' },
                    { key: 'Ctrl + K', desc: '全局聚合搜索' },
                    { key: '← / →', desc: '快退 / 快进 5 秒' },
                    { key: '↑ / ↓', desc: '音量增加 / 减小' },
                  ].map((s) => (
                    <div
                      key={s.key}
                      className="p-2.5 rounded-xl bg-white/5 border border-white/5 flex items-center justify-between"
                    >
                      <span className="font-mono text-gray-300">{s.key}</span>
                      <span className="text-gray-500">{s.desc}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* 开源仓库 */}
              <div className="p-4 rounded-xl bg-white/5 border border-white/10 text-xs text-gray-400 leading-relaxed">
                <p>
                  <strong>开源仓库</strong>：
                  <a
                    href="https://github.com/wade6716/Nocta"
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary hover:underline ml-1 inline-flex items-center space-x-1"
                  >
                    <span>github.com/wade6716/Nocta</span>
                    <ExternalLink className="w-3 h-3 inline" />
                  </a>
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 备份下载成功浮动 Toast (右上角常驻反馈，即使滚动也能清晰看到) */}
      {downloadResult && (
        <div className="fixed top-8 right-8 z-50 max-w-sm bg-[#12151d]/95 backdrop-blur-xl border border-emerald-500/40 text-white text-xs p-3.5 rounded-2xl shadow-2xl flex items-start space-x-3 animate-in fade-in slide-in-from-top-3">
          <div className="w-8 h-8 rounded-xl bg-emerald-500/20 border border-emerald-500/30 flex items-center justify-center flex-shrink-0 mt-0.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-white">备份文件已导出</span>
              <button
                onClick={() => setDownloadResult(null)}
                className="text-gray-400 hover:text-white transition p-0.5 ml-2 cursor-pointer"
                title="关闭提示"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div
              className="text-gray-300 font-mono text-[11px] truncate mt-1 bg-black/40 px-2 py-0.5 rounded"
              title={downloadResult.filePath || downloadResult.fileName}
            >
              {downloadResult.fileName}
            </div>
            <p className="text-gray-400 text-[10px] mt-1 leading-snug">
              {downloadResult.openedFolder
                ? '已自动在系统文件管理器中打开下载目录'
                : '文件已保存至系统默认下载目录'}
            </p>
            {downloadResult.filePath && (
              <div className="mt-2.5 flex items-center space-x-2">
                <button
                  onClick={() => revealBackupInFileManager(downloadResult.directory || downloadResult.filePath!)}
                  className="px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 text-[10px] font-medium transition flex items-center space-x-1 cursor-pointer border border-emerald-500/30"
                  title="打开下载目录"
                >
                  <FolderOpen className="w-3 h-3" />
                  <span>打开下载目录</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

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
    </div>
  );
};

export default SettingsPage;
