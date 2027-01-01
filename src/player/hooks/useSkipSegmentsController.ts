import { MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EmbyChapter, EmbyItem, extractIntroRange, ticksToSeconds } from '../../api/embyClient';
import { formatTime } from '../../components/player/PlayerOsd';
import { MiniHudState } from '../../components/player/MiniActionHud';
import type { SavedServer } from '../../stores/useAuthStore';
import { getSkipKey, usePlayerStore } from '../../stores/usePlayerStore';
import { usePlaybackTimeStore } from '../../stores/usePlaybackTimeStore';
import { extractCanonicalProviderIds } from '../../services/watchHistoryLedger';
import {
  getCachedSeriesDetailForLedger,
  getOrFetchSeriesDetailForLedger,
} from '../../services/watchHistoryRecorder';
import {
  buildSkipCanonicalKey,
  computeOutroSegmentPatch,
  getNormalizedSkipSeriesName,
  getSkipSeriesProviderIds,
  getSkipSeriesYear,
  isSkipSeriesLikeItem,
  OUTRO_AUTO_COUNTDOWN_MS,
  resolveEffectiveOutroStart,
  resolveOutroTriggerSpec,
  resolveSkipSeasonNumber,
  resolveSkipSegmentsForItem,
  type SkipSeriesMetadataContext,
} from '../skipSegmentsUtils';
import { IPlayerEngine } from '../types';

export const OUTRO_TOAST_MS = OUTRO_AUTO_COUNTDOWN_MS;

function extractChapterCreditsStart(
  chapters?: EmbyChapter[],
  totalDuration?: number
): number | undefined {
  if (!chapters || chapters.length === 0) return undefined;
  const creditsChapter = chapters.find(
    (c) => typeof c.MarkerType === 'string' && c.MarkerType.toLowerCase() === 'creditsstart'
  );
  if (!creditsChapter) return undefined;
  const startSec = ticksToSeconds(creditsChapter.StartPositionTicks || 0);
  if (!Number.isFinite(startSec) || startSec < 5) return undefined;
  if (totalDuration && totalDuration > 0 && startSec >= totalDuration - 2) return undefined;
  return startSec;
}

export interface OutroToastState {
  deadline: number;
  totalMs: number;
  triggerAtSec: number;
  action: 'ask' | 'auto';
}

interface UseSkipSegmentsControllerParams {
  currentServer?: SavedServer | null;
  item: EmbyItem | null;
  itemId?: string;
  initialTime: number;
  effectiveDuration: number;
  chapters: EmbyChapter[];
  isLoadingVideo: boolean;
  hasFirstFrame?: boolean;
  videoError: string | null;
  initialTimeRef: MutableRefObject<number>;
  lastValidTimeRef: MutableRefObject<number>;
  preserveInitialTimeOnceRef?: MutableRefObject<boolean>;
  skipInitialIntroOnceRef?: MutableRefObject<boolean>;
  userSeekedItemIdRef?: MutableRefObject<string | null>;
  engineRef: MutableRefObject<IPlayerEngine | null>;
  onSeek: (targetSeconds: number) => void;
  onSeekDelta: (delta: number) => void;
  onPlayNextEpisode?: () => boolean;
  showMiniHud: (payload: Omit<MiniHudState, 'id'>, durationMs?: number) => void;
}

/**
 * 统一管理片头自动跳过、Emby 章节片头识别、手动片头/片尾标记、片尾倒计时轻提示。
 */
export function useSkipSegmentsController({
  currentServer,
  item,
  itemId,
  initialTime,
  effectiveDuration,
  chapters,
  isLoadingVideo,
  hasFirstFrame = false,
  videoError,
  initialTimeRef,
  lastValidTimeRef,
  preserveInitialTimeOnceRef,
  skipInitialIntroOnceRef,
  userSeekedItemIdRef,
  engineRef,
  onSeek,
  onSeekDelta,
  onPlayNextEpisode,
  showMiniHud,
}: UseSkipSegmentsControllerParams) {
  const skipSegments = usePlayerStore((s) => s.skipSegments);
  const skipSettings = usePlayerStore((s) => s.skipSettings);
  const skipIntroSeconds = usePlayerStore((s) => s.playerPreferences.skipIntroSeconds);
  const setSkipSegment = usePlayerStore((s) => s.setSkipSegment);
  const clearSkipSegment = usePlayerStore((s) => s.clearSkipSegment);

  const [skipNotice, setSkipNotice] = useState<string | null>(null);
  const [outroToast, setOutroToast] = useState<OutroToastState | null>(null);
  const [outroRemainingMs, setOutroRemainingMs] = useState(OUTRO_TOAST_MS);

  const outroToastRef = useRef<OutroToastState | null>(null);
  const outroDismissedRef = useRef(false);
  const outroToastShownRef = useRef(false);
  const initialSkipNoticeKeyRef = useRef('');
  const didSkipIntroForItemIdRef = useRef<string | null>(null);
  const playFromStartItemIdRef = useRef<string | null>(null);
  const itemSessionOpenedAtRef = useRef<number>(Date.now());
  const skipNoticeTimerRef = useRef<number | null>(null);
  const skipOutroRef = useRef<() => void>(() => {});

  const [fetchedParentSeries, setFetchedParentSeries] = useState<EmbyItem | null>(null);

  useEffect(() => {
    if (!currentServer || !item || item.Type !== 'Episode' || !item.SeriesId) {
      setFetchedParentSeries(null);
      return;
    }
    const cached = getCachedSeriesDetailForLedger(currentServer, item.SeriesId);
    if (cached) {
      setFetchedParentSeries(cached);
      return;
    }
    let cancelled = false;
    void getOrFetchSeriesDetailForLedger(currentServer, item.SeriesId).then((res) => {
      if (!cancelled && res) {
        setFetchedParentSeries(res);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [currentServer, item?.Id, item?.Type, item?.SeriesId]);

  const seriesContext = useMemo<SkipSeriesMetadataContext | undefined>(() => {
    const parent =
      item?.Type === 'Episode' && item.SeriesId
        ? fetchedParentSeries?.Id === String(item.SeriesId)
          ? fetchedParentSeries
          : currentServer
          ? getCachedSeriesDetailForLedger(currentServer, item.SeriesId)
          : null
        : item?.Type === 'Series'
        ? item
        : null;
    if (!parent) return undefined;
    const seriesProviderIds = extractCanonicalProviderIds(parent.ProviderIds);
    const seriesYear = getSkipSeriesYear(parent);
    if (Object.keys(seriesProviderIds).length === 0 && seriesYear === undefined) {
      return undefined;
    }
    return {
      ...(Object.keys(seriesProviderIds).length > 0 ? { seriesProviderIds } : {}),
      ...(seriesYear !== undefined ? { seriesYear } : {}),
    };
  }, [currentServer, item, fetchedParentSeries]);

  const onSeekRef = useRef(onSeek);
  const onSeekDeltaRef = useRef(onSeekDelta);
  const onPlayNextEpisodeRef = useRef(onPlayNextEpisode);
  const showMiniHudRef = useRef(showMiniHud);
  const effectiveDurationRef = useRef(effectiveDuration);
  const chaptersRef = useRef(chapters);
  const seriesContextRef = useRef<SkipSeriesMetadataContext | undefined>(seriesContext);

  onSeekRef.current = onSeek;
  onSeekDeltaRef.current = onSeekDelta;
  onPlayNextEpisodeRef.current = onPlayNextEpisode;
  showMiniHudRef.current = showMiniHud;
  effectiveDurationRef.current = effectiveDuration;
  chaptersRef.current = chapters;
  seriesContextRef.current = seriesContext;

  const skipKey = item ? getSkipKey(item) : '';
  const skipMatch = useMemo(
    () => resolveSkipSegmentsForItem(skipSegments, item, seriesContext),
    [item, skipSegments, seriesContext]
  );
  const rawSkipSegments = skipMatch?.segments;

  const isSeries = isSkipSeriesLikeItem(item);
  const effectiveTotalDuration =
    effectiveDuration || (item ? ticksToSeconds(item.RunTimeTicks || 0) : 0);
  const resolvedOutroStart =
    resolveEffectiveOutroStart(rawSkipSegments, effectiveTotalDuration, isSeries) ??
    extractChapterCreditsStart(chapters, effectiveTotalDuration);
  const currentSkipSegments = useMemo(() => {
    if (!rawSkipSegments) return undefined;
    if (resolvedOutroStart !== undefined && resolvedOutroStart !== rawSkipSegments.outroStart) {
      return { ...rawSkipSegments, outroStart: resolvedOutroStart };
    }
    return rawSkipSegments;
  }, [rawSkipSegments, resolvedOutroStart]);

  const showSkipNotice = useCallback((message: string) => {
    setSkipNotice(message);
    if (skipNoticeTimerRef.current) {
      window.clearTimeout(skipNoticeTimerRef.current);
    }
    skipNoticeTimerRef.current = window.setTimeout(() => {
      setSkipNotice(null);
      skipNoticeTimerRef.current = null;
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (skipNoticeTimerRef.current) {
        window.clearTimeout(skipNoticeTimerRef.current);
      }
    };
  }, []);

  const resetOutroForNewStream = useCallback(() => {
    outroDismissedRef.current = false;
    outroToastShownRef.current = false;
    outroToastRef.current = null;
    setOutroToast(null);
    setOutroRemainingMs(OUTRO_TOAST_MS);
  }, []);

  const clearOutroOnEnded = useCallback(() => {
    outroToastRef.current = null;
    setOutroToast(null);
    setOutroRemainingMs(0);
  }, []);

  const resolveInitialPlaybackTime = useCallback((rawTime: number) => {
    const state = usePlayerStore.getState();
    const currentItem = state.item;
    if (!currentItem || !state.skipSettings.skipIntroEnabled) {
      return { seconds: rawTime, skipped: false };
    }

    const segments = resolveSkipSegmentsForItem(
      state.skipSegments,
      currentItem,
      seriesContextRef.current
    )?.segments;
    const runtime = ticksToSeconds(currentItem.RunTimeTicks || 0);
    const manualIntroEnd = segments?.introEnd;
    const itemChapters =
      currentItem.Chapters && currentItem.Chapters.length > 0
        ? currentItem.Chapters
        : chaptersRef.current;
    const chapterIntro = extractIntroRange(itemChapters, runtime);
    const chapterIntroEnd =
      chapterIntro && chapterIntro.start <= 5 ? chapterIntro.end : undefined;
    const introEnd =
      manualIntroEnd !== undefined && manualIntroEnd > 1
        ? manualIntroEnd
        : chapterIntroEnd !== undefined && chapterIntroEnd > 1
        ? chapterIntroEnd
        : undefined;

    if (
      introEnd === undefined ||
      introEnd <= 1 ||
      (runtime > 0 && introEnd >= runtime - 5) ||
      rawTime >= introEnd - 1
    ) {
      return { seconds: rawTime, skipped: false };
    }

    return { seconds: introEnd, skipped: true };
  }, []);

  // 切换影片/剧集时重置片尾会话级状态（若为同集兄弟条目切换清晰度 preserveInitialTimeOnceRef，则保留已跳过标记防误跳）
  useEffect(() => {
    outroDismissedRef.current = false;
    outroToastShownRef.current = false;
    initialSkipNoticeKeyRef.current = '';
    didSkipIntroForItemIdRef.current =
      preserveInitialTimeOnceRef?.current && item?.Id ? item.Id : null;
    playFromStartItemIdRef.current =
      skipInitialIntroOnceRef?.current && item?.Id ? item.Id : null;
    if (userSeekedItemIdRef) {
      userSeekedItemIdRef.current = null;
    }
    itemSessionOpenedAtRef.current = Date.now();
    outroToastRef.current = null;
    setOutroToast(null);
    setOutroRemainingMs(OUTRO_TOAST_MS);
  }, [item?.Id, preserveInitialTimeOnceRef, skipInitialIntroOnceRef]);

  useEffect(() => {
    if (skipInitialIntroOnceRef?.current && item?.Id) {
      playFromStartItemIdRef.current = item.Id;
    }
    if (preserveInitialTimeOnceRef?.current && item?.Id) {
      didSkipIntroForItemIdRef.current = item.Id;
    }
  });

  // 起播阶段统一处理记忆进度与自动跳过片头（切清晰度版本 / 从头播放时严格保留目标秒数，不覆写为 introEnd）
  useEffect(() => {
    if (
      preserveInitialTimeOnceRef?.current ||
      skipInitialIntroOnceRef?.current ||
      (item?.Id && playFromStartItemIdRef.current === item.Id)
    ) {
      initialTimeRef.current = initialTime;
      lastValidTimeRef.current = initialTime;
      return;
    }

    const resolved = resolveInitialPlaybackTime(initialTime);
    initialTimeRef.current = resolved.seconds;
    lastValidTimeRef.current = resolved.seconds;

    if (resolved.skipped && item) {
      didSkipIntroForItemIdRef.current = item.Id;
      const noticeKey = `${item.Id}:${resolved.seconds}`;
      if (initialSkipNoticeKeyRef.current !== noticeKey) {
        initialSkipNoticeKeyRef.current = noticeKey;
        showSkipNotice(`已跳过片头 → ${formatTime(resolved.seconds)}`);
      }
    }
  }, [
    initialTime,
    item?.Id,
    itemId,
    resolveInitialPlaybackTime,
    showSkipNotice,
    initialTimeRef,
    lastValidTimeRef,
    preserveInitialTimeOnceRef,
    skipInitialIntroOnceRef,
  ]);

  // 异步元数据回填（enrichCurrentItem / 父剧集 ProviderIds / 启动云同步拉取）后的片头自动补跳：
  // 解决首屏缺 SeriesId 或刚拉下远端片头标记时引擎已从 0:00 开播导致漏跳片头的问题
  useEffect(() => {
    if (
      !item?.Id ||
      !skipSettings.skipIntroEnabled ||
      !hasFirstFrame ||
      isLoadingVideo ||
      videoError
    ) {
      return;
    }
    if (
      didSkipIntroForItemIdRef.current === item.Id ||
      playFromStartItemIdRef.current === item.Id ||
      userSeekedItemIdRef?.current === item.Id ||
      preserveInitialTimeOnceRef?.current ||
      skipInitialIntroOnceRef?.current
    ) {
      return;
    }
    // 仅在起播后 12 秒窗口内触发补跳，避免观影中途回拖或手动标记时误跳
    if (Date.now() - itemSessionOpenedAtRef.current > 12_000) {
      return;
    }
    const introEnd = rawSkipSegments?.introEnd;
    if (typeof introEnd !== 'number' || !Number.isFinite(introEnd) || introEnd <= 1) {
      return;
    }
    const total = effectiveDuration || ticksToSeconds(item.RunTimeTicks || 0);
    if (total > 0 && introEnd >= total - 5) {
      return;
    }
    if (initialTime >= introEnd - 1) {
      return;
    }
    const liveSec = Math.max(
      0,
      lastValidTimeRef.current ||
        engineRef.current?.currentTime ||
        usePlaybackTimeStore.getState().currentTime ||
        0
    );
    if (liveSec >= Math.min(12, introEnd - 1.5)) {
      return;
    }

    didSkipIntroForItemIdRef.current = item.Id;
    const noticeKey = `${item.Id}:${introEnd}`;
    initialSkipNoticeKeyRef.current = noticeKey;
    onSeekRef.current(introEnd);
    showSkipNotice(`已跳过片头 → ${formatTime(introEnd)}`);
  }, [
    item?.Id,
    item?.RunTimeTicks,
    rawSkipSegments?.introEnd,
    skipSettings.skipIntroEnabled,
    hasFirstFrame,
    isLoadingVideo,
    videoError,
    initialTime,
    effectiveDuration,
    showSkipNotice,
    lastValidTimeRef,
    preserveInitialTimeOnceRef,
    skipInitialIntroOnceRef,
    userSeekedItemIdRef,
    engineRef,
  ]);

  // 同步于真实 onTimeUpdate 检查片尾起点（不依赖 React 节流时钟）
  const checkOutroAtTime = useCallback((cur: number, dur: number) => {
    if (outroToastRef.current && cur < outroToastRef.current.triggerAtSec - 1.5) {
      outroToastRef.current = null;
      setOutroToast(null);
      setOutroRemainingMs(0);
      outroToastShownRef.current = false;
      return;
    }

    const state = usePlayerStore.getState();
    if (
      !state.skipSettings.skipOutroEnabled ||
      outroDismissedRef.current ||
      outroToastShownRef.current
    ) {
      return;
    }
    const currentItem = state.item;
    const segments = currentItem
      ? resolveSkipSegmentsForItem(state.skipSegments, currentItem, seriesContextRef.current)
          ?.segments
      : undefined;
    const total = dur || (currentItem ? ticksToSeconds(currentItem.RunTimeTicks || 0) : 0);
    const isCurrentSeries = isSkipSeriesLikeItem(currentItem);
    const liveChapters =
      chaptersRef.current.length > 0 ? chaptersRef.current : currentItem?.Chapters;
    const outroStart =
      resolveEffectiveOutroStart(segments, total, isCurrentSeries) ??
      extractChapterCreditsStart(liveChapters, total);
    const spec = resolveOutroTriggerSpec(outroStart, total, state.skipSettings.skipOutroAction);
    if (spec && cur >= spec.triggerAtSec) {
      outroToastShownRef.current = true;
      const nextToast: OutroToastState = {
        deadline: Date.now() + spec.countdownMs,
        totalMs: spec.countdownMs,
        triggerAtSec: spec.triggerAtSec,
        action: state.skipSettings.skipOutroAction,
      };
      outroToastRef.current = nextToast;
      setOutroRemainingMs(spec.countdownMs);
      setOutroToast(nextToast);
    }
  }, []);

  // 片尾轻提示倒计时：暂停播放时同步暂停倒计时，结束后按设置自动跳过
  useEffect(() => {
    if (!outroToast) return;

    let completed = false;
    let remaining = outroToast.totalMs;
    let lastTickAt = Date.now();

    const tick = () => {
      if (completed) return;
      const now = Date.now();
      const dt = Math.max(0, now - lastTickAt);
      lastTickAt = now;

      if (!usePlayerStore.getState().paused) {
        remaining = Math.max(0, remaining - dt);
      }
      setOutroRemainingMs(remaining);

      if (remaining <= 0) {
        completed = true;
        outroToastRef.current = null;
        setOutroToast(null);
        if (usePlayerStore.getState().skipSettings.skipOutroAction === 'auto') {
          skipOutroRef.current();
        }
      }
    };

    setOutroRemainingMs(remaining);
    const timer = window.setInterval(tick, 100);
    return () => window.clearInterval(timer);
  }, [outroToast]);

  useEffect(() => {
    if (!skipSettings.skipOutroEnabled) {
      outroToastRef.current = null;
      setOutroToast(null);
      setOutroRemainingMs(0);
    }
  }, [skipSettings.skipOutroEnabled]);

  const handleMarkIntroEnd = useCallback(
    (secondsOverride?: number) => {
      if (!item || !skipKey) return;

      const state = usePlayerStore.getState();
      const liveTime =
        secondsOverride ??
        (lastValidTimeRef.current > 0
          ? lastValidTimeRef.current
          : engineRef.current?.currentTime || usePlaybackTimeStore.getState().currentTime || 0);
      const seconds = Math.max(0, liveTime);
      const total = effectiveDurationRef.current || ticksToSeconds(item.RunTimeTicks || 0);

      if (seconds < 1) {
        showSkipNotice('当前进度太靠前，无法标记片头');
        return;
      }
      if (total > 0 && seconds > total * 0.95) {
        showSkipNotice('片头结束时间不能超过片长的 95%');
        return;
      }

      const existingMatch = resolveSkipSegmentsForItem(
        state.skipSegments,
        item,
        seriesContextRef.current
      );
      const existingSegments = existingMatch?.segments;
      const existingOutro = resolveEffectiveOutroStart(
        existingSegments,
        total,
        isSkipSeriesLikeItem(item)
      );
      if (existingOutro !== undefined && seconds >= existingOutro - 1) {
        showSkipNotice('片头结束必须早于已标记的片尾开始');
        return;
      }

      const rounded = Math.round(seconds);
      const canonicalKey =
        buildSkipCanonicalKey(item, seriesContextRef.current) || existingSegments?.canonicalKey;
      const seriesName = getNormalizedSkipSeriesName(item) || existingSegments?.seriesName;
      const directExisting = state.skipSegments[skipKey];
      const seasonNumber = resolveSkipSeasonNumber(item) ?? directExisting?.seasonNumber;
      const seriesProviderIds =
        getSkipSeriesProviderIds(item, seriesContextRef.current) ??
        existingSegments?.seriesProviderIds ??
        directExisting?.seriesProviderIds;
      const seriesYear =
        getSkipSeriesYear(item, seriesContextRef.current) ??
        existingSegments?.seriesYear ??
        directExisting?.seriesYear;
      const migratedOutroTs =
        existingSegments?.outroUpdatedAt ??
        (existingSegments?.updatedAt && existingSegments.updatedAt > 0
          ? existingSegments.updatedAt
          : undefined);
      const shouldMigrateOutro =
        (directExisting?.outroStart === undefined && existingSegments?.outroStart !== undefined) ||
        (directExisting?.outroOffsetFromEnd === undefined &&
          existingSegments?.outroOffsetFromEnd !== undefined);
      didSkipIntroForItemIdRef.current = item.Id;
      setSkipSegment(skipKey, {
        itemId: item.Id,
        introEnd: rounded,
        // 若此前片尾保存在同季单集键或跨服同季旧键下，合并迁移到主存储键并保留原片尾时间戳防止虚高
        ...(directExisting?.outroStart === undefined && existingSegments?.outroStart !== undefined
          ? { outroStart: existingSegments.outroStart }
          : {}),
        ...(directExisting?.outroOffsetFromEnd === undefined &&
        existingSegments?.outroOffsetFromEnd !== undefined
          ? { outroOffsetFromEnd: existingSegments.outroOffsetFromEnd }
          : {}),
        ...(shouldMigrateOutro && migratedOutroTs !== undefined
          ? { outroUpdatedAt: Math.max(directExisting?.outroUpdatedAt ?? 0, migratedOutroTs) }
          : {}),
        ...(canonicalKey ? { canonicalKey } : {}),
        ...(seriesName ? { seriesName } : {}),
        ...(seasonNumber !== undefined ? { seasonNumber } : {}),
        ...(seriesProviderIds ? { seriesProviderIds } : {}),
        ...(seriesYear !== undefined ? { seriesYear } : {}),
      });
      showSkipNotice(`片头结束已标记：${formatTime(rounded)}`);
    },
    [item, skipKey, setSkipSegment, showSkipNotice, lastValidTimeRef, engineRef]
  );

  const handleMarkOutroStart = useCallback(
    (secondsOverride?: number) => {
      if (!item || !skipKey) return;

      const state = usePlayerStore.getState();
      const liveTime =
        secondsOverride ??
        (lastValidTimeRef.current > 0
          ? lastValidTimeRef.current
          : engineRef.current?.currentTime || usePlaybackTimeStore.getState().currentTime || 0);
      const seconds = Math.max(0, liveTime);
      const total = effectiveDurationRef.current || ticksToSeconds(item.RunTimeTicks || 0);

      if (seconds < 5) {
        showSkipNotice('片尾开始时间必须晚于第 5 秒');
        return;
      }
      if (total > 0 && seconds > total - 2) {
        showSkipNotice('片尾开始时间过于接近视频结尾');
        return;
      }

      const existingMatch = resolveSkipSegmentsForItem(
        state.skipSegments,
        item,
        seriesContextRef.current
      );
      const existingSegments = existingMatch?.segments;
      const existingIntro = existingSegments?.introEnd;
      if (existingIntro !== undefined && seconds <= existingIntro + 1) {
        showSkipNotice('片尾开始必须晚于已标记的片头结束');
        return;
      }

      const isCurrentSeries = isSkipSeriesLikeItem(item);
      const patch = computeOutroSegmentPatch(seconds, total, item.Id, isCurrentSeries);
      const canonicalKey =
        buildSkipCanonicalKey(item, seriesContextRef.current) || existingSegments?.canonicalKey;
      const seriesName = getNormalizedSkipSeriesName(item) || existingSegments?.seriesName;
      const directExisting = state.skipSegments[skipKey];
      const seasonNumber = resolveSkipSeasonNumber(item) ?? directExisting?.seasonNumber;
      const seriesProviderIds =
        getSkipSeriesProviderIds(item, seriesContextRef.current) ??
        existingSegments?.seriesProviderIds ??
        directExisting?.seriesProviderIds;
      const seriesYear =
        getSkipSeriesYear(item, seriesContextRef.current) ??
        existingSegments?.seriesYear ??
        directExisting?.seriesYear;
      const migratedIntroTs =
        existingSegments?.introUpdatedAt ??
        (existingSegments?.updatedAt && existingSegments.updatedAt > 0
          ? existingSegments.updatedAt
          : undefined);
      const shouldMigrateIntro =
        directExisting?.introEnd === undefined && existingSegments?.introEnd !== undefined;
      setSkipSegment(skipKey, {
        ...patch,
        // 若此前片头保存在同季单集键或跨服同季旧键下，合并迁移到主存储键并保留原片头时间戳防止虚高
        ...(directExisting?.introEnd === undefined && existingSegments?.introEnd !== undefined
          ? { introEnd: existingSegments.introEnd }
          : {}),
        ...(shouldMigrateIntro && migratedIntroTs !== undefined
          ? { introUpdatedAt: Math.max(directExisting?.introUpdatedAt ?? 0, migratedIntroTs) }
          : {}),
        ...(canonicalKey ? { canonicalKey } : {}),
        ...(seriesName ? { seriesName } : {}),
        ...(seasonNumber !== undefined ? { seasonNumber } : {}),
        ...(seriesProviderIds ? { seriesProviderIds } : {}),
        ...(seriesYear !== undefined ? { seriesYear } : {}),
      });
      outroToastShownRef.current = false;
      outroDismissedRef.current = false;
      showSkipNotice(
        patch.outroOffsetFromEnd
          ? `片尾开始已标记：${formatTime(patch.outroStart)}（距结尾 ${formatTime(patch.outroOffsetFromEnd)}）`
          : `片尾开始已标记：${formatTime(patch.outroStart)}`
      );
    },
    [item, skipKey, setSkipSegment, showSkipNotice, lastValidTimeRef, engineRef]
  );

  const handleClearSkipSegment = useCallback(
    (field: 'introEnd' | 'outroStart') => {
      if (!skipKey) return;
      const state = usePlayerStore.getState();
      const matched = resolveSkipSegmentsForItem(
        state.skipSegments,
        item,
        seriesContextRef.current
      );
      const keysToClear = new Set<string>([skipKey]);
      if (item?.Id) {
        keysToClear.add(`item_${item.Id}`);
      }
      if (matched) {
        for (const k of matched.allMatchedKeys) {
          keysToClear.add(k);
        }
      }
      keysToClear.forEach((k) => clearSkipSegment(k, field));
      if (field === 'outroStart') {
        outroToastShownRef.current = false;
        outroDismissedRef.current = false;
        outroToastRef.current = null;
        setOutroToast(null);
        setOutroRemainingMs(0);
      }
      showSkipNotice(field === 'introEnd' ? '已清除片头标记' : '已清除片尾标记');
    },
    [item, skipKey, clearSkipSegment, showSkipNotice]
  );

  const handleSkipOutro = useCallback(() => {
    outroDismissedRef.current = true;
    outroToastRef.current = null;
    setOutroToast(null);
    setOutroRemainingMs(0);

    // 若存在下一集，跳过片尾时直接触发无缝切换下一集，避免 seek 到片尾造成卡顿停滞
    if (onPlayNextEpisodeRef.current?.()) {
      showSkipNotice('已跳过片尾，正在进入下一集');
      return;
    }

    const total = effectiveDurationRef.current || ticksToSeconds(item?.RunTimeTicks || 0);
    if (total > 0) {
      onSeekRef.current(Math.max(0, total - 1));
      showSkipNotice('已跳过片尾');
    }
  }, [item?.RunTimeTicks, showSkipNotice]);

  const handleCancelOutro = useCallback(() => {
    outroDismissedRef.current = true;
    outroToastRef.current = null;
    setOutroToast(null);
    setOutroRemainingMs(0);
  }, []);

  skipOutroRef.current = handleSkipOutro;

  // 检测片头区间（优先结合手动标记片头，回退 Emby 章节片头，确保浅续播/冷开场/关闭自动跳片头时仍显示「跳过片头」胶囊）
  const chapterIntroRange = useMemo(
    () => extractIntroRange(chapters, effectiveDuration),
    [chapters, effectiveDuration]
  );

  const introRange = useMemo(() => {
    const manualIntroEnd = currentSkipSegments?.introEnd;
    if (
      typeof manualIntroEnd === 'number' &&
      Number.isFinite(manualIntroEnd) &&
      manualIntroEnd > 3 &&
      (effectiveDuration <= 0 || manualIntroEnd < effectiveDuration - 5)
    ) {
      const start =
        chapterIntroRange && chapterIntroRange.start < manualIntroEnd - 3
          ? chapterIntroRange.start
          : 0;
      return { start, end: manualIntroEnd };
    }
    return chapterIntroRange;
  }, [currentSkipSegments?.introEnd, chapterIntroRange, effectiveDuration]);

  const showSkipIntro = usePlaybackTimeStore((s) =>
    Boolean(
      introRange &&
        !isLoadingVideo &&
        !videoError &&
        s.currentTime >= introRange.start &&
        s.currentTime < introRange.end - 3
    )
  );

  const handleSkipIntro = useCallback(() => {
    const manualIntroEnd = currentSkipSegments?.introEnd;
    const liveSec = lastValidTimeRef.current ?? usePlaybackTimeStore.getState().currentTime;
    if (manualIntroEnd && liveSec < manualIntroEnd - 1) {
      onSeekRef.current(manualIntroEnd);
      showMiniHudRef.current({
        icon: 'seek-forward',
        label: '已跳至标记片头结束',
        subLabel: formatTime(manualIntroEnd),
      });
    } else if (introRange) {
      onSeekRef.current(introRange.end);
      showMiniHudRef.current({
        icon: 'seek-forward',
        label: '已跳过片头至正片',
        subLabel: formatTime(introRange.end),
      });
    } else {
      onSeekDeltaRef.current(skipIntroSeconds);
    }
  }, [currentSkipSegments?.introEnd, introRange, skipIntroSeconds, lastValidTimeRef]);

  return {
    currentSkipSegments,
    skipSettings,
    introRange,
    showSkipIntro,
    skipNotice,
    outroToast,
    outroRemainingMs,
    resolveInitialPlaybackTime,
    checkOutroAtTime,
    resetOutroForNewStream,
    clearOutroOnEnded,
    handleMarkIntroEnd,
    handleMarkOutroStart,
    handleClearSkipSegment,
    handleSkipOutro,
    handleCancelOutro,
    handleSkipIntro,
  };
}
