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

  return {
    active: null,
    progress: null,
    isBatchRunning: false,
    batchScope: null,
    batchIndex: 0,
    batchTotal: 0,
    lastOutcomeByKey: {},

    stopActiveTest: async () => {
      batchRunSeq += 1;
      const activeTestId = get().active?.testId;
      set({
        isBatchRunning: false,
        batchScope: null,
        batchIndex: 0,
        batchTotal: 0,
      });
      if (activeTestId) {
        await cancelStreamSpeedTestById(activeTestId);
      }
    },

    runSingleLineTest: async (server, line) => {
      // 若已有其他测速任务运行中，先中止旧任务确保带宽不被抢占
      if (get().active || get().isBatchRunning) {
        await get().stopActiveTest();
      }
      const testId = createTestId();
      return executeSingle(server, line, testId);
    },

    runBatchLinesTest: async (server, lines) => {
      if (lines.length === 0) return;
      if (get().active || get().isBatchRunning) {
        await get().stopActiveTest();
      }
      const seq = ++batchRunSeq;
      set({
        isBatchRunning: true,
        batchScope: `routes:${server.id}`,
        batchIndex: 0,
        batchTotal: lines.length,
      });

      try {
        for (let i = 0; i < lines.length; i++) {
          if (seq !== batchRunSeq) break;
          set({ batchIndex: i + 1 });
          const testId = createTestId();
          const outcome = await executeSingle(server, lines[i], testId);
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
      const validTargets = servers
        .map((srv) => ({
          server: srv,
          line: getActiveServerLine(srv),
        }))
        .filter(
          (entry): entry is { server: SavedServer; line: ResolvedServerLine } =>
            Boolean(entry.line && entry.server.accessToken && entry.server.userId !== 'pending-auth')
        );
      if (validTargets.length === 0) return;

      if (get().active || get().isBatchRunning) {
        await get().stopActiveTest();
      }
      const seq = ++batchRunSeq;
      set({
        isBatchRunning: true,
        batchScope: 'servers',
        batchIndex: 0,
        batchTotal: validTargets.length,
      });

      try {
        for (let i = 0; i < validTargets.length; i++) {
          if (seq !== batchRunSeq) break;
          set({ batchIndex: i + 1 });
          const { server, line } = validTargets[i];
          const testId = createTestId();
          const outcome = await executeSingle(server, line, testId);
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
