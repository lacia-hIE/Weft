import type { Context } from '@deepseek-ai/cordis';
import { forwardNativeWaterfalls } from '../../harness-runtime/src/remote-waterfalls.ts';
import type { InterruptRegistry, PendingInterrupt } from './interrupts.ts';

export interface WeftRuntimeBridgeOptions {
  runId: string;
  interrupts: InterruptRegistry;
  onInterruptRaised?: (interrupt: PendingInterrupt) => void;
  onStateChange?: (event: string, args: unknown[]) => void;
  timeoutMs?: number;
}

const RUNTIME_WATERFALLS = ['approval/request', 'user-questions/request'] as const;
export const RUNTIME_STATE_EVENTS = ['goal/activation-changed', 'commands/change', 'schedule/changed'] as const;

export function summarizeInterrupt(event: string, request: Record<string, unknown>): string {
  if (event === 'approval/request') {
    const command = typeof request.command === 'string' ? request.command : undefined;
    const description = typeof request.description === 'string' ? request.description : undefined;
    const tool = typeof request.toolName === 'string' ? request.toolName : typeof request.kind === 'string' ? request.kind : 'action';
    return description ?? (command ? `Approve command: ${command}` : `Approve ${tool}`);
  }
  const questions = Array.isArray(request.questions) ? request.questions : undefined;
  const first = questions?.[0] && typeof questions[0] === 'object' ? (questions[0] as { question?: unknown }).question : undefined;
  return typeof first === 'string' ? first : 'Agent requested user input';
}

/**
 * Built-in Cordis plugin bridging unmodified DSH waterfalls and state events
 * into Weft's Runtime API (AG-UI / weft-v1) without touching upstream DSH core.
 */
export function WeftRuntimeEventBridge(ctx: Context, options: WeftRuntimeBridgeOptions): void {
  forwardNativeWaterfalls(ctx, RUNTIME_WATERFALLS, {
    forward: async (eventId, event, _agentId, request) => {
      const kind = event === 'approval/request' ? 'approval' : 'question';
      try {
        const value = await options.interrupts.wait(
          {
            id: eventId,
            runId: options.runId,
            kind,
            event,
            summary: summarizeInterrupt(event, request),
            payload: request,
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          },
          undefined,
          options.onInterruptRaised,
        );
        return { kind: 'result', value };
      } catch (error) {
        return {
          kind: 'rejected',
          error: {
            name: error instanceof Error ? error.name : 'Error',
            message: error instanceof Error ? error.message : 'Interrupt failed',
          },
        };
      }
    },
    cancel: async eventId => {
      options.interrupts.cancel(eventId);
    },
  });

  if (options.onStateChange) {
    for (const name of RUNTIME_STATE_EVENTS) {
      ctx.on(name as never, ((...args: unknown[]) => {
        options.onStateChange?.(name, structuredClone(args));
      }) as never);
    }
  }
}
