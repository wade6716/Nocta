import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import { TitleBar } from './components/layout/TitleBar';
import { Sidebar } from './components/layout/Sidebar';
import { MusicAudioController } from './music/MusicAudioController';
import { MusicPlayerDock } from './components/music/MusicPlayerDock';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { UpdateBannerModal } from './components/common/UpdateBannerModal';
import { MediaContextMenuHost } from './components/common/MediaContextMenu';
import { readStorageRaw, writeStorageRaw } from './utils/storageAdapter';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';

const HomePage = React.lazy(() =>
  import('./pages/HomePage').then((m) => ({ default: m.HomePage }))
);

const ContinueWatchingPage = React.lazy(() =>
  import('./pages/ContinueWatchingPage').then((m) => ({ default: m.ContinueWatchingPage }))
);
const SearchPage = React.lazy(() =>
  import('./pages/SearchPage').then((m) => ({ default: m.SearchPage }))
);
const MusicHomePage = React.lazy(() =>
  import('./pages/music/MusicHomePage').then((m) => ({ default: m.MusicHomePage }))
);
const NowPlayingOverlay = React.lazy(() =>
  import('./components/music/NowPlayingOverlay').then((m) => ({ default: m.NowPlayingOverlay }))
);
const MusicQueueDrawer = React.lazy(() =>
  import('./components/music/MusicQueueDrawer').then((m) => ({ default: m.MusicQueueDrawer }))
);
const CommandPalette = React.lazy(() =>
  import('./components/common/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);

const LoginPage = React.lazy(() =>
  import('./pages/LoginPage').then((m) => ({ default: m.LoginPage }))
);
const DetailPage = React.lazy(() =>
  import('./pages/DetailPage').then((m) => ({ default: m.DetailPage }))
);
const PlayerPage = React.lazy(() =>
  import('./pages/PlayerPage').then((m) => ({ default: m.PlayerPage }))
);
const LibraryPage = React.lazy(() =>
  import('./pages/LibraryPage').then((m) => ({ default: m.LibraryPage }))
);
const SettingsPage = React.lazy(() =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const MusicBrowsePage = React.lazy(() =>
  import('./pages/music/MusicBrowsePage').then((m) => ({ default: m.MusicBrowsePage }))
);
const MusicAlbumDetailPage = React.lazy(() =>
  import('./pages/music/MusicAlbumDetailPage').then((m) => ({ default: m.MusicAlbumDetailPage }))
);
const MusicArtistDetailPage = React.lazy(() =>
  import('./pages/music/MusicArtistDetailPage').then((m) => ({ default: m.MusicArtistDetailPage }))
);
const MusicPlaylistDetailPage = React.lazy(() =>
  import('./pages/music/MusicPlaylistDetailPage').then((m) => ({
    default: m.MusicPlaylistDetailPage,
  }))
);
const MusicSearchPage = React.lazy(() =>
  import('./pages/music/MusicSearchPage').then((m) => ({ default: m.MusicSearchPage }))
);
import { getServerAllLines, useAuthStore } from './stores/useAuthStore';
import { useMediaStore } from './stores/useMediaStore';
import { useSyncStore } from './stores/useSyncStore';
import { useUpdaterStore } from './stores/useUpdaterStore';
import { useMusicPlayerStore } from './stores/useMusicPlayerStore';
import { useEmbyHostsStore } from './stores/useEmbyHostsStore';
import { useThemeStore } from './stores/useThemeStore';
import { useLoggingStore } from './stores/useLoggingStore';
import {
  scheduleHeroScrollProgress,
  setHeroScrollProgressImmediate,
} from './stores/useShellScrollStore';
import { isTauriEnvironment, registerHttpResponseObserver } from './api/http';
import { type EmbyHostCategory } from './services/embyHostCollector';
import { listen } from '@tauri-apps/api/event';
import { systemCommands, windowCommands } from './bridge/tauriCommands';

interface AppToastItem {
  id: number;
  message: string;
  type: 'info' | 'success' | 'warning' | 'error';
}

const GlobalToastHost: React.FC = React.memo(() => {
  const [toasts, setToasts] = useState<AppToastItem[]>([]);
  const nextIdRef = useRef(1);

  useEffect(() => {
    const timers = new Map<number, number>();
    const onToast = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          message?: string;
          type?: 'info' | 'success' | 'warning' | 'error';
          durationMs?: number;
        }>
      ).detail;
      const message = detail?.message?.trim();
      if (!message) return;
      const type = detail?.type || 'info';
      const durationMs = Math.max(1800, Math.min(8000, detail?.durationMs ?? 3600));
      const id = nextIdRef.current++;
      setToasts((prev) => [...prev.slice(-3), { id, message, type }]);
      const timer = window.setTimeout(() => {
        timers.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, durationMs);
      timers.set(id, timer);
    };

    window.addEventListener('nocta:toast', onToast);
    return () => {
      window.removeEventListener('nocta:toast', onToast);
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed top-16 right-5 z-[90] flex flex-col items-end gap-2 max-w-sm pointer-events-none"
    >
      {toasts.map((toast) => {
        const icon =
          toast.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-500 dark:text-emerald-400 shrink-0 mt-0.5" />
          ) : toast.type === 'error' ? (
            <AlertCircle className="w-4 h-4 text-red-500 dark:text-red-400 shrink-0 mt-0.5" />
          ) : toast.type === 'warning' ? (
            <AlertCircle className="w-4 h-4 text-amber-500 dark:text-amber-400 shrink-0 mt-0.5" />
          ) : (
            <Info className="w-4 h-4 text-primary shrink-0 mt-0.5" />
          );
        return (
          <div
            key={toast.id}
            role="status"
            className="pointer-events-auto glass-surface rounded-xl px-3.5 py-2.5 flex items-start gap-2.5 shadow-lg border border-black/[0.08] dark:border-white/[0.12] text-xs text-[#1D1D1F] dark:text-[#F5F5F7] animate-in fade-in slide-in-from-right-4 duration-150"
          >
            {icon}
            <span className="leading-relaxed whitespace-pre-line break-words flex-1">
              {toast.message}
            </span>
            <button
              type="button"
              onClick={() => setToasts((prev) => prev.filter((item) => item.id !== toast.id))}
              className="p-0.5 rounded hover:bg-black/[0.06] dark:hover:bg-white/10 text-[#86868B] dark:text-white/50 hover:text-[#1D1D1F] dark:hover:text-white transition cursor-pointer shrink-0"
              aria-label="关闭通知"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
});

const KeepAliveTabPane: React.FC<{
  id?: string;
  active: boolean;
  cacheVersion?: number;
  className?: string;
  onScrollTopChange?: (scrollTop: number) => void;
  children: React.ReactNode;
}> = React.memo(({ id, active, cacheVersion = 0, className = '', onScrollTopChange, children }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef(0);
  const prevCacheVersionRef = useRef(cacheVersion);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (prevCacheVersionRef.current !== cacheVersion) {
      prevCacheVersionRef.current = cacheVersion;
      savedScrollTopRef.current = 0;
      if (el) {
        el.scrollTop = 0;
      }
      if (active) {
        onScrollTopChange?.(0);
      }
    }
  }, [cacheVersion, active, onScrollTopChange]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (active) {
      el.scrollTop = savedScrollTopRef.current;
      onScrollTopChange?.(el.scrollTop);
    }
  }, [active, onScrollTopChange]);

  return (
    <div
      id={id}
      ref={containerRef}
      onScroll={(e) => {
        if (active) {
          const top = e.currentTarget.scrollTop;
          savedScrollTopRef.current = top;
          onScrollTopChange?.(top);
        }
      }}
      className={active ? `h-full w-full overflow-y-auto overflow-x-hidden ${className}` : 'hidden'}
    >
      {children}
    </div>
  );
});

export const App: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const isPlayerPage = location.pathname.startsWith('/player');
  const isLoginPage = location.pathname === '/login';
  const serversCount = useAuthStore((s) => s.servers.length);
  const hasMusicTrack = useMusicPlayerStore((s) => Boolean(s.currentTrack));
  const isNowPlayingOpen = useMusicPlayerStore((s) => s.isNowPlayingOpen);
  const isQueueOpen = useMusicPlayerStore((s) => s.isQueueOpen);
  const activeSpace = useMusicPlayerStore((s) => s.activeSpace);
  const cacheVersion = useMediaStore((s) => s.cacheVersion);
  const resolvedTheme = useThemeStore((s) => s.resolvedTheme);
  const nativeGlass = useThemeStore((s) => s.nativeGlass);

  // 同步原生窗口毛玻璃材质（播放页强制关闭，确保 libmpv 穿透零干扰）
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const mode = isPlayerPage || !nativeGlass ? 'off' : resolvedTheme;
    windowCommands.setWindowGlassEffect(mode).catch(() => {});
  }, [isPlayerPage, nativeGlass, resolvedTheme]);

  // 初始化诊断日志采集与后端状态同步（仅主窗口运行，macOS 全屏 OSD 浮层不加载 App）
  useEffect(() => {
    void useLoggingStore.getState().init();
  }, []);

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    return readStorageRaw('nocta_sidebar_collapsed') === '1';
  });

  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      writeStorageRaw('nocta_sidebar_collapsed', next ? '1' : '0');
      return next;
    });
  }, []);

  const isHomeTab = location.pathname === '/';
  const isContinueTab = location.pathname === '/continue-watching';
  const isSearchTab = location.pathname === '/search';
  const isMusicHomeTab = location.pathname === '/music';
  const isPrimaryTab = isHomeTab || isContinueTab || isSearchTab || isMusicHomeTab;

  const [visitedTabs, setVisitedTabs] = useState<{
    home: boolean;
    continue: boolean;
    search: boolean;
    musicHome: boolean;
  }>(() => ({
    home: isHomeTab && serversCount > 0 && !isLoginPage,
    continue: isContinueTab && serversCount > 0 && !isLoginPage,
    search: isSearchTab && serversCount > 0 && !isLoginPage,
    musicHome: isMusicHomeTab && serversCount > 0 && !isLoginPage,
  }));

  useEffect(() => {
    if (isLoginPage || serversCount === 0) {
      setVisitedTabs({ home: false, continue: false, search: false, musicHome: false });
      return;
    }
    setVisitedTabs((prev) => {
      const nextHome = prev.home || isHomeTab;
      const nextContinue = prev.continue || isContinueTab;
      const nextSearch = prev.search || isSearchTab;
      const nextMusicHome = prev.musicHome || isMusicHomeTab;
      if (
        nextHome === prev.home &&
        nextContinue === prev.continue &&
        nextSearch === prev.search &&
        nextMusicHome === prev.musicHome
      ) {
        return prev;
      }
      return {
        home: nextHome,
        continue: nextContinue,
        search: nextSearch,
        musicHome: nextMusicHome,
      };
    });
  }, [isLoginPage, serversCount, isHomeTab, isContinueTab, isSearchTab, isMusicHomeTab]);

  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

  // 进入播放页或登录页时自动关闭命令面板
  useEffect(() => {
    if (isPlayerPage || isLoginPage || serversCount === 0) {
      setCommandPaletteOpen(false);
    }
  }, [isPlayerPage, isLoginPage, serversCount]);

  // 全局搜索快捷键：Ctrl+K / Cmd+K 唤起 Spotlight 命令面板，斜杠 / 跳转搜索页
  useEffect(() => {
    if (isPlayerPage || isLoginPage || serversCount === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const inMusic = location.pathname.startsWith('/music') || activeSpace === 'music';
      if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'k' || e.code === 'KeyK')) {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
        return;
      }
      const target = e.target as HTMLElement | null;
      const isEditing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        Boolean(target?.isContentEditable);
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditing) {
        if (
          commandPaletteOpen ||
          isNowPlayingOpen ||
          isQueueOpen ||
          Boolean(document.querySelector('[role="dialog"], [aria-modal="true"]'))
        ) {
          return;
        }
        e.preventDefault();
        navigate(inMusic ? '/music/search' : '/search');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isPlayerPage,
    isLoginPage,
    serversCount,
    location.pathname,
    activeSpace,
    navigate,
    commandPaletteOpen,
    isNowPlayingOpen,
    isQueueOpen,
  ]);

  // 在 Tauri 桌面环境中统一接管外部 http/https 链接，避免 macOS WKWebView 静默忽略 target="_blank"
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const handleExternalLinkClick = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      if (e.type === 'click' && e.button !== 0) return;
      if (e.type === 'auxclick' && e.button !== 1) return;
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const rawHref = (anchor.getAttribute('href') || '').trim();
      if (!/^https?:\/\//i.test(rawHref)) return;
      const isBlank = anchor.target === '_blank';
      if (!isBlank && anchor.origin === window.location.origin) return;
      const sel = window.getSelection();
      if (
        sel &&
        !sel.isCollapsed &&
        ((sel.anchorNode && anchor.contains(sel.anchorNode)) ||
          (sel.focusNode && anchor.contains(sel.focusNode)))
      ) {
        return;
      }
      e.preventDefault();
      systemCommands.openExternalUrl(rawHref).catch((err) => {
        console.warn('[Nocta] 打开外部链接失败:', rawHref, err);
      });
    };
    document.addEventListener('click', handleExternalLinkClick);
    document.addEventListener('auxclick', handleExternalLinkClick);
    return () => {
      document.removeEventListener('click', handleExternalLinkClick);
      document.removeEventListener('auxclick', handleExternalLinkClick);
    };
  }, []);

  // 离开播放页后标记播放进度脏状态，供首页与继续观看静默刷新最新进度；
  // 进入详情页或播放页时若距上次多端同步已超过 45 秒（或存在未推送脏标记），后台静默同步最新片头片尾与进度
  const prevPathRef = useRef(location.pathname);
  useEffect(() => {
    const prevPath = prevPathRef.current;
    const nextPath = location.pathname;
    if (prevPath.startsWith('/player') && !nextPath.startsWith('/player')) {
      useMediaStore.getState().markPlaybackDirty();
    }
    const enteringDetail = !prevPath.startsWith('/detail') && nextPath.startsWith('/detail');
    const enteringPlayer = !prevPath.startsWith('/player') && nextPath.startsWith('/player');
    if (enteringDetail || enteringPlayer) {
      void useSyncStore.getState().syncIfNeeded({
        minIntervalMs: 45_000,
        reason: enteringPlayer ? 'enter_player' : 'enter_detail',
      });
    }
    prevPathRef.current = nextPath;
  }, [location.pathname]);

  // 应用启动时自动拉取并合并多端配置（含补推上次关窗前未完成的本地变更）
  useEffect(() => {
    void useSyncStore.getState().syncIfNeeded({
      minIntervalMs: 0,
      reason: 'app_startup',
    });
  }, []);

  // 应用启动 3 秒后静默检查客户端更新（不阻塞首页加载）
  useEffect(() => {
    const updater = useUpdaterStore.getState();
    updater.initRuntimeInfo();

    if (!isTauriEnvironment() || !updater.autoCheckOnStartup) {
      return;
    }

    const timer = window.setTimeout(() => {
      const latestState = useUpdaterStore.getState();
      if (latestState.autoCheckOnStartup) {
        latestState.checkForUpdates({ silent: true });
      }
    }, 3000);

    return () => window.clearTimeout(timer);
  }, []);

  // 初始化 Emby 域名收集器：预置已有服务器地址，并挂载 HTTP 响应与 Rust 网络事件监听
  useEffect(() => {
    // 按 servers 引用缓存前缀表与 hostname -> serverId 索引，避免每次 HTTP 响应重复 new URL(line.url)
    let indexedServersRef: ReturnType<typeof useAuthStore.getState>['servers'] | null = null;
    let cachedPrefixes: Array<{ prefix: string; serverId: string }> = [];
    let cachedHostMap = new Map<string, string>();

    const ensureServerLookupIndex = () => {
      const { servers } = useAuthStore.getState();
      if (servers === indexedServersRef) return;
      indexedServersRef = servers;
      const nextPrefixes: Array<{ prefix: string; serverId: string }> = [];
      const nextHostMap = new Map<string, string>();
      for (const srv of servers) {
        for (const line of getServerAllLines(srv)) {
          const prefix = line.url.trim().replace(/\/+$/, '').toLowerCase();
          if (prefix) {
            nextPrefixes.push({ prefix, serverId: srv.id });
          }
          try {
            const srvHost = new URL(line.url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
            if (srvHost && !nextHostMap.has(srvHost)) {
              nextHostMap.set(srvHost, srv.id);
            }
          } catch {
            // ignore invalid server url
          }
        }
      }
      nextPrefixes.sort((a, b) => b.prefix.length - a.prefix.length);
      cachedPrefixes = nextPrefixes;
      cachedHostMap = nextHostMap;
    };

    const findServerIdForOriginUrl = (rawUrl: string): string | null => {
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null;
      ensureServerLookupIndex();
      const lowerUrl = rawUrl.trim().toLowerCase();
      for (const entry of cachedPrefixes) {
        if (lowerUrl.startsWith(entry.prefix)) {
          return entry.serverId;
        }
      }
      try {
        const originHost = new URL(rawUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
        const directHostMatch = cachedHostMap.get(originHost);
        if (directHostMatch) return directHostMatch;
        const { currentServerId } = useAuthStore.getState();
        if (currentServerId) {
          const collected = useEmbyHostsStore.getState().hostsByServerId[currentServerId] || [];
          if (collected.some((entry) => entry.host === originHost)) {
            return currentServerId;
          }
        }
      } catch {
        // ignore invalid origin url
      }
      return null;
    };

    const initialServers = useAuthStore.getState().servers;
    const hostsStore = useEmbyHostsStore.getState();
    for (const srv of initialServers) {
      if (!srv.id) continue;
      for (const line of getServerAllLines(srv)) {
        hostsStore.recordUrl(srv.id, line.url, 'api');
      }
    }

    registerHttpResponseObserver((requestUrl, _status, finalUrl) => {
      const serverId = findServerIdForOriginUrl(requestUrl);
      if (!serverId) return;
      const store = useEmbyHostsStore.getState();
      store.recordUrl(serverId, requestUrl, 'api');
      if (finalUrl && finalUrl !== requestUrl) {
        try {
          const reqHost = new URL(requestUrl).hostname.toLowerCase();
          const finHost = new URL(finalUrl).hostname.toLowerCase();
          if (reqHost !== finHost) {
            store.recordUrl(serverId, finalUrl, 'redirect');
          }
        } catch {
          // ignore
        }
      }
    });

    let unlisten: (() => void) | null = null;
    let disposed = false;

    if (isTauriEnvironment()) {
      listen<{ originUrl: string; observedUrl: string; category: string }>(
        'emby-hosts-observed',
        (event) => {
          const payload = event.payload;
          if (!payload?.observedUrl) return;
          const serverId =
            findServerIdForOriginUrl(payload.originUrl) ||
            useAuthStore.getState().currentServerId;
          if (!serverId) return;
          const validCats: EmbyHostCategory[] = [
            'api',
            'stream',
            'redirect',
            'image',
            'subtitle',
            'other',
          ];
          const cat: EmbyHostCategory = validCats.includes(payload.category as EmbyHostCategory)
            ? (payload.category as EmbyHostCategory)
            : 'other';
          useEmbyHostsStore.getState().recordUrl(serverId, payload.observedUrl, cat);
        }
      )
        .then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {});
    }

    return () => {
      disposed = true;
      registerHttpResponseObserver(null);
      if (unlisten) unlisten();
    };
  }, []);

  const showMusicDock = hasMusicTrack && !isPlayerPage && !isLoginPage;
  const isDetailPage = location.pathname.startsWith('/detail/');
  const homeScrollTopRef = useRef(0);
  const detailScrollTopRef = useRef(0);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);

  const hasHomeSpotlight = useMediaStore((s) => {
    if (s.resumeItems.length > 0 || s.nextUpItems.length > 0 || s.recentlyPlayedItems.length > 0) {
      return true;
    }
    return Object.values(s.latestMap).some((list) => list.length > 0);
  });

  const isHeroRoute = (isHomeTab && serversCount > 0 && hasHomeSpotlight) || isDetailPage;
  const isHeroRouteRef = useRef(isHeroRoute);
  const isHomeTabRef = useRef(isHomeTab);
  isHeroRouteRef.current = isHeroRoute;
  isHomeTabRef.current = isHomeTab;

  useEffect(() => {
    detailScrollTopRef.current = 0;
    if (detailScrollRef.current) {
      detailScrollRef.current.scrollTop = 0;
    }
  }, [location.pathname]);

  useEffect(() => {
    const activeTop = isHomeTab ? homeScrollTopRef.current : detailScrollTopRef.current;
    setHeroScrollProgressImmediate(activeTop, isHeroRoute);
  }, [isHeroRoute, isHomeTab, isDetailPage, location.pathname]);

  const handleHomeScrollTopChange = useCallback((top: number) => {
    homeScrollTopRef.current = top;
    if (isHomeTabRef.current) {
      scheduleHeroScrollProgress(top, isHeroRouteRef.current);
    }
  }, []);

  return (
    <ErrorBoundary fallbackTitle="应用发生意外错误">
      <div
        className={`relative h-screen w-screen ${
          isPlayerPage ? 'bg-transparent' : 'nocta-theme-scope bg-canvas'
        } overflow-hidden flex flex-col`}
      >
        {/* 全局音乐音频后台控制器 */}
        <MusicAudioController />

        {/* Native-style Floating TitleBar for non-player routes */}
        {!isPlayerPage && (
          <TitleBar
            title="Nocta · 诺塔"
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={handleToggleSidebar}
          />
        )}

        {/* Frameless Shell Body (full-bleed from y=0) */}
        <div className="relative z-10 flex-1 min-h-0 w-full flex overflow-hidden">
          {/* Desktop Left Sidebar (Non-player & Non-login routes) */}
          {!isPlayerPage && !isLoginPage && (
            <Sidebar collapsed={sidebarCollapsed} onToggleCollapse={handleToggleSidebar} />
          )}

          {/* Main view container with Keep-Alive primary tabs */}
          <main
            id="main-scroll-container"
            className={`flex-1 min-h-0 w-full overflow-hidden flex flex-col ${
              isPlayerPage ? 'bg-transparent' : 'bg-canvas'
            }`}
          >
            <div className="flex-1 min-h-0 w-full overflow-hidden">
              {!isLoginPage && serversCount > 0 && (
                <>
                  {visitedTabs.home && (
                    <KeepAliveTabPane
                      id="home-scroll-container"
                      active={isHomeTab}
                      cacheVersion={cacheVersion}
                      onScrollTopChange={handleHomeScrollTopChange}
                    >
                      <React.Suspense fallback={null}>
                        <HomePage isActive={isHomeTab} />
                      </React.Suspense>
                    </KeepAliveTabPane>
                  )}
                  {visitedTabs.continue && (
                    <KeepAliveTabPane
                      id="continue-scroll-container"
                      active={isContinueTab}
                      cacheVersion={cacheVersion}
                      className="pt-12"
                    >
                      <React.Suspense fallback={null}>
                        <ContinueWatchingPage isActive={isContinueTab} />
                      </React.Suspense>
                    </KeepAliveTabPane>
                  )}
                  {visitedTabs.search && (
                    <KeepAliveTabPane
                      id="search-scroll-container"
                      active={isSearchTab}
                      cacheVersion={cacheVersion}
                      className="pt-12"
                    >
                      <React.Suspense fallback={null}>
                        <SearchPage isActive={isSearchTab} />
                      </React.Suspense>
                    </KeepAliveTabPane>
                  )}
                  {visitedTabs.musicHome && (
                    <KeepAliveTabPane
                      id="music-home-scroll-container"
                      active={isMusicHomeTab}
                      cacheVersion={cacheVersion}
                      className="pt-12"
                    >
                      <React.Suspense fallback={null}>
                        <MusicHomePage isActive={isMusicHomeTab} />
                      </React.Suspense>
                    </KeepAliveTabPane>
                  )}
                </>
              )}

              <div
                ref={detailScrollRef}
                onScroll={(e) => {
                  if (isDetailPage) {
                    const top = e.currentTarget.scrollTop;
                    detailScrollTopRef.current = top;
                    scheduleHeroScrollProgress(top, true);
                  }
                }}
                className={
                  isPrimaryTab
                    ? 'hidden'
                    : isPlayerPage
                    ? 'h-full w-full overflow-hidden bg-transparent'
                    : isDetailPage
                    ? 'h-full w-full overflow-y-auto overflow-x-hidden'
                    : 'h-full w-full overflow-y-auto overflow-x-hidden pt-12'
                }
              >
                <React.Suspense fallback={null}>
                  <Routes>
                    <Route
                      path="/"
                      element={serversCount === 0 ? <HomePage isActive={isHomeTab} /> : null}
                    />
                    <Route
                      path="/continue-watching"
                      element={
                        serversCount === 0 ? <ContinueWatchingPage isActive={isContinueTab} /> : null
                      }
                    />
                    <Route
                      path="/search"
                      element={serversCount === 0 ? <SearchPage isActive={isSearchTab} /> : null}
                    />
                    <Route
                      path="/music"
                      element={serversCount === 0 ? <MusicHomePage isActive={isMusicHomeTab} /> : null}
                    />
                    <Route path="/music/albums" element={<MusicBrowsePage mode="albums" />} />
                    <Route path="/music/artists" element={<MusicBrowsePage mode="artists" />} />
                    <Route path="/music/playlists" element={<MusicBrowsePage mode="playlists" />} />
                    <Route path="/music/favorites" element={<MusicBrowsePage mode="favorites" />} />
                    <Route path="/music/library/:libraryId" element={<MusicBrowsePage mode="library" />} />
                    <Route path="/music/album/:albumId" element={<MusicAlbumDetailPage />} />
                    <Route path="/music/artist/:artistId" element={<MusicArtistDetailPage />} />
                    <Route path="/music/playlist/:playlistId" element={<MusicPlaylistDetailPage />} />
                    <Route path="/music/search" element={<MusicSearchPage />} />
                    <Route path="/login" element={<LoginPage />} />
                    <Route path="/library/:libraryId" element={<LibraryPage />} />
                    <Route path="/settings" element={<SettingsPage />} />
                    <Route path="/detail/:itemId" element={<DetailPage />} />
                    <Route path="/player/:itemId" element={<PlayerPage />} />
                  </Routes>
                </React.Suspense>
              </div>
            </div>

            {/* 底部常驻音乐播放条 */}
            {showMusicDock && <MusicPlayerDock />}
          </main>
        </div>

        {/* 沉浸式全屏正在播放浮层、队列抽屉、Spotlight 命令面板（按需懒加载与挂载）与右键菜单 */}
        {!isPlayerPage && !isLoginPage && (
          <>
            {isNowPlayingOpen && hasMusicTrack && (
              <div className="preserve-dark">
                <React.Suspense fallback={null}>
                  <NowPlayingOverlay />
                </React.Suspense>
              </div>
            )}
            {isQueueOpen && (
              <React.Suspense fallback={null}>
                <MusicQueueDrawer />
              </React.Suspense>
            )}
            {commandPaletteOpen && (
              <React.Suspense fallback={null}>
                <CommandPalette
                  isOpen={commandPaletteOpen}
                  onClose={() => setCommandPaletteOpen(false)}
                />
              </React.Suspense>
            )}
            <MediaContextMenuHost />
          </>
        )}

        {/* 桌面端自动更新无打扰浮窗与详情弹窗（稳定挂载位置，播放页下纳入 nocta-player-scope 确保亮色桥接一致） */}
        <div className={isPlayerPage ? 'nocta-player-scope' : undefined}>
          <UpdateBannerModal />
        </div>

        {/* 全局非阻塞玻璃通知 */}
        {!isPlayerPage && <GlobalToastHost />}
      </div>
    </ErrorBoundary>
  );
};

export default App;
