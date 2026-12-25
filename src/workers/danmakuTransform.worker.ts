import type { RawDanmuComment } from '../api/danmuClient';
import {
  compileBlockedWords,
  computeDanmakuHeatmapAndPeaks,
  DanmakuTransformOptions,
  transformDanmakuCommentsFast,
} from '../player/danmakuWorkerCore';

export interface DanmakuWorkerRequest {
  reqId: number;
  commentsRevision?: number;
  rawComments?: RawDanmuComment[];
  options: Omit<DanmakuTransformOptions, 'blockedWords'> & {
    blockedWords?: string[];
  };
  durationSeconds?: number;
  computeHeatmap?: boolean;
  heatmapOnly?: boolean;
}

export interface DanmakuWorkerResponse {
  reqId: number;
  formattedComments?: ReturnType<typeof transformDanmakuCommentsFast>;
  heatmap?: number[];
  peakPhrases?: ReturnType<typeof computeDanmakuHeatmapAndPeaks>['peakPhrases'];
}

let cachedCommentsRevision = -1;
let cachedRawComments: RawDanmuComment[] = [];

self.onmessage = (event: MessageEvent<DanmakuWorkerRequest>) => {
  const {
    reqId,
    commentsRevision,
    rawComments,
    options,
    durationSeconds,
    computeHeatmap,
    heatmapOnly,
  } = event.data;

  if (Array.isArray(rawComments)) {
    cachedRawComments = rawComments;
    cachedCommentsRevision = typeof commentsRevision === 'number' ? commentsRevision : -1;
  }

  const effectiveComments = Array.isArray(rawComments)
    ? rawComments
    : commentsRevision !== undefined && commentsRevision === cachedCommentsRevision
    ? cachedRawComments
    : [];

  const compiledBlockedWords = compileBlockedWords(options.blockedWords);
  const compiledOptions: DanmakuTransformOptions = {
    ...options,
    blockedWords: compiledBlockedWords,
  };

  const payload: DanmakuWorkerResponse = { reqId };

  if (!heatmapOnly) {
    payload.formattedComments = transformDanmakuCommentsFast(
      effectiveComments,
      compiledOptions
    );
  }

  if ((computeHeatmap || heatmapOnly) && durationSeconds && durationSeconds > 0) {
    const { heatmap, peakPhrases } = computeDanmakuHeatmapAndPeaks(
      effectiveComments,
      durationSeconds,
      100,
      compiledOptions
    );
    payload.heatmap = heatmap;
    payload.peakPhrases = peakPhrases;
  }

  self.postMessage(payload);
};
