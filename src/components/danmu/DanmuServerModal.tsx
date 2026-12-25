import React, { useState } from 'react';
import {
  X,
  Server,
  Plus,
  Trash2,
  CheckCircle2,
  Activity,
  AlertCircle,
  Edit2,
  ExternalLink,
} from 'lucide-react';
import { useDanmuStore, DanmuServerEntry } from '../../stores/useDanmuStore';
import { InfoHint } from '../common/InfoHint';

interface DanmuServerModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const DanmuServerModal: React.FC<DanmuServerModalProps> = ({ isOpen, onClose }) => {
  const {
    servers,
    activeServerId,
    addServer,
    updateServer,
    removeServer,
    setActiveServer,
    testServerConnection,
  } = useDanmuStore();

  const [isEditing, setIsEditing] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  // Form states
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [preferredPlatform, setPreferredPlatform] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [listNotice, setListNotice] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleOpenAdd = () => {
    setName('');
    setBaseUrl('http://127.0.0.1:9321/87654321');
    setPreferredPlatform('');
    setFormError(null);
    setListNotice(null);
    setPendingDeleteId(null);
    setEditingId(null);
    setIsEditing(true);
  };

  const handleOpenEdit = (server: DanmuServerEntry) => {
    setName(server.name);
    setBaseUrl(server.baseUrl);
    setPreferredPlatform(server.preferredPlatform || '');
    setFormError(null);
    setListNotice(null);
    setPendingDeleteId(null);
    setEditingId(server.id);
    setIsEditing(true);
  };

  const handleSaveForm = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = baseUrl.trim();
    if (!cleanUrl) {
      setFormError('请输入服务地址');
      return;
    }
    if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
      setFormError('服务地址必须以 http:// 或 https:// 开头');
      return;
    }

    const cleanName = name.trim() || 'Danmu API 节点';

    if (editingId) {
      updateServer(editingId, {
        name: cleanName,
        baseUrl: cleanUrl,
        preferredPlatform: preferredPlatform.trim(),
      });
      testServerConnection(editingId);
    } else {
      const newId = addServer({
        name: cleanName,
        baseUrl: cleanUrl,
        preferredPlatform: preferredPlatform.trim(),
      });
      // Test immediately
      testServerConnection(newId);
    }

    setIsEditing(false);
    setEditingId(null);
  };

  const handleTest = async (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    try {
      setTestingId(id);
      await testServerConnection(id);
    } finally {
      setTestingId(null);
    }
  };

  const handleDelete = (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (servers.length <= 1) {
      setListNotice('至少需要保留一个弹幕节点');
      return;
    }
    setListNotice(null);
    setPendingDeleteId((prev) => (prev === id ? null : id));
  };

  const handleConfirmDelete = (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (servers.length <= 1) {
      setListNotice('至少需要保留一个弹幕节点');
      setPendingDeleteId(null);
      return;
    }
    removeServer(id);
    setPendingDeleteId(null);
    setListNotice(null);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-xl bg-[#161922] border border-white/15 rounded-2xl overflow-hidden flex flex-col max-h-[88vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-white/10 bg-white/[0.02]">
          <div className="flex items-center space-x-2.5">
            <Server className="w-5 h-5 text-primary" />
            <h2 className="text-base font-semibold text-white">弹幕服务管理</h2>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-gray-400 hover:text-white hover:bg-white/10 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {!isEditing ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-gray-400 uppercase tracking-wider">
                  已配置节点列表 ({servers.length})
                </span>
                <button
                  onClick={handleOpenAdd}
                  className="px-3 py-1.5 bg-primary hover:bg-primary-hover text-white rounded-lg text-xs font-medium transition flex items-center space-x-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>添加节点</span>
                </button>
              </div>

              {listNotice && (
                <div className="p-2.5 bg-amber-500/15 border border-amber-500/30 rounded-lg text-xs text-amber-300 flex items-center justify-between gap-2">
                  <div className="flex items-center space-x-2 min-w-0">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
                    <span className="truncate">{listNotice}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setListNotice(null)}
                    className="p-0.5 rounded hover:bg-white/10 text-amber-300/80 hover:text-white cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              <div className="space-y-2.5">
                {servers.map((s) => {
                  const isActive = s.id === activeServerId;
                  const isTesting = testingId === s.id || s.status === 'testing';
                  const isConfirmingDelete = pendingDeleteId === s.id;

                  return (
                    <div
                      key={s.id}
                      onClick={() => setActiveServer(s.id)}
                      className={`p-4 rounded-xl border transition cursor-pointer flex items-center justify-between ${
                        isActive
                          ? 'bg-primary/10 border-primary/40'
                          : 'bg-white/5 border-white/10 hover:border-white/20'
                      }`}
                    >
                      <div className="flex items-center space-x-3 min-w-0 pr-3">
                        <div
                          className={`w-4 h-4 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${
                            isActive ? 'border-primary bg-primary' : 'border-gray-500'
                          }`}
                        >
                          {isActive && <div className="w-1.5 h-1.5 rounded-full bg-white" />}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center space-x-2">
                            <span className="text-sm font-medium text-white truncate">{s.name}</span>
                            {isActive && (
                              <span className="px-2 py-0.5 rounded-full bg-primary/20 text-primary text-[10px] font-semibold">
                                当前主用
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-gray-400 font-mono truncate mt-0.5">
                            {s.baseUrl}
                          </p>
                        </div>
                      </div>

                      {/* Right controls */}
                      <div className="flex items-center space-x-2 flex-shrink-0">
                        {/* Testing badge */}
                        {isTesting && (
                          <span className="text-[11px] font-mono text-primary bg-primary/10 px-2 py-0.5 rounded-md flex items-center space-x-1">
                            <Activity className="w-3 h-3 animate-spin flex-shrink-0" />
                            <span>测速中</span>
                          </span>
                        )}

                        {/* Latency badge */}
                        {!isTesting && s.latency !== undefined && s.status === 'ok' && (
                          <span className="text-[11px] font-mono text-green-400 bg-green-500/10 px-2 py-0.5 rounded-md">
                            {s.latency} ms
                          </span>
                        )}

                        {/* Error badge */}
                        {!isTesting && s.status === 'error' && (
                          <span
                            title={s.errorMessage || '无法连接或节点离线'}
                            className="text-[11px] font-mono text-red-400 bg-red-500/10 px-2 py-0.5 rounded-md flex items-center space-x-1 cursor-help"
                          >
                            <AlertCircle className="w-3 h-3 flex-shrink-0" />
                            <span>
                              {s.errorMessage?.includes('401')
                                ? 'Token 错误'
                                : s.errorMessage?.includes('404')
                                ? '地址无效'
                                : '离线'}
                            </span>
                          </span>
                        )}

                        {/* Ping button */}
                        <button
                          onClick={(e) => handleTest(s.id, e)}
                          disabled={isTesting}
                          title="测试连接"
                          className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 hover:text-white transition"
                        >
                          <Activity
                            className={`w-3.5 h-3.5 ${isTesting ? 'animate-spin text-primary' : ''}`}
                          />
                        </button>

                        {/* Edit button */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenEdit(s);
                          }}
                          title="编辑节点"
                          className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 hover:text-white transition"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>

                        {/* Delete button / inline confirm */}
                        {servers.length > 1 &&
                          (isConfirmingDelete ? (
                            <div
                              className="flex items-center space-x-1"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={(e) => handleConfirmDelete(s.id, e)}
                                className="px-2 py-1 rounded-md bg-red-500/25 hover:bg-red-500/40 text-red-200 text-[11px] font-medium transition cursor-pointer"
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                onClick={() => setPendingDeleteId(null)}
                                className="px-1.5 py-1 rounded-md bg-white/10 hover:bg-white/15 text-gray-300 text-[11px] transition cursor-pointer"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={(e) => handleDelete(s.id, e)}
                              title="删除节点"
                              className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-gray-400 hover:text-red-400 transition cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            /* Edit / Add Form */
            <form onSubmit={handleSaveForm} className="space-y-4">
              <div className="flex items-center justify-between pb-2 border-b border-white/10">
                <span className="text-sm font-semibold text-white">
                  {editingId ? '编辑弹幕节点' : '新增弹幕节点'}
                </span>
                <button
                  type="button"
                  onClick={() => setIsEditing(false)}
                  className="text-xs text-gray-400 hover:text-white"
                >
                  取消
                </button>
              </div>

              {formError && (
                <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-lg text-xs text-red-400">
                  {formError}
                </div>
              )}

              <div className="space-y-1.5">
                <label className="text-xs text-gray-300 font-medium">节点名称</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="如: 本地自建 / 家庭NAS / VPS主力"
                  className="w-full bg-black/40 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-primary"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs text-gray-300 font-medium flex items-center gap-1.5">
                  <span>服务地址</span>
                  <InfoHint
                    align="left"
                    content="添加自建或第三方弹幕服务地址；如开启了 Token，请直接附在地址末尾（如 http://127.0.0.1:9321/token）。"
                  />
                </label>
                <input
                  type="text"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="如: http://127.0.0.1:9321/87654321 或 http://vps:9321/your_token"
                  className="w-full bg-black/40 border border-white/10 rounded-lg px-3 py-2 text-sm text-white font-mono focus:outline-none focus:border-primary"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs text-gray-300 font-medium">优先匹配平台</label>
                <select
                  value={preferredPlatform}
                  onChange={(e) => setPreferredPlatform(e.target.value)}
                  className="w-full bg-black/40 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-primary"
                >
                  <option value="">自动最优匹配 (推荐)</option>
                  <option value="bilibili1">哔哩哔哩 (Bilibili)</option>
                  <option value="qiyi">爱奇艺 (iQiyi)</option>
                  <option value="qq">腾讯视频 (Tencent)</option>
                  <option value="youku">优酷视频 (Youku)</option>
                  <option value="bahamut">巴哈姆特动画疯</option>
                </select>
              </div>

              <div className="flex justify-end space-x-2 pt-3">
                <button
                  type="button"
                  onClick={() => setIsEditing(false)}
                  className="px-4 py-2 bg-white/10 hover:bg-white/20 text-white rounded-lg text-xs font-medium transition"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-primary hover:bg-primary-hover text-white rounded-lg text-xs font-medium transition"
                >
                  保存节点
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};

export default DanmuServerModal;
