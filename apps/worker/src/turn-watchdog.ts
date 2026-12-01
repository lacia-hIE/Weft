import type { TurnTimeouts } from '../../../packages/model-provider/src/index.ts';

export type TurnTimeoutReason = 'idle' | 'max';

interface WatchState {
  startedAt: number;
  remainingMaxMs: number;
  pausedCount: number;
  lastActivityAt: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  maxTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface TurnWatchdogOptions {
  /** Minimum interval between idle timer resets for streaming activity. */
  throttleMs?: number;
  now?: () => number;
}

/**
 * Per-session layered turn watchdog:
 * - Resets the inactivity (`idle`) timer whenever the session makes progress.
 * - Tracks a hard active-time (`max`) cap across the whole turn.
 * - Pauses both timers while waiting on user input (questions / approvals).
 */
export class TurnWatchdog {
  private readonly states = new Map<string, WatchState>();
  private readonly throttleMs: number;
  private readonly now: () => number;

  constructor(
    private readonly timeouts: TurnTimeouts,
    private readonly onTimeout: (sessionId: string, reason: TurnTimeoutReason) => void,
    options: TurnWatchdogOptions = {},
  ) {
    this.throttleMs = options.throttleMs ?? Math.min(1_000, Math.floor(timeouts.idleMs / 4));
    this.now = options.now ?? (() => Date.now());
  }

  start(sessionId: string): void {
    this.stop(sessionId);
    const current = this.now();
    const state: WatchState = {
      startedAt: current,
      remainingMaxMs: this.timeouts.maxMs,
      pausedCount: 0,
      lastActivityAt: current,
      idleTimer: undefined,
      maxTimer: undefined,
    };
    this.states.set(sessionId, state);
    this.arm(sessionId, state);
  }

  activity(sessionId: string, force = false): void {
    const state = this.states.get(sessionId);
    if (!state || state.pausedCount > 0) return;
    const current = this.now();
    if (!force && this.throttleMs > 0 && current - state.lastActivityAt < this.throttleMs) return;
    state.lastActivityAt = current;
    if (state.idleTimer !== undefined) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => this.fire(sessionId, 'idle'), this.timeouts.idleMs);
  }

  pause(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    state.pausedCount += 1;
    if (state.pausedCount === 1) {
      state.remainingMaxMs = Math.max(0, state.remainingMaxMs - (this.now() - state.startedAt));
      this.clearTimers(state);
    }
  }

  resume(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state || state.pausedCount === 0) return;
    state.pausedCount -= 1;
    if (state.pausedCount === 0) {
      const current = this.now();
      state.startedAt = current;
      state.lastActivityAt = current;
      this.arm(sessionId, state);
    }
  }

  stop(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    this.clearTimers(state);
    this.states.delete(sessionId);
  }

  dispose(): void {
    for (const state of this.states.values()) this.clearTimers(state);
    this.states.clear();
  }

  private arm(sessionId: string, state: WatchState): void {
    this.clearTimers(state);
    const maxDelay = Math.max(1, state.remainingMaxMs);
    state.idleTimer = setTimeout(() => this.fire(sessionId, 'idle'), this.timeouts.idleMs);
    state.maxTimer = setTimeout(() => this.fire(sessionId, 'max'), maxDelay);
  }

  private clearTimers(state: WatchState): void {
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
    if (state.maxTimer !== undefined) {
      clearTimeout(state.maxTimer);
      state.maxTimer = undefined;
    }
  }

  private fire(sessionId: string, reason: TurnTimeoutReason): void {
    if (!this.states.has(sessionId)) return;
    this.stop(sessionId);
    this.onTimeout(sessionId, reason);
  }
}
