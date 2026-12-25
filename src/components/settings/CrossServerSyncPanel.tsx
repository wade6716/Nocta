// src/components/settings/CrossServerSyncPanel.tsx
// 跨 Emby 服务器本地观影进度账本设置与记录管理面板（纯本地零跨服请求，支持随 WebDAV/S3/SMB 多端同步）

import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Film,
  History,
  ShieldCheck,
  Trash2,
  Tv,
  X,
} from 'lucide-react';
import { usePlaybackSyncStore } from '../../stores/usePlaybackSyncStore';
import {
  formatEpisodeTag,
  type WatchProgressPromptMode,
} from '../../services/watchHistoryLedger';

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

function formatRecordDate(ts: number): string {
  try {
    return new Date(ts).toLocaleString([], {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

const PROMPT_MODE_OPTIONS: ReadonlyArray<{
  value: WatchProgressPromptMode;
  label: string;
  desc: string;
}> = [
  {
    value: 'prompt',
    label: '轻量提示条（推荐）',
    desc: '打开其他服务器剧集或播放页时弹出轻提示，由你一键选择续播或忽略',
  },
  {
    value: 'auto',
    label: '自动续播',
    desc: '检测到本地账本有更新进度时，点击播放或起播后自动跳转至最新进度',
  },
  {
    value: 'off',
    label: '仅记录不提示',
    desc: '继续在本地与云端记录进度，但浏览和播放时不弹出续播提示',
  },
];

export const CrossServerSyncPanel: React.FC = () => {
  const settings = usePlaybackSyncStore((s) => s.settings);
  const records = usePlaybackSyncStore((s) => s.records);
  const setEnabled = usePlaybackSyncStore((s) => s.setEnabled);
  const updateSettings = usePlaybackSyncStore((s) => s.updateSettings);
  const removeRecord = usePlaybackSyncStore((s) => s.removeRecord);
  const clearAllRecords = usePlaybackSyncStore((s) => s.clearAllRecords);

  const [ledgerExpanded, setLedgerExpanded] = useState(false);
  const [confirmClearLedger, setConfirmClearLedger] = useState(false);

  const sortedRecords = useMemo(
    () => Object.values(records).sort((a, b) => b.updatedAt - a.updatedAt),
    [records]
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center space-x-2 text-xs font-semibold text-white">
          <History className="w-4 h-4 text-primary" />
          <span>跨 Emby 服务器播放进度同步（本地账本）</span>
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
        {/* 工作原理与零风控说明 */}
        <div className="flex items-start gap-2.5 p-3 rounded-lg bg-black/30 border border-white/5 text-[11px] text-gray-400 leading-relaxed">
          <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="text-gray-300 font-medium">
              零跨服请求、零风控风险、支持跨设备 WebDAV / S3 / SMB 同步
            </p>
            <p>
              观看剧集或电影时，Nocta 仅在本地记录精简进度账本（按 TMDB / TVDB / IMDb 与剧名年份归一化索引），
              <strong className="text-gray-300 font-medium">不会主动访问或写入其他未打开的 Emby 服务器</strong>
              。下次切换到任意其他 Emby 服务器打开同一部剧时，本地瞬间匹配并弹出续播提示；点击继续播放后即正常上报至当前服务器。
            </p>
          </div>
        </div>

        {/* 1. 续播交互方式 */}
        <div className="space-y-2.5">
          <div className="text-xs font-medium text-white">
            打开其他服务器剧集 / 播放页时的提示方式
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            {PROMPT_MODE_OPTIONS.map((opt) => {
              const active = settings.promptMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => updateSettings({ promptMode: opt.value })}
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

        {/* 2. 多端同步与记录范围 */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-white/5">
          <div className="space-y-2">
            <div className="text-xs font-medium text-white flex items-center gap-1.5">
              <Cloud className="w-3.5 h-3.5 text-primary" />
              <span>多设备云同步</span>
            </div>
            <label className="flex items-start gap-2 text-xs text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.syncViaCloud}
                onChange={(e) => updateSettings({ syncViaCloud: e.target.checked })}
                className="rounded border-white/20 text-primary accent-primary mt-0.5"
              />
              <span className="leading-relaxed">
                随上方 WebDAV / S3 / SMB 同步观影进度账本
                <span className="block text-[11px] text-gray-400">
                  仅保留最近 500 部剧集/电影的最新进度（约几十 KB），停播、切集或完播时自动同步到其他客户端。
                </span>
              </span>
            </label>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-white">记录与提示范围</div>
            <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.syncEpisodes}
                onChange={(e) => updateSettings({ syncEpisodes: e.target.checked })}
                className="rounded border-white/20 text-primary accent-primary"
              />
              <span>剧集（支持跨集/跨季定位与完播自动提示下一集）</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.syncMovies}
                onChange={(e) => updateSettings({ syncMovies: e.target.checked })}
                className="rounded border-white/20 text-primary accent-primary"
              />
              <span>电影（支持不同清晰度版本片长安全钳制）</span>
            </label>
          </div>
        </div>

        {/* 3. 本地观影进度账本概览与管理 */}
        <div className="pt-3 border-t border-white/5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[11px] text-gray-400">
              当前本地账本已记录{' '}
              <strong className="text-gray-200 font-mono">{sortedRecords.length}</strong> 部影视进度
              （上限 500 部，自动淘汰最旧条目）
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {sortedRecords.length > 0 &&
                (confirmClearLedger ? (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        clearAllRecords();
                        setConfirmClearLedger(false);
                        window.dispatchEvent(
                          new CustomEvent('nocta:toast', {
                            detail: { message: '已清空本地观影进度账本', type: 'info' },
                          })
                        );
                      }}
                      className="px-2.5 py-1 rounded-lg bg-red-500/80 hover:bg-red-500 text-white text-[11px] font-medium transition cursor-pointer"
                    >
                      确认清空
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearLedger(false)}
                      className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-300 text-[11px] transition cursor-pointer"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmClearLedger(true)}
                    className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 text-[11px] transition cursor-pointer inline-flex items-center gap-1"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>清空账本</span>
                  </button>
                ))}
              <button
                type="button"
                onClick={() => setLedgerExpanded((v) => !v)}
                className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 text-[11px] transition cursor-pointer inline-flex items-center gap-1"
              >
                <History className="w-3 h-3" />
                <span>查看进度记录 ({sortedRecords.length})</span>
                {ledgerExpanded ? (
                  <ChevronUp className="w-3 h-3" />
                ) : (
                  <ChevronDown className="w-3 h-3" />
                )}
              </button>
            </div>
          </div>

          {ledgerExpanded && (
            <div className="rounded-lg bg-black/30 border border-white/5 p-3">
              {sortedRecords.length === 0 ? (
                <div className="text-xs text-gray-400 py-4 text-center">
                  暂无观影进度记录，播放任意剧集或电影后会自动记录在这里
                </div>
              ) : (
                <div className="max-h-64 overflow-y-auto space-y-1.5 pr-1">
                  {sortedRecords.map((rec) => {
                    const epTag =
                      rec.mediaKind === 'Episode'
                        ? formatEpisodeTag(rec.seasonNumber, rec.episodeNumber)
                        : undefined;
                    return (
                      <div
                        key={rec.key}
                        className="p-2 rounded-lg bg-white/5 border border-white/5 text-[11px] flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {rec.mediaKind === 'Episode' ? (
                              <Tv className="w-3.5 h-3.5 text-primary shrink-0" />
                            ) : (
                              <Film className="w-3.5 h-3.5 text-primary shrink-0" />
                            )}
                            <span className="text-white font-medium truncate">{rec.title}</span>
                            {epTag && (
                              <span className="px-1.5 py-0.5 rounded bg-white/10 text-gray-200 font-mono text-[10px] shrink-0">
                                {epTag}
                              </span>
                            )}
                            {rec.played ? (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] shrink-0">
                                <CheckCircle2 className="w-3 h-3" />
                                <span>已完播</span>
                              </span>
                            ) : (
                              <span className="font-mono text-gray-300 shrink-0">
                                {formatClock(rec.positionSeconds)}
                              </span>
                            )}
                          </div>
                          <div className="text-gray-400 flex flex-wrap items-center gap-2 text-[10px]">
                            <span>来源：{rec.sourceServerName}</span>
                            <span>·</span>
                            <span className="font-mono">{formatRecordDate(rec.updatedAt)}</span>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => removeRecord(rec.key)}
                          title="删除该条记录"
                          className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-white/10 transition cursor-pointer shrink-0"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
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
