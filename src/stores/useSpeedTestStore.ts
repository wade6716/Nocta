import { create } from 'zustand';
import {
  StreamSpeedTestOutcome,
  StreamSpeedTestProgressEvent,
  cancelStreamSpeedTestById,
  runStreamSpeedTestForLine,
} from '../services/streamSpeedTestService';
import {
  PRIMARY_LINE_ID,
  ResolvedServerLine,
  SavedServer,
  getActiveServerLine,
  getServerAllLines,
  useAuthStore,
} from './useAuthStore';

export function makeSpeedTestKey(serverId: string, lineId: string): string {
  return `${serverId}::${lineId}`;
}

interface ActiveSpeedTestEntry {
  key: string;
  serverId: string;
  lineId: string;
  testId: string;
  label: string;
}

interface SpeedTestState {
  active: ActiveSpeedTestEntry | null;
  progress: StreamSpeedTestProgressEvent | null;
  isBatchRunning: boolean;
  batchScope: string | null; // e.g. `routes:${serverId}` | 'servers'
  batchIndex: number;
  batchTotal: number;
  lastOutcomeByKey: Record<string, StreamSpeedTestOutcome>;

  runSingleLineTest: (server: SavedServer, line: ResolvedServerLine) => Promise<StreamSpeedTestOutcome>;
  runBatchLinesTest: (server: SavedServer, lines: ResolvedServerLine[]) => Promise<void>;
  runBatchServersTest: (servers: SavedServer[]) => Promise<void>;
  stopActiveTest: () => Promise<void>;
}

let batchRunSeq = 0;
let externalSpeedTestCanceller: (() => Promise<void> | void) | null = null;

/**
 * 允许弹窗/表单内局部测速与全局测速池共享单任务互斥：
 * 启动局部测速前调用 stopActiveTest()，并注册当前局部测速的取消器，确保全局任意时刻最多 1 条测速流。
 */
export function registerExternalSpeedTestCanceller(
  canceller: (() => Promise<void> | void) | null
): void {
  externalSpeedTestCanceller = canceller;
}

function createTestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `st-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const useSpeedTestStore = create<SpeedTestState>((set, get) => {
  const executeSingle = async (
    server: SavedServer,
    line: ResolvedServerLine,
    testId: string
  ): Promise<StreamSpeedTestOutcome> => {
    const key = makeSpeedTestKey(server.id, line.id);
    set({
      active: {
        key,
        serverId: server.id,
        lineId: line.id,
        testId,
        label: line.name || server.name,
      },
      progress: {
        testId,
        phase: 'resolving',
        downloadedBytes: 0,
        elapsedMs: 0,
        durationLimitMs: useAuthStore.getState().streamSpeedTestConfig.durationSec * 1000,
        currentBytesPerSec: 0,
        maxBytesPerSec: 0,
        avgBytesPerSec: 0,
        progress: 0,
      },
    });

    const outcome = await runStreamSpeedTestForLine(
      {
        serverId: server.id,
        lineId: line.id,
        lineUrl: line.url,
        proxyMode: line.proxyMode,
        userId: server.userId,
        accessToken: server.accessToken,
        userAgent: server.userAgent,
        directLibrary: server.directLibrary,
        directPlayback: server.directPlayback,
        serverProxyConfig: server.proxyConfig,
      },
      {
        testId,
        onProgress: (evt) => {
          const cur = get().active;
          if (!cur || cur.testId !== testId) return;
          set({ progress: evt });
        },
      }
    );

    // 写回测速结果：正常完成或用户提前停止但已测出有效带宽数据（>=500ms）时均落盘保存
    if (outcome.ok) {
      useAuthStore.getState().updateServerLineSpeedResult(server.id, line.id, {
        ok: true,
        maxSpeedBps: outcome.maxBytesPerSec,
        avgSpeedBps: outcome.avgBytesPerSec,
        sampleTitle: outcome.sampleTitle,
      });
    } else if (!outcome.cancelled && outcome.error) {
      useAuthStore.getState().updateServerLineSpeedResult(server.id, line.id, {
        ok: false,
        error: outcome.error,
      });
    }

    set((state) => ({
      lastOutcomeByKey: {
        ...state.lastOutcomeByKey,
        [key]: outcome,
      },
      ...(state.active?.testId === testId
        ? { active: null, progress: null }
        : {}),
    }));

    return outcome;
  };

  const stopActiveTestInternal = async (preserveClaimedSeq?: boolean) => {
    if (!preserveClaimedSeq) {
      batchRunSeq += 1;
    }
    const activeTestId = get().active?.testId;
    const extCanceller = externalSpeedTestCanceller;
    set({
      isBatchRunning: false,
      batchScope: null,
      batchIndex: 0,
      batchTotal: 0,
    });
    const tasks: Array<Promise<unknown>> = [];
    if (activeTestId) {
      tasks.push(cancelStreamSpeedTestById(activeTestId));
    }
    if (extCanceller) {
      tasks.push(Promise.resolve(extCanceller()));
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  };

  return {
    active: null,
    progress: null,
    isBatchRunning: false,
    batchScope: null,
    batchIndex: 0,
    batchTotal: 0,
    lastOutcomeByKey: {},

    stopActiveTest: async () => {
      await stopActiveTestInternal(false);
    },

    runSingleLineTest: async (server, line) => {
      // 在 await stopActiveTest 之前抢占单调序号，彻底杜绝并发调用绕过全局单任务互斥锁
      const seq = ++batchRunSeq;
      if (get().active || get().isBatchRunning || externalSpeedTestCanceller) {
        await stopActiveTestInternal(true);
      }
      const testId = createTestId();
      if (seq !== batchRunSeq) {
        return {
          testId,
          ok: false,
          cancelled: true,
          ttfbMs: 0,
          transferMs: 0,
          downloadedBytes: 0,
          avgBytesPerSec: 0,
          maxBytesPerSec: 0,
          redirected: false,
        };
      }
      const freshServer =
        useAuthStore.getState().servers.find((s) => s.id === server.id) || server;
      const freshLine =
        getServerAllLines(freshServer).find((l) => l.id === line.id) || line;
      return executeSingle(freshServer, freshLine, testId);
    },

    runBatchLinesTest: async (server, lines) => {
      if (lines.length === 0) return;
      const seq = ++batchRunSeq;
      if (get().active || get().isBatchRunning || externalSpeedTestCanceller) {
        await stopActiveTestInternal(true);
      }
      if (seq !== batchRunSeq) return;
      set({
        isBatchRunning: true,
        batchScope: `routes:${server.id}`,
        batchIndex: 0,
        batchTotal: lines.length,
      });

      try {
        for (let i = 0; i < lines.length; i++) {
          if (seq !== batchRunSeq) break;
          const freshServer = useAuthStore.getState().servers.find((s) => s.id === server.id);
          if (!freshServer) break;
          const freshLine =
            getServerAllLines(freshServer).find((l) => l.id === lines[i].id) || lines[i];
          set({ batchIndex: i + 1 });
          const testId = createTestId();
          const outcome = await executeSingle(freshServer, freshLine, testId);
          if (outcome.cancelled || seq !== batchRunSeq) break;
        }
      } finally {
        if (seq === batchRunSeq) {
          set({
            isBatchRunning: false,
            batchScope: null,
            batchIndex: 0,
            batchTotal: 0,
            active: null,
            progress: null,
          });
        }
      }
    },

    runBatchServersTest: async (servers) => {
      const validServerIds = servers
        .filter((srv) => {
          const line = getActiveServerLine(srv);
          return Boolean(line && srv.accessToken && srv.userId !== 'pending-auth');
        })
        .map((srv) => srv.id);
      if (validServerIds.length === 0) return;

      const seq = ++batchRunSeq;
      if (get().active || get().isBatchRunning || externalSpeedTestCanceller) {
        await stopActiveTestInternal(true);
      }
      if (seq !== batchRunSeq) return;
      set({
        isBatchRunning: true,
        batchScope: 'servers',
        batchIndex: 0,
        batchTotal: validServerIds.length,
      });

      try {
        for (let i = 0; i < validServerIds.length; i++) {
          if (seq !== batchRunSeq) break;
          set({ batchIndex: i + 1 });
          const freshServer = useAuthStore
            .getState()
            .servers.find((s) => s.id === validServerIds[i]);
          if (
            !freshServer ||
            !freshServer.accessToken ||
            freshServer.userId === 'pending-auth'
          ) {
            continue;
          }
          const freshLine = getActiveServerLine(freshServer);
          if (!freshLine) continue;
          const testId = createTestId();
          const outcome = await executeSingle(freshServer, freshLine, testId);
          if (outcome.cancelled || seq !== batchRunSeq) break;
        }
      } finally {
        if (seq === batchRunSeq) {
          set({
            isBatchRunning: false,
            batchScope: null,
            batchIndex: 0,
            batchTotal: 0,
            active: null,
            progress: null,
          });
        }
      }
    },
  };
});

export { PRIMARY_LINE_ID };
