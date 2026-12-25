import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EmbyItem, extractIntroRange, ticksToSeconds } from '../../api/embyClient';
import {
  autoMatchAndFetchDanmu,
  DanmuCommentSourceBreakdown,
  DanmuEpisode,
  fetchCommentsById,
  FormattedDanmakuItem,
  getDanmuBangumiEpisodes,
  normalizeDanmuPlatform,
  normalizeDanmuProviderIds,
  parseDanmuEpisodeInfo,
  probeServerCapabilities,
  RawDanmuComment,
} from '../../api/danmuClient';
import { rankMatchingEpisodes } from '../../api/danmuMatchPolicy';
import {
  DanmakuAlignmentSuggestion,
  DanmakuPeakPhrase,
  suggestDanmakuOffsetAlignment,
} from '../danmakuWorkerCore';
import { runDanmakuTransformAsync } from '../danmakuWorkerClient';
import {
  isRetryableDanmuTransportError,
  recordServerFailure,
} from '../../api/danmuServerHealth';
import { MpvDanmakuBridge } from '../../components/player/MpvDanmakuBridge';
import type { SavedServer } from '../../stores/useAuthStore';
import { DanmuServerEntry, useDanmuStore } from '../../stores/useDanmuStore';
import { resolveSeriesDanmakuBinding, usePlayerStore } from '../../stores/usePlayerStore';
import { getOrFetchSeriesDetailForLedger } from '../../services/watchHistoryRecorder';

function resolveBindingServer(
  binding: { danmuServerId?: string; danmuServerBaseUrl?: string },
  fallback: DanmuServerEntry
): DanmuServerEntry {
  const servers = useDanmuStore.getState().servers;
  if (binding.danmuServerId) {
    const byId = servers.find((s) => s.id === binding.danmuServerId);
    if (byId) return byId;
  }
  if (binding.danmuServerBaseUrl) {
    const normalized = binding.danmuServerBaseUrl.trim().replace(/\/+$/, '').toLowerCase();
    const byUrl = servers.find(
      (s) => s.baseUrl.trim().replace(/\/+$/, '').toLowerCase() === normalized
    );
    if (byUrl) return byUrl;
    return {
      id: binding.danmuServerId || 'bound-node',
      name: '绑定节点',
      baseUrl: binding.danmuServerBaseUrl,
    };
  }
  return fallback;
}

function extractPremiereYear(premiereDate?: string): number | undefined {
  if (!premiereDate) return undefined;
  const match = premiereDate.match(/^(\d{4})/);
  if (!match) return undefined;
  const yr = Number(match[1]);
  return Number.isFinite(yr) && yr > 1800 ? yr : undefined;
}

async function fetchSeriesDetailWithBudget(
  server: SavedServer,
  seriesId: string,
  budgetMs = 1500
): Promise<EmbyItem | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race<EmbyItem | null>([
      getOrFetchSeriesDetailForLedger(server, seriesId),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface UseDanmakuSessionParams {
  item: EmbyItem | null;
  itemId?: string;
  currentServer?: SavedServer | null;
  effectiveDuration: number;
  bridge: MpvDanmakuBridge;
  activeDanmuServer: DanmuServerEntry;
  /** macOS 原生全屏 OSD 浮层激活时暂停主窗口 Worker 格式化，避免双窗口重复解析 */
  pauseTransform?: boolean;
}

/**
 * 管理弹幕加载会话、同剧延续绑定、Protocol v2.1 零搜索连播、并发切集竞态锁、Worker 零闪烁弹幕格式化、多源过滤与高能热词。
 */
export function useDanmakuSession({
  item,
  itemId,
  currentServer,
  effectiveDuration,
  bridge,
  activeDanmuServer,
  pauseTransform = false,
}: UseDanmakuSessionParams) {
  const danmakuSettings = usePlayerStore((s) => s.danmakuSettings);
  const itemOffsets = usePlayerStore((s) => s.itemOffsets);
  const seriesOffsets = usePlayerStore((s) => s.seriesOffsets);
  const danmakuBindings = usePlayerStore((s) => s.danmakuBindings);
  const seriesDanmakuBindings = usePlayerStore((s) => s.seriesDanmakuBindings);

  const [rawComments, setRawComments] = useState<RawDanmuComment[]>([]);
  const [formattedComments, setFormattedComments] = useState<FormattedDanmakuItem[]>([]);
  const [danmakuHeatmap, setDanmakuHeatmap] = useState<number[]>([]);
  const [danmakuPeakPhrases, setDanmakuPeakPhrases] = useState<Array<DanmakuPeakPhrase | null>>(
    []
  );
  const [matchedTitle, setMatchedTitle] = useState<string>('');
  const [sourceDuration, setSourceDuration] = useState<number | undefined>();
  const [danmuSources, setDanmuSources] = useState<DanmuCommentSourceBreakdown[]>([]);
  const [suggestedOffset, setSuggestedOffset] = useState<number | undefined>();
  const [disabledDanmuSources, setDisabledDanmuSources] = useState<string[]>([]);
  const [danmuToast, setDanmuToast] = useState<string | null>(null);
  const [durationAlert, setDurationAlert] = useState<string | null>(null);

  const danmakuReqIdRef = useRef(0);
  const transformReqIdRef = useRef(0);
  const heatmapReqIdRef = useRef(0);
  const isMountedRef = useRef(true);
  const activeItemIdRef = useRef<string | undefined>(item?.Id);
  const currentServerRef = useRef<SavedServer | null | undefined>(currentServer);
  const danmuToastTimerRef = useRef<number | null>(null);
  const loadedKeyRef = useRef<string | null>(null);
  const autoSeriesCacheRef = useRef<
    Record<
      string,
      {
        animeId?: number | string;
        animeTitle: string;
        episodes: DanmuEpisode[];
        preferredPlatform?: string;
        primaryServerKey: string;
        server: DanmuServerEntry;
        reqId: number;
      }
    >
  >({});
  const effectiveDurationRef = useRef(effectiveDuration);
  const showHeatmapRef = useRef(danmakuSettings.showHeatmap);

  activeItemIdRef.current = item?.Id;
  currentServerRef.current = currentServer;
  effectiveDurationRef.current = effectiveDuration;
  showHeatmapRef.current = danmakuSettings.showHeatmap;
  const serverKey = `${activeDanmuServer.id}::${activeDanmuServer.baseUrl}::${activeDanmuServer.preferredPlatform || ''}`;
  const activeServerKeyRef = useRef(serverKey);
  activeServerKeyRef.current = serverKey;

  const showToast = useCallback((msg: string) => {
    setDanmuToast(msg);
    if (danmuToastTimerRef.current) {
      window.clearTimeout(danmuToastTimerRef.current);
    }
    danmuToastTimerRef.current = window.setTimeout(() => {
      setDanmuToast(null);
      danmuToastTimerRef.current = null;
    }, 3500);
  }, []);

  const toggleDanmuSource = useCallback((platform: string) => {
    const norm = normalizeDanmuPlatform(platform);
    if (!norm) return;
    setDisabledDanmuSources((prev) =>
      prev.includes(norm) ? prev.filter((p) => p !== norm) : [...prev, norm]
    );
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      danmakuReqIdRef.current += 1;
      transformReqIdRef.current += 1;
      heatmapReqIdRef.current += 1;
      if (danmuToastTimerRef.current) {
        window.clearTimeout(danmuToastTimerRef.current);
      }
    };
  }, []);

  // 时长偏差提示展示后自动消失（保留手动关闭与切集清空能力）
  useEffect(() => {
    if (!durationAlert) return;
    const timer = window.setTimeout(() => {
      setDurationAlert(null);
    }, 10000);
    return () => window.clearTimeout(timer);
  }, [durationAlert]);

  // 单集偏移优先，否则继承整剧偏移
  const savedOffset =
    (itemId && itemOffsets[itemId] !== undefined
      ? itemOffsets[itemId]
      : item?.SeriesId
      ? seriesOffsets[item.SeriesId]
      : 0) || 0;
  const savedOffsetRef = useRef(savedOffset);
  savedOffsetRef.current = savedOffset;

  // Danmaku bridge offset lifecycle（拆分 offset 赋值与卸载 reset，避免调偏移将倍速重置回 1.0x）
  useEffect(() => {
    bridge.offset = savedOffset;
  }, [bridge, savedOffset]);

  useEffect(() => {
    return () => {
      bridge.reset();
    };
  }, [bridge]);

  // 精确拆分依赖并在 Web Worker 中异步格式化弹幕：严禁依赖 visible/opacity/speed/area/maxLines/bottomMargin/showHeatmap
  const blockedWordsKey = danmakuSettings.blockedWords.join('\u0000');
  const disabledDanmuSourcesKey = disabledDanmuSources.join('\u0000');
  useEffect(() => {
    if (pauseTransform) return;
    if (rawComments.length === 0) {
      transformReqIdRef.current += 1;
      heatmapReqIdRef.current += 1;
      setFormattedComments([]);
      setDanmakuHeatmap([]);
      setDanmakuPeakPhrases([]);
      return;
    }
    const blockedWords = blockedWordsKey ? blockedWordsKey.split('\u0000') : [];
    const disabledSources = disabledDanmuSourcesKey
      ? disabledDanmuSourcesKey.split('\u0000')
      : [];
    const seq = ++transformReqIdRef.current;
    const heatSeq = ++heatmapReqIdRef.current;
    const liveDur = effectiveDurationRef.current;
    const wantHeatmap = showHeatmapRef.current && liveDur > 0;
    void runDanmakuTransformAsync({
      rawComments,
      options: {
        fontSize: danmakuSettings.fontSize,
        fontWeight: danmakuSettings.fontWeight,
        strokeWidth: danmakuSettings.strokeWidth,
        colorMode: danmakuSettings.colorMode,
        blockScroll: danmakuSettings.blockScroll,
        blockTop: danmakuSettings.blockTop,
        blockBottom: danmakuSettings.blockBottom,
        blockColor: danmakuSettings.blockColor,
        blockedWords,
        disabledSources,
        mergeDuplicates: danmakuSettings.mergeDuplicates,
      },
      durationSeconds: liveDur,
      computeHeatmap: wantHeatmap,
    }).then((res) => {
      if (res.superseded) return;
      if (seq === transformReqIdRef.current) {
        setFormattedComments(res.formattedComments);
      }
      if (heatSeq === heatmapReqIdRef.current && wantHeatmap) {
        setDanmakuHeatmap(res.heatmap || []);
        setDanmakuPeakPhrases(res.peakPhrases || []);
      }
    });
  }, [
    pauseTransform,
    rawComments,
    disabledDanmuSourcesKey,
    blockedWordsKey,
    danmakuSettings.fontSize,
    danmakuSettings.fontWeight,
    danmakuSettings.strokeWidth,
    danmakuSettings.colorMode,
    danmakuSettings.blockScroll,
    danmakuSettings.blockTop,
    danmakuSettings.blockBottom,
    danmakuSettings.blockColor,
    danmakuSettings.mergeDuplicates,
  ]);

  // 独立于 formattedComments 的热力图/高能热词异步计算（开关 showHeatmap 或视频时长就绪时绝不触发 Canvas 重建）
  const roundedEffectiveDuration = Math.round(effectiveDuration);
  useEffect(() => {
    if (pauseTransform) return;
    if (!danmakuSettings.showHeatmap || rawComments.length === 0 || roundedEffectiveDuration <= 0) {
      heatmapReqIdRef.current += 1;
      setDanmakuHeatmap([]);
      setDanmakuPeakPhrases([]);
      return;
    }
    const blockedWords = blockedWordsKey ? blockedWordsKey.split('\u0000') : [];
    const disabledSources = disabledDanmuSourcesKey
      ? disabledDanmuSourcesKey.split('\u0000')
      : [];
    const heatSeq = ++heatmapReqIdRef.current;
    void runDanmakuTransformAsync({
      rawComments,
      options: {
        colorMode: danmakuSettings.colorMode,
        blockScroll: danmakuSettings.blockScroll,
        blockTop: danmakuSettings.blockTop,
        blockBottom: danmakuSettings.blockBottom,
        blockColor: danmakuSettings.blockColor,
        blockedWords,
        disabledSources,
      },
      durationSeconds: effectiveDurationRef.current,
      computeHeatmap: true,
      heatmapOnly: true,
    }).then((res) => {
      if (res.superseded || heatSeq !== heatmapReqIdRef.current) return;
      setDanmakuHeatmap(res.heatmap || []);
      setDanmakuPeakPhrases(res.peakPhrases || []);
    });
  }, [
    pauseTransform,
    rawComments,
    roundedEffectiveDuration,
    danmakuSettings.showHeatmap,
    disabledDanmuSourcesKey,
    blockedWordsKey,
    danmakuSettings.colorMode,
    danmakuSettings.blockScroll,
    danmakuSettings.blockTop,
    danmakuSettings.blockBottom,
    danmakuSettings.blockColor,
  ]);

  // 智能时长偏差对齐建议（综合 v2.1 服务端波峰互相关 suggestedOffset、源站时长、影片时长与 Emby 片头章节）
  const alignmentSuggestion = useMemo<DanmakuAlignmentSuggestion | null>(() => {
    const embyDurationSec =
      ticksToSeconds(item?.RunTimeTicks || 0) || effectiveDuration;
    const introRange =
      embyDurationSec > 0 ? extractIntroRange(item?.Chapters, embyDurationSec) : null;
    return suggestDanmakuOffsetAlignment({
      rawComments,
      sourceDuration,
      embyDuration: embyDurationSec > 0 ? embyDurationSec : undefined,
      introStartSec: introRange?.start ?? null,
      serverSuggestedOffset: suggestedOffset,
    });
  }, [
    rawComments,
    sourceDuration,
    suggestedOffset,
    item?.RunTimeTicks,
    item?.Chapters,
    effectiveDuration,
  ]);

  // 切换条目时立即清空上一条目的弹幕、来源状态与偏差提示，防止旧集弹幕短暂残留或错位
  useEffect(() => {
    danmakuReqIdRef.current += 1;
    transformReqIdRef.current += 1;
    heatmapReqIdRef.current += 1;
    loadedKeyRef.current = null;
    setRawComments([]);
    setFormattedComments([]);
    setDanmakuHeatmap([]);
    setDanmakuPeakPhrases([]);
    setMatchedTitle('');
    setSourceDuration(undefined);
    setDanmuSources([]);
    setSuggestedOffset(undefined);
    setDisabledDanmuSources([]);
    setDurationAlert(null);
  }, [item?.Id]);

  const triggerDanmakuLoad = useCallback(
    async (forceAuto = false) => {
      if (!item) return;
      if (!forceAuto && !danmakuSettings.visible) return;

      const loadKey = `${item.Id}::${serverKey}`;
      loadedKeyRef.current = loadKey;

      const reqId = ++danmakuReqIdRef.current;
      const targetItemId = item.Id;
      const isStale = () =>
        reqId !== danmakuReqIdRef.current || activeItemIdRef.current !== targetItemId;

      const embyDurationSec =
        ticksToSeconds(item.RunTimeTicks || 0) || effectiveDurationRef.current;
      const targetDuration = embyDurationSec > 0 ? embyDurationSec : undefined;
      const seriesCacheKey = item.SeriesId
        ? `${item.SeriesId}::S${item.ParentIndexNumber ?? 1}`
        : undefined;

      const applyAlignmentAlert = (dur?: number, serverOffset?: number) => {
        const currentSavedOffset = savedOffsetRef.current;
        if (
          typeof serverOffset === 'number' &&
          Number.isFinite(serverOffset) &&
          Math.abs(serverOffset) >= 2 &&
          Math.abs(serverOffset) <= 180
        ) {
          const recommendedOffset = Math.round(serverOffset * 2) / 2;
          if (Math.abs(recommendedOffset - currentSavedOffset) <= 1.5) {
            setDurationAlert(null);
            return;
          }
          const sign = recommendedOffset > 0 ? '+' : '';
          setDurationAlert(`检测到弹幕波峰偏移 ${sign}${recommendedOffset} 秒，可一键校准`);
          return;
        }
        if (dur && embyDurationSec > 0) {
          const rawDiff = dur - embyDurationSec;
          const diff = Math.round(Math.abs(rawDiff));
          if (diff > 15) {
            const recommendedOffset = Math.round(rawDiff * 2) / 2;
            if (Math.abs(recommendedOffset - currentSavedOffset) <= 1.5) {
              setDurationAlert(null);
              return;
            }
            setDurationAlert(`弹幕与视频时长相差 ${diff} 秒，可在弹幕「校准」中一键对齐`);
            return;
          }
        }
        setDurationAlert(null);
      };

      const applyLoadedMetadata = (
        sources?: DanmuCommentSourceBreakdown[],
        serverOffset?: number
      ) => {
        setDanmuSources(Array.isArray(sources) ? sources : []);
        setSuggestedOffset(
          typeof serverOffset === 'number' && Number.isFinite(serverOffset) && serverOffset !== 0
            ? serverOffset
            : undefined
        );
        setDisabledDanmuSources([]);
      };

      const currentBinding = itemId && !forceAuto ? danmakuBindings[itemId] : undefined;
      if (currentBinding) {
        setMatchedTitle(`《${currentBinding.animeTitle}》${currentBinding.episodeTitle}`);
        setSourceDuration(currentBinding.sourceDuration);
        const boundServer = resolveBindingServer(currentBinding, activeDanmuServer);
        try {
          const caps = await probeServerCapabilities(boundServer);
          if (isStale()) return;
          const res = await fetchCommentsById(boundServer, currentBinding.episodeId, {
            targetDuration,
            capabilities: caps,
          });
          if (isStale()) return;
          setRawComments(res.comments || []);
          if (res.videoDuration) setSourceDuration(res.videoDuration);
          applyLoadedMetadata(res.sources, res.suggestedOffset);
          applyAlignmentAlert(res.videoDuration || currentBinding.sourceDuration, res.suggestedOffset);
          return;
        } catch (err: any) {
          if (isStale()) return;
          if (isRetryableDanmuTransportError(err)) {
            recordServerFailure(boundServer.baseUrl, err?.message || 'Fetch bound comments failed');
          }
          console.warn('加载绑定弹幕失败，尝试同剧/自动匹配', err);
        }
      }

      // 优先检查同剧集（按季隔离）番剧绑定延续（无需每集手动重复搜番）
      const seriesBinding = !forceAuto
        ? resolveSeriesDanmakuBinding(
            seriesDanmakuBindings,
            item.SeriesId,
            item.ParentIndexNumber
          )?.binding
        : undefined;
      if (seriesBinding && seriesBinding.episodes?.length > 0 && item.IndexNumber !== undefined) {
        const boundSeriesServer = resolveBindingServer(seriesBinding, activeDanmuServer);
        const matchedEp = rankMatchingEpisodes(seriesBinding.episodes, parseDanmuEpisodeInfo, {
          episodeNumber: item.IndexNumber,
          preferredPlatform: boundSeriesServer.preferredPlatform,
          itemFileName: item.Name,
          videoDurationSec: targetDuration,
          allowSpecial: item.ParentIndexNumber === 0,
          limit: 1,
        })[0];

        if (matchedEp) {
          try {
            const caps = await probeServerCapabilities(boundSeriesServer);
            if (isStale()) return;
            const res = await fetchCommentsById(boundSeriesServer, matchedEp.episodeId, {
              targetDuration,
              capabilities: caps,
            });
            if (isStale()) return;
            setMatchedTitle(`《${seriesBinding.animeTitle}》${matchedEp.episodeTitle}`);
            setSourceDuration(res.videoDuration);
            setRawComments(res.comments || []);
            applyLoadedMetadata(res.sources, res.suggestedOffset);
            applyAlignmentAlert(res.videoDuration, res.suggestedOffset);
            return;
          } catch (err: any) {
            if (isStale()) return;
            if (isRetryableDanmuTransportError(err)) {
              recordServerFailure(
                boundSeriesServer.baseUrl,
                err?.message || 'Fetch series comments failed'
              );
            }
            console.warn('同剧延续弹幕失败，回退自动匹配', err);
          }
        }
      }

      // 会话内按 (SeriesId, Season) 缓存同剧分集表实现零搜索连播
      const cachedSeries =
        !forceAuto && seriesCacheKey ? autoSeriesCacheRef.current[seriesCacheKey] : undefined;
      if (
        cachedSeries &&
        cachedSeries.primaryServerKey === serverKey &&
        cachedSeries.episodes.length > 0 &&
        item.IndexNumber !== undefined
      ) {
        const matchedEp = rankMatchingEpisodes(cachedSeries.episodes, parseDanmuEpisodeInfo, {
          episodeNumber: item.IndexNumber,
          preferredPlatform:
            cachedSeries.preferredPlatform || cachedSeries.server.preferredPlatform,
          itemFileName: item.Name,
          videoDurationSec: targetDuration,
          allowSpecial: item.ParentIndexNumber === 0,
          limit: 1,
        })[0];

        if (matchedEp) {
          try {
            const caps = await probeServerCapabilities(cachedSeries.server);
            if (isStale()) return;
            const res = await fetchCommentsById(cachedSeries.server, matchedEp.episodeId, {
              targetDuration,
              capabilities: caps,
            });
            if (isStale()) return;
            setMatchedTitle(`《${cachedSeries.animeTitle}》${matchedEp.episodeTitle}`);
            setSourceDuration(res.videoDuration);
            setRawComments(res.comments || []);
            applyLoadedMetadata(res.sources, res.suggestedOffset);
            applyAlignmentAlert(res.videoDuration, res.suggestedOffset);
            return;
          } catch (err: any) {
            if (isStale()) return;
            if (isRetryableDanmuTransportError(err)) {
              recordServerFailure(
                cachedSeries.server.baseUrl,
                err?.message || 'Fetch cached series comments failed'
              );
            }
            console.warn('会话内自动延续弹幕失败，回退两阶段多节点自动匹配', err);
          }
        }
      }

      // 为剧集单集补齐父级 Series 的外部 ID (TMDB/IMDb/TVDB/Douban/Bangumi) 与原名（30 分钟内存缓存，最多等待 1.5s）
      // 注意：Emby Episode 自身的 ProviderIds / OriginalTitle 为单集级而非剧集级，严禁混入剧集级匹配参数
      const isEpisode = item.Type === 'Episode';
      let parentSeries: EmbyItem | null = null;
      const activeEmbyServer = currentServerRef.current;
      if (isEpisode && item.SeriesId && activeEmbyServer) {
        parentSeries = await fetchSeriesDetailWithBudget(activeEmbyServer, item.SeriesId, 1500);
        if (isStale()) return;
      }

      const resolvedProviderIds = isEpisode
        ? normalizeDanmuProviderIds(parentSeries?.ProviderIds)
        : normalizeDanmuProviderIds(item.ProviderIds);
      const resolvedOriginalTitle = isEpisode
        ? parentSeries?.OriginalTitle
        : item.OriginalTitle;
      const resolvedProductionYear = isEpisode
        ? parentSeries?.ProductionYear
        : item.ProductionYear;
      const episodeYear =
        extractPremiereYear(item.PremiereDate) ||
        (item.ProductionYear && item.ProductionYear !== parentSeries?.ProductionYear
          ? item.ProductionYear
          : undefined);
      const resolvedSeasonYear =
        item.ParentIndexNumber && item.ParentIndexNumber > 1 ? episodeYear : undefined;

      // 两阶段结构化时长感知自动匹配 + 多弹幕服务器故障转移
      try {
        const allServers = useDanmuStore.getState().servers;
        const result = await autoMatchAndFetchDanmu(
          allServers,
          activeDanmuServer,
          {
            seriesName: item.SeriesName,
            originalTitle: resolvedOriginalTitle,
            seasonNumber: item.ParentIndexNumber,
            seasonYear: resolvedSeasonYear,
            seasonName: item.SeasonName,
            episodeNumber: item.IndexNumber,
            episodeEnd: item.IndexNumberEnd,
            fileName: item.Name,
            itemType: item.Type,
            productionYear: resolvedProductionYear,
            videoDurationSec: targetDuration,
            providerIds: resolvedProviderIds,
          },
          { isCancelled: isStale }
        );
        if (isStale()) return;

        if (!result) {
          setMatchedTitle('');
          setRawComments([]);
          applyLoadedMetadata([], undefined);
          return;
        }

        const {
          match,
          comments,
          videoDuration: sDur,
          suggestedOffset: srvOffset,
          sources,
          server: winningServer,
        } = result;

        if (seriesCacheKey) {
          if (match.episodes?.length) {
            autoSeriesCacheRef.current[seriesCacheKey] = {
              animeId: match.animeId,
              animeTitle: match.animeTitle || item.SeriesName || '',
              episodes: match.episodes,
              preferredPlatform: match.platform,
              primaryServerKey: serverKey,
              server: winningServer,
              reqId,
            };
          } else if (match.animeId !== undefined && match.animeId !== null) {
            // Stage 1 命中携带 animeId：后台异步缓存该剧分集表，实现同一季下一集零搜索连播
            const capturedKey = seriesCacheKey;
            const capturedAnimeId = match.animeId;
            const capturedTitle = match.animeTitle || item.SeriesName || '';
            const capturedPlatform = match.platform;
            const capturedServerKey = serverKey;
            const capturedReqId = reqId;
            void getDanmuBangumiEpisodes(winningServer, capturedAnimeId)
              .then((bangumiRes) => {
                if (!isMountedRef.current) return;
                if (activeServerKeyRef.current !== capturedServerKey) return;
                const existing = autoSeriesCacheRef.current[capturedKey];
                if (existing && existing.reqId > capturedReqId) return;
                const eps = bangumiRes?.bangumi?.episodes;
                if (eps && eps.length > 0) {
                  autoSeriesCacheRef.current[capturedKey] = {
                    animeId: capturedAnimeId,
                    animeTitle: bangumiRes.bangumi.animeTitle || capturedTitle,
                    episodes: eps,
                    preferredPlatform: capturedPlatform,
                    primaryServerKey: capturedServerKey,
                    server: winningServer,
                    reqId: capturedReqId,
                  };
                }
              })
              .catch(() => {
                // 后台预缓存失败不影响当前播放
              });
          }
        }

        const titleText =
          match.animeTitle && match.episodeTitle
            ? `《${match.animeTitle}》${match.episodeTitle}`
            : `${match.animeTitle || ''} ${match.episodeTitle || ''}`.trim() ||
              `ID: ${match.episodeId}`;
        setMatchedTitle(titleText);
        setRawComments(comments);
        setSourceDuration(sDur);
        applyLoadedMetadata(sources, srvOffset);
        applyAlignmentAlert(sDur, srvOffset);
      } catch (err) {
        if (!isStale()) {
          loadedKeyRef.current = null;
          console.warn('弹幕自动匹配失败', err);
        }
      }
    },
    [
      item?.Id,
      item?.SeriesId,
      item?.SeriesName,
      item?.OriginalTitle,
      item?.ParentIndexNumber,
      item?.SeasonName,
      item?.IndexNumber,
      item?.IndexNumberEnd,
      item?.Name,
      item?.Type,
      item?.ProductionYear,
      item?.PremiereDate,
      item?.RunTimeTicks,
      item?.ProviderIds,
      itemId,
      danmakuSettings.visible,
      danmakuBindings,
      seriesDanmakuBindings,
      activeDanmuServer,
      serverKey,
    ]
  );

  useEffect(() => {
    if (!item || !danmakuSettings.visible) return;
    const loadKey = `${item.Id}::${serverKey}`;
    if (loadedKeyRef.current === loadKey) return;
    triggerDanmakuLoad(false);
  }, [
    item?.Id,
    danmakuSettings.visible,
    activeDanmuServer.id,
    activeDanmuServer.baseUrl,
    serverKey,
    triggerDanmakuLoad,
  ]);

  const handleCommentsLoaded = useCallback(
    (
      newComments: RawDanmuComment[],
      sDur?: number,
      meta?: {
        animeTitle: string;
        episodeTitle: string;
        episodeId: number | string;
        sources?: DanmuCommentSourceBreakdown[];
        suggestedOffset?: number;
      }
    ) => {
      // 使之前仍在飞行中的自动匹配请求失效，避免覆盖手动选择的弹幕源
      danmakuReqIdRef.current += 1;
      loadedKeyRef.current = item ? `${item.Id}::${serverKey}` : null;
      setRawComments(newComments);
      if (sDur) setSourceDuration(sDur);
      setDanmuSources(Array.isArray(meta?.sources) ? meta.sources : []);
      setSuggestedOffset(
        typeof meta?.suggestedOffset === 'number' &&
          Number.isFinite(meta.suggestedOffset) &&
          meta.suggestedOffset !== 0
          ? meta.suggestedOffset
          : undefined
      );
      setDisabledDanmuSources([]);
      if (meta) {
        setMatchedTitle(`《${meta.animeTitle}》${meta.episodeTitle}`);
        showToast(
          `已加载弹幕：《${meta.animeTitle}》${meta.episodeTitle}（${newComments.length} 条）`
        );
      }
      const embyDurationSec =
        ticksToSeconds(item?.RunTimeTicks || 0) || effectiveDurationRef.current;
      const currentSavedOffset = savedOffsetRef.current;
      if (
        typeof meta?.suggestedOffset === 'number' &&
        Number.isFinite(meta.suggestedOffset) &&
        Math.abs(meta.suggestedOffset) >= 2 &&
        Math.abs(meta.suggestedOffset) <= 180
      ) {
        const recommendedOffset = Math.round(meta.suggestedOffset * 2) / 2;
        if (Math.abs(recommendedOffset - currentSavedOffset) <= 1.5) {
          setDurationAlert(null);
        } else {
          const sign = recommendedOffset > 0 ? '+' : '';
          setDurationAlert(
            `检测到弹幕波峰偏移 ${sign}${recommendedOffset} 秒，可一键校准`
          );
        }
      } else if (sDur && embyDurationSec > 0) {
        const rawDiff = sDur - embyDurationSec;
        const diff = Math.round(Math.abs(rawDiff));
        if (diff > 15) {
          const recommendedOffset = Math.round(rawDiff * 2) / 2;
          if (Math.abs(recommendedOffset - currentSavedOffset) <= 1.5) {
            setDurationAlert(null);
          } else {
            setDurationAlert(`弹幕与视频时长相差 ${diff} 秒，可在弹幕「校准」中一键对齐`);
          }
        } else {
          setDurationAlert(null);
        }
      } else {
        setDurationAlert(null);
      }
    },
    [item?.Id, item?.RunTimeTicks, serverKey, showToast]
  );

  return {
    danmakuSettings,
    rawComments,
    matchedTitle,
    sourceDuration,
    danmuSources,
    suggestedOffset,
    disabledDanmuSources,
    toggleDanmuSource,
    danmuToast,
    durationAlert,
    setDurationAlert,
    savedOffset,
    formattedComments,
    danmakuHeatmap,
    danmakuPeakPhrases,
    alignmentSuggestion,
    triggerDanmakuLoad,
    handleCommentsLoaded,
  };
}
