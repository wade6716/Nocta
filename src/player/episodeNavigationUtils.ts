import type { EmbyItem } from '../api/embyClient';

/**
 * 为当前正在播放的剧集匹配最合适的季对象：
 * 1. 优先精确匹配 `item.SeasonId`；
 * 2. 若 `SeasonId` 缺失（如从继续观看/合集直进），按 `ParentIndexNumber === season.IndexNumber` 匹配；
 * 3. 兜底优先选取首个正片季（`IndexNumber > 0`，跳过第 0 季特别篇），否则取 `seasons[0]`。
 */
export function pickMatchingSeason(seasons: EmbyItem[], item: EmbyItem | null): EmbyItem | null {
  if (!seasons || seasons.length === 0) return null;
  if (item?.SeasonId) {
    const byId = seasons.find((s) => s.Id === item.SeasonId);
    if (byId) return byId;
  }
  if (typeof item?.ParentIndexNumber === 'number') {
    const byNum = seasons.find((s) => s.IndexNumber === item.ParentIndexNumber);
    if (byNum) return byNum;
  }
  return seasons.find((s) => (s.IndexNumber ?? 1) > 0) || seasons[0] || null;
}

/**
 * 查找当前季之后的下一正片季，用于季末最后一集自动衔接下一季第 1 集。
 * 跳过第 0 季特别篇（`IndexNumber === 0`），避免正片播完误跳入特典。
 */
export function findNextSeason(
  seasons: EmbyItem[],
  currentSeason: EmbyItem | null,
  item: EmbyItem | null
): EmbyItem | null {
  if (!seasons || seasons.length <= 1) return null;

  const currentSeasonNumber =
    typeof currentSeason?.IndexNumber === 'number'
      ? currentSeason.IndexNumber
      : typeof item?.ParentIndexNumber === 'number'
      ? item.ParentIndexNumber
      : null;

  // 若当前正在观看第 0 季特别篇，不跨季自动跳往正片季
  if (currentSeasonNumber === 0) return null;

  if (currentSeasonNumber !== null && currentSeasonNumber > 0) {
    const regularSeasons = seasons
      .filter((s) => typeof s.IndexNumber === 'number' && s.IndexNumber > 0)
      .sort((a, b) => (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0));
    const nextByNum = regularSeasons.find((s) => (s.IndexNumber ?? 0) > currentSeasonNumber);
    return nextByNum ?? null;
  }

  if (currentSeason) {
    const idx = seasons.findIndex((s) => s.Id === currentSeason.Id);
    if (idx >= 0) {
      for (let i = idx + 1; i < seasons.length; i++) {
        if ((seasons[i].IndexNumber ?? 1) > 0) {
          return seasons[i];
        }
      }
    }
  }

  return null;
}

/**
 * 在全剧分集回退路径中按当前季收敛分集列表，防止第 0 季特别篇或跨季分集混入同一播放队列。
 */
export function filterEpisodesForPlaybackSeason(
  allEpisodes: EmbyItem[],
  matchedEp: EmbyItem,
  matchSeason: EmbyItem | null
): EmbyItem[] {
  if (!allEpisodes || allEpisodes.length === 0) return [];

  if (matchSeason) {
    const sameSeasonEps = allEpisodes.filter(
      (ep) =>
        ep.SeasonId === matchSeason.Id ||
        (typeof matchSeason.IndexNumber === 'number' &&
          ep.ParentIndexNumber === matchSeason.IndexNumber)
    );
    return sameSeasonEps.length > 0 ? sameSeasonEps : allEpisodes;
  }

  if (matchedEp.SeasonId) {
    const sameSeasonIdEps = allEpisodes.filter(
      (ep) =>
        ep.SeasonId === matchedEp.SeasonId ||
        (!ep.SeasonId &&
          typeof matchedEp.ParentIndexNumber === 'number' &&
          ep.ParentIndexNumber === matchedEp.ParentIndexNumber)
    );
    if (sameSeasonIdEps.length > 0) return sameSeasonIdEps;
  }

  if (typeof matchedEp.ParentIndexNumber === 'number') {
    const sameSeasonNumEps = allEpisodes.filter(
      (ep) => ep.ParentIndexNumber === matchedEp.ParentIndexNumber
    );
    if (sameSeasonNumEps.length > 0) return sameSeasonNumEps;
  }

  return allEpisodes;
}

export function isSameEpisodeSlot(
  currentItem: EmbyItem | null | undefined,
  candidate: EmbyItem | null | undefined
): boolean {
  if (!currentItem || !candidate) return false;
  if (candidate.Id === currentItem.Id) return true;
  if (candidate.MediaSources?.some((ms) => ms.Id === currentItem.Id)) {
    return true;
  }
  if (currentItem.MediaSources?.some((ms) => ms.Id === candidate.Id)) {
    return true;
  }
  if (
    currentItem.SeasonId &&
    candidate.SeasonId &&
    currentItem.SeasonId !== candidate.SeasonId
  ) {
    return false;
  }
  if (
    currentItem.Type === 'Episode' &&
    typeof currentItem.IndexNumber === 'number' &&
    currentItem.IndexNumber > 0 &&
    candidate.IndexNumber === currentItem.IndexNumber &&
    (candidate.ParentIndexNumber ?? null) === (currentItem.ParentIndexNumber ?? null)
  ) {
    return true;
  }
  return false;
}

/**
 * 在分集列表中定位当前播放集索引：
 * 1. 精确匹配 `e.Id === item.Id`；
 * 2. 兼容 Emby 多版本合并源：`e.MediaSources[].Id === item.Id`；
 * 3. 兼容未合并的同集多版本条目：按 `(ParentIndexNumber, IndexNumber)` 匹配。
 */
export function findCurrentEpisodeIndex(episodes: EmbyItem[], item: EmbyItem | null): number {
  if (!item || !episodes || episodes.length === 0) return -1;

  const byId = episodes.findIndex((e) => e.Id === item.Id);
  if (byId >= 0) return byId;

  const byMediaSource = episodes.findIndex((e) =>
    Boolean(e.MediaSources?.some((ms) => ms.Id === item.Id))
  );
  if (byMediaSource >= 0) return byMediaSource;

  if (
    item.Type === 'Episode' &&
    typeof item.IndexNumber === 'number' &&
    item.IndexNumber > 0
  ) {
    const bySlot = episodes.findIndex(
      (e) =>
        !(item.SeasonId && e.SeasonId && e.SeasonId !== item.SeasonId) &&
        e.IndexNumber === item.IndexNumber &&
        (e.ParentIndexNumber ?? null) === (item.ParentIndexNumber ?? null)
    );
    if (bySlot >= 0) return bySlot;
  }

  return -1;
}

/**
 * 解析当前分集的上一集与下一集：
 * - 自动跳过与当前集同集号的多版本重复条目；
 * - 若当前已是本季最后一集且提供了下一季首集，则无缝衔接至下一季首集。
 */
export function resolveAdjacentEpisodes(
  episodes: EmbyItem[],
  item: EmbyItem | null,
  nextSeasonFirstEpisode?: EmbyItem | null
): {
  currentEpisodeIndex: number;
  prevEpisode: EmbyItem | null;
  nextEpisode: EmbyItem | null;
} {
  const currentEpisodeIndex = findCurrentEpisodeIndex(episodes, item);
  if (currentEpisodeIndex < 0) {
    return {
      currentEpisodeIndex: -1,
      prevEpisode: null,
      nextEpisode: null,
    };
  }

  let prevEpisode: EmbyItem | null = null;
  for (let i = currentEpisodeIndex - 1; i >= 0; i--) {
    if (!isSameEpisodeSlot(item, episodes[i])) {
      prevEpisode = episodes[i];
      break;
    }
  }

  let nextEpisode: EmbyItem | null = null;
  for (let i = currentEpisodeIndex + 1; i < episodes.length; i++) {
    if (!isSameEpisodeSlot(item, episodes[i])) {
      nextEpisode = episodes[i];
      break;
    }
  }

  if (!nextEpisode && nextSeasonFirstEpisode && !isSameEpisodeSlot(item, nextSeasonFirstEpisode)) {
    nextEpisode = nextSeasonFirstEpisode;
  }

  return { currentEpisodeIndex, prevEpisode, nextEpisode };
}

/**
 * 生成下一集按钮悬浮提示用的可读短标题（跨季时附带季号）。
 */
export function formatEpisodeShortLabel(
  episode: EmbyItem | null | undefined,
  currentItem?: EmbyItem | null
): string | undefined {
  if (!episode) return undefined;
  const parts: string[] = [];
  const isCrossSeason =
    typeof episode.ParentIndexNumber === 'number' &&
    episode.ParentIndexNumber > 0 &&
    typeof currentItem?.ParentIndexNumber === 'number' &&
    episode.ParentIndexNumber !== currentItem.ParentIndexNumber;

  if (isCrossSeason) {
    parts.push(`第 ${episode.ParentIndexNumber} 季`);
  }
  if (typeof episode.IndexNumber === 'number' && episode.IndexNumber > 0) {
    parts.push(`第 ${episode.IndexNumber} 集`);
  }
  const prefix = parts.join(' ');
  const name = episode.Name?.trim();
  if (prefix && name) return `${prefix} · ${name}`;
  return prefix || name || undefined;
}
