import type { RawDanmuComment } from '../api/danmuClient';
import {
  compileBlockedWords,
  computeDanmakuHeatmapAndPeaks,
  DanmakuTransformOptions,
  transformDanmakuCommentsFast,
} from '../player/danmakuWorkerCore';

export interface DanmakuWorkerRequest {
  reqId: number;
  rawComments: RawDanmuComment[];
  options: Omit<DanmakuTransformOptions, 'blockedWords'> & {
    blockedWords?: string[];
  };
  durationSeconds?: number;
  computeHeatmap?: boolean;
}

export interface DanmakuWorkerResponse {
  reqId: number;
  formattedComments: ReturnType<typeof transformDanmakuCommentsFast>;
  heatmap?: number[];
  peakPhrases?: ReturnType<typeof computeDanmakuHeatmapAndPeaks>['peakPhrases'];
}

self.onmessage = (event: MessageEvent<DanmakuWorkerRequest>) => {
  const { reqId, rawComments, options, durationSeconds, computeHeatmap } = event.data;
  const formattedComments = transformDanmakuCommentsFast(rawComments, {
    ...options,
    blockedWords: compileBlockedWords(options.blockedWords),
  });

  const payload: DanmakuWorkerResponse = {
    reqId,
    formattedComments,
  };

  if (computeHeatmap && durationSeconds && durationSeconds > 0) {
    const { heatmap, peakPhrases } = computeDanmakuHeatmapAndPeaks(
      rawComments,
      durationSeconds,
      100
    );
    payload.heatmap = heatmap;
    payload.peakPhrases = peakPhrases;
  }

  self.postMessage(payload);
};
