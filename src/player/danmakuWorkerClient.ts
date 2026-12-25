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
  commentsRevision?: number;
  options: Omit<DanmakuTransformOptions, 'blockedWords'> & {
    blockedWords?: string[];
  };
  durationSeconds?: number;
  computeHeatmap?: boolean;
  heatmapOnly?: boolean;
}

export interface RunDanmakuWorkerResult {
  formattedComments: FormattedDanmakuItem[];
  heatmap?: number[];
  peakPhrases?: Array<DanmakuPeakPhrase | null>;
  superseded?: boolean;
}

interface PendingJob {
  reqId: number;
  params: RunDanmakuWorkerParams;
  revision: number;
  resolve: (res: RunDanmakuWorkerResult) => void;
}

let sharedWorker: Worker | null = null;
let workerUnavailable = false;
let reqSeq = 0;
let autoRevSeq = 0;
let workerCachedRevision = -1;
const arrayRevisionMap = new WeakMap<RawDanmuComment[], number>();

let inFlightJob: PendingJob | null = null;
let queuedFullJob: PendingJob | null = null;
let queuedHeatmapJob: PendingJob | null = null;

function resolveCommentsRevision(params: RunDanmakuWorkerParams): number {
  if (typeof params.commentsRevision === 'number' && Number.isFinite(params.commentsRevision)) {
    return params.commentsRevision;
  }
  const existing = arrayRevisionMap.get(params.rawComments);
  if (existing !== undefined) return existing;
  const nextRev = ++autoRevSeq;
  arrayRevisionMap.set(params.rawComments, nextRev);
  return nextRev;
}

function runSyncFallback(params: RunDanmakuWorkerParams): RunDanmakuWorkerResult {
  const compiledOptions: DanmakuTransformOptions = {
    ...params.options,
    blockedWords: compileBlockedWords(params.options.blockedWords),
  };
  const formattedComments = params.heatmapOnly
    ? []
    : transformDanmakuCommentsFast(params.rawComments, compiledOptions);
  if ((params.computeHeatmap || params.heatmapOnly) && params.durationSeconds && params.durationSeconds > 0) {
    const { heatmap, peakPhrases } = computeDanmakuHeatmapAndPeaks(
      params.rawComments,
      params.durationSeconds,
      100,
      compiledOptions
    );
    return { formattedComments, heatmap, peakPhrases };
  }
  return { formattedComments };
}

function dispatchJobToWorker(worker: Worker, job: PendingJob): void {
  inFlightJob = job;
  const needsTransfer = workerCachedRevision !== job.revision;
  const req: DanmakuWorkerRequest = {
    reqId: job.reqId,
    commentsRevision: job.revision,
    rawComments: needsTransfer ? job.params.rawComments : undefined,
    options: job.params.options,
    durationSeconds: job.params.durationSeconds,
    computeHeatmap: job.params.computeHeatmap,
    heatmapOnly: job.params.heatmapOnly,
  };
  try {
    worker.postMessage(req);
    if (needsTransfer) {
      workerCachedRevision = job.revision;
    }
  } catch {
    inFlightJob = null;
    workerCachedRevision = -1;
    job.resolve(runSyncFallback(job.params));
    flushQueuedJob();
  }
}

function flushQueuedJob(): void {
  if (inFlightJob) return;
  const next = queuedFullJob ?? queuedHeatmapJob;
  if (!next) return;
  if (queuedFullJob === next) {
    queuedFullJob = null;
  } else {
    queuedHeatmapJob = null;
  }
  const worker = getOrCreateWorker();
  if (!worker) {
    next.resolve(runSyncFallback(next.params));
    flushQueuedJob();
    return;
  }
  dispatchJobToWorker(worker, next);
}

function getOrCreateWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === 'undefined') return null;
  if (sharedWorker) return sharedWorker;

  try {
    const worker = new Worker(
      new URL('../workers/danmakuTransform.worker.ts', import.meta.url),
      { type: 'module' }
    );
    workerCachedRevision = -1;
    worker.onmessage = (event: MessageEvent<DanmakuWorkerResponse>) => {
      const data = event.data;
      const active = inFlightJob;
      if (active && active.reqId === data.reqId) {
        inFlightJob = null;
        active.resolve({
          formattedComments: data.formattedComments ?? [],
          heatmap: data.heatmap,
          peakPhrases: data.peakPhrases,
        });
      }
      flushQueuedJob();
    };
    worker.onerror = () => {
      workerUnavailable = true;
      workerCachedRevision = -1;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      sharedWorker = null;
      const active = inFlightJob;
      const queuedFull = queuedFullJob;
      const queuedHeatmap = queuedHeatmapJob;
      inFlightJob = null;
      queuedFullJob = null;
      queuedHeatmapJob = null;
      if (active) active.resolve(runSyncFallback(active.params));
      if (queuedFull) queuedFull.resolve(runSyncFallback(queuedFull.params));
      if (queuedHeatmap) queuedHeatmap.resolve(runSyncFallback(queuedHeatmap.params));
    };
    sharedWorker = worker;
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

/**
 * 异步在 Web Worker 中解析与格式化弹幕（带 commentsRevision 缓存、在途任务合并与小数据量同步回退）
 */
export function runDanmakuTransformAsync(
  params: RunDanmakuWorkerParams
): Promise<RunDanmakuWorkerResult> {
  if (!params.rawComments || params.rawComments.length === 0) {
    return Promise.resolve({
      formattedComments: [],
      heatmap: params.computeHeatmap || params.heatmapOnly ? [] : undefined,
      peakPhrases: params.computeHeatmap || params.heatmapOnly ? [] : undefined,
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
  const revision = resolveCommentsRevision(params);
  return new Promise<RunDanmakuWorkerResult>((resolve) => {
    const job: PendingJob = { reqId, params, revision, resolve };
    if (inFlightJob) {
      if (job.params.heatmapOnly) {
        if (queuedHeatmapJob) {
          const superseded = queuedHeatmapJob;
          queuedHeatmapJob = null;
          superseded.resolve({ formattedComments: [], superseded: true });
        }
        queuedHeatmapJob = job;
      } else {
        if (queuedFullJob) {
          const superseded = queuedFullJob;
          queuedFullJob = null;
          superseded.resolve({ formattedComments: [], superseded: true });
        }
        queuedFullJob = job;
      }
      return;
    }
    dispatchJobToWorker(worker, job);
  });
}
