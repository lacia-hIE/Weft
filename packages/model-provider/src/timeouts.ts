import { z } from 'zod';

// Replaced with a literal by the build. Production cannot enable validation adapters.
declare const WEFT_VALIDATION_BUILD: boolean;

export interface ModelEnvironment {
  MODEL_BACKEND?: string;
  MODEL_TURN_TIMEOUT_MS?: string;
  NATIVE_TURN_IDLE_TIMEOUT_MS?: string;
  NATIVE_TURN_MAX_TIMEOUT_MS?: string;
}

export interface TurnTimeouts {
  /** Maximum time without progress before aborting an active turn. */
  idleMs: number;
  /** Hard active wall-clock cap for a single turn (excluding paused user-interaction waits). */
  maxMs: number;
}

export const DEFAULT_TURN_TIMEOUT_MS = 180_000;
export const DEFAULT_NATIVE_TURN_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_NATIVE_TURN_MAX_TIMEOUT_MS = 1_800_000;

function optionalTimeoutMs(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parsed = z.coerce.number().int().min(min).max(max).safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function isValidationBuild(): boolean {
  return typeof WEFT_VALIDATION_BUILD !== 'undefined' && WEFT_VALIDATION_BUILD;
}

/** The whole-turn deadline for synchronous v1 turns; validation builds may shorten it for deadline tests. */
export function turnTimeoutFor(env: ModelEnvironment): number {
  return isValidationBuild() && env.MODEL_TURN_TIMEOUT_MS
    ? z.coerce.number().int().min(1).max(600_000).parse(env.MODEL_TURN_TIMEOUT_MS)
    : DEFAULT_TURN_TIMEOUT_MS;
}

/** Layered timeouts for native async sessions: inactivity stall timeout plus a hard active-time cap. */
export function nativeTurnTimeoutsFor(env: ModelEnvironment): TurnTimeouts {
  const validationCap = isValidationBuild() && env.MODEL_TURN_TIMEOUT_MS
    ? z.coerce.number().int().min(1).max(600_000).parse(env.MODEL_TURN_TIMEOUT_MS)
    : undefined;
  const maxMs = optionalTimeoutMs(env.NATIVE_TURN_MAX_TIMEOUT_MS, 1_000, 7_200_000) ?? validationCap ?? DEFAULT_NATIVE_TURN_MAX_TIMEOUT_MS;
  const rawIdleMs = optionalTimeoutMs(env.NATIVE_TURN_IDLE_TIMEOUT_MS, 1_000, 3_600_000) ?? DEFAULT_NATIVE_TURN_IDLE_TIMEOUT_MS;
  return { idleMs: Math.min(rawIdleMs, maxMs), maxMs };
}
