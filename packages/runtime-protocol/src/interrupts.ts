import { z } from 'zod';

export type InterruptKind = 'approval' | 'question';

export interface PendingInterrupt {
  id: string;
  runId: string;
  kind: InterruptKind;
  event: string;
  summary: string;
  payload: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
}

export const resumeRunSchema = z.object({
  interruptId: z.string().min(1).max(256),
  decision: z.enum(['allow', 'deny']).optional(),
  scope: z.enum(['once', 'session']).default('once'),
  answer: z.union([
    z.string().max(8000),
    z.array(z.string().max(1000)).max(32),
    z.record(z.string(), z.json()),
  ]).optional(),
}).strict();
export type ResumeRunInput = z.infer<typeof resumeRunSchema>;

export interface InterruptResolutionInput {
  decision?: 'allow' | 'deny';
  scope?: 'once' | 'session';
  answer?: unknown;
}

const DEFAULT_INTERRUPT_TIMEOUT_MS = 5 * 60 * 1000;

interface Entry {
  record: PendingInterrupt;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  cleanup(): void;
}

/**
 * Coordinates live in-flight Cordis waterfall interrupts (`approval/request`,
 * `user-questions/request`) with HTTP resume/approve/reply endpoints inside SessionDO.
 */
export class InterruptRegistry {
  private readonly pending = new Map<string, Entry>();

  list(runId?: string): PendingInterrupt[] {
    const items: PendingInterrupt[] = [];
    for (const entry of this.pending.values()) {
      if (!runId || entry.record.runId === runId) {
        items.push(structuredClone(entry.record));
      }
    }
    return items;
  }

  wait(
    input: {
      id: string;
      runId: string;
      kind: InterruptKind;
      event: string;
      summary: string;
      payload: Record<string, unknown>;
      timeoutMs?: number;
    },
    signal?: AbortSignal,
    onRaised?: (record: PendingInterrupt) => void,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Interrupt aborted'));
    }
    const timeoutMs = input.timeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
    const now = Date.now();
    const record: PendingInterrupt = {
      id: input.id,
      runId: input.runId,
      kind: input.kind,
      event: input.event,
      summary: input.summary,
      payload: input.payload,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + timeoutMs).toISOString(),
    };

    return new Promise((resolve, reject) => {
      const finish = () => {
        const entry = this.pending.get(record.id);
        if (!entry) return false;
        this.pending.delete(record.id);
        clearTimeout(entry.timer);
        entry.cleanup();
        return true;
      };

      const onAbort = () => {
        if (!finish()) return;
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Run cancelled while awaiting interrupt'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        if (!finish()) return;
        if (record.kind === 'approval') {
          resolve('denied');
        } else {
          reject(new Error('Interrupt timed out awaiting user response'));
        }
      }, timeoutMs);

      this.pending.set(record.id, {
        record,
        resolve: value => {
          if (finish()) resolve(value);
        },
        reject: error => {
          if (finish()) reject(error);
        },
        timer,
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort);
        },
      });

      onRaised?.(structuredClone(record));
    });
  }

  resolve(
    interruptId: string,
    input: InterruptResolutionInput,
    expectedRunId?: string,
  ): { ok: true; interrupt: PendingInterrupt; resolvedValue: unknown } | { ok: false; code: 'NO_PENDING_INTERRUPT' | 'INVALID_RESOLUTION'; message: string } {
    const entry = this.pending.get(interruptId);
    if (!entry || (expectedRunId && entry.record.runId !== expectedRunId)) {
      return {
        ok: false,
        code: 'NO_PENDING_INTERRUPT',
        message: `No pending interrupt "${interruptId}"${expectedRunId ? ` on run ${expectedRunId}` : ''}`,
      };
    }

    let resolvedValue: unknown;
    if (entry.record.kind === 'approval') {
      if (!input.decision) {
        return { ok: false, code: 'INVALID_RESOLUTION', message: 'Approval interrupt requires decision: "allow" | "deny"' };
      }
      resolvedValue = input.decision === 'deny'
        ? 'denied'
        : input.scope === 'session'
          ? 'allowed-session'
          : 'allowed-once';
    } else {
      if (input.answer === undefined) {
        return { ok: false, code: 'INVALID_RESOLUTION', message: 'Question interrupt requires an answer' };
      }
      resolvedValue = input.answer;
    }

    const snapshot = structuredClone(entry.record);
    entry.resolve(resolvedValue);
    return { ok: true, interrupt: snapshot, resolvedValue };
  }

  cancel(interruptId: string): void {
    const entry = this.pending.get(interruptId);
    if (!entry) return;
    entry.reject(new Error('Interrupt cancelled by caller'));
  }

  cancelRun(runId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.record.runId === runId) {
        entry.reject(new Error('Run cancelled'));
      }
    }
  }
}
