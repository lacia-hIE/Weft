import assert from 'node:assert/strict';
import test from 'node:test';
import { TurnWatchdog, type TurnTimeoutReason } from '../apps/worker/src/turn-watchdog.ts';
import {
  DEFAULT_NATIVE_TURN_IDLE_TIMEOUT_MS,
  DEFAULT_NATIVE_TURN_MAX_TIMEOUT_MS,
  nativeTurnTimeoutsFor,
} from '../packages/model-provider/src/timeouts.ts';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test('TurnWatchdog fires idle timeout when no progress occurs', async () => {
  const fired: { sessionId: string; reason: TurnTimeoutReason }[] = [];
  const watchdog = new TurnWatchdog({ idleMs: 40, maxMs: 300 }, (sessionId, reason) => {
    fired.push({ sessionId, reason });
  });
  try {
    watchdog.start('s1');
    await sleep(90);
    assert.deepEqual(fired, [{ sessionId: 's1', reason: 'idle' }]);
  } finally {
    watchdog.dispose();
  }
});

test('TurnWatchdog resets idle timer on activity and enforces hard max cap', async () => {
  const fired: { sessionId: string; reason: TurnTimeoutReason }[] = [];
  const watchdog = new TurnWatchdog({ idleMs: 60, maxMs: 140 }, (sessionId, reason) => {
    fired.push({ sessionId, reason });
  }, { throttleMs: 0 });
  try {
    watchdog.start('s1');
    // Keep sending progress every 30ms — past idleMs (60ms), until maxMs (140ms) hits.
    for (let i = 0; i < 3; i++) {
      await sleep(30);
      watchdog.activity('s1');
    }
    assert.equal(fired.length, 0, 'activity should prevent idle timeout before maxMs');
    await sleep(90);
    assert.deepEqual(fired, [{ sessionId: 's1', reason: 'max' }]);
  } finally {
    watchdog.dispose();
  }
});

test('TurnWatchdog pauses both idle and max timers during user interaction waits', async () => {
  const fired: { sessionId: string; reason: TurnTimeoutReason }[] = [];
  const watchdog = new TurnWatchdog({ idleMs: 50, maxMs: 100 }, (sessionId, reason) => {
    fired.push({ sessionId, reason });
  }, { throttleMs: 0 });
  try {
    watchdog.start('s1');
    await sleep(20);
    // Overlapping pauses (e.g. concurrent approval + question) must stay paused until all resume.
    watchdog.pause('s1');
    watchdog.pause('s1');
    await sleep(130);
    assert.equal(fired.length, 0, 'paused turn must not time out while waiting for user');

    watchdog.resume('s1');
    await sleep(70);
    assert.equal(fired.length, 0, 'turn must remain paused until nested pause count reaches 0');

    watchdog.resume('s1');
    await sleep(90);
    assert.equal(fired.length, 1);
    assert.equal(fired[0]!.sessionId, 's1');
  } finally {
    watchdog.dispose();
  }
});

test('TurnWatchdog stop and dispose prevent late timeouts', async () => {
  const fired: string[] = [];
  const watchdog = new TurnWatchdog({ idleMs: 40, maxMs: 80 }, sessionId => {
    fired.push(sessionId);
  });
  watchdog.start('s1');
  watchdog.start('s2');
  watchdog.stop('s1');
  watchdog.dispose();
  await sleep(100);
  assert.deepEqual(fired, []);
});

test('nativeTurnTimeoutsFor resolves defaults, env overrides, clamping, and invalid values safely', () => {
  (globalThis as Record<string, unknown>).WEFT_VALIDATION_BUILD = false;
  assert.deepEqual(nativeTurnTimeoutsFor({}), {
    idleMs: DEFAULT_NATIVE_TURN_IDLE_TIMEOUT_MS,
    maxMs: DEFAULT_NATIVE_TURN_MAX_TIMEOUT_MS,
  });
  assert.deepEqual(
    nativeTurnTimeoutsFor({ NATIVE_TURN_IDLE_TIMEOUT_MS: '60000', NATIVE_TURN_MAX_TIMEOUT_MS: '3600000' }),
    { idleMs: 60_000, maxMs: 3_600_000 },
  );
  // Idle timeout is clamped to max timeout when larger.
  assert.deepEqual(
    nativeTurnTimeoutsFor({ NATIVE_TURN_IDLE_TIMEOUT_MS: '600000', NATIVE_TURN_MAX_TIMEOUT_MS: '120000' }),
    { idleMs: 120_000, maxMs: 120_000 },
  );
  // Invalid values fall back to defaults without throwing.
  assert.deepEqual(
    nativeTurnTimeoutsFor({ NATIVE_TURN_IDLE_TIMEOUT_MS: 'invalid', NATIVE_TURN_MAX_TIMEOUT_MS: '-1', MODEL_TURN_TIMEOUT_MS: 'invalid' }),
    { idleMs: DEFAULT_NATIVE_TURN_IDLE_TIMEOUT_MS, maxMs: DEFAULT_NATIVE_TURN_MAX_TIMEOUT_MS },
  );
});
