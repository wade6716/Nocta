import React, { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Plus,
  Trash2,
  Edit2,
  Activity,
  Eye,
  EyeOff,
} from 'lucide-react';
import { useDanmuStore, DanmuServerEntry } from '../../stores/useDanmuStore';
import { InfoHint } from '../../components/common/InfoHint';

function maskDanmuBaseUrl(rawUrl: string): { masked: string; hasTokenSegment: boolean } {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 0 && !parsed.search) {
      return { masked: rawUrl, hasTokenSegment: false };
    }
    const maskedPath = segments.length > 0 ? `/${segments.map(() => '••••••').join('/')}` : '';
    const maskedQuery = parsed.search ? '?••••••' : '';
    return {
      masked: `${parsed.origin}${maskedPath}${maskedQuery}`,
      hasTokenSegment: true,
    };
  } catch {
    return { masked: rawUrl, hasTokenSegment: false };
  }
}

export const DanmuNodesTab: React.FC = () => {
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

  // 弹幕节点 编辑/新增状态
  const [editingDanmu, setEditingDanmu] = useState<DanmuServerEntry | null>(null);
  const [isAddingDanmu, setIsAddingDanmu] = useState(false);
  const [danmuFormName, setDanmuFormName] = useState('');
  const [danmuFormUrl, setDanmuFormUrl] = useState('');
  const [danmuFormPlatform, setDanmuFormPlatform] = useState('');
  const [danmuFormError, setDanmuFormError] = useState<string | null>(null);
  const [revealedUrlIds, setRevealedUrlIds] = useState<Record<string, boolean>>({});
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);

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

  return (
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
                      setDanmuFormUrl('');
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
                  const { masked, hasTokenSegment } = maskDanmuBaseUrl(server.baseUrl);
                  const isUrlRevealed = Boolean(revealedUrlIds[server.id]);
                  const isConfirmingDelete = confirmingDeleteId === server.id;
                  return (
                    <div
                      key={server.id}
                      className={`p-4 rounded-xl border transition ${
                        isActive
                          ? 'bg-primary/10 border-primary/40'
                          : 'bg-white/5 border-white/10 hover:border-white/20'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center space-x-3 min-w-0">
                          <span
                            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                              server.status === 'ok'
                                ? 'bg-emerald-400'
                                : server.status === 'error'
                                ? 'bg-red-400'
                                : 'bg-gray-500'
                            }`}
                          />
                          <div className="min-w-0">
                            <div className="flex items-center space-x-2">
                              <h3 className="text-sm font-semibold text-white truncate">{server.name}</h3>
                              {isActive && (
                                <span className="text-[10px] px-2 py-0.5 rounded-full bg-primary/30 text-primary font-medium shrink-0">
                                  使用中
                                </span>
                              )}
                              {server.latency !== undefined && (
                                <span className="text-[10px] text-gray-400 font-mono shrink-0">
                                  {server.latency} ms
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 text-xs text-gray-400 mt-0.5 font-mono">
                              <span className="truncate">
                                {hasTokenSegment && !isUrlRevealed ? masked : server.baseUrl}
                              </span>
                              {hasTokenSegment && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setRevealedUrlIds((prev) => ({
                                      ...prev,
                                      [server.id]: !prev[server.id],
                                    }))
                                  }
                                  className="p-0.5 rounded hover:bg-white/10 text-gray-400 hover:text-white transition cursor-pointer shrink-0"
                                  title={isUrlRevealed ? '隐藏地址 Token' : '显示完整地址'}
                                >
                                  {isUrlRevealed ? (
                                    <EyeOff className="w-3.5 h-3.5" />
                                  ) : (
                                    <Eye className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center space-x-2 shrink-0">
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
                              setConfirmingDeleteId(null);
                            }}
                            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-400 hover:text-white transition cursor-pointer"
                            title="编辑"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                          {danmuServers.length > 1 &&
                            (isConfirmingDelete ? (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    removeDanmuServer(server.id);
                                    setConfirmingDeleteId(null);
                                  }}
                                  className="px-2 py-1 rounded-lg bg-red-500/80 hover:bg-red-500 text-white text-[11px] font-medium transition cursor-pointer"
                                >
                                  确认删除
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmingDeleteId(null)}
                                  className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-300 text-[11px] transition cursor-pointer"
                                >
                                  取消
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmingDeleteId(server.id)}
                                className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-gray-400 hover:text-red-400 transition cursor-pointer"
                                title="删除"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            ))}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
  );
};
