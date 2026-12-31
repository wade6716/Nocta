import {
  decideAudioRouteReloadAction,
  shouldReloadAudioOnResume,
} from './playbackStateGuard.ts';

export const DEFAULT_AUDIO_RELOAD_DEBOUNCE_MS = 250;
export const DEFAULT_AUDIO_RELOAD_RETRY_DELAYS_MS = [700, 1500] as const;
export const DEFAULT_AUDIO_RELOAD_RESUME_TIMEOUT_MS = 350;

export interface AudioRouteReloadStateSnapshot {
  isInitialized: boolean;
  isDestroyed: boolean;
  paused: boolean;
  isLoading: boolean;
  awaitingFileLoaded: boolean;
  hasAudioTrack: boolean;
  hasFirstFrame: boolean;
}

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface AudioRouteReloadControllerDeps {
  getState: () => AudioRouteReloadStateSnapshot;
  setAudioDeviceAuto: () => Promise<void>;
  reloadAudioOutputCommand: () => Promise<void>;
  restoreVolume: () => Promise<void>;
  /** 仅允许通过标量 `'string'` 查询 `current-ao`（严禁 `'node'`） */
  queryCurrentAo: () => Promise<string | null>;
  onError?: (reason: string, err: unknown) => void;
  debounceMs?: number;
  retryDelaysMs?: readonly number[];
  resumeTimeoutMs?: number;
  setTimeoutFn?: (cb: () => void, ms: number) => TimerHandle;
  clearTimeoutFn?: (handle: TimerHandle) => void;
}

/**
 * 独立封装 `libmpv` 音频路由变更（蓝牙断连/重连、插拔耳机、HFP -> A2DP 协商）下的 `ao-reload` 状态机：
 * - 通过单调递增 `seq` 隔离并发重载、切集与暂停竞态；
 * - 仅在 `ao-reload` 真正成功后清除 `pendingAudioReload`，失败或被暂停打断时自动保留以便恢复或重试；
 * - 切集后 `_currentAo` 为 `null` 时通过安全标量 `getProperty('current-ao', 'string')` 补查，防止 null AO 自愈静默失效；
 * - 恢复播放前以有界超时（默认 <= 350ms）优先等待 `ao-reload`，兼顾不吞首音节与不阻塞视频恢复。
 */
export class AudioRouteReloadController {
  private readonly deps: AudioRouteReloadControllerDeps;
  private readonly debounceMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly resumeTimeoutMs: number;
  private readonly setTimeoutFn: (cb: () => void, ms: number) => TimerHandle;
  private readonly clearTimeoutFn: (handle: TimerHandle) => void;

  private currentAo: string | null = null;
  private pendingAudioReload = false;
  private intentSeq = 0;
  private activeIntent: { kind: 'none' | 'pause' | 'resume'; token: number } = {
    kind: 'none',
    token: 0,
  };
  private inFlight = false;
  private retryForError = false;
  private debounceTimer: TimerHandle | null = null;
  private retryTimer: TimerHandle | null = null;
  private resumeRaceCancel: (() => void) | null = null;
  private seq = 0;

  constructor(deps: AudioRouteReloadControllerDeps) {
    this.deps = deps;
    this.debounceMs = deps.debounceMs ?? DEFAULT_AUDIO_RELOAD_DEBOUNCE_MS;
    this.retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_AUDIO_RELOAD_RETRY_DELAYS_MS;
    this.resumeTimeoutMs = deps.resumeTimeoutMs ?? DEFAULT_AUDIO_RELOAD_RESUME_TIMEOUT_MS;
    this.setTimeoutFn = deps.setTimeoutFn ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
    this.clearTimeoutFn = deps.clearTimeoutFn ?? ((handle) => globalThis.clearTimeout(handle));
  }

  get currentAoValue(): string | null {
    return this.currentAo;
  }

  get hasPendingAudioReload(): boolean {
    return this.pendingAudioReload;
  }

  get isInFlight(): boolean {
    return this.inFlight;
  }

  isPauseIntentPending(): boolean {
    return this.activeIntent.kind === 'pause';
  }

  isResumeTokenCurrent(token: number): boolean {
    return (
      !this.deps.getState().isDestroyed &&
      this.activeIntent.kind === 'resume' &&
      this.activeIntent.token === token
    );
  }

  onCurrentAoObserved(raw: unknown): void {
    const ao = typeof raw === 'string' ? raw.trim() : '';
    this.currentAo = ao;
    if (ao && ao.toLowerCase() !== 'null' && this.retryTimer !== null && !this.retryForError) {
      this.clearTimeoutFn(this.retryTimer);
      this.retryTimer = null;
    }
  }

  reset(): void {
    this.clearTimers();
    this.cancelResumeRace();
    this.seq += 1;
    this.intentSeq += 1;
    this.pendingAudioReload = false;
    this.activeIntent = { kind: 'none', token: 0 };
    this.inFlight = false;
    this.retryForError = false;
    this.currentAo = null;
  }

  onPauseRequested(): number {
    const token = ++this.intentSeq;
    this.activeIntent = { kind: 'pause', token };
    this.cancelResumeRace();
    const hadPendingTimer = this.clearTimers();
    if (hadPendingTimer || this.inFlight) {
      this.pendingAudioReload = true;
    }
    this.inFlight = false;
    this.seq += 1;
    return token;
  }

  onPauseSettled(token?: number): void {
    if (
      this.activeIntent.kind === 'pause' &&
      (token === undefined || this.activeIntent.token === token)
    ) {
      this.activeIntent = { kind: 'none', token: 0 };
    }
  }

  onResumeSettled(token?: number): void {
    if (
      this.activeIntent.kind === 'resume' &&
      (token === undefined || this.activeIntent.token === token)
    ) {
      this.activeIntent = { kind: 'none', token: 0 };
    }
  }

  handleAudioRouteChanged(reason = 'audio_route_changed'): void {
    const state = this.deps.getState();
    const action = decideAudioRouteReloadAction({
      isInitialized: state.isInitialized,
      isDestroyed: state.isDestroyed,
      paused: this.isEffectivelyPaused(state),
      isLoading: state.isLoading,
      awaitingFileLoaded: state.awaitingFileLoaded,
    });
    if (action === 'ignore') return;
    if (action === 'defer_until_resume') {
      this.pendingAudioReload = true;
      this.clearTimers();
      this.inFlight = false;
      this.seq += 1;
      return;
    }
    this.scheduleReload(reason);
  }

  flushPendingIfReady(reason: string): void {
    const state = this.deps.getState();
    if (
      this.pendingAudioReload &&
      !this.inFlight &&
      this.debounceTimer === null &&
      !state.isDestroyed &&
      state.isInitialized &&
      !this.isEffectivelyPaused(state) &&
      !state.isLoading &&
      !state.awaitingFileLoaded
    ) {
      this.scheduleReload(reason);
    }
  }

  /**
   * 恢复播放（`setProperty('pause', false)`）前调用：
   * 若需要重载 AO（暂停期间发生过路由变更或 `current-ao` 跌落至空/`null`），
   * 则以有界超时（默认 `<= 350ms`）等待重载，快速完成时无缝衔接首音节，慢速蓝牙握手时绝不阻塞画面恢复。
   */
  async prepareResumeBeforeUnpause(): Promise<{
    triggered: boolean;
    timedOut: boolean;
    token: number;
  }> {
    const state = this.deps.getState();
    if (!state.isInitialized || state.isDestroyed) {
      return { triggered: false, timedOut: false, token: 0 };
    }
    const token = ++this.intentSeq;
    this.activeIntent = { kind: 'resume', token };
    this.cancelResumeRace();

    if (state.isLoading || state.awaitingFileLoaded) {
      return { triggered: false, timedOut: false, token };
    }

    const runSeq = ++this.seq;
    this.inFlight = false;
    this.clearTimers();

    const needsScalarProbe =
      !this.pendingAudioReload &&
      this.currentAo === null &&
      state.hasAudioTrack &&
      state.hasFirstFrame;

    if (
      !needsScalarProbe &&
      !shouldReloadAudioOnResume({
        pendingAudioReload: this.pendingAudioReload,
        hasAudioTrack: state.hasAudioTrack,
        hasFirstFrame: state.hasFirstFrame,
        currentAo: this.currentAo,
      })
    ) {
      return { triggered: false, timedOut: false, token };
    }

    let triggered = false;
    const workPromise = (async () => {
      if (needsScalarProbe) {
        const queried = await this.refreshCurrentAoIfNull(runSeq);
        if (this.isStaleOrStopped(runSeq)) return;
        const latest = this.deps.getState();
        if (
          !shouldReloadAudioOnResume({
            pendingAudioReload: this.pendingAudioReload,
            hasAudioTrack: latest.hasAudioTrack,
            hasFirstFrame: latest.hasFirstFrame,
            currentAo: queried,
          })
        ) {
          return;
        }
      }
      if (this.isStaleOrStopped(runSeq)) return;
      triggered = true;
      await this.performReload(0, 'resume', runSeq);
    })();

    const timedOut = await this.raceWithTimeout(workPromise, this.resumeTimeoutMs);
    return { triggered, timedOut, token };
  }

  /**
   * 在 `setProperty('pause', false)` 完成之后调用：
   * 兜底捕获 `prepareResumeBeforeUnpause` 未触发重载但解暂停期间新出现的路由变更或 null AO。
   */
  async onResumeUnpaused(preResumeTriggered: boolean): Promise<void> {
    const state = this.deps.getState();
    if (!state.isInitialized || state.isDestroyed || this.isEffectivelyPaused(state)) {
      return;
    }
    if (this.inFlight || this.debounceTimer !== null) {
      return;
    }
    if (
      !preResumeTriggered &&
      shouldReloadAudioOnResume({
        pendingAudioReload: this.pendingAudioReload,
        hasAudioTrack: state.hasAudioTrack,
        hasFirstFrame: state.hasFirstFrame,
        currentAo: this.currentAo,
      })
    ) {
      this.clearTimers();
      await this.performReload(0, 'resume-post-unpause');
    }
  }

  private isEffectivelyPaused(state: AudioRouteReloadStateSnapshot): boolean {
    return (
      (state.paused && this.activeIntent.kind !== 'resume') ||
      this.activeIntent.kind === 'pause'
    );
  }

  private isStaleOrStopped(expectedSeq: number): boolean {
    const state = this.deps.getState();
    return (
      state.isDestroyed ||
      !state.isInitialized ||
      expectedSeq !== this.seq ||
      this.isEffectivelyPaused(state)
    );
  }

  private restorePendingIfPausedInterrupt(): void {
    const state = this.deps.getState();
    if (
      !state.isDestroyed &&
      !state.isLoading &&
      !state.awaitingFileLoaded &&
      (state.paused || this.activeIntent.kind === 'pause')
    ) {
      this.pendingAudioReload = true;
    }
  }

  private clearTimers(): boolean {
    let hadPendingTimer = false;
    if (this.debounceTimer !== null) {
      this.clearTimeoutFn(this.debounceTimer);
      this.debounceTimer = null;
      hadPendingTimer = true;
    }
    if (this.retryTimer !== null) {
      this.clearTimeoutFn(this.retryTimer);
      this.retryTimer = null;
      this.retryForError = false;
      hadPendingTimer = true;
    }
    return hadPendingTimer;
  }

  private cancelResumeRace(): void {
    if (this.resumeRaceCancel) {
      const cancel = this.resumeRaceCancel;
      this.resumeRaceCancel = null;
      cancel();
    }
  }

  private async raceWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
    if (timeoutMs <= 0) {
      return true;
    }
    this.cancelResumeRace();
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: TimerHandle | null = null;

      const finish = (timedOut: boolean) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          this.clearTimeoutFn(timer);
          timer = null;
        }
        if (this.resumeRaceCancel === onCancel) {
          this.resumeRaceCancel = null;
        }
        resolve(timedOut);
      };

      const onCancel = () => finish(false);
      this.resumeRaceCancel = onCancel;

      timer = this.setTimeoutFn(() => {
        timer = null;
        finish(true);
      }, timeoutMs);

      promise.then(
        () => finish(false),
        () => finish(false)
      );
    });
  }

  private async refreshCurrentAoIfNull(expectedSeq: number): Promise<string | null> {
    if (this.currentAo !== null) {
      return this.currentAo;
    }
    try {
      const raw = await this.deps.queryCurrentAo();
      if (this.isStaleOrStopped(expectedSeq)) {
        return this.currentAo;
      }
      if (raw !== null) {
        this.currentAo = raw.trim();
      }
    } catch {
      // 忽略探测异常
    }
    return this.currentAo;
  }

  private scheduleReload(reason: string, delayMs = this.debounceMs): void {
    this.clearTimers();
    this.inFlight = false;
    this.seq += 1;
    const seq = this.seq;
    this.debounceTimer = this.setTimeoutFn(() => {
      this.debounceTimer = null;
      const state = this.deps.getState();
      if (state.isDestroyed || !state.isInitialized || seq !== this.seq) {
        return;
      }
      if (this.isEffectivelyPaused(state)) {
        this.pendingAudioReload = true;
        return;
      }
      void this.performReload(0, reason, seq);
    }, delayMs);
  }

  private async performReload(
    retryAttempt: number,
    reason: string,
    expectedSeq?: number
  ): Promise<void> {
    const initialState = this.deps.getState();
    if (initialState.isDestroyed || !initialState.isInitialized) return;
    if (this.isEffectivelyPaused(initialState)) {
      this.pendingAudioReload = true;
      return;
    }
    const seq = expectedSeq ?? ++this.seq;
    if (seq !== this.seq) return;

    this.inFlight = true;
    let reloadSucceeded = false;
    try {
      await this.deps.setAudioDeviceAuto();
      if (this.isStaleOrStopped(seq)) {
        this.restorePendingIfPausedInterrupt();
        return;
      }

      await this.deps.reloadAudioOutputCommand();
      if (this.isStaleOrStopped(seq)) {
        this.restorePendingIfPausedInterrupt();
        return;
      }

      this.pendingAudioReload = false;
      reloadSucceeded = true;
      await this.deps.restoreVolume();
    } catch (err) {
      if (!this.deps.getState().isDestroyed && seq === this.seq) {
        this.pendingAudioReload = true;
      }
      this.deps.onError?.(reason, err);
    } finally {
      if (seq === this.seq) {
        this.inFlight = false;
      }
    }

    const postState = this.deps.getState();
    if (
      postState.isDestroyed ||
      !postState.isInitialized ||
      this.isEffectivelyPaused(postState) ||
      seq !== this.seq ||
      retryAttempt >= this.retryDelaysMs.length
    ) {
      return;
    }

    // 蓝牙重连后 HFP -> A2DP 协商可能滞后 0.5~1.5s，若重试窗口内仍跌落至 null/空 AO 或上次 ao-reload 抛出瞬时异常则补一次重载
    const retryDelay = this.retryDelaysMs[retryAttempt];
    if (this.retryTimer !== null) {
      this.clearTimeoutFn(this.retryTimer);
    }
    this.retryForError = !reloadSucceeded;
    this.retryTimer = this.setTimeoutFn(() => {
      this.retryTimer = null;
      const wasErrorRetry = this.retryForError;
      this.retryForError = false;
      void this.handleRetryTimerFired(retryAttempt, reason, seq, wasErrorRetry);
    }, retryDelay);
  }

  private async handleRetryTimerFired(
    retryAttempt: number,
    reason: string,
    seq: number,
    wasErrorRetry: boolean
  ): Promise<void> {
    const state = this.deps.getState();
    if (state.isDestroyed || !state.isInitialized || seq !== this.seq) {
      return;
    }
    if (this.isEffectivelyPaused(state)) {
      if (wasErrorRetry) {
        this.pendingAudioReload = true;
      }
      return;
    }

    if (wasErrorRetry) {
      await this.performReload(retryAttempt + 1, `${reason}:retry-${retryAttempt + 1}`, seq);
      return;
    }

    if (!state.hasAudioTrack) {
      return;
    }

    const currentAo = await this.refreshCurrentAoIfNull(seq);
    if (this.isStaleOrStopped(seq) || currentAo === null) {
      return;
    }

    const ao = currentAo.trim().toLowerCase();
    if (ao === '' || ao === 'null') {
      await this.performReload(retryAttempt + 1, `${reason}:retry-${retryAttempt + 1}`, seq);
    }
  }
}
