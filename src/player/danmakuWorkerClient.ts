import type { FormattedDanmakuItem, RawDanmuComment } from '../api/danmuClient';
import {
  compileBlockedWords,
  computeDanmakuHeatmapAndPeaks,
  DanmakuPeakPhrase,
  DanmakuTransformOptions,
  transformDanmakuCommentsFast,
} from './danmakuWorkerCore';
import type {
  DanmakuWorkerRequest,
  DanmakuWorkerResponse,
} from '../workers/danmakuTransform.worker';

export interface RunDanmakuWorkerParams {
  rawComments: RawDanmuComment[];
  options: Omit<DanmakuTransformOptions, 'blockedWords'> & {
    blockedWords?: string[];
  };
  durationSeconds?: number;
  computeHeatmap?: boolean;
}

export interface RunDanmakuWorkerResult {
  formattedComments: FormattedDanmakuItem[];
  heatmap?: number[];
  peakPhrases?: Array<DanmakuPeakPhrase | null>;
}

let sharedWorker: Worker | null = null;
let workerUnavailable = false;
let reqSeq = 0;
const pendingResolvers = new Map<
  number,
  {
    resolve: (res: RunDanmakuWorkerResult) => void;
    reject: (err: unknown) => void;
  }
>();

function getOrCreateWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === 'undefined') return null;
  if (sharedWorker) return sharedWorker;

  try {
    const worker = new Worker(
      new URL('../workers/danmakuTransform.worker.ts', import.meta.url),
      { type: 'module' }
    );
    worker.onmessage = (event: MessageEvent<DanmakuWorkerResponse>) => {
      const data = event.data;
      const pending = pendingResolvers.get(data.reqId);
      if (!pending) return;
      pendingResolvers.delete(data.reqId);
      pending.resolve({
        formattedComments: data.formattedComments,
        heatmap: data.heatmap,
        peakPhrases: data.peakPhrases,
      });
    };
    worker.onerror = (err) => {
      workerUnavailable = true;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      sharedWorker = null;
      for (const p of pendingResolvers.values()) {
        p.reject(err);
      }
      pendingResolvers.clear();
    };
    sharedWorker = worker;
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

function runSyncFallback(params: RunDanmakuWorkerParams): RunDanmakuWorkerResult {
  const formattedComments = transformDanmakuCommentsFast(params.rawComments, {
    ...params.options,
    blockedWords: compileBlockedWords(params.options.blockedWords),
  });
  if (params.computeHeatmap && params.durationSeconds && params.durationSeconds > 0) {
    const { heatmap, peakPhrases } = computeDanmakuHeatmapAndPeaks(
      params.rawComments,
      params.durationSeconds,
      100
    );
    return { formattedComments, heatmap, peakPhrases };
  }
  return { formattedComments };
}

/**
 * 异步在 Web Worker 中解析与格式化弹幕（小数据量或不支持 Worker 时自动同步回退）
 */
export function runDanmakuTransformAsync(
  params: RunDanmakuWorkerParams
): Promise<RunDanmakuWorkerResult> {
  if (!params.rawComments || params.rawComments.length === 0) {
    return Promise.resolve({
      formattedComments: [],
      heatmap: params.computeHeatmap ? [] : undefined,
      peakPhrases: params.computeHeatmap ? [] : undefined,
    });
  }

  // 小于 1500 条时主线程 <2ms，直接同步避免 Worker 拷贝开销；>= 1500 条交由 Worker 零阻塞处理
  if (params.rawComments.length < 1500) {
    return Promise.resolve(runSyncFallback(params));
  }

  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.resolve(runSyncFallback(params));
  }

  const reqId = ++reqSeq;
  return new Promise<RunDanmakuWorkerResult>((resolve) => {
    pendingResolvers.set(reqId, {
      resolve,
      reject: () => resolve(runSyncFallback(params)),
    });
    const req: DanmakuWorkerRequest = {
      reqId,
      rawComments: params.rawComments,
      options: params.options,
      durationSeconds: params.durationSeconds,
      computeHeatmap: params.computeHeatmap,
    };
    try {
      worker.postMessage(req);
    } catch {
      pendingResolvers.delete(reqId);
      resolve(runSyncFallback(params));
    }
  });
}
