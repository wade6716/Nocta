import type { RawDanmuComment } from '../api/danmuClient';
import {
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

function compileBlockedWords(words?: string[]): Array<string | RegExp> {
  if (!words || words.length === 0) return [];
  const out: Array<string | RegExp> = [];
  for (const w of words) {
    const trimmed = w.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('/') && trimmed.endsWith('/') && trimmed.length > 2) {
      try {
        out.push(new RegExp(trimmed.slice(1, -1), 'i'));
        continue;
      } catch {
        // invalid regex falls back to plain string
      }
    }
    out.push(trimmed);
  }
  return out;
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
