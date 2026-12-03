// src/components/settings/CrossServerSyncPanel.tsx
// 跨 Emby 服务器播放进度同步设置与运行观测面板

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  History,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useAuthStore } from '../../stores/useAuthStore';
import {
  CrossServerMatchMethod,
  usePlaybackSyncStore,
} from '../../stores/usePlaybackSyncStore';
import {
  type CrossServerPullMode,
  type CrossServerSyncMode,
} from '../../services/crossServerProgressMatcher';
import {
  flushPendingCrossServerQueue,
  getEffectiveServerSyncMode,
  getServerSyncKey,
} from '../../services/crossServerProgressSync';

function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function formatLogTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

const MATCH_METHOD_LABELS: Record<CrossServerMatchMethod, string> = {
  cache: '本地缓存',
  provider_id: '单集 ID',
  series_provider_id: '剧集 ID+集号',
  title_year: '标题+年份',
};

const SERVER_MODE_OPTIONS: ReadonlyArray<{
  value: CrossServerSyncMode;
  label: string;
  hint: string;
}> = [
  { value: 'both', label: '双向', hint: '可作为同步源，也可被写入最新进度' },
  { value: 'source_only', label: '仅作源', hint: '只读取进度，绝不向此服务器写入' },
  { value: 'off', label: '关闭', hint: '完全隔离，不参与跨服同步' },
];

const PULL_MODE_OPTIONS: ReadonlyArray<{
  value: CrossServerPullMode;
  label: string;
  desc: string;
}> = [
  {
    value: 'prompt',
    label: '轻量提示条（推荐）',
    desc: '发现其他服有更新进度时弹出轻提示，由你决定一键同步或续播',
  },
  {
    value: 'auto',
    label: '自动续播',
    desc: '检测到其他服进度更靠前时自动回写当前服并跳转续播',
  },
  {
    value: 'off',
    label: '关闭拉取',
    desc: '仅在观看时向外推送进度，浏览与起播时不查询其他服',
  },
];

export const CrossServerSyncPanel: React.FC = () => {
  const servers = useAuthStore((s) => s.servers);
  const settings = usePlaybackSyncStore((s) => s.settings);
  const itemMappings = usePlaybackSyncStore((s) => s.itemMappings);
  const serverCapabilities = usePlaybackSyncStore((s) => s.serverCapabilities);
  const pendingTasks = usePlaybackSyncStore((s) => s.pendingTasks);
  const recentLogs = usePlaybackSyncStore((s) => s.recentLogs);
  const isFlushingQueue = usePlaybackSyncStore((s) => s.isFlushingQueue);

  const setEnabled = usePlaybackSyncStore((s) => s.setEnabled);
  const setServerMode = usePlaybackSyncStore((s) => s.setServerMode);
  const updateSettings = usePlaybackSyncStore((s) => s.updateSettings);
  const clearAllMappings = usePlaybackSyncStore((s) => s.clearAllMappings);
  const clearPendingTasks = usePlaybackSyncStore((s) => s.clearPendingTasks);
  const clearLogs = usePlaybackSyncStore((s) => s.clearLogs);

  const [logsExpanded, setLogsExpanded] = useState(false);
  const [flushSummary, setFlushSummary] = useState<string | null>(null);
  const flushSummaryTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (flushSummaryTimerRef.current) {
        window.clearTimeout(flushSummaryTimerRef.current);
        flushSummaryTimerRef.current = null;
      }
    };
  }, []);

  const mappingCount = useMemo(() => Object.keys(itemMappings).length, [itemMappings]);

  const handleFlushNow = async () => {
    setFlushSummary(null);
    const result = await flushPendingCrossServerQueue();
    setFlushSummary(
      result.remaining === 0
        ? `已补传 ${result.processed} 条进度`
        : `已尝试 ${result.processed} 条，仍有 ${result.remaining} 条待重试`
    );
    if (flushSummaryTimerRef.current) {
      window.clearTimeout(flushSummaryTimerRef.current);
    }
    flushSummaryTimerRef.current = window.setTimeout(() => {
      flushSummaryTimerRef.current = null;
      setFlushSummary(null);
    }, 4000);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center space-x-2 text-xs font-semibold text-white">
          <RefreshCw className="w-4 h-4 text-primary" />
          <span>跨 Emby 服务器播放进度同步</span>
        </div>
        <label className="relative inline-flex items-center cursor-pointer shrink-0">
          <input
            type="checkbox"
            checked={settings.enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="sr-only peer"
          />
          <div className="w-9 h-5 bg-white/10 rounded-full peer peer-checked:bg-primary after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:after:translate-x-4" />
        </label>
      </div>

      <div className="bg-white/5 border border-white/10 rounded-xl p-4 space-y-5">
        {/* 原理与风控安全说明 */}
        <div className="flex items-start gap-2.5 p-3 rounded-lg bg-black/30 border border-white/5 text-[11px] text-gray-400 leading-relaxed">
          <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="text-gray-300 font-medium">
              本地客户端直接跨服匹配与同步（无需第三方中转服务）
            </p>
            <p>
              通过 TMDB / TVDB / IMDb 外部标识与季集号（SxxExx）精准定位不同 Emby 服务器中的同一集；写入时首选无会话{' '}
              <span className="font-mono text-gray-300">UserData</span> 接口，不会在目标服产生「多设备同时播放」记录，并按片长自动做安全门禁与越界钳制。
            </p>
          </div>
        </div>

        {servers.length < 2 && (
          <div className="flex items-center gap-2 p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-300">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>
              当前仅保存了 {servers.length} 台 Emby 服务器。添加 2 台及以上服务器后，跨服进度同步将自动生效。
            </span>
          </div>
        )}

        {/* 1. 参与服务器权限控制 */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs font-medium text-white">
              <Server className="w-3.5 h-3.5 text-primary" />
              <span>参与同步的服务器权限</span>
            </div>
            <span className="text-[11px] text-gray-400">
              可针对只读或公益服设为「仅作源」或「关闭」
            </span>
          </div>

          {servers.length === 0 ? (
            <div className="p-3 rounded-lg bg-black/20 border border-white/5 text-xs text-gray-400 text-center">
              尚未添加 Emby 服务器
            </div>
          ) : (
            <div className="space-y-2">
              {servers.map((srv) => {
                const srvKey = getServerSyncKey(srv);
                const mode = getEffectiveServerSyncMode(srv, settings);
                const cap = serverCapabilities[srvKey];

                return (
                  <div
                    key={srv.id}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 rounded-lg bg-black/30 border border-white/5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-white truncate">
                          {srv.name}
                        </span>
                        <span className="text-[10px] font-mono text-gray-400 truncate">
                          {srv.username}
                        </span>
                        {cap && (
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                              cap.userDataApiSupported
                                ? 'bg-emerald-500/15 text-emerald-300'
                                : 'bg-amber-500/15 text-amber-300'
                            }`}
                          >
                            {cap.userDataApiSupported ? 'UserData 直写' : '旧版兼容'}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-gray-400 truncate mt-0.5 font-mono">
                        {srv.url}
                      </p>
                    </div>

                    <div className="inline-flex items-center rounded-lg bg-white/5 p-0.5 border border-white/10 shrink-0 self-start sm:self-center">
                      {SERVER_MODE_OPTIONS.map((opt) => {
                        const active = mode === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            title={opt.hint}
                            onClick={() => setServerMode(srvKey, opt.value)}
                            className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition cursor-pointer ${
                              active
                                ? 'bg-primary text-white'
                                : 'text-gray-400 hover:text-white'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 2. 双向拉取交互策略 */}
        <div className="space-y-2.5 pt-3 border-t border-white/5">
          <div className="text-xs font-medium text-white">
            跨服更新进度检测（浏览详情页 / 起播时）
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            {PULL_MODE_OPTIONS.map((opt) => {
              const active = settings.pullMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => updateSettings({ pullMode: opt.value })}
                  className={`text-left p-3 rounded-lg border transition cursor-pointer ${
                    active
                      ? 'bg-primary/15 border-primary/50 text-white'
                      : 'bg-black/30 border-white/5 text-gray-300 hover:border-white/15'
                  }`}
                >
                  <div className="text-xs font-semibold">{opt.label}</div>
                  <p className="text-[11px] text-gray-400 mt-1 leading-relaxed">{opt.desc}</p>
                </button>
              );
            })}
          </div>
        </div>

        {/* 3. 推送触发策略与范围 */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-white/5">
          <div className="space-y-2">
            <div className="text-xs font-medium text-white">同步内容与触发时机</div>
            <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.syncEpisodes}
                onChange={(e) => updateSettings({ syncEpisodes: e.target.checked })}
                className="rounded border-white/20 text-primary accent-primary"
              />
              <span>同步剧集分集进度（SxxExx）</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.syncMovies}
                onChange={(e) => updateSettings({ syncMovies: e.target.checked })}
                className="rounded border-white/20 text-primary accent-primary"
              />
              <span>同步电影观看进度</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.syncOnStop}
                onChange={(e) => updateSettings({ syncOnStop: e.target.checked })}
                className="rounded border-white/20 text-primary accent-primary"
              />
              <span>停播、切集与完播时立即推送</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.syncOnPause}
                onChange={(e) => updateSettings({ syncOnPause: e.target.checked })}
                className="rounded border-white/20 text-primary accent-primary"
              />
              <span>暂停播放时防抖推送（4 秒）</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.syncOnSeek}
                onChange={(e) => updateSettings({ syncOnSeek: e.target.checked })}
                className="rounded border-white/20 text-primary accent-primary"
              />
              <span>拖动进度条后防抖推送（4 秒）</span>
            </label>
          </div>

          <div className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-white flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-primary" />
                <span>播放中保底心跳周期</span>
              </label>
              <select
                value={settings.heartbeatIntervalSec}
                onChange={(e) =>
                  updateSettings({ heartbeatIntervalSec: Number(e.target.value) })
                }
                className="w-full px-3 py-1.5 bg-black/30 border border-white/10 rounded-lg text-xs text-white focus:outline-none focus:border-primary"
              >
                <option value={0}>关闭（仅停播/暂停/拖动时同步）</option>
                <option value={60}>每 60 秒（进度变化 ≥ 30 秒时）</option>
                <option value={90}>每 90 秒（推荐，低频省流）</option>
                <option value={180}>每 180 秒</option>
              </select>
              <p className="text-[11px] text-gray-400">
                仅在进度变化达到 30 秒以上时才会触发保底同步，避免给其他服造成高频请求。
              </p>
            </div>

            <label className="flex items-start gap-2 text-xs text-gray-300 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={settings.allowLegacyStoppedFallback}
                onChange={(e) =>
                  updateSettings({ allowLegacyStoppedFallback: e.target.checked })
                }
                className="rounded border-white/20 text-primary accent-primary mt-0.5"
              />
              <span className="leading-relaxed">
                允许旧版 Emby 降级写入未完播进度
                <span className="block text-[11px] text-gray-400">
                  仅当目标服不支持 UserData 接口时生效（完播状态始终自动兼容 PlayedItems）。开启后将发送单次 Stopped 报文。
                </span>
              </span>
            </label>
          </div>
        </div>

        {/* 4. 缓存、离线待补传队列与同步日志 */}
        <div className="pt-3 border-t border-white/5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-3 text-[11px] text-gray-400">
              <span className="inline-flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-primary" />
                <span>
                  同集映射缓存：<strong className="text-gray-200 font-mono">{mappingCount}</strong> 条
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <RefreshCw className="w-3.5 h-3.5 text-primary" />
                <span>
                  离线待补传：<strong className="text-gray-200 font-mono">{pendingTasks.length}</strong> 条
                </span>
              </span>
              {flushSummary && (
                <span className="text-emerald-400 font-medium">{flushSummary}</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {pendingTasks.length > 0 && (
                <>
                  <button
                    type="button"
                    disabled={isFlushingQueue}
                    onClick={() => void handleFlushNow()}
                    className="px-2.5 py-1 rounded-lg bg-primary hover:bg-primary/90 text-white text-[11px] font-medium transition cursor-pointer disabled:opacity-50 inline-flex items-center gap-1"
                  >
                    <RefreshCw className={`w-3 h-3 ${isFlushingQueue ? 'animate-spin' : ''}`} />
                    <span>{isFlushingQueue ? '补传中...' : '立即补传'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={clearPendingTasks}
                    className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 text-[11px] transition cursor-pointer"
                  >
                    清空队列
                  </button>
                </>
              )}
              {mappingCount > 0 && (
                <button
                  type="button"
                  onClick={clearAllMappings}
                  className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 text-[11px] transition cursor-pointer inline-flex items-center gap-1"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>清空匹配缓存</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setLogsExpanded((v) => !v)}
                className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 text-[11px] transition cursor-pointer inline-flex items-center gap-1"
              >
                <History className="w-3 h-3" />
                <span>同步记录 ({recentLogs.length})</span>
                {logsExpanded ? (
                  <ChevronUp className="w-3 h-3" />
                ) : (
                  <ChevronDown className="w-3 h-3" />
                )}
              </button>
            </div>
          </div>

          {logsExpanded && (
            <div className="rounded-lg bg-black/30 border border-white/5 p-3 space-y-2">
              <div className="flex items-center justify-between text-[11px] text-gray-400">
                <span>最近跨服进度同步活动（最多保留 50 条）</span>
                {recentLogs.length > 0 && (
                  <button
                    type="button"
                    onClick={clearLogs}
                    className="text-gray-400 hover:text-white transition cursor-pointer"
                  >
                    清空记录
                  </button>
                )}
              </div>

              {recentLogs.length === 0 ? (
                <div className="text-xs text-gray-400 py-4 text-center">
                  暂无跨服进度同步记录
                </div>
              ) : (
                <div className="max-h-60 overflow-y-auto space-y-1.5 pr-1">
                  {recentLogs.map((log) => {
                    const statusBadge =
                      log.status === 'success'
                        ? { text: '成功', cls: 'bg-emerald-500/15 text-emerald-300' }
                        : log.status === 'queued'
                        ? { text: '待补传', cls: 'bg-amber-500/15 text-amber-300' }
                        : log.status === 'skipped'
                        ? { text: '跳过', cls: 'bg-white/10 text-gray-300' }
                        : { text: '失败', cls: 'bg-red-500/15 text-red-300' };

                    return (
                      <div
                        key={log.id}
                        className="p-2 rounded-lg bg-white/5 border border-white/5 text-[11px] space-y-1"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {log.status === 'success' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            ) : (
                              <AlertCircle className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                            )}
                            <span className="px-1.5 py-0.5 rounded bg-white/10 text-gray-300 font-medium shrink-0">
                              {log.direction === 'push' ? '推送' : '拉取'}
                            </span>
                            <span className="text-white font-medium truncate">
                              {log.mediaTitle}
                            </span>
                            {log.episodeTag && (
                              <span className="font-mono text-gray-300 shrink-0">
                                {log.episodeTag}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {log.matchedBy && (
                              <span className="px-1.5 py-0.5 rounded bg-white/5 text-gray-400 text-[10px]">
                                {MATCH_METHOD_LABELS[log.matchedBy]}
                              </span>
                            )}
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${statusBadge.cls}`}>
                              {statusBadge.text}
                            </span>
                            <span className="text-gray-400 font-mono text-[10px]">
                              {formatLogTime(log.at)}
                            </span>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-gray-400">
                          <span>
                            {log.sourceServerName} → {log.targetServerName} ·{' '}
                            <strong className="text-gray-200 font-mono">
                              {log.completed ? '已完播' : formatClock(log.positionSeconds)}
                            </strong>
                          </span>
                          {log.detail && (
                            <span className="text-gray-400 truncate max-w-md">{log.detail}</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
