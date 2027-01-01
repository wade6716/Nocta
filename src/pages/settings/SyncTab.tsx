import React, { useState, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Activity,
  RefreshCw,
  FolderSync,
  Download,
  Upload,
  Copy,
  Lock,
  FileText,
  CheckCheck,
  HardDrive,
  Cloud,
  ShieldCheck,
  ArrowUpDown,
  FolderOpen,
  X,
} from 'lucide-react';
import { useAuthStore } from '../../stores/useAuthStore';
import { useDanmuStore } from '../../stores/useDanmuStore';
import { usePlayerStore } from '../../stores/usePlayerStore';
import { CrossServerSyncPanel } from '../../components/settings/CrossServerSyncPanel';
import {
  hasConfiguredSyncEndpoint,
  useSyncStore,
  SyncProviderType,
} from '../../stores/useSyncStore';
import {
  exportLocalConfig,
  parseBackupPayload,
  applyConfigToStores,
  downloadBackupFile,
  revealBackupInFileManager,
  copyBackupToClipboard,
  NoctaBackupPayload,
  BackupFileDownloadResult,
} from '../../services/configBackupService';
import { formatHttpErrorMessage, isTauriEnvironment } from '../../api/http';
import { getCurrentWebview } from '@tauri-apps/api/webview';

export const SyncTab: React.FC = () => {
  const embyServerCount = useAuthStore((s) => s.servers.length);
  const danmuServerCount = useDanmuStore((s) => s.servers.length);
  const skipSegmentCount = usePlayerStore((s) => Object.keys(s.skipSegments).length);
  // 导出导入与多端同步状态
  const syncStore = useSyncStore(
    useShallow((s) => ({
      autoSyncOnStartup: s.autoSyncOnStartup,
      autoSyncOnChange: s.autoSyncOnChange,
      enabled: s.enabled,
      encryptionPassphrase: s.encryptionPassphrase,
      isSyncing: s.isSyncing,
      lastSyncDiffSummary: s.lastSyncDiffSummary,
      lastSyncMessage: s.lastSyncMessage,
      lastSyncStatus: s.lastSyncStatus,
      lastSyncTime: s.lastSyncTime,
      pendingLocalDirtyAt: s.pendingLocalDirtyAt,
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
  const hasConfiguredEndpoint = hasConfiguredSyncEndpoint(syncStore);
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
  const [isDraggingImportFile, setIsDraggingImportFile] = useState(false);
  const [pendingOverwriteMode, setPendingOverwriteMode] = useState<
    'upload_only' | 'download_only' | null
  >(null);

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
    // 阻止页面级默认拖拽文件导航，避免在未命中拖放区时 WebView 跳转到原始文件
    const preventWindowDrop = (e: DragEvent) => {
      e.preventDefault();
    };
    window.addEventListener('dragover', preventWindowDrop);
    window.addEventListener('drop', preventWindowDrop);

    let disposed = false;
    let unlistenDragDrop: (() => void) | null = null;
    if (isTauriEnvironment()) {
      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (disposed) return;
          const payload = event.payload;
          if (payload.type === 'enter' || payload.type === 'over') {
            setIsDraggingImportFile(true);
          } else if (payload.type === 'leave') {
            setIsDraggingImportFile(false);
          } else if (payload.type === 'drop') {
            setIsDraggingImportFile(false);
            const droppedJson = payload.paths?.find((p) => /\.json$/i.test(p));
            if (droppedJson) {
              setImportError(
                '受桌面安全沙箱限制，无法直接读取拖入的文件路径，请点击上方区域选择该 .json 备份文件'
              );
            } else if (payload.paths && payload.paths.length > 0) {
              setImportError('仅支持 .json 格式的 Nocta 配置备份文件');
            }
          }
        })
        .then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlistenDragDrop = fn;
          }
        })
        .catch(() => {});
    }

    return () => {
      disposed = true;
      window.removeEventListener('dragover', preventWindowDrop);
      window.removeEventListener('drop', preventWindowDrop);
      unlistenDragDrop?.();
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
      window.dispatchEvent(
        new CustomEvent('nocta:toast', {
          detail: { message: `导出备份文件失败: ${e?.message || '未知错误'}`, type: 'error' },
        })
      );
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
      window.dispatchEvent(
        new CustomEvent('nocta:toast', {
          detail: { message: `复制失败: ${e?.message || '未知错误'}`, type: 'error' },
        })
      );
    } finally {
      setExporting(false);
    }
  };

  const loadImportFile = (file: File) => {
    if (!file.name.toLowerCase().endsWith('.json') && file.type !== 'application/json') {
      setImportError('仅支持 .json 格式的 Nocta 配置备份文件');
      return;
    }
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

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    loadImportFile(file);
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
        `导入成功！已应用 ${stats.serverCount} 个服务器、${stats.danmuServerCount} 个弹幕节点、${stats.bindingCount} 个弹幕绑定、${stats.skipSegmentCount} 条片头片尾`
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
    const wasDisabled = !useSyncStore.getState().enabled;
    const res = await syncStore.syncNow(mode);
    if (res.success && wasDisabled && (mode === 'smart_merge' || mode === 'upload_only')) {
      // 用户手动执行同步成功后自动开启多端同步总开关，彻底避免“显示同步正常但后台未启用”的陷阱
      syncStore.updateSyncConfig({
        enabled: true,
        autoSyncOnStartup: true,
        autoSyncOnChange: true,
      });
      setSyncActionMsg({
        text: `${res.message}（已为你自动开启多端自动同步）`,
        ok: true,
      });
      return;
    }
    setSyncActionMsg({ text: res.message, ok: res.success });
  };

  const handleToggleSyncEnabled = (nextEnabled: boolean) => {
    if (nextEnabled) {
      const ensureAutoFlags =
        !syncStore.autoSyncOnStartup && !syncStore.autoSyncOnChange
          ? { autoSyncOnStartup: true, autoSyncOnChange: true }
          : {};
      syncStore.updateSyncConfig({ enabled: true, ...ensureAutoFlags });
      if (hasConfiguredEndpoint && !syncStore.isSyncing) {
        void handleSyncNow('smart_merge');
      }
    } else {
      syncStore.updateSyncConfig({ enabled: false });
    }
  };

  return (
    <>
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
                            {embyServerCount} 个服务器 · {danmuServerCount} 个弹幕源 · {skipSegmentCount} 条片头片尾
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
                          onDragEnter={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setIsDraggingImportFile(true);
                          }}
                          onDragOver={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setIsDraggingImportFile(true);
                          }}
                          onDragLeave={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setIsDraggingImportFile(false);
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setIsDraggingImportFile(false);
                            const file = e.dataTransfer?.files?.[0];
                            if (file) {
                              loadImportFile(file);
                            }
                          }}
                          className={`border border-dashed rounded-xl p-5 text-center cursor-pointer transition flex flex-col items-center justify-center space-y-2 ${
                            isDraggingImportFile
                              ? 'border-primary bg-primary/10'
                              : 'border-white/20 hover:border-primary/60 bg-black/20 hover:bg-black/30'
                          }`}
                        >
                          <FileText
                            className={`w-6 h-6 ${
                              isDraggingImportFile ? 'text-primary' : 'text-gray-400'
                            }`}
                          />
                          <div className="text-xs text-gray-300">
                            {isTauriEnvironment() ? (
                              <>
                                点击选择{' '}
                                <span className="text-primary font-mono">.json</span> 备份文件
                              </>
                            ) : isDraggingImportFile ? (
                              <span className="text-primary font-medium">松开即可导入备份文件</span>
                            ) : (
                              <>
                                点击选择备份文件，或将{' '}
                                <span className="text-primary font-mono">.json</span> 拖入此处
                              </>
                            )}
                          </div>
                          <div className="text-[10px] text-gray-500">
                            仅支持 Nocta 导出的有效配置备份文件
                          </div>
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
                              type="button"
                              onClick={() => {
                                setImportFileText(null);
                                setImportFileName('');
                                setImportPayloadPreview(null);
                                setImportError(null);
                                setImportSuccessMsg(null);
                                if (fileInputRef.current) {
                                  fileInputRef.current.value = '';
                                }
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
                        onChange={(e) => handleToggleSyncEnabled(e.target.checked)}
                        className="rounded border-white/20 text-primary focus:ring-primary accent-primary"
                      />
                      <span className="font-semibold text-white">启用配置同步</span>
                    </label>
                  </div>
                </div>

                {!syncStore.enabled && hasConfiguredEndpoint && (
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-300">
                    <div className="flex items-start space-x-2">
                      <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                      <span>
                        已填写远程同步地址，但尚未勾选<strong>「启用配置同步」</strong>，片头片尾与播放偏好变更不会自动上传或在多设备间拉取。
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleToggleSyncEnabled(true)}
                      disabled={syncStore.isSyncing}
                      className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-semibold text-xs transition cursor-pointer shrink-0 self-start sm:self-center"
                    >
                      开启并立即同步
                    </button>
                  </div>
                )}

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
                      <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                        <span className="text-gray-400">同步状态：</span>
                        {syncStore.lastSyncStatus === 'success' && syncStore.enabled && (
                          <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 text-[10px] font-semibold">
                            自动同步已启用
                          </span>
                        )}
                        {syncStore.lastSyncStatus === 'success' && !syncStore.enabled && (
                          <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[10px] font-semibold">
                            仅手动同步（自动同步未开启）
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
                            {syncStore.enabled ? '等待同步' : '尚未启用'}
                          </span>
                        )}
                        {syncStore.pendingLocalDirtyAt &&
                          !syncStore.isSyncing &&
                          (syncStore.enabled || hasConfiguredEndpoint) && (
                            <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[10px]">
                              有待推送变更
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
                      {syncStore.lastSyncDiffSummary && syncStore.lastSyncStatus === 'success' && (
                        <div className="text-[11px] text-emerald-400/90 font-mono">
                          变更摘要：{syncStore.lastSyncDiffSummary}
                        </div>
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

                    {pendingOverwriteMode === 'upload_only' ? (
                      <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/35 text-xs">
                        <span className="text-amber-300 text-[11px]">确认覆盖远程？</span>
                        <button
                          type="button"
                          onClick={() => {
                            setPendingOverwriteMode(null);
                            handleSyncNow('upload_only');
                          }}
                          disabled={syncStore.isSyncing}
                          className="px-2 py-0.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-semibold text-[11px] transition cursor-pointer"
                        >
                          确认上传
                        </button>
                        <button
                          type="button"
                          onClick={() => setPendingOverwriteMode(null)}
                          className="px-2 py-0.5 rounded-lg bg-white/10 hover:bg-white/20 text-gray-300 text-[11px] transition cursor-pointer"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setPendingOverwriteMode('upload_only')}
                        disabled={syncStore.isSyncing}
                        className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300 hover:text-white text-xs font-medium transition cursor-pointer flex items-center space-x-1.5"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>上传覆盖远程</span>
                      </button>
                    )}

                    {pendingOverwriteMode === 'download_only' ? (
                      <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-red-500/15 border border-red-500/35 text-xs">
                        <span className="text-red-300 text-[11px]">
                          {syncStore.pendingLocalDirtyAt &&
                          (syncStore.enabled || hasConfiguredEndpoint)
                            ? '本机有未上传修改，覆盖将丢失！确认覆盖？'
                            : '确认覆盖本机？'}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setPendingOverwriteMode(null);
                            handleSyncNow('download_only');
                          }}
                          disabled={syncStore.isSyncing}
                          className="px-2 py-0.5 rounded-lg bg-red-500 hover:bg-red-400 text-white font-semibold text-[11px] transition cursor-pointer"
                        >
                          确认下载
                        </button>
                        <button
                          type="button"
                          onClick={() => setPendingOverwriteMode(null)}
                          className="px-2 py-0.5 rounded-lg bg-white/10 hover:bg-white/20 text-gray-300 text-[11px] transition cursor-pointer"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setPendingOverwriteMode('download_only')}
                        disabled={syncStore.isSyncing}
                        className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300 hover:text-white text-xs font-medium transition cursor-pointer flex items-center space-x-1.5"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>从远程下载覆盖</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* 模块 3：跨 Emby 服务器播放进度同步 */}
              <CrossServerSyncPanel />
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
    </>
  );
};
