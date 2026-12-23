import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Play,
  Info,
  Check,
  RotateCcw,
  Heart,
  Copy,
  ListPlus,
  Plus,
  Disc3,
  Trash2,
} from 'lucide-react';
import {
  EmbyItem,
  clearItemResumeProgress,
  setItemFavoriteStatus,
  setItemPlayedStatus,
} from '../../api/embyClient';
import { formatTrackArtists } from '../../api/embyMusicClient';
import { useAuthStore } from '../../stores/useAuthStore';
import { useMediaStore } from '../../stores/useMediaStore';
import { usePlayerStore } from '../../stores/usePlayerStore';
import { MusicServerContext, useMusicPlayerStore } from '../../stores/useMusicPlayerStore';
import { clearAllPageCaches } from '../../services/pageCache';
import { fetchAndPreparePlaybackSession } from '../../player/playbackSessionService';

export type MediaContextMenuTarget =
  | {
      kind: 'video';
      item: EmbyItem;
      onQuickPlay?: (item: EmbyItem) => void;
    }
  | {
      kind: 'music';
      track: EmbyItem;
      allTracks?: EmbyItem[];
      trackIndex?: number;
      server: MusicServerContext;
      onFavoriteChanged?: (itemId: string, isFavorite: boolean) => void;
    };

interface OpenEventDetail {
  x: number;
  y: number;
  target: MediaContextMenuTarget;
}

const CONTEXT_MENU_EVENT = 'nocta:open-media-context-menu';
export const MEDIA_USER_DATA_CHANGED_EVENT = 'nocta:media-user-data-changed';

export interface MediaUserDataChangedDetail {
  itemId: string;
  secondaryItemId?: string;
  serverId?: string;
  patch: Partial<{
    Played: boolean;
    IsFavorite: boolean;
    PlaybackPositionTicks: number;
    PlayedPercentage: number;
  }>;
}

function emitMediaUserDataChanged(detail: MediaUserDataChangedDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<MediaUserDataChangedDetail>(MEDIA_USER_DATA_CHANGED_EVENT, { detail }));
}

/**
 * 零 props drilling 触发全局浏览态毛玻璃右键菜单
 */
export function openMediaContextMenu(
  e: React.MouseEvent,
  target: MediaContextMenuTarget
): void {
  e.preventDefault();
  e.stopPropagation();
  window.dispatchEvent(
    new CustomEvent<OpenEventDetail>(CONTEXT_MENU_EVENT, {
      detail: { x: e.clientX, y: e.clientY, target },
    })
  );
}

export const MediaContextMenuHost: React.FC = () => {
  const navigate = useNavigate();
  const [menu, setMenu] = useState<OpenEventDetail | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [toast, setToast] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2400);
  };

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<OpenEventDetail>).detail;
      if (!detail) return;
      setMenu(detail);
      setPos({ left: detail.x, top: detail.y });
    };
    window.addEventListener(CONTEXT_MENU_EVENT, onOpen);
    return () => {
      window.removeEventListener(CONTEXT_MENU_EVENT, onOpen);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 12;
    const nextLeft = Math.min(menu.x, window.innerWidth - rect.width - pad);
    const nextTop = Math.min(menu.y, window.innerHeight - rect.height - pad);
    setPos({
      left: Math.max(pad, nextLeft),
      top: Math.max(pad, nextTop),
    });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('wheel', close, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('wheel', close);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menu]);

  const copyText = (text: string, label: string) => {
    navigator.clipboard
      ?.writeText(text)
      .then(() => showToast(`已复制${label}`))
      .catch(() => showToast(`复制${label}失败`));
    setMenu(null);
  };

  const renderVideoMenu = (target: Extract<MediaContextMenuTarget, { kind: 'video' }>) => {
    const { item, onQuickPlay } = target;
    const auth = useAuthStore.getState();
    const srv = item.ServerId
      ? auth.servers.find((s) => s.id === item.ServerId) || null
      : auth.getCurrentServer();

    const isPlayed = Boolean(item.UserData?.Played);
    const isFav = Boolean(item.UserData?.IsFavorite);
    const isEpisodeWithSeries = item.Type === 'Episode' && Boolean(item.SeriesId);
    const favTargetId = isEpisodeWithSeries ? item.SeriesId! : item.Id;
    const hasProgress = (item.UserData?.PlaybackPositionTicks || 0) > 0;
    const tmdbId = item.ProviderIds?.Tmdb || item.ProviderIds?.tmdb;
    const canDirectPlay = item.Type !== 'Series' && item.Type !== 'BoxSet';

    const ensureServerContext = () => {
      const latestAuth = useAuthStore.getState();
      if (item.ServerId && srv && item.ServerId !== latestAuth.currentServerId) {
        latestAuth.setCurrentServer(item.ServerId);
        useMediaStore.getState().clearMediaCache();
        clearAllPageCaches();
      }
    };

    const handleDirectPlay = async () => {
      setMenu(null);
      if (onQuickPlay) {
        onQuickPlay(item);
        return;
      }
      if (!srv) {
        showToast('所属服务器不存在或已被移除');
        return;
      }
      try {
        const prepared = await fetchAndPreparePlaybackSession(
          srv,
          item.Id,
          usePlayerStore.getState().engineType
        );
        ensureServerContext();
        usePlayerStore.getState().setPlaybackContext({
          item: prepared.item,
          mediaSource: prepared.mediaSource,
          availableMediaSources: prepared.availableMediaSources,
          playSessionId: prepared.playSessionId,
          streamUrl: prepared.streamUrl,
          initialTime: prepared.initialTime,
          audioTracks: prepared.audioTracks,
          subtitleTracks: prepared.subtitleTracks,
        });
        navigate(`/player/${item.Id}`);
      } catch {
        showToast('直连起播失败，已跳转至详情页');
        ensureServerContext();
        navigate(`/detail/${item.Id}`, { state: { previewItem: item } });
      }
    };

    const handleTogglePlayed = async () => {
      setMenu(null);
      if (!srv) {
        showToast('所属服务器不存在或已被移除');
        return;
      }
      const nextPlayed = !isPlayed;
      try {
        await setItemPlayedStatus(srv.url, srv.userId, item.Id, nextPlayed, srv.accessToken);
        emitMediaUserDataChanged({
          itemId: item.Id,
          serverId: srv.id,
          patch: { Played: nextPlayed },
        });
        useMediaStore.getState().markPlaybackDirty();
        clearAllPageCaches();
        showToast(nextPlayed ? '已标记为已看' : '已标记为未看');
      } catch {
        showToast('更新观看状态失败');
      }
    };

    const handleToggleFav = async () => {
      setMenu(null);
      if (!srv) {
        showToast('所属服务器不存在或已被移除');
        return;
      }
      const nextFav = !isFav;
      try {
        await setItemFavoriteStatus(srv.url, srv.userId, favTargetId, nextFav, srv.accessToken);
        emitMediaUserDataChanged({
          itemId: favTargetId,
          secondaryItemId: isEpisodeWithSeries ? item.Id : undefined,
          serverId: srv.id,
          patch: { IsFavorite: nextFav },
        });
        useMediaStore.getState().markPlaybackDirty();
        useMediaStore.getState().markFavoritesDirty();
        clearAllPageCaches();
        showToast(
          isEpisodeWithSeries
            ? nextFav
              ? '已将整部剧集加入追剧收藏'
              : '已取消剧集追剧收藏'
            : nextFav
            ? '已加入收藏'
            : '已取消收藏'
        );
      } catch {
        showToast('更新收藏状态失败');
      }
    };

    const handleClearResume = async () => {
      setMenu(null);
      if (!srv) {
        showToast('所属服务器不存在或已被移除');
        return;
      }
      try {
        await clearItemResumeProgress(srv.url, srv.userId, item.Id, srv.accessToken);
        emitMediaUserDataChanged({
          itemId: item.Id,
          serverId: srv.id,
          patch: { PlaybackPositionTicks: 0, PlayedPercentage: 0 },
        });
        useMediaStore.getState().markPlaybackDirty();
        clearAllPageCaches();
        showToast('已清除继续观看进度');
      } catch {
        showToast('清除进度失败');
      }
    };

    return (
      <>
        <div className="px-3 py-1.5 text-[11px] font-medium text-[#86868B] dark:text-white/45 truncate border-b border-black/[0.06] dark:border-white/[0.08] mb-1">
          {item.SeriesName ? `${item.SeriesName} · ${item.Name}` : item.Name}
        </div>
        {(canDirectPlay || onQuickPlay) && (
          <MenuItem icon={<Play className="w-3.5 h-3.5 fill-current" />} label="立即播放" onClick={() => void handleDirectPlay()} />
        )}
        <MenuItem
          icon={<Info className="w-3.5 h-3.5" />}
          label="查看详情"
          onClick={() => {
            setMenu(null);
            if (!srv) {
              showToast('所属服务器不存在或已被移除');
              return;
            }
            ensureServerContext();
            navigate(`/detail/${item.Id}`, { state: { previewItem: item } });
          }}
        />
        <div className="my-1 border-t border-black/[0.06] dark:border-white/[0.08]" />
        <MenuItem
          icon={isPlayed ? <RotateCcw className="w-3.5 h-3.5" /> : <Check className="w-3.5 h-3.5" />}
          label={isPlayed ? '标记为未看' : '标记为已看'}
          onClick={() => void handleTogglePlayed()}
        />
        <MenuItem
          icon={<Heart className={`w-3.5 h-3.5 ${isFav ? 'fill-current text-rose-500' : ''}`} />}
          label={
            isEpisodeWithSeries
              ? isFav
                ? '取消追剧收藏'
                : '追剧收藏整部剧'
              : isFav
              ? '取消收藏'
              : '加入收藏'
          }
          onClick={() => void handleToggleFav()}
        />
        {hasProgress && (
          <MenuItem
            icon={<Trash2 className="w-3.5 h-3.5 text-amber-500" />}
            label="从继续观看移除"
            onClick={() => void handleClearResume()}
          />
        )}
        <div className="my-1 border-t border-black/[0.06] dark:border-white/[0.08]" />
        <MenuItem
          icon={<Copy className="w-3.5 h-3.5" />}
          label="复制片名"
          onClick={() => copyText(item.SeriesName || item.Name, '片名')}
        />
        {tmdbId && (
          <MenuItem
            icon={<Copy className="w-3.5 h-3.5" />}
            label={`复制 TMDB ID (${tmdbId})`}
            onClick={() => copyText(String(tmdbId), 'TMDB ID')}
          />
        )}
      </>
    );
  };

  const renderMusicMenu = (target: Extract<MediaContextMenuTarget, { kind: 'music' }>) => {
    const { track, allTracks, trackIndex, server, onFavoriteChanged } = target;
    const isFav = Boolean(track.UserData?.IsFavorite);
    const musicStore = useMusicPlayerStore.getState();

    const handleToggleFav = async () => {
      setMenu(null);
      try {
        await setItemFavoriteStatus(server.url, server.userId, track.Id, !isFav, server.accessToken);
        musicStore.updateTrackFavorite(track.Id, !isFav);
        onFavoriteChanged?.(track.Id, !isFav);
        showToast(!isFav ? '已添加到我喜欢的' : '已取消喜欢');
      } catch {
        showToast('更新喜欢状态失败');
      }
    };

    return (
      <>
        <div className="px-3 py-1.5 text-[11px] font-medium text-[#86868B] dark:text-white/45 truncate border-b border-black/[0.06] dark:border-white/[0.08] mb-1">
          {track.Name}
        </div>
        <MenuItem
          icon={<Play className="w-3.5 h-3.5 fill-current" />}
          label="立即播放"
          onClick={() => {
            setMenu(null);
            if (allTracks && typeof trackIndex === 'number') {
              musicStore.playTracks(allTracks, trackIndex, server);
            } else {
              musicStore.playTracks([track], 0, server);
            }
          }}
        />
        <MenuItem
          icon={<ListPlus className="w-3.5 h-3.5" />}
          label="下一首播放"
          onClick={() => {
            setMenu(null);
            musicStore.insertPlayNext(track, server);
            showToast('已加入下一首播放');
          }}
        />
        <MenuItem
          icon={<Plus className="w-3.5 h-3.5" />}
          label="添加到播放队列"
          onClick={() => {
            setMenu(null);
            musicStore.appendToQueue([track], server);
            showToast('已加入播放队列');
          }}
        />
        <div className="my-1 border-t border-black/[0.06] dark:border-white/[0.08]" />
        <MenuItem
          icon={<Heart className={`w-3.5 h-3.5 ${isFav ? 'fill-current text-rose-500' : ''}`} />}
          label={isFav ? '取消喜欢' : '添加到我喜欢的'}
          onClick={() => void handleToggleFav()}
        />
        {track.AlbumId && (
          <MenuItem
            icon={<Disc3 className="w-3.5 h-3.5" />}
            label="前往所属专辑"
            onClick={() => {
              setMenu(null);
              const auth = useAuthStore.getState();
              if (server.id && auth.currentServerId !== server.id) {
                auth.setCurrentServer(server.id);
                useMediaStore.getState().clearMediaCache();
                clearAllPageCaches();
              }
              navigate(`/music/album/${track.AlbumId}`);
            }}
          />
        )}
        <MenuItem
          icon={<Copy className="w-3.5 h-3.5" />}
          label="复制歌名与歌手"
          onClick={() => copyText(`${track.Name} - ${formatTrackArtists(track)}`, '歌曲信息')}
        />
      </>
    );
  };

  return (
    <>
      {menu && (
        <div
          ref={menuRef}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
          className="fixed z-[80] w-52 rounded-xl bg-white/[0.96] dark:bg-[#1C1C1E]/[0.96] backdrop-blur-2xl border border-black/[0.1] dark:border-white/[0.12] shadow-2xl p-1.5 text-xs text-[#1D1D1F] dark:text-white/90 select-none animate-in fade-in duration-100"
        >
          {menu.target.kind === 'video'
            ? renderVideoMenu(menu.target)
            : renderMusicMenu(menu.target)}
        </div>
      )}

      {toast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[85] px-4 py-2 rounded-full bg-[#1D1D1F] dark:bg-white text-white dark:text-[#1D1D1F] text-xs font-medium shadow-xl pointer-events-none animate-in fade-in slide-in-from-bottom-2">
          {toast}
        </div>
      )}
    </>
  );
};

const MenuItem: React.FC<{
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}> = ({ icon, label, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left hover:bg-black/[0.06] dark:hover:bg-white/[0.1] transition cursor-pointer"
  >
    <span className="shrink-0 opacity-80">{icon}</span>
    <span className="truncate">{label}</span>
  </button>
);

export default MediaContextMenuHost;
