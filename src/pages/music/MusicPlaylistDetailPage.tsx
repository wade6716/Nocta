import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Play, Shuffle } from 'lucide-react';
import { EmbyItem } from '../../api/embyClient';
import {
  formatMusicDuration,
  getMusicItemDetail,
  getPlaylistTracks,
  getTrackDurationSeconds,
  resolveMusicCoverUrl,
} from '../../api/embyMusicClient';
import { useAuthStore } from '../../stores/useAuthStore';
import { MusicServerContext, useMusicPlayerStore } from '../../stores/useMusicPlayerStore';
import { MusicTrackTable } from '../../components/music/MusicTrackTable';
import { MusicCoverImage } from '../../components/music/MusicCoverImage';
import {
  MusicDetailSkeleton,
  MusicTrackTableSkeleton,
} from '../../components/common/Skeletons';
import { buildServerScopedKey, musicDetailCache } from '../../services/pageCache';

export const MusicPlaylistDetailPage: React.FC = () => {
  const { playlistId } = useParams<{ playlistId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const currentServer = useAuthStore((s) => s.getCurrentServer());
  const playTracks = useMusicPlayerStore((s) => s.playTracks);

  const routePreview = (location.state as { previewItem?: EmbyItem } | null)?.previewItem ?? null;
  const cacheKey =
    currentServer?.id && playlistId
      ? buildServerScopedKey(currentServer.id, 'playlist', playlistId)
      : null;
  const initialCache = cacheKey ? musicDetailCache.get(cacheKey)?.data : null;
  const initialPreview =
    initialCache?.detail || (routePreview?.Id === playlistId ? routePreview : null);

  const [playlist, setPlaylist] = useState<EmbyItem | null>(initialPreview);
  const [tracks, setTracks] = useState<EmbyItem[]>(() => initialCache?.tracks ?? []);
  const [loading, setLoading] = useState(!initialPreview);
  const [tracksLoading, setTracksLoading] = useState(!initialCache?.tracks);
  const reqIdRef = useRef(0);

  const serverCtx: MusicServerContext | null = useMemo(() => {
    if (!currentServer) return null;
    return {
      id: currentServer.id,
      name: currentServer.name,
      url: currentServer.url,
      userId: currentServer.userId,
      accessToken: currentServer.accessToken,
    };
  }, [currentServer]);

  useEffect(() => {
    if (!currentServer || !playlistId) {
      navigate('/music');
      return;
    }
    const reqId = ++reqIdRef.current;
    const isStale = () => reqId !== reqIdRef.current;
    const key = buildServerScopedKey(currentServer.id, 'playlist', playlistId);
    const cached = musicDetailCache.get(key)?.data;
    const preview =
      cached?.detail || (routePreview?.Id === playlistId ? routePreview : null);

    setPlaylist(preview);
    setTracks(cached?.tracks ?? []);
    setLoading(!preview);
    setTracksLoading(!cached?.tracks);

    let nextDetail: EmbyItem | undefined = cached?.detail;
    let nextTracks: EmbyItem[] | undefined = cached?.tracks;
    const flush = () => {
      if (!isStale() && nextDetail) {
        musicDetailCache.set(key, { detail: nextDetail, tracks: nextTracks });
      }
    };

    getMusicItemDetail(currentServer.url, currentServer.userId, playlistId, currentServer.accessToken)
      .then((detail) => {
        if (isStale()) return;
        nextDetail = detail;
        setPlaylist(detail);
        setLoading(false);
        flush();
      })
      .catch((err) => {
        console.error(err);
        if (!isStale()) setLoading(false);
      });

    getPlaylistTracks(currentServer.url, currentServer.userId, playlistId, currentServer.accessToken)
      .then((list) => {
        if (isStale()) return;
        nextTracks = list;
        setTracks(list);
        flush();
      })
      .catch(console.error)
      .finally(() => {
        if (!isStale()) setTracksLoading(false);
      });

    return () => {
      reqIdRef.current += 1;
    };
  }, [playlistId, currentServer?.id, navigate]);

  const totalSec = useMemo(
    () => tracks.reduce((sum, t) => sum + getTrackDurationSeconds(t), 0),
    [tracks]
  );

  if (loading || !playlist || !serverCtx) {
    return <MusicDetailSkeleton variant="playlist" onBack={() => navigate(-1)} />;
  }

  const coverUrl = resolveMusicCoverUrl(currentServer!.url, playlist, {
    maxWidth: 600,
    quality: 90,
  });
  const ambientCoverUrl = resolveMusicCoverUrl(currentServer!.url, playlist, {
    maxWidth: 160,
    quality: 50,
  });

  return (
    <div className="w-full pb-20 px-8 pt-6 relative min-h-full overflow-hidden">
      {ambientCoverUrl && (
        <div
          aria-hidden="true"
          className="absolute inset-x-0 top-0 h-80 overflow-hidden pointer-events-none"
          style={{
            maskImage: 'linear-gradient(to bottom, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0) 100%)',
            WebkitMaskImage: 'linear-gradient(to bottom, rgba(0,0,0,0.95) 0%, rgba(0,0,0,0) 100%)',
          }}
        >
          <MusicCoverImage
            src={ambientCoverUrl}
            alt=""
            decorative
            className="w-full h-full object-cover opacity-20 dark:opacity-25 blur-3xl scale-110"
          />
        </div>
      )}

      <div className="relative z-10 max-w-6xl mx-auto space-y-8">
        <button
          onClick={() => navigate(-1)}
          className="p-2.5 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-slate-200 inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer transition"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>返回</span>
        </button>

        <div className="flex flex-col md:flex-row items-start md:items-end gap-8">
          <div className="w-52 h-52 rounded-3xl overflow-hidden bg-[#141828] border border-white/[0.14] shadow-2xl flex-shrink-0">
            <MusicCoverImage
              src={coverUrl}
              alt={playlist.Name}
              fallbackIcon="playlist"
              iconClassName="w-16 h-16"
            />
          </div>

          <div className="flex-1 min-w-0 space-y-3">
            <span className="inline-block text-[11px] font-mono uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-purple-500/20 border border-purple-400/30 text-purple-300">
              歌单
            </span>
            <h1 className="text-3xl sm:text-4xl font-extrabold text-white">{playlist.Name}</h1>
            <div className="text-sm text-slate-400">
              {tracks.length} 首歌曲
              {totalSec > 0 ? ` · ${formatMusicDuration(totalSec)}` : ''}
            </div>
            {playlist.Overview && (
              <p className="text-xs text-slate-300 leading-relaxed max-w-2xl line-clamp-3">
                {playlist.Overview}
              </p>
            )}
            <div className="pt-2 flex flex-wrap items-center gap-3">
              <button
                onClick={() => tracks.length > 0 && playTracks(tracks, 0, serverCtx)}
                disabled={tracks.length === 0}
                className="px-6 py-2.5 rounded-full bg-gradient-to-r from-purple-500 to-sky-500 hover:from-purple-400 hover:to-sky-400 text-white text-xs font-bold shadow-lg shadow-purple-500/25 inline-flex items-center gap-2 cursor-pointer transition disabled:opacity-50"
              >
                <Play className="w-4 h-4 fill-current" />
                <span>播放全部</span>
              </button>
              <button
                onClick={() => {
                  if (tracks.length === 0) return;
                  const shuffled = [...tracks].sort(() => Math.random() - 0.5);
                  playTracks(shuffled, 0, serverCtx);
                }}
                disabled={tracks.length === 0}
                className="px-5 py-2.5 rounded-full bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.1] text-slate-100 text-xs font-medium inline-flex items-center gap-2 cursor-pointer transition"
              >
                <Shuffle className="w-4 h-4 text-purple-300" />
                <span>随机播放</span>
              </button>
            </div>
          </div>
        </div>

        {tracksLoading && tracks.length === 0 ? (
          <MusicTrackTableSkeleton rows={8} />
        ) : (
          <MusicTrackTable tracks={tracks} server={serverCtx} showCover showAlbumColumn />
        )}
      </div>
    </div>
  );
};

export default MusicPlaylistDetailPage;
