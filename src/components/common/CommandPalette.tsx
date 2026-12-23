import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Search,
  Play,
  Film,
  Tv,
  Music,
  Server,
  Route,
  Sun,
  Moon,
  RefreshCw,
  Settings,
  ArrowRight,
  Loader2,
  X,
  Compass,
  Clock,
} from 'lucide-react';
import {
  EmbyItem,
  FederatedServerTarget,
  resolveItemPosterUrl,
  searchFederatedMediaItems,
  sortFederatedSearchItems,
  stripImageFormatWebp,
} from '../../api/embyClient';
import {
  formatTrackArtists,
  resolveMusicCoverUrl,
  searchFederatedMusicItems,
} from '../../api/embyMusicClient';
import { getServerAllLines, useAuthStore } from '../../stores/useAuthStore';
import { useMediaStore } from '../../stores/useMediaStore';
import { useMusicPlayerStore } from '../../stores/useMusicPlayerStore';
import { usePlayerStore } from '../../stores/usePlayerStore';
import { useThemeStore } from '../../stores/useThemeStore';
import { useSyncStore } from '../../stores/useSyncStore';
import { clearAllPageCaches } from '../../services/pageCache';
import { fetchAndPreparePlaybackSession } from '../../player/playbackSessionService';

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
}

type PaletteEntry =
  | {
      kind: 'action';
      id: string;
      title: string;
      subtitle?: string;
      keywords: string;
      icon: React.ReactNode;
      run: () => void | Promise<void>;
    }
  | {
      kind: 'video';
      id: string;
      item: EmbyItem;
      serverUrl: string;
    }
  | {
      kind: 'music';
      id: string;
      item: EmbyItem;
      serverUrl: string;
    };

export const CommandPalette: React.FC<CommandPaletteProps> = ({ isOpen, onClose }) => {
  const navigate = useNavigate();
  const servers = useAuthStore((s) => s.servers);
  const currentServer = useAuthStore((s) => s.getCurrentServer());
  const setCurrentServer = useAuthStore((s) => s.setCurrentServer);
  const switchServerLine = useAuthStore((s) => s.switchServerLine);
  const resolvedTheme = useThemeStore((s) => s.resolvedTheme);
  const toggleLightDark = useThemeStore((s) => s.toggleLightDark);
  const syncEnabled = useSyncStore((s) => s.enabled);
  const syncNow = useSyncStore((s) => s.syncNow);
  const clearMediaCache = useMediaStore((s) => s.clearMediaCache);
  const setPlaybackContext = usePlayerStore((s) => s.setPlaybackContext);
  const playTracks = useMusicPlayerStore((s) => s.playTracks);

  const [query, setQuery] = useState('');
  const [videoResults, setVideoResults] = useState<EmbyItem[]>([]);
  const [musicResults, setMusicResults] = useState<EmbyItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [actionBusy, setActionBusy] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reqIdRef = useRef(0);
  const sessionSeqRef = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  const closeMusicOverlays = useCallback(() => {
    const musicState = useMusicPlayerStore.getState();
    if (musicState.isNowPlayingOpen) musicState.setNowPlayingOpen(false);
    if (musicState.isQueueOpen) musicState.setQueueOpen(false);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      reqIdRef.current += 1;
      sessionSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setActionBusy(false);
      return;
    }
    sessionSeqRef.current += 1;
    setQuery('');
    setVideoResults([]);
    setMusicResults([]);
    setSelectedIndex(0);
    setSearching(false);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 20);
    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [isOpen]);

  // 防抖联合搜索（输入以 > 开头时仅过滤快捷命令，不发网络请求）
  useEffect(() => {
    if (!isOpen) return;
    const raw = query.trim();
    if (!raw || raw.startsWith('>') || servers.length === 0) {
      reqIdRef.current += 1;
      abortRef.current?.abort();
      setVideoResults([]);
      setMusicResults([]);
      setSearching(false);
      return;
    }

    const timer = window.setTimeout(() => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = ++reqIdRef.current;
      const serverVideoBuckets = new Map<string, EmbyItem[]>();
      setSearching(true);

      const targets: FederatedServerTarget[] = servers.map((s) => ({
        id: s.id,
        name: s.name,
        url: s.url,
        userId: s.userId,
        accessToken: s.accessToken,
      }));

      void Promise.allSettled([
        searchFederatedMediaItems(targets, {
          keyword: raw,
          limitPerServer: 12,
          timeoutMs: 8000,
          signal: controller.signal,
          onServerResult: ({ stat, items }) => {
            if (reqId !== reqIdRef.current) return;
            serverVideoBuckets.set(stat.serverId, items);
            const merged = Array.from(serverVideoBuckets.values()).flat();
            setVideoResults(sortFederatedSearchItems(merged, raw).slice(0, 10));
          },
        }),
        searchFederatedMusicItems(targets, {
          keyword: raw,
          limitPerServer: 8,
          timeoutMs: 8000,
          signal: controller.signal,
        }),
      ])
        .then(([videoSettled, musicSettled]) => {
          if (reqId !== reqIdRef.current) return;
          if (videoSettled.status === 'fulfilled') {
            setVideoResults(videoSettled.value.items.slice(0, 10));
          }
          if (musicSettled.status === 'fulfilled') {
            setMusicResults(musicSettled.value.items.slice(0, 6));
          }
        })
        .finally(() => {
          if (reqId === reqIdRef.current) {
            setSearching(false);
          }
        });
    }, 260);

    return () => window.clearTimeout(timer);
  }, [isOpen, query, servers]);

  const quickActions = useMemo<Extract<PaletteEntry, { kind: 'action' }>[]>(() => {
    const actions: Extract<PaletteEntry, { kind: 'action' }>[] = [
      {
        kind: 'action',
        id: 'nav-home',
        title: '前往首页发现',
        subtitle: '影视主空间',
        keywords: 'home 首页 发现 影视',
        icon: <Compass className="w-4 h-4" />,
        run: () => {
          closeMusicOverlays();
          onClose();
          navigate('/');
        },
      },
      {
        kind: 'action',
        id: 'nav-continue',
        title: '前往继续观看',
        subtitle: '断点续播与最近播放',
        keywords: 'continue 续播 最近 继续观看 history',
        icon: <Clock className="w-4 h-4" />,
        run: () => {
          closeMusicOverlays();
          onClose();
          navigate('/continue-watching');
        },
      },
      {
        kind: 'action',
        id: 'nav-music',
        title: '切换至音乐空间',
        subtitle: '无损音乐与歌词播放',
        keywords: 'music 音乐 歌曲 专辑',
        icon: <Music className="w-4 h-4" />,
        run: () => {
          closeMusicOverlays();
          onClose();
          navigate('/music');
        },
      },
      {
        kind: 'action',
        id: 'toggle-theme',
        title: resolvedTheme === 'light' ? '切换至暗色模式' : '切换至亮色模式',
        subtitle: '即时切换双主题外观',
        keywords: 'theme 主题 暗色 亮色 dark light mode',
        icon: resolvedTheme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />,
        run: () => {
          toggleLightDark();
          onClose();
        },
      },
      {
        kind: 'action',
        id: 'nav-settings',
        title: '打开系统设置',
        subtitle: '服务器、线路、弹幕、网络与同步',
        keywords: 'settings 设置 偏好 配置',
        icon: <Settings className="w-4 h-4" />,
        run: () => {
          closeMusicOverlays();
          onClose();
          navigate('/settings');
        },
      },
    ];

    if (syncEnabled) {
      actions.push({
        kind: 'action',
        id: 'sync-now',
        title: '立即执行多端配置同步',
        subtitle: '智能合并最新服务器与播放设置',
        keywords: 'sync 同步 云同步 备份',
        icon: <RefreshCw className="w-4 h-4" />,
        run: () => {
          onClose();
          void syncNow('smart_merge');
        },
      });
    }

    // 多服快速切换
    if (servers.length > 1) {
      for (const srv of servers) {
        if (srv.id === currentServer?.id) continue;
        actions.push({
          kind: 'action',
          id: `switch-server-${srv.id}`,
          title: `切换服务器：${srv.name}`,
          subtitle: srv.url,
          keywords: `server 切换 服务器 ${srv.name} ${srv.url}`,
          icon: <Server className="w-4 h-4" />,
          run: () => {
            setCurrentServer(srv.id);
            clearMediaCache();
            clearAllPageCaches();
            onClose();
            navigate('/');
          },
        });
      }
    }

    // 当前服多备用线路快速切换
    if (currentServer) {
      const lines = getServerAllLines(currentServer);
      if (lines.length > 1) {
        const activeId = currentServer.activeLineId || lines[0]?.id;
        for (const line of lines) {
          if (line.id === activeId) continue;
          actions.push({
            kind: 'action',
            id: `switch-line-${line.id}`,
            title: `切换线路：${line.name}`,
            subtitle: `${currentServer.name} · ${line.url}`,
            keywords: `line route 线路 切线 ${line.name} ${line.url}`,
            icon: <Route className="w-4 h-4" />,
            run: () => {
              switchServerLine(currentServer.id, line.id);
              clearMediaCache();
              clearAllPageCaches();
              onClose();
            },
          });
        }
      }
    }

    return actions;
  }, [
    servers,
    currentServer,
    resolvedTheme,
    syncEnabled,
    navigate,
    onClose,
    toggleLightDark,
    syncNow,
    setCurrentServer,
    switchServerLine,
    clearMediaCache,
  ]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const raw = query.trim();
    const isCommandMode = raw.startsWith('>');
    const filterTerm = (isCommandMode ? raw.slice(1) : raw).trim().toLowerCase();

    const matchedActions = quickActions.filter((a) => {
      if (!filterTerm) return true;
      return (
        a.title.toLowerCase().includes(filterTerm) ||
        (a.subtitle || '').toLowerCase().includes(filterTerm) ||
        a.keywords.toLowerCase().includes(filterTerm)
      );
    });

    if (isCommandMode || !raw) {
      return matchedActions;
    }

    const list: PaletteEntry[] = [];
    for (const item of videoResults) {
      list.push({
        kind: 'video',
        id: `v-${item.ServerId || ''}-${item.Id}`,
        item,
        serverUrl: item.ServerUrl || currentServer?.url || '',
      });
    }
    for (const item of musicResults) {
      list.push({
        kind: 'music',
        id: `m-${item.ServerId || ''}-${item.Id}`,
        item,
        serverUrl: item.ServerUrl || currentServer?.url || '',
      });
    }
    for (const action of matchedActions.slice(0, 4)) {
      list.push(action);
    }
    list.push({
      kind: 'action',
      id: 'open-full-search',
      title: `在完整搜索页查看「${raw}」全部结果`,
      subtitle: '支持按服务器与媒体库精细筛选',
      keywords: raw,
      icon: <ArrowRight className="w-4 h-4" />,
      run: () => {
        onClose();
        navigate(`/search?q=${encodeURIComponent(raw)}`);
      },
    });
    return list;
  }, [query, quickActions, videoResults, musicResults, currentServer?.url, navigate, onClose]);

  useEffect(() => {
    setSelectedIndex((prev) => (entries.length === 0 ? 0 : Math.min(prev, entries.length - 1)));
  }, [entries.length]);

  const resolveServerForItem = useCallback(
    (item: EmbyItem) => {
      if (item.ServerId) {
        return servers.find((s) => s.id === item.ServerId) || null;
      }
      return currentServer;
    },
    [servers, currentServer]
  );

  const ensureServerForItem = useCallback(
    (item: EmbyItem) => {
      const target = resolveServerForItem(item);
      if (target && item.ServerId && item.ServerId !== currentServer?.id) {
        setCurrentServer(item.ServerId);
        clearMediaCache();
        clearAllPageCaches();
      }
      return target;
    },
    [resolveServerForItem, currentServer, setCurrentServer, clearMediaCache]
  );

  const executeEntry = useCallback(
    async (entry: PaletteEntry, directPlay = false) => {
      if (actionBusy) return;
      if (entry.kind === 'action') {
        await entry.run();
        return;
      }

      if (entry.kind === 'video') {
        const srv = resolveServerForItem(entry.item);
        if (!srv) {
          onClose();
          return;
        }
        if (directPlay && entry.item.Type !== 'Series' && entry.item.Type !== 'BoxSet') {
          const runSeq = sessionSeqRef.current;
          setActionBusy(true);
          try {
            const prepared = await fetchAndPreparePlaybackSession(
              srv,
              entry.item.Id,
              usePlayerStore.getState().engineType
            );
            if (runSeq !== sessionSeqRef.current) return;
            ensureServerForItem(entry.item);
            closeMusicOverlays();
            setPlaybackContext({
              item: prepared.item,
              mediaSource: prepared.mediaSource,
              availableMediaSources: prepared.availableMediaSources,
              playSessionId: prepared.playSessionId,
              streamUrl: prepared.streamUrl,
              initialTime: prepared.initialTime,
              audioTracks: prepared.audioTracks,
              subtitleTracks: prepared.subtitleTracks,
            });
            onClose();
            navigate(`/player/${entry.item.Id}`);
            return;
          } catch {
            if (runSeq !== sessionSeqRef.current) return;
            // fallback to detail page
          } finally {
            if (runSeq === sessionSeqRef.current) {
              setActionBusy(false);
            }
          }
        }
        ensureServerForItem(entry.item);
        closeMusicOverlays();
        onClose();
        navigate(`/detail/${entry.item.Id}`, { state: { previewItem: entry.item } });
        return;
      }

      if (entry.kind === 'music') {
        if (entry.item.Type === 'Audio') {
          const srv = resolveServerForItem(entry.item);
          if (srv) {
            playTracks([entry.item], 0, {
              id: srv.id,
              name: srv.name,
              url: srv.url,
              userId: srv.userId,
              accessToken: srv.accessToken,
            });
          }
          onClose();
          return;
        }
        const srv = ensureServerForItem(entry.item);
        if (!srv) {
          onClose();
          return;
        }
        closeMusicOverlays();
        onClose();
        if (entry.item.Type === 'MusicAlbum') {
          navigate(`/music/album/${entry.item.Id}`);
        } else if (entry.item.Type === 'MusicArtist' || entry.item.Type === 'Artist') {
          navigate(`/music/artist/${entry.item.Id}`);
        } else if (entry.item.Type === 'Playlist') {
          navigate(`/music/playlist/${entry.item.Id}`);
        } else {
          navigate('/music/search');
        }
      }
    },
    [
      actionBusy,
      resolveServerForItem,
      ensureServerForItem,
      closeMusicOverlays,
      setPlaybackContext,
      playTracks,
      navigate,
      onClose,
    ]
  );

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setSelectedIndex((i) => (entries.length > 0 ? (i + 1) % entries.length : 0));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setSelectedIndex((i) =>
          entries.length > 0 ? (i - 1 + entries.length) % entries.length : 0
        );
        return;
      }
      if (e.key === 'Enter' && entries[selectedIndex]) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        void executeEntry(entries[selectedIndex], e.shiftKey);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, entries, selectedIndex, executeEntry, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const el = listRef.current?.children[selectedIndex] as HTMLElement | undefined;
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [isOpen, selectedIndex]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center pt-[12vh] px-4 select-none"
      role="dialog"
      aria-modal="true"
      aria-label="全局命令与搜索面板"
    >
      <div
        className="fixed inset-0 bg-black/35 dark:bg-black/60 backdrop-blur-[2px]"
        onClick={onClose}
      />

      <div className="relative z-10 w-full max-w-2xl rounded-2xl bg-white/[0.96] dark:bg-[#161618]/[0.96] border border-black/[0.1] dark:border-white/[0.12] shadow-2xl overflow-hidden flex flex-col max-h-[70vh]">
        {/* 搜索与命令输入栏 */}
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-black/[0.08] dark:border-white/[0.08]">
          {searching || actionBusy ? (
            <Loader2 className="w-4 h-4 text-[#1D1D1F] dark:text-[#38BDF8] animate-spin shrink-0" />
          ) : (
            <Search className="w-4 h-4 text-[#6E6E73] dark:text-white/55 shrink-0" />
          )}
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            placeholder="搜索影视、音乐，或输入 > 执行快捷操作..."
            className="flex-1 bg-transparent text-sm text-[#1D1D1F] dark:text-white placeholder:text-[#86868B] dark:placeholder:text-white/40 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              className="p-1 rounded-md text-[#6E6E73] hover:text-[#1D1D1F] dark:text-white/50 dark:hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
          <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-black/[0.05] dark:bg-white/[0.08] text-[#6E6E73] dark:text-white/55 border border-black/[0.08] dark:border-white/[0.1]">
            ESC
          </kbd>
        </div>

        {/* 结果与快捷动作列表 */}
        <div ref={listRef} className="flex-1 overflow-y-auto p-2 space-y-0.5 custom-scrollbar">
          {entries.length === 0 ? (
            <div className="py-12 text-center text-xs text-[#86868B] dark:text-white/45">
              {searching ? '正在跨服检索...' : '没有找到匹配的结果或命令'}
            </div>
          ) : (
            entries.map((entry, idx) => {
              const active = idx === selectedIndex;

              if (entry.kind === 'action') {
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => void executeEntry(entry, false)}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition cursor-pointer ${
                      active
                        ? 'bg-black/[0.07] dark:bg-white/[0.12] text-[#1D1D1F] dark:text-white'
                        : 'text-[#3A3A3C] dark:text-white/80 hover:bg-black/[0.04] dark:hover:bg-white/[0.06]'
                    }`}
                  >
                    <div className="w-8 h-8 rounded-lg bg-black/[0.05] dark:bg-white/[0.08] flex items-center justify-center shrink-0">
                      {entry.icon}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium truncate">{entry.title}</div>
                      {entry.subtitle && (
                        <div className="text-[11px] text-[#86868B] dark:text-white/45 truncate">
                          {entry.subtitle}
                        </div>
                      )}
                    </div>
                    <span className="text-[10px] font-mono text-[#86868B] dark:text-white/40 shrink-0">
                      ↵
                    </span>
                  </button>
                );
              }

              const isVideo = entry.kind === 'video';
              const item = entry.item;
              const thumb = isVideo
                ? resolveItemPosterUrl(entry.serverUrl, item, { maxWidth: 120, quality: 75 })
                : resolveMusicCoverUrl(entry.serverUrl, item, { maxWidth: 120, quality: 75 });
              const year = item.ProductionYear || item.PremiereDate?.slice(0, 4);
              const meta = isVideo
                ? [
                    item.Type === 'Series' ? '剧集' : item.Type === 'Movie' ? '电影' : item.Type,
                    year,
                    item.ServerName,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : [formatTrackArtists(item), item.Album, item.ServerName]
                    .filter(Boolean)
                    .join(' · ');

              return (
                <div
                  key={entry.id}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => void executeEntry(entry, false)}
                  className={`w-full flex items-center gap-3 px-3 py-2 rounded-xl text-left transition cursor-pointer ${
                    active
                      ? 'bg-black/[0.07] dark:bg-white/[0.12] text-[#1D1D1F] dark:text-white'
                      : 'text-[#3A3A3C] dark:text-white/85 hover:bg-black/[0.04] dark:hover:bg-white/[0.06]'
                  }`}
                >
                  <div
                    className={`${
                      isVideo ? 'w-8 h-11' : 'w-9 h-9'
                    } rounded-lg overflow-hidden bg-black/[0.06] dark:bg-white/[0.08] shrink-0 flex items-center justify-center`}
                  >
                    {thumb ? (
                      <img
                        src={thumb}
                        alt={item.Name}
                        className="w-full h-full object-cover"
                        onError={(e) => {
                          const target = e.currentTarget;
                          const step = target.dataset.errStep || '0';
                          if (step === '0') {
                            const stripped = stripImageFormatWebp(target.src);
                            if (stripped) {
                              target.dataset.errStep = '1';
                              target.src = stripped;
                              return;
                            }
                          }
                          target.style.display = 'none';
                        }}
                      />
                    ) : isVideo ? (
                      item.Type === 'Series' ? (
                        <Tv className="w-4 h-4 text-[#86868B]" />
                      ) : (
                        <Film className="w-4 h-4 text-[#86868B]" />
                      )
                    ) : (
                      <Music className="w-4 h-4 text-[#86868B]" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium truncate">{item.Name}</div>
                    <div className="text-[11px] text-[#86868B] dark:text-white/50 truncate">
                      {meta}
                    </div>
                  </div>
                  {isVideo && item.Type !== 'Series' && item.Type !== 'BoxSet' && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void executeEntry(entry, true);
                      }}
                      className="p-1.5 rounded-lg bg-black/[0.06] hover:bg-[#1D1D1F] text-[#1D1D1F] hover:text-white dark:bg-white/[0.08] dark:hover:bg-white dark:text-white dark:hover:text-[#1D1D1F] transition cursor-pointer shrink-0"
                      title="直接播放 (Shift + Enter)"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* 底部快捷键提示栏 */}
        <div className="px-4 py-2 border-t border-black/[0.07] dark:border-white/[0.08] bg-black/[0.02] dark:bg-white/[0.02] flex items-center justify-between text-[11px] text-[#86868B] dark:text-white/45">
          <div className="flex items-center gap-3">
            <span>↑↓ 选择</span>
            <span>↵ 打开 / 执行</span>
            <span>Shift+↵ 直接起播</span>
          </div>
          <span>输入 &gt; 仅搜命令</span>
        </div>
      </div>
    </div>
  );
};

export default CommandPalette;
