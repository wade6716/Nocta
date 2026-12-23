import React, { useState, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { RefreshCw } from 'lucide-react';
import { useAuthStore } from '../../stores/useAuthStore';
import { InfoHint } from '../../components/common/InfoHint';
import { ProxyConfig, ProxyType } from '../../api/http';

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
  const [proxyUrl, setProxyUrl] = useState(globalProxyConfig.serverUrl || 'http://127.0.0.1:7890');
  useEffect(() => {
    setProxyType(globalProxyConfig.type || 'system');
    if (globalProxyConfig.serverUrl) {
      setProxyUrl(globalProxyConfig.serverUrl);
    }
  }, [globalProxyConfig.type, globalProxyConfig.serverUrl]);
  const [proxyTesting, setProxyTesting] = useState(false);
  const [proxyTestResult, setProxyTestResult] = useState<{ ok: boolean; latency?: number; error?: string } | null>(null);
  type ProxyTestTarget = 'google' | 'emby' | 'custom';
  const [proxyTestTarget, setProxyTestTarget] = useState<ProxyTestTarget>('google');
  const [customProxyTestUrl, setCustomProxyTestUrl] = useState('');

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
  );
};
