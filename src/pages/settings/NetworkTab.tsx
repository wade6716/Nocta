import React, { useState, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Eye, EyeOff, RefreshCw } from 'lucide-react';
import { useAuthStore } from '../../stores/useAuthStore';
import { InfoHint } from '../../components/common/InfoHint';
import { ProxyConfig, ProxyType } from '../../api/http';

const VALID_PROXY_SCHEME_RE = /^(https?|socks5h?):\/\/[^\s/$.?#].[^\s]*$/i;

export const NetworkTab: React.FC = () => {
  const {
    servers: embyServers,
    currentServerId,
    globalProxyConfig,
    updateGlobalProxyConfig,
    testProxyConnection,
  } = useAuthStore(
    useShallow((s) => ({
      servers: s.servers,
      currentServerId: s.currentServerId,
      globalProxyConfig: s.globalProxyConfig,
      updateGlobalProxyConfig: s.updateGlobalProxyConfig,
      testProxyConnection: s.testProxyConnection,
    }))
  );
  const currentEmbyServer = embyServers.find((s) => s.id === currentServerId) || embyServers[0] || null;
  // 代理配置表单状态（同步外部云同步带来的全局代理变更）
  const [proxyType, setProxyType] = useState<ProxyType>(globalProxyConfig.type || 'system');
  const [proxyUrl, setProxyUrl] = useState(globalProxyConfig.serverUrl || '');
  const [proxyUsername, setProxyUsername] = useState(globalProxyConfig.username || '');
  const [proxyPassword, setProxyPassword] = useState(globalProxyConfig.password || '');
  const [showProxyPassword, setShowProxyPassword] = useState(false);
  const [proxyFormError, setProxyFormError] = useState<string | null>(null);

  useEffect(() => {
    setProxyType(globalProxyConfig.type || 'system');
    setProxyUrl(globalProxyConfig.serverUrl || '');
    setProxyUsername(globalProxyConfig.username || '');
    setProxyPassword(globalProxyConfig.password || '');
  }, [
    globalProxyConfig.type,
    globalProxyConfig.serverUrl,
    globalProxyConfig.username,
    globalProxyConfig.password,
  ]);

  const [proxyTesting, setProxyTesting] = useState(false);
  const [proxyTestResult, setProxyTestResult] = useState<{ ok: boolean; latency?: number; error?: string } | null>(null);
  type ProxyTestTarget = 'google' | 'emby' | 'custom';
  const [proxyTestTarget, setProxyTestTarget] = useState<ProxyTestTarget>('google');
  const [customProxyTestUrl, setCustomProxyTestUrl] = useState('');

  const isManualLike = (t: ProxyType) => t === 'manual' || t === 'http' || t === 'socks5';

  const isSameProxyConfig = (a: ProxyConfig, b: ProxyConfig): boolean =>
    (a.type || 'system') === (b.type || 'system') &&
    (a.serverUrl || '') === (b.serverUrl || '') &&
    (a.server || '') === (b.server || '') &&
    (a.port ?? null) === (b.port ?? null) &&
    (a.username || '') === (b.username || '') &&
    (a.password || '') === (b.password || '');

  const buildCandidateProxyConfig = (
    newType: ProxyType,
    overrides?: { serverUrl?: string; username?: string; password?: string }
  ): ProxyConfig | null => {
    const rawUrl = (overrides?.serverUrl ?? proxyUrl).trim();
    const rawUser = (overrides?.username ?? proxyUsername).trim();
    const rawPass = overrides?.password ?? proxyPassword;

    if (isManualLike(newType)) {
      if (!rawUrl || !VALID_PROXY_SCHEME_RE.test(rawUrl)) {
        setProxyFormError('代理地址须以 http://、https://、socks5:// 或 socks5h:// 开头');
        return null;
      }
      setProxyUrl(rawUrl);
    }
    setProxyFormError(null);

    const effectiveServerUrl = isManualLike(newType)
      ? rawUrl
      : globalProxyConfig.serverUrl || undefined;
    const effectiveUser = isManualLike(newType)
      ? rawUser || undefined
      : globalProxyConfig.username || undefined;
    const effectivePass = isManualLike(newType)
      ? rawPass || undefined
      : globalProxyConfig.password || undefined;

    const cfg: ProxyConfig = {
      type: newType,
      ...(effectiveServerUrl ? { serverUrl: effectiveServerUrl } : {}),
      ...(effectiveUser ? { username: effectiveUser } : {}),
      ...(effectivePass ? { password: effectivePass } : {}),
    };
    return cfg;
  };

  // 保存全局代理（结构无变更时不落盘、不抬高 LWW 时间戳也不触发云同步）
  const handleSaveProxy = (
    newType: ProxyType,
    overrides?: { serverUrl?: string; username?: string; password?: string; silentToast?: boolean }
  ): ProxyConfig | null => {
    setProxyType(newType);
    const cfg = buildCandidateProxyConfig(newType, overrides);
    if (!cfg) return null;

    if (!isSameProxyConfig(globalProxyConfig, cfg)) {
      updateGlobalProxyConfig(cfg);
    }
    return cfg;
  };

  // 测试代理（仅表单相对已保存状态有改动时才落盘，避免无变更点击测试触发云同步）
  const handleTestProxy = async () => {
    const committedCfg = buildCandidateProxyConfig(proxyType);
    if (!committedCfg) {
      setProxyTestResult({
        ok: false,
        error: '代理地址格式无效，请以 http://、https://、socks5:// 或 socks5h:// 开头',
      });
      return;
    }
    if (!isSameProxyConfig(globalProxyConfig, committedCfg)) {
      updateGlobalProxyConfig(committedCfg);
    }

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
      const res = await testProxyConnection(committedCfg, target);
      setProxyTestResult(res);
    } catch (err: any) {
      setProxyTestResult({ ok: false, error: err?.message || '测试失败' });
    } finally {
      setProxyTesting(false);
    }
  };

  return (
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

              {(proxyType === 'manual' || proxyType === 'http' || proxyType === 'socks5') && (
                <div className="space-y-3 pt-2">
                  <div className="space-y-2">
                    <label className="text-xs text-gray-300 block">
                      代理服务器地址与端口 (如 HTTP / SOCKS5)
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={proxyUrl}
                        onChange={(e) => {
                          setProxyUrl(e.target.value);
                          if (proxyFormError) setProxyFormError(null);
                        }}
                        onBlur={() => handleSaveProxy(proxyType, { serverUrl: proxyUrl })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleSaveProxy(proxyType, { serverUrl: proxyUrl });
                          }
                        }}
                        placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:10808"
                        className="flex-1 px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary font-mono"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const saved = handleSaveProxy(proxyType, { serverUrl: proxyUrl });
                          if (saved) {
                            window.dispatchEvent(
                              new CustomEvent('nocta:toast', {
                                detail: { message: '代理配置已保存', type: 'success' },
                              })
                            );
                          }
                        }}
                        className="px-4 py-2 bg-primary hover:bg-primary/90 text-white rounded-xl text-xs font-medium transition cursor-pointer"
                      >
                        保存
                      </button>
                    </div>
                    {proxyFormError && (
                      <p className="text-[11px] text-red-400">{proxyFormError}</p>
                    )}
                  </div>

                  {/* 可选代理认证凭据 */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="text-[11px] text-gray-400 block mb-1">
                        代理用户名（可选）
                      </label>
                      <input
                        type="text"
                        value={proxyUsername}
                        onChange={(e) => setProxyUsername(e.target.value)}
                        onBlur={() => handleSaveProxy(proxyType, { username: proxyUsername })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleSaveProxy(proxyType, { username: proxyUsername });
                          }
                        }}
                        placeholder="若无需认证请留空"
                        className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-gray-400 block mb-1">
                        代理密码（可选）
                      </label>
                      <div className="relative">
                        <input
                          type={showProxyPassword ? 'text' : 'password'}
                          value={proxyPassword}
                          onChange={(e) => setProxyPassword(e.target.value)}
                          onBlur={() => handleSaveProxy(proxyType, { password: proxyPassword })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleSaveProxy(proxyType, { password: proxyPassword });
                            }
                          }}
                          placeholder="若无需认证请留空"
                          className="w-full pl-3 pr-9 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-gray-500 focus:outline-none focus:border-primary"
                        />
                        <button
                          type="button"
                          onClick={() => setShowProxyPassword((v) => !v)}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-white transition cursor-pointer"
                          title={showProxyPassword ? '隐藏密码' : '显示密码'}
                        >
                          {showProxyPassword ? (
                            <EyeOff className="w-3.5 h-3.5" />
                          ) : (
                            <Eye className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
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
  );
};
