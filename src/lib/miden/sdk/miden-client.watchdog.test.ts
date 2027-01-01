/**
 * Issue #775: a WASM trap aborts a wasm-bindgen future WITHOUT settling its JS
 * promise, so `withWasmClientLock`'s `finally` never runs and the mutex wedges
 * forever. These suites cover the two recovery mechanisms (lock-hold watchdog,
 * realm 'error' fast path) and the poisoned-client dispose/recreate that must
 * follow. Fake timers throughout - the watchdog ceiling is 5 minutes.
 */
import { isLockedError } from 'lib/miden/transaction/helper';
import { __resetBackgroundTimeForTest, initBackgroundTimeTracking } from 'lib/mobile/background-time';
import { installHiddenDocument, type HiddenDocument } from 'lib/mobile/testing/hidden-document';

import {
  __resetRecoveryCooldownForTests,
  assertWasmHoldCurrent,
  getCurrentWasmLockHold,
  isWasmClientBusy,
  tryWithWasmClientLock,
  WasmLockHold,
  withWasmClientLock,
  withWasmLockWatchdogPaused,
  yieldWasmClientLock
} from './miden-client';
import { isLockEvictedError } from './sdk-error-code';
import {
  isLockWatchdogEviction,
  isWasmClientPoisonedError,
  poisonReasonOf,
  WASM_LOCK_MIN_WATCHDOG_MS,
  WASM_LOCK_PAUSED_WATCHDOG_MS,
  WASM_LOCK_SYNC_WATCHDOG_MS,
  WASM_LOCK_WATCHDOG_MS,
  WasmClientPoisonedError
} from './wasm-client-poison';

/**
 * Attach a rejection expectation NOW - so the eviction's rejection always has
 * a handler - while letting the test drive timers before awaiting the outcome.
 */
function expectRejection(promise: Promise<unknown>, match: Record<string, unknown>): Promise<void> {
  return expect(promise).rejects.toMatchObject(match);
}

/** Dispatch a realm ErrorEvent shaped like a genuine main-realm WASM trap. */
function dispatchTrapEvent(): void {
  window.dispatchEvent(
    new ErrorEvent('error', {
      error: new WebAssembly.RuntimeError('unreachable'),
      message: 'Uncaught RuntimeError: unreachable'
    })
  );
}

describe('wasm lock watchdog', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    // Drop any recovery stamp left by an earlier test, so its cooldown cannot
    // suppress this test's trap. Fake timers restart the monotonic clock at 0
    // on every install, which puts a prior stamp in this test's future.
    __resetRecoveryCooldownForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('evicts a never-settling holder at the ceiling so the next acquirer runs, rejecting it with a named error', async () => {
    const first = withWasmClientLock(() => new Promise<never>(() => {}));
    let firstErr: unknown;
    void first.catch(e => {
      firstErr = e;
    });
    const firstRejects = expectRejection(first, {
      name: 'WasmClientPoisonedError',
      reason: 'watchdog'
    });

    let ran = false;
    const second = withWasmClientLock(async () => {
      ran = true;
    });

    await jest.advanceTimersByTimeAsync(300_000);

    expect(ran).toBe(true);
    await firstRejects;
    expect(isLockEvictedError(firstErr)).toBe(true);
    expect(isLockWatchdogEviction(firstErr)).toBe(true);
    await second;
  });

  it('notifies the holder owner before an eviction rejects its lock operation', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const onEvicted = jest.fn();
    const options = { watchdogMs: WASM_LOCK_MIN_WATCHDOG_MS, onEvicted };
    const wedged = withWasmClientLock(() => new Promise<never>(() => {}), options);
    const wedgedRejects = expectRejection(wedged, {
      name: 'WasmClientPoisonedError',
      reason: 'watchdog'
    });

    try {
      await jest.advanceTimersByTimeAsync(WASM_LOCK_MIN_WATCHDOG_MS);
      await wedgedRejects;

      expect(onEvicted).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a paused hold is relaxed, not unwatched: it survives the normal ceiling and is evicted at the paused one', async () => {
    // Stopping the clock outright made the backstop optional exactly where a
    // trap is most likely, and on the realms whose traps the listener cannot see
    // (the SDK method worker swallows one into a never-settling request) that
    // left the wedge permanent - the pre-#775 failure mode, reached through the
    // fix's own escape hatch.
    const wedged = withWasmClientLock(async () => {
      await withWasmLockWatchdogPaused(() => new Promise<never>(() => {}));
    });
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    let successorRan = false;
    const successor = withWasmClientLock(async () => {
      successorRan = true;
    });

    // Well past the normal ceiling: a genuinely slow sign or local prove must
    // still be waiting, untouched.
    await jest.advanceTimersByTimeAsync(600_000);
    expect(successorRan).toBe(false);
    expect(isWasmClientBusy()).toBe(true);

    // Past the paused ceiling: the wedge is bounded after all.
    await jest.advanceTimersByTimeAsync(1_300_000);
    await wedgedRejects;
    await successor;
    expect(successorRan).toBe(true);
  });

  it('closing a pause puts the hold back on the NORMAL ceiling', async () => {
    let releasePause!: () => void;
    const pauseGate = new Promise<void>(resolve => {
      releasePause = resolve;
    });
    const wedged = withWasmClientLock(async () => {
      await withWasmLockWatchdogPaused(() => pauseGate);
      await new Promise<never>(() => {});
    });
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(0);
    releasePause();
    await jest.advanceTimersByTimeAsync(0);

    // The post-pause remainder gets the 5-minute ceiling, not the 30-minute one.
    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  it('a nested pause does not push the paused ceiling out on every open', async () => {
    // Re-arming per bracket would let a flow that opens brackets in a loop keep
    // resetting the bound, restoring the old stop-the-clock behaviour.
    let openInner!: () => void;
    const innerGate = new Promise<void>(resolve => {
      openInner = resolve;
    });
    const wedged = withWasmClientLock(async () => {
      await withWasmLockWatchdogPaused(async () => {
        await innerGate;
        await withWasmLockWatchdogPaused(() => new Promise<never>(() => {}));
      });
    });
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    // Spend most of the paused ceiling inside the OUTER bracket, then open the
    // inner one.
    await jest.advanceTimersByTimeAsync(1_200_000);
    openInner();
    await jest.advanceTimersByTimeAsync(0);

    // The inner bracket must not have restarted the 1.8M ceiling.
    await jest.advanceTimersByTimeAsync(600_001);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  it('grants the post-pause finishing slice ONCE per hold, so a bracket loop cannot run unwatched forever', async () => {
    // A hold that has already spent its whole running budget gets one 30 s
    // slice when a bracket closes, so it is not evicted the instant it comes
    // back. Renewing that slice at every close would hand a flow that loops
    // over short brackets an unbounded unwatched life - the wedge shape #775 is
    // about, with the backstop switched off.
    let openBracket!: () => void;
    const gate = new Promise<void>(resolve => {
      openBracket = resolve;
    });
    const wedged = withWasmClientLock(async () => {
      // Burn the whole normal budget running, then take a bracket.
      await gate;
      // Two closes in a row: the first earns the grace, the second must not.
      await withWasmLockWatchdogPaused(async () => {});
      await new Promise(resolve => setTimeout(resolve, 25_000));
      await withWasmLockWatchdogPaused(async () => {});
      await new Promise<never>(() => {});
    });
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    // 299 s of running time: still inside the 300 s ceiling, 1 s of budget left.
    await jest.advanceTimersByTimeAsync(299_000);
    expect(isWasmClientBusy()).toBe(true);
    openBracket();
    // The first close finds 1 s left - under the slice - so it grants the one
    // grace: the ledger is rewritten to "30 s remaining". 25 s of that is spent
    // in the sleep below, leaving 5 s.
    await jest.advanceTimersByTimeAsync(25_000);
    expect(isWasmClientBusy()).toBe(true);
    // The second close re-arms on that 5 s REMAINDER rather than granting a
    // fresh 30 s. So the hold dies at 5 s, not at 30 - which is what stops a
    // flow looping over brackets from living forever unwatched.
    await jest.advanceTimersByTimeAsync(4_999);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  it('never double-releases: a waiter woken by recovery is not overlapped by a later acquirer', async () => {
    const wedged = withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError' });

    let releaseA!: () => void;
    const aGate = new Promise<void>(resolve => {
      releaseA = resolve;
    });
    let aRunning = false;
    let overlapped = false;
    const a = withWasmClientLock(async () => {
      aRunning = true;
      await aGate;
      aRunning = false;
    });

    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;
    expect(aRunning).toBe(true);

    // If the evicted holder's finally released a second time, C would start
    // while A still holds the lock.
    const c = withWasmClientLock(async () => {
      if (aRunning) overlapped = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(aRunning).toBe(true);
    expect(overlapped).toBe(false);

    releaseA();
    await a;
    await c;
    expect(overlapped).toBe(false);
  });

  it('produces an error that the transaction loop will Fail, not requeue as a locked-vault defer', () => {
    expect(isLockedError(new WasmClientPoisonedError('watchdog'))).toBe(false);
    expect(isLockedError(new WasmClientPoisonedError('realm-error', new WebAssembly.RuntimeError('unreachable')))).toBe(
      false
    );
  });

  it.each([
    ["the SDK's own wording", 'Client not initialized'],
    ['a vault-shaped trap text', 'wallet is locked'],
    ['and the third pattern too', 'vault is unavailable']
  ])('keeps a locked-vault phrase in the CAUSE out of its own message - %s', (_why, causeText) => {
    // The realm listener hands the trap through as `cause`, and a trap's text is
    // not ours. `isLockedError` reads the error's own message and means DEFER:
    // leave the row Queued and retry after unlock. That is safe only because a
    // locked vault is strictly pre-submit - the one thing an eviction is not, so
    // a match here would requeue a send whose abandoned pipeline can still pay.
    const poisoned = new WasmClientPoisonedError('realm-error', new WebAssembly.RuntimeError(causeText));

    expect(poisoned.message).not.toContain(causeText);
    expect(isLockedError(poisoned)).toBe(false);
    // The trap is still recoverable for a human, just not through the message.
    expect(poisoned.cause).toBeInstanceOf(WebAssembly.RuntimeError);
    expect((poisoned.cause as Error).message).toBe(causeText);
  });

  it('reads the poison reason off a hostile value without letting a throwing accessor escape', () => {
    // Used by the offscreen catch that builds the IPC failure reply, where a
    // throw would mean the SW never gets a reply at all and waits out its
    // deadline instead.
    expect(poisonReasonOf(new WasmClientPoisonedError('watchdog'))).toBe('watchdog');
    const hostile = {
      name: 'WasmClientPoisonedError',
      get reason(): string {
        throw new Error('accessor from a foreign realm');
      }
    };
    expect(poisonReasonOf(hostile)).toBeUndefined();
    // An unrecognized reason is dropped rather than forwarded onto the wire.
    expect(poisonReasonOf({ reason: 'something-else' })).toBeUndefined();
    expect(poisonReasonOf(null)).toBeUndefined();
  });

  it('names the cause class in its message, and refuses an unrecognized name', () => {
    expect(new WasmClientPoisonedError('realm-error', new WebAssembly.RuntimeError('unreachable')).message).toContain(
      'RuntimeError'
    );
    const odd = new Error('boom');
    odd.name = 'wallet is locked';
    expect(new WasmClientPoisonedError('realm-error', odd).message).toContain('unrecognized error name');
    expect(isLockedError(new WasmClientPoisonedError('realm-error', odd))).toBe(false);
  });
});

describe('per-hold watchdog ceiling (issue #777)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    // Drop any recovery stamp left by an earlier test, so its cooldown cannot
    // suppress this test's trap. Fake timers restart the monotonic clock at 0
    // on every install, which puts a prior stamp in this test's future.
    __resetRecoveryCooldownForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // The sync ceiling has to sit strictly inside the clamp's range or the option
  // silently becomes a no-op: above the default it is clamped back DOWN to the
  // default (so the sync path would quietly return to the 5-minute last resort
  // #777 exists to avoid), below the minimum slice it is clamped back UP. Every
  // test below drives its timings off the constant, so this is the one place
  // that pins the constant itself as usable.
  it('the sync ceiling is a genuinely tighter bound than the default, and survives the clamp', () => {
    expect(WASM_LOCK_SYNC_WATCHDOG_MS).toBeGreaterThanOrEqual(WASM_LOCK_MIN_WATCHDOG_MS);
    expect(WASM_LOCK_SYNC_WATCHDOG_MS).toBeLessThan(WASM_LOCK_WATCHDOG_MS);
  });

  it('evicts a never-settling holder at ITS OWN ceiling, well before the 5-minute default', async () => {
    // The mobile idle sync takes the lock every 3 s with no bound of its own;
    // a parked sync should be recovered on the sync's ceiling, not the
    // last-resort 5-minute one. Driven off the constant the sync sites pass, so
    // the chain "the site's ceiling is the ceiling the lock enforces" is what is
    // pinned - a hardcoded 120_000 here would keep passing after the constant
    // moved, leaving the plumbing tests asserting a number nothing enforces.
    const wedged = withWasmClientLock(() => new Promise<never>(() => {}), {
      watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS
    });
    const wedgedRejects = expectRejection(wedged, {
      name: 'WasmClientPoisonedError',
      reason: 'watchdog'
    });

    let ran = false;
    const second = withWasmClientLock(async () => {
      ran = true;
    });

    // One tick under the custom ceiling: still merely slow, not wedged.
    await jest.advanceTimersByTimeAsync(WASM_LOCK_SYNC_WATCHDOG_MS - 1);
    expect(isWasmClientBusy()).toBe(true);
    expect(ran).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await wedgedRejects;
    await second;
    expect(ran).toBe(true);
  });

  it('the custom ceiling is holder-scoped - the next hold is back on the default', async () => {
    await withWasmClientLock(async () => 'quick', { watchdogMs: 45_000 });

    const wedged = withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    // Past the earlier hold's custom ceiling: the default holder must survive.
    await jest.advanceTimersByTimeAsync(45_000);
    expect(isWasmClientBusy()).toBe(true);

    await jest.advanceTimersByTimeAsync(255_000);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  it('a pause bracket still relaxes a custom-ceiling hold to the shared paused ceiling', async () => {
    // No sync site opens a pause bracket today, but the option must not turn
    // the relaxed ceiling OFF for whoever combines them next - the pre-#775
    // wedge reached through an escape hatch, again.
    const wedged = withWasmClientLock(
      async () => {
        await withWasmLockWatchdogPaused(() => new Promise<never>(() => {}));
      },
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS }
    );
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    // Far past the custom ceiling: the paused hold must still be waiting.
    await jest.advanceTimersByTimeAsync(600_000);
    expect(isWasmClientBusy()).toBe(true);

    // The paused ceiling still bounds it.
    await jest.advanceTimersByTimeAsync(1_200_000);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  it('the post-pause finishing slice is charged against the CUSTOM ceiling, not the default', async () => {
    // A hold that burned its whole custom budget inside a bracket must come
    // back to at most the one 30 s slice - reading the DEFAULT constant here
    // would hand it 300 s minus spent time instead, quietly widening the bound
    // the caller asked for.
    //
    // The slice's LENGTH alone cannot prove that, because the grace branch pins
    // it to `WASM_LOCK_MIN_WATCHDOG_MS` either way; what the custom ceiling
    // decides is the LEDGER the branch writes back, and that only becomes
    // observable at the hold's next transition. So this drives a SECOND bracket
    // afterwards and asserts the re-arm lands on the unspent remainder of the
    // grace. Charging the default instead banks ~270 s against a 120 s budget,
    // and the second close re-arms at `max(negative, 0)` - an eviction on the
    // next macrotask, which is precisely the bug the grace's ledger write-back
    // was added to fix, reintroduced for custom ceilings only.
    const midGraceMs = 25_000;
    const remainderMs = WASM_LOCK_MIN_WATCHDOG_MS - midGraceMs;
    let openBracket!: () => void;
    const gate = new Promise<void>(resolve => {
      openBracket = resolve;
    });
    let reopenBracket!: () => void;
    const secondGate = new Promise<void>(resolve => {
      reopenBracket = resolve;
    });
    const wedged = withWasmClientLock(
      async () => {
        await gate;
        await withWasmLockWatchdogPaused(async () => {});
        await secondGate;
        await withWasmLockWatchdogPaused(async () => {});
        await new Promise<never>(() => {});
      },
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS }
    );
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    // Burn all but 1 s of the running budget, then bracket-close with 1 s left.
    await jest.advanceTimersByTimeAsync(WASM_LOCK_SYNC_WATCHDOG_MS - 1_000);
    expect(isWasmClientBusy()).toBe(true);
    openBracket();
    // The close grants the one 30 s slice (1 s remaining < the slice).
    await jest.advanceTimersByTimeAsync(midGraceMs);
    expect(isWasmClientBusy()).toBe(true);

    // Spend part of the slice, then transition again. The re-arm must see only
    // what is LEFT of the grace - not a fresh slice, and not a negative budget.
    reopenBracket();
    await jest.advanceTimersByTimeAsync(remainderMs - 1);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });
});

describe('watchdog ceiling clamp (issue #777)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    __resetRecoveryCooldownForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('refuses to WIDEN the last-resort ceiling - an over-large request is clamped to the default', async () => {
    // The whole point of the option is to tighten the backstop. Honouring a
    // larger value would hand out longer unwatched holds than #775's ceiling
    // allows - the pre-#775 wedge reached through the fix's own escape hatch,
    // which is exactly what the paused ceiling refuses to do by design.
    const wedged = withWasmClientLock(() => new Promise<never>(() => {}), {
      watchdogMs: WASM_LOCK_WATCHDOG_MS * 3
    });
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(WASM_LOCK_WATCHDOG_MS - 1);
    expect(isWasmClientBusy()).toBe(true);

    await jest.advanceTimersByTimeAsync(1);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  // There is deliberately NO test that a below-minimum request simply gets a
  // 30 s timer. Unclamped, a sub-slice ceiling fell into `armWatchdogFor`'s
  // grace branch on the FIRST arm, which pins the ceiling at the slice anyway -
  // so the eviction lands at 30 s either way and the assertion cannot fail.
  // That invisibility WAS the bug; the test below pins its actual consequence.
  it('a below-minimum hold keeps its finishing slice: the grace is still unspent when a bracket closes', async () => {
    // The consequence the clamp exists for. Clamped, this hold reaches its
    // first bracket with `graceUsed` false, so the close grants the slice.
    // Unclamped it arrives with the grace already spent at hold start and a
    // ledger past the ceiling, and the close evicts it on the next macrotask.
    let openBracket!: () => void;
    const gate = new Promise<void>(resolve => {
      openBracket = resolve;
    });
    const wedged = withWasmClientLock(
      async () => {
        await gate;
        await withWasmLockWatchdogPaused(async () => {});
        await new Promise<never>(() => {});
      },
      { watchdogMs: 1_000 }
    );
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    // Burn all but 1 s of the clamped budget BEFORE the bracket opens, so the
    // whole 29 s is unpaused time and the bracket itself is empty.
    await jest.advanceTimersByTimeAsync(WASM_LOCK_MIN_WATCHDOG_MS - 1_000);
    expect(isWasmClientBusy()).toBe(true);
    openBracket();

    // The close must grant a full slice, not evict immediately.
    await jest.advanceTimersByTimeAsync(WASM_LOCK_MIN_WATCHDOG_MS - 1);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['zero', 0],
    ['negative', -5_000]
  ])('treats a non-finite or non-positive ceiling (%s) as no request at all', async (_label, watchdogMs) => {
    // Unclamped, `NaN` survived into the ledger and reached `setTimeout(fn,
    // NaN)` at the next transition - which fires on the next macrotask, so a
    // healthy holder was evicted instantly and its client replaced. `Infinity`
    // coerces the same way. Both must fall back to the default ceiling.
    const wedged = withWasmClientLock(() => new Promise<never>(() => {}), { watchdogMs });
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    // Well past every slice boundary, and past the sync ceiling: only the
    // default may evict this hold.
    await jest.advanceTimersByTimeAsync(WASM_LOCK_WATCHDOG_MS - 1);
    expect(isWasmClientBusy()).toBe(true);

    await jest.advanceTimersByTimeAsync(1);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });
});

describe('assertWasmHoldCurrent (#788 follow-up)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    __resetRecoveryCooldownForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('passes silently while the hold still owns the mutex', async () => {
    await withWasmClientLock(async hold => {
      expect(() => assertWasmHoldCurrent(hold, 'mid-flow')).not.toThrow();
    });
  });

  it('throws the poison error, naming the site, once the hold has been evicted', async () => {
    let capturedHold: WasmLockHold | null = null;
    const wedged = withWasmClientLock(hold => {
      capturedHold = hold;
      return new Promise<never>(() => {});
    });
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;

    // The abandoned flow re-checks before its next WASM call and must refuse:
    // the mutex belongs to somebody else now.
    let thrown: unknown;
    try {
      assertWasmHoldCurrent(capturedHold!, 'after the account read');
    } catch (e) {
      thrown = e;
    }
    expect(isWasmClientPoisonedError(thrown)).toBe(true);
    expect(isLockEvictedError(thrown)).toBe(true);
    expect(isLockWatchdogEviction(thrown)).toBe(false);
    expect(((thrown as Error).cause as Error).message).toBe('operation abandoned after the account read');

    // A callee with several re-checks forwards its step, which follows the caller's label.
    let stepped: unknown;
    try {
      assertWasmHoldCurrent(capturedHold!, 'inside the claimable-notes read', 'after the reader build');
    } catch (e) {
      stepped = e;
    }
    expect(((stepped as Error).cause as Error).message).toBe(
      'operation abandoned inside the claimable-notes read, after the reader build'
    );
  });
});

describe('realm error fast path', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    // Drop any recovery stamp left by an earlier test, so its cooldown cannot
    // suppress this test's trap. Fake timers restart the monotonic clock at 0
    // on every install, which puts a prior stamp in this test's future.
    __resetRecoveryCooldownForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('an unrelated (non-trap) realm error leaves the holder alone', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const first = withWasmClientLock(() => gate);
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(
      new ErrorEvent('error', {
        error: new TypeError('Cannot read properties of undefined'),
        message: "Uncaught TypeError: Cannot read properties of undefined (reading 'foo')"
      })
    );
    await jest.advanceTimersByTimeAsync(0);

    releaseGate();
    await expect(first).resolves.toBeUndefined();
  });

  it('an uncaught WASM-trap-shaped realm error evicts the holder immediately, without waiting for the watchdog', async () => {
    let firstErr: unknown;
    const first = withWasmClientLock(() => new Promise<never>(() => {})).catch(e => {
      firstErr = e;
      throw e;
    });
    const firstRejects = expectRejection(first, {
      name: 'WasmClientPoisonedError',
      reason: 'realm-error'
    });

    let ran = false;
    const second = withWasmClientLock(async () => {
      ran = true;
    });

    // Let `first` actually take the lock (acquire resolves on a microtask) -
    // a real trap fires while the holder's operation is running.
    await jest.advanceTimersByTimeAsync(0);

    dispatchTrapEvent();
    // Flush microtasks only - zero timer time passes, proving detection does
    // not depend on the watchdog ceiling.
    await jest.advanceTimersByTimeAsync(0);

    expect(ran).toBe(true);
    await firstRejects;
    expect(isLockWatchdogEviction(firstErr)).toBe(false);
    await second;
  });

  it('detects a worker-propagated trap that arrives with only a message, no error object', async () => {
    const first = withWasmClientLock(() => new Promise<never>(() => {}));
    const firstRejects = expectRejection(first, {
      name: 'WasmClientPoisonedError',
      reason: 'realm-error'
    });
    await jest.advanceTimersByTimeAsync(0);

    // A trap inside the SDK's method worker loses the error object crossing the
    // worker boundary - only the message survives.
    window.dispatchEvent(new ErrorEvent('error', { message: 'Uncaught RuntimeError: unreachable' }));
    await jest.advanceTimersByTimeAsync(0);

    expect(isWasmClientBusy()).toBe(false);
    await firstRejects;
  });

  it('detects a trap reported only by its .wasm filename', async () => {
    const first = withWasmClientLock(() => new Promise<never>(() => {}));
    const firstRejects = expectRejection(first, {
      name: 'WasmClientPoisonedError',
      reason: 'realm-error'
    });
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(
      new ErrorEvent('error', { message: 'Script error.', filename: 'https://wallet/miden_client_web.wasm' })
    );
    await jest.advanceTimersByTimeAsync(0);

    expect(isWasmClientBusy()).toBe(false);
    await firstRejects;
  });

  it('ignores a benign error that merely mentions wasm in its message', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const first = withWasmClientLock(() => gate);
    await jest.advanceTimersByTimeAsync(0);

    // On mobile the whole React app shares the realm - an unrelated error that
    // happens to say "wasm" must not evict a healthy holder.
    window.dispatchEvent(
      new ErrorEvent('error', {
        error: new Error('failed to load wasm module bundle'),
        message: 'Uncaught Error: failed to load wasm module bundle'
      })
    );
    await jest.advanceTimersByTimeAsync(0);

    releaseGate();
    await expect(first).resolves.toBeUndefined();
  });

  it.each([
    ['this codebase says "unreachable" for connectivity, not for traps', 'Uncaught Error: node unreachable'],
    ['a guardian outage reads the same way', 'Uncaught Error: guardian unreachable'],
    ['so does the prover banner', 'Uncaught Error: prover unreachable']
  ])('ignores a benign error whose message merely contains "unreachable" - %s', async (_why, message) => {
    // The predicate used to match the bare word `unreachable`, which fires on
    // this app's own connectivity wording - and on mobile the whole React app
    // shares this realm. A false positive is expensive: it evicts a healthy
    // holder and disposes a live client mid-transaction. It also bought nothing,
    // since engines render the real trap as `RuntimeError: unreachable`, which
    // the RuntimeError arm already matches.
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const first = withWasmClientLock(() => gate);
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(new ErrorEvent('error', { error: new Error(message), message }));
    await jest.advanceTimersByTimeAsync(0);

    expect(isWasmClientBusy()).toBe(true);
    releaseGate();
    await expect(first).resolves.toBeUndefined();
  });

  it.each([
    ["JavaScriptCore's out-of-bounds wording", 'Out of bounds memory access'],
    ["JavaScriptCore's divide-by-zero wording", 'Division by zero'],
    ["V8's out-of-bounds wording", 'memory access out of bounds'],
    ["V8's divide-by-zero wording", 'divide by zero']
  ])("detects a trap in either engine's phrasing - %s", async (_why, message) => {
    // Trap text is not portable, and iOS (JavaScriptCore) is where the recorded
    // #775 freeze happened - matching only V8's phrasing left that platform with
    // no fast path at all.
    const first = withWasmClientLock(() => new Promise<never>(() => {}));
    const firstRejects = expectRejection(first, { name: 'WasmClientPoisonedError', reason: 'realm-error' });
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(new ErrorEvent('error', { message: `Uncaught RuntimeError-less: ${message}` }));
    await jest.advanceTimersByTimeAsync(0);

    expect(isWasmClientBusy()).toBe(false);
    await firstRejects;
  });

  it('detects a trap delivered as an unhandled REJECTION, not an error event', async () => {
    // A trap that rejects its call is unhandled whenever the awaiting flow is
    // already gone, and JavaScriptCore favours this shape. The listener used to
    // watch 'error' only, so on those deliveries recovery waited for the
    // watchdog instead of firing in milliseconds.
    const first = withWasmClientLock(() => new Promise<never>(() => {}));
    const firstRejects = expectRejection(first, { name: 'WasmClientPoisonedError', reason: 'realm-error' });
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(
      Object.assign(new Event('unhandledrejection'), { reason: new WebAssembly.RuntimeError('unreachable') })
    );
    await jest.advanceTimersByTimeAsync(0);

    expect(isWasmClientBusy()).toBe(false);
    await firstRejects;
  });

  it('ignores an ordinary unhandled rejection - the realm is shared with the whole app', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const first = withWasmClientLock(() => gate);
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error('node unreachable') }));
    await jest.advanceTimersByTimeAsync(0);

    expect(isWasmClientBusy()).toBe(true);
    releaseGate();
    await expect(first).resolves.toBeUndefined();
  });

  it('ignores an ordinary error thrown from a wasm-GLUE file, which is not a .wasm module', async () => {
    // `/\.wasm\b/` matched `foo.wasm.js` and `foo.wasm.map` - the `\b` is
    // satisfied by the following dot - so any TypeError out of generated glue
    // code evicted a holder.
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const first = withWasmClientLock(() => gate);
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'Uncaught TypeError: x is not a function',
        filename: 'https://wallet/assets/miden_client_web.wasm.js'
      })
    );
    await jest.advanceTimersByTimeAsync(0);

    expect(isWasmClientBusy()).toBe(true);
    releaseGate();
    await expect(first).resolves.toBeUndefined();
  });

  it('still detects a .wasm module URL carrying a query string or fragment', async () => {
    const first = withWasmClientLock(() => new Promise<never>(() => {}));
    const firstRejects = expectRejection(first, { name: 'WasmClientPoisonedError', reason: 'realm-error' });
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(
      new ErrorEvent('error', { message: 'Script error.', filename: 'https://wallet/client.wasm?v=3' })
    );
    await jest.advanceTimersByTimeAsync(0);

    expect(isWasmClientBusy()).toBe(false);
    await firstRejects;
  });

  it('evicts a holder even while its watchdog is paused - the incident shape: a trap milliseconds into a local prove', async () => {
    const first = withWasmClientLock(async () => {
      await withWasmLockWatchdogPaused(() => new Promise<never>(() => {}));
    });
    const firstRejects = expectRejection(first, {
      name: 'WasmClientPoisonedError',
      reason: 'realm-error'
    });
    await jest.advanceTimersByTimeAsync(0);

    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);

    expect(isWasmClientBusy()).toBe(false);
    await firstRejects;
  });

  // Also pins the cooldown's "never recovered" sentinel: this recovery is stamped
  // at monotonic time 0 (no time has been advanced yet), so a sentinel of 0 -
  // rather than null - would read as "no recovery" and let the corpse trap
  // through, which is the cascade this suppression exists to stop.
  it('suppresses realm-error evictions for a cooldown after a recovery, so a corpse trap cannot cascade', async () => {
    const first = withWasmClientLock(() => new Promise<never>(() => {}));
    const firstRejects = expectRejection(first, { name: 'WasmClientPoisonedError' });
    await jest.advanceTimersByTimeAsync(0);
    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);
    await firstRejects;

    // The next (innocent) holder acquires; the evicted corpse's deferred trap
    // fires moments later and must NOT take it down too.
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    const second = withWasmClientLock(() => gate);
    await jest.advanceTimersByTimeAsync(1_000);
    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);
    expect(isWasmClientBusy()).toBe(true);

    // Past the cooldown a fresh trap is trusted again.
    await jest.advanceTimersByTimeAsync(10_000);
    const secondRejects = expectRejection(second, { name: 'WasmClientPoisonedError' });
    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);
    expect(isWasmClientBusy()).toBe(false);
    await secondRejects;
    releaseGate();
  });
});

describe('watchdog pause and yield', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    // Drop any recovery stamp left by an earlier test, so its cooldown cannot
    // suppress this test's trap. Fake timers restart the monotonic clock at 0
    // on every install, which puts a prior stamp in this test's future.
    __resetRecoveryCooldownForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('withWasmLockWatchdogPaused relaxes the ceiling, and the close returns the hold to its remaining normal budget', async () => {
    let releasePause!: () => void;
    const pauseGate = new Promise<void>(resolve => {
      releasePause = resolve;
    });

    const op = withWasmClientLock(async () => {
      await withWasmLockWatchdogPaused(() => pauseGate);
      await new Promise<never>(() => {});
    });
    const opRejects = expectRejection(op, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(0);
    // Paused: far past the ceiling, the holder survives (a sign round-trip or
    // local prove may take arbitrarily long).
    await jest.advanceTimersByTimeAsync(600_000);
    expect(isWasmClientBusy()).toBe(true);

    releasePause();
    await jest.advanceTimersByTimeAsync(0);
    // The bracket opened at ~0 ms, so this hold has spent no RUNNING time and
    // its remaining budget is the whole normal ceiling. The paused 600 s are not
    // charged. (The accounting that distinguishes "remaining" from "from
    // scratch" is exercised by the two grace tests above, which burn running
    // time first.)
    await jest.advanceTimersByTimeAsync(299_999);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    expect(isWasmClientBusy()).toBe(false);
    await opRejects;
  });

  it('runs the operation without touching the mutex when no lock is held (an evicted flow must not corrupt it)', async () => {
    let sawBusyInside: boolean | null = null;
    const value = await yieldWasmClientLock(async () => {
      sawBusyInside = isWasmClientBusy();
      return 'through';
    });
    expect(value).toBe('through');
    expect(sawBusyInside).toBe(false);
    expect(isWasmClientBusy()).toBe(false);
    await expect(withWasmClientLock(async () => 'ok')).resolves.toBe('ok');
  });

  it('nested pauses only re-arm when the outermost bracket closes', async () => {
    let releaseOuter!: () => void;
    const outerGate = new Promise<void>(resolve => {
      releaseOuter = resolve;
    });

    const op = withWasmClientLock(async () => {
      await withWasmLockWatchdogPaused(async () => {
        await withWasmLockWatchdogPaused(async () => {});
        // Inner bracket closed, outer still open - the watchdog must stay off.
        await outerGate;
      });
      await new Promise<never>(() => {});
    });
    const opRejects = expectRejection(op, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(600_000);
    expect(isWasmClientBusy()).toBe(true);

    releaseOuter();
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(300_000);
    expect(isWasmClientBusy()).toBe(false);
    await opRejects;
  });

  it('a holder that yielded the lock is not watched, and the watchdog re-arms on reacquire', async () => {
    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });

    const op = withWasmClientLock(async () => {
      await yieldWasmClientLock(() => yieldGate);
      await new Promise<never>(() => {});
    });
    const opRejects = expectRejection(op, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(0);
    // While yielded the mutex is genuinely free and the holder must survive
    // far past the ceiling (this is the offscreen-prove wait).
    expect(isWasmClientBusy()).toBe(false);
    await jest.advanceTimersByTimeAsync(600_000);
    expect(isWasmClientBusy()).toBe(false);

    releaseYield();
    await jest.advanceTimersByTimeAsync(0);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(300_000);
    expect(isWasmClientBusy()).toBe(false);
    await opRejects;
  });

  it('an evicted flow yielding with its own hold does NOT release the lock the next holder now owns', async () => {
    // The wedge this closes: eviction abandons an operation rather than
    // cancelling it, so the evicted flow keeps running and reaches its next
    // `yieldWasmClientLock`. Inferring ownership from "somebody holds the mutex"
    // cannot tell that flow from the real owner, so it released the INNOCENT
    // holder's lock - popping a waiter into a concurrent WASM call beside a live
    // holder, then leaving the mutex owned by nobody once it reacquired. The
    // real instance of this is the offscreen commit-wait loop, which yields on
    // every poll for a full 60s after being evicted.
    let releaseCorpseYield!: () => void;
    const corpseGate = new Promise<void>(resolve => {
      releaseCorpseYield = resolve;
    });
    let corpseHold: WasmLockHold | null = null;
    let corpseYieldReturned = false;

    const evicted = withWasmClientLock(async hold => {
      corpseHold = hold;
      // Wedge past the ceiling so this holder is evicted while still alive.
      await new Promise<never>(() => {});
    });
    const evictedRejects = expectRejection(evicted, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(300_000);
    await evictedRejects;
    expect(isWasmClientBusy()).toBe(false);

    // A healthy holder takes the freed lock.
    let releaseSuccessor!: () => void;
    const successorGate = new Promise<void>(resolve => {
      releaseSuccessor = resolve;
    });
    const successor = withWasmClientLock(() => successorGate);
    await jest.advanceTimersByTimeAsync(0);
    expect(isWasmClientBusy()).toBe(true);

    // Nobody must be able to start while the successor holds the lock.
    let interloperRan = false;
    const interloper = withWasmClientLock(async () => {
      interloperRan = true;
    });

    // Now the corpse yields, passing the hold it captured before it was evicted.
    const corpseYield = yieldWasmClientLock(async () => {
      await corpseGate;
      return 'corpse-done';
    }, corpseHold).then(v => {
      corpseYieldReturned = true;
      return v;
    });

    await jest.advanceTimersByTimeAsync(0);
    // The successor still owns the mutex and the queued op has NOT been let in.
    expect(isWasmClientBusy()).toBe(true);
    expect(interloperRan).toBe(false);

    releaseCorpseYield();
    await expect(corpseYield).resolves.toBe('corpse-done');
    expect(corpseYieldReturned).toBe(true);
    // The corpse's yield never took the mutex, so it must not have queued for it
    // either - the successor is still the owner.
    expect(isWasmClientBusy()).toBe(true);
    expect(interloperRan).toBe(false);

    releaseSuccessor();
    await successor;
    await interloper;
    expect(interloperRan).toBe(true);
    expect(isWasmClientBusy()).toBe(false);
  });

  it('an evicted flow pausing with its own hold does NOT silence the watchdog of the next holder', async () => {
    // Same root cause as the yield case: a corpse reaching a sign callback or a
    // local prove would otherwise clear the watchdog of the holder recovery just
    // promoted - removing the backstop from the one flow still guarding the
    // client, for as long as the corpse's own wait lasts.
    let corpseHold: WasmLockHold | null = null;
    const evicted = withWasmClientLock(async hold => {
      corpseHold = hold;
      await new Promise<never>(() => {});
    });
    const evictedRejects = expectRejection(evicted, { name: 'WasmClientPoisonedError', reason: 'watchdog' });
    await jest.advanceTimersByTimeAsync(300_000);
    await evictedRejects;

    const successor = withWasmClientLock(() => new Promise<never>(() => {}));
    const successorRejects = expectRejection(successor, { name: 'WasmClientPoisonedError', reason: 'watchdog' });
    await jest.advanceTimersByTimeAsync(0);

    // The corpse opens a pause that never closes, quoting its stale hold.
    void yieldWasmClientLock(async () => {}, corpseHold);
    void withWasmLockWatchdogPaused(() => new Promise<never>(() => {}), corpseHold);
    await jest.advanceTimersByTimeAsync(0);

    // The successor's own ceiling still fires.
    await jest.advanceTimersByTimeAsync(300_000);
    expect(isWasmClientBusy()).toBe(false);
    await successorRejects;
  });

  it('sequential pause brackets share one relaxed budget - a bracket loop cannot buy unbounded unwatched time', async () => {
    const op = withWasmClientLock(async hold => {
      // Bracket 1 spends 25 of the 30 relaxed minutes, then closes cleanly.
      await withWasmLockWatchdogPaused(() => new Promise<void>(resolve => setTimeout(resolve, 1_500_000)), hold);
      // Bracket 2 never settles: only the remaining 5 minutes are left for it.
      await withWasmLockWatchdogPaused(() => new Promise<never>(() => {}), hold);
    });
    const opRejects = expectRejection(op, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1_500_000);
    await jest.advanceTimersByTimeAsync(299_999);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    expect(isWasmClientBusy()).toBe(false);
    await opRejects;
  });

  it('a hold that exhausted the relaxed budget on a pause still gets one slice for the yield that follows', async () => {
    // The pause and the yield draw on the SAME relaxed budget (a yield banks its
    // wall-clock into the paused ledger, or a flow alternating the two would buy a
    // fresh 30 minutes per transition). Without a finishing slice on that ledger the
    // second transition arms at the unspent remainder - 60s after a 29-minute sign
    // prompt, and at exactly 30 minutes a ceiling of literally ZERO, which evicts on
    // the next macrotask. That eviction lands past `'syncing'`, where the pipeline
    // records `markMayHaveSubmitted` permanently: a slow user behind a slow prover
    // would cost a send that can never be retried.
    let released = false;
    const op = withWasmClientLock(async hold => {
      // A sign prompt the user answers after 29m59s - legitimate, and inside the
      // relaxed ceiling, so it is not evicted.
      await withWasmLockWatchdogPaused(() => new Promise<void>(resolve => setTimeout(resolve, 1_799_000)), hold);
      // The prove that follows it. One 30s slice, not the 1s that was left.
      await yieldWasmClientLock(() => new Promise<void>(resolve => setTimeout(resolve, 25_000)), hold);
      released = true;
    });

    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1_799_000);
    // 25s into a 30s slice: still alive where an unspent-remainder ceiling would
    // already have evicted it.
    await jest.advanceTimersByTimeAsync(25_000);
    await expect(op).resolves.toBeUndefined();
    expect(released).toBe(true);
  });

  it('grants that finishing slice only once, so alternating pause and yield cannot renew it', async () => {
    const op = withWasmClientLock(async hold => {
      await withWasmLockWatchdogPaused(() => new Promise<void>(resolve => setTimeout(resolve, 1_799_000)), hold);
      // Spends the one slice.
      await yieldWasmClientLock(() => new Promise<void>(resolve => setTimeout(resolve, 25_000)), hold);
      // A second unbounded wait on the same exhausted budget gets nothing.
      await withWasmLockWatchdogPaused(() => new Promise<never>(() => {}), hold);
    });
    const opRejects = expectRejection(op, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(0);
    // 1_799_000 paused, so the close finds 1 s left and takes the one slice: the
    // ledger is rewritten to "30 s remaining", of which the yield banks 25 s.
    await jest.advanceTimersByTimeAsync(1_799_000);
    await jest.advanceTimersByTimeAsync(25_000);
    // So the third transition arms on the 5 s REMAINDER. Asserted at the boundary,
    // not merely "dead by 30 s": a renewal bug - a fresh slice granted per close -
    // is ALSO dead by 30 s, so a single late assertion cannot see the difference.
    // (The `>=`/`>` boundary in `pausedCeilingFor` is not what this covers: both
    // operators return the same ceiling, differing only in whether the grace is
    // consumed at exactly `MIN`.)
    await jest.advanceTimersByTimeAsync(4_999);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    expect(isWasmClientBusy()).toBe(false);
    await opRejects;
  });

  it('a yielded wait that never settles is evicted at the relaxed ceiling instead of wedging forever', async () => {
    const op = withWasmClientLock(hold => yieldWasmClientLock(() => new Promise<never>(() => {}), hold));
    let opErr: unknown;
    void op.catch(e => {
      opErr = e;
    });
    const opRejects = expectRejection(op, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(0);
    expect(isWasmClientBusy()).toBe(false);
    await jest.advanceTimersByTimeAsync(1_800_000);
    await opRejects;
    expect(isLockEvictedError(opErr)).toBe(true);
    // The lock keeps working - no leaked acquire, no wedged queue.
    await expect(withWasmClientLock(async () => 'ok')).resolves.toBe('ok');
  });

  it('a tryWithWasmClientLock holder is recoverable, and the mutex stays sane after the abandoned op settles late', async () => {
    let settleLate!: () => void;
    const late = new Promise<void>(resolve => {
      settleLate = resolve;
    });

    const wedged = tryWithWasmClientLock(() => late.then(() => 'late-value'));
    const wedgedRejects = expectRejection(wedged, {
      name: 'WasmClientPoisonedError',
      reason: 'watchdog'
    });
    await jest.advanceTimersByTimeAsync(300_000);
    expect(isWasmClientBusy()).toBe(false);
    await wedgedRejects;

    // The abandoned operation finally settles - must not double-release or
    // otherwise corrupt the mutex.
    settleLate();
    await jest.advanceTimersByTimeAsync(0);

    await expect(withWasmClientLock(async () => 'a')).resolves.toBe('a');
    await expect(tryWithWasmClientLock(async () => 'b')).resolves.toEqual({ ran: true, value: 'b' });
    expect(isWasmClientBusy()).toBe(false);
  });
});

describe('watchdog counts running time only (#473)', () => {
  let doc: HiddenDocument;

  beforeEach(() => {
    jest.useFakeTimers();
    __resetRecoveryCooldownForTests();
    __resetBackgroundTimeForTest();
    doc = installHiddenDocument();
    initBackgroundTimeTracking();
  });

  afterEach(() => {
    // Left installed, the tracker's pulse and frozen total would carry into every later suite.
    __resetBackgroundTimeForTest();
    doc.restore();
    jest.useRealTimers();
  });

  it('a hold across a 400 s freeze is not evicted on resume', async () => {
    const wedged = withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(5_000);
    doc.setHidden(true);
    // The 300 s timer comes due inside the freeze.
    doc.freezeFor(400_000);
    doc.setHidden(false);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(isWasmClientBusy()).toBe(true);

    // Still bounded: evicted once its running time, 10 s visible and 5 s of pulse
    // slack so far, reaches the ceiling.
    await jest.advanceTimersByTimeAsync(WASM_LOCK_WATCHDOG_MS - 15_000 - 1);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  it('a hold with 15 s left across a 20 s freeze is not evicted on resume', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const wedged = withWasmClientLock(() => new Promise<never>(() => {}));
      const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

      await jest.advanceTimersByTimeAsync(WASM_LOCK_WATCHDOG_MS - 15_000);
      doc.setHidden(true);
      // 15 s of it is frozen; the 5 s of pulse slack is charged, so 10 s are left.
      doc.freezeFor(20_000);
      doc.setHidden(false);
      expect(isWasmClientBusy()).toBe(true);

      await jest.advanceTimersByTimeAsync(9_999);
      expect(isWasmClientBusy()).toBe(true);
      await jest.advanceTimersByTimeAsync(1);
      expect(isWasmClientBusy()).toBe(false);
      await wedgedRejects;
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('logs a re-arm after a freeze once, with the hold and the running time left', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const wedged = withWasmClientLock(() => new Promise<never>(() => {}), { label: 'frozen-hold' });
      const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

      await jest.advanceTimersByTimeAsync(5_000);
      doc.setHidden(true);
      doc.freezeFor(400_000);
      doc.setHidden(false);
      // 5 s visible and 5 s of pulse slack are spent.
      expect(warnSpy).toHaveBeenCalledWith('[miden-client] watchdog re-armed after a frozen stretch:', {
        hold: 'frozen-hold',
        leftMs: 290_000
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(289_999);
      expect(isWasmClientBusy()).toBe(true);
      await jest.advanceTimersByTimeAsync(1);
      expect(isWasmClientBusy()).toBe(false);
      await wedgedRejects;
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a hold that wedges while hidden with JS running is evicted on running time, still hidden', async () => {
    const wedged = withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });
    doc.setHidden(true);

    await jest.advanceTimersByTimeAsync(WASM_LOCK_WATCHDOG_MS - 1);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    expect(isWasmClientBusy()).toBe(false);
    expect(document.hidden).toBe(true);
    await wedgedRejects;
  });

  it('a hold that runs 300 s visible is evicted', async () => {
    const wedged = withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(WASM_LOCK_WATCHDOG_MS - 1);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  it('a paused hold is not charged for a freeze either', async () => {
    const wedged = withWasmClientLock(async () => {
      await withWasmLockWatchdogPaused(() => new Promise<never>(() => {}));
    });
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });

    await jest.advanceTimersByTimeAsync(0);
    doc.setHidden(true);
    // Past the 30 min paused ceiling on the monotonic clock, all but one pulse of it frozen.
    doc.freezeFor(2_400_000);
    doc.setHidden(false);
    expect(isWasmClientBusy()).toBe(true);

    await jest.advanceTimersByTimeAsync(WASM_LOCK_PAUSED_WATCHDOG_MS - 5_000 - 1);
    expect(isWasmClientBusy()).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    await wedgedRejects;
    expect(isWasmClientBusy()).toBe(false);
  });

  it('a yielded wait that never settles is not evicted across a freeze longer than its ceiling', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let outcome: unknown = 'pending';
      withWasmClientLock(hold => yieldWasmClientLock(() => new Promise<never>(() => {}), hold), {
        label: 'frozen-yield'
      }).then(
        () => {
          outcome = 'resolved';
        },
        (error: unknown) => {
          outcome = error;
        }
      );

      // The hold yields at once, arming the yield watchdog at the 30 min relaxed ceiling.
      await jest.advanceTimersByTimeAsync(0);
      doc.setHidden(true);
      doc.freezeFor(WASM_LOCK_PAUSED_WATCHDOG_MS + 600_000);
      doc.setHidden(false);
      await jest.advanceTimersByTimeAsync(0);
      expect(outcome).toBe('pending');
      // All but one pulse of the freeze is frozen, so 5 s of the ceiling are spent.
      expect(warnSpy).toHaveBeenCalledWith('[miden-client] yield watchdog re-armed after a frozen stretch:', {
        hold: 'frozen-yield',
        leftMs: WASM_LOCK_PAUSED_WATCHDOG_MS - 5_000
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(WASM_LOCK_PAUSED_WATCHDOG_MS - 5_000 - 1);
      expect(outcome).toBe('pending');
      await jest.advanceTimersByTimeAsync(1);
      expect(outcome).toMatchObject({
        name: 'WasmClientPoisonedError',
        reason: 'watchdog',
        cause: { message: 'yielded WASM lock wait never settled' }
      });
      expect(isLockWatchdogEviction(outcome)).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('a hold that ends after its watchdog re-armed leaves no timer behind', async () => {
    let finish!: () => void;
    const held = withWasmClientLock(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        })
    );

    // The hold, and its watchdog, start only once the mutex acquire settles.
    await jest.advanceTimersByTimeAsync(0);
    doc.setHidden(true);
    doc.freezeFor(400_000);
    doc.setHidden(false);
    finish();
    await held;

    expect(isWasmClientBusy()).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('poisoned client recovery', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    // Drop any recovery stamp left by an earlier test, so its cooldown cannot
    // suppress this test's trap. Fake timers restart the monotonic clock at 0
    // on every install, which puts a prior stamp in this test's future.
    __resetRecoveryCooldownForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
    jest.resetModules();
  });

  interface IsolatedLockModule {
    withWasmClientLock: typeof withWasmClientLock;
    tryWithWasmClientLock: typeof tryWithWasmClientLock;
    yieldWasmClientLock: typeof yieldWasmClientLock;
    getMidenClient: () => Promise<unknown>;
    resetMidenClient: () => Promise<void>;
    onWasmClientPoisoned: (listener: () => void) => () => void;
    isWasmClientBusy: typeof isWasmClientBusy;
    getCurrentWasmLockHold: typeof getCurrentWasmLockHold;
    withWasmLockWatchdogPaused: typeof withWasmLockWatchdogPaused;
    retireWasmClientForCaughtTrap: (hold: WasmLockHold, cause: unknown) => void;
    retireWasmClientForUnheldTrap: (cause: unknown) => void;
  }

  interface IsolatedLandedTrapLeaf {
    retireLandedTrap: (error: unknown, landing: string, result: object | undefined) => void;
  }

  const loadIsolated = async (freeImpl?: () => void) => {
    const free = jest.fn(freeImpl);
    const markPoisoned = jest.fn();
    const create = jest.fn(async () => ({ free, markPoisoned }));
    jest.doMock('./miden-client-interface', () => ({
      MidenClientInterface: class {
        static create = create;
        free = free;
        markPoisoned = markPoisoned;
      },
      useSdkRecoveryStore: jest.fn(),
      clearSdkRecoveryStorePin: jest.fn()
    }));
    let mod!: IsolatedLockModule;
    // The poison module has to come from the SAME isolated registry: its
    // generation counter is module state, and a plain top-level import would
    // read a different instance than the one the lock module bumps.
    let poison!: { wasmClientGeneration: () => number };
    // The landed-trap leaf too: the lock module installs its retirement into the leaf instance it imported.
    let leaf!: IsolatedLandedTrapLeaf;
    await jest.isolateModulesAsync(async () => {
      mod = require('./miden-client');
      poison = require('./wasm-client-poison');
      leaf = require('./landed-trap-retirement');
    });
    return { mod, free, create, markPoisoned, poison, leaf };
  };

  it('reclaims the poisoned client once the abandoned operation finally settles', async () => {
    // Poison-in-place is what keeps a possibly-submitting flow alive through its own
    // eviction, but it must not be a permanent leak: #777 evicts on a two-minute
    // ceiling for as long as a node stays parked, so leaking a client per eviction is
    // unbounded in the realm's lifetime (and off mobile each one is a method worker
    // with its own WASM instance).
    const { mod, free, markPoisoned, create } = await loadIsolated();
    await mod.getMidenClient();

    let finishAbandoned!: () => void;
    const wedged = mod.withWasmClientLock(
      () =>
        new Promise<void>(resolve => {
          finishAbandoned = resolve;
        })
    );
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError' });
    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;

    // At eviction time, still nothing freed - the abandoned call is in flight.
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    // A successor takes the lock and gets its own client, exactly as before.
    const successor = await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);

    // Then the parked call finally answers. The abandoned flow is done touching its
    // client, so THAT instance is reclaimed - and the successor's is untouched.
    finishAbandoned();
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
    expect(await mod.getMidenClient()).toBe(successor);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('waits for a sibling suspended mid-yield before reclaiming, then reclaims', async () => {
    // The evicted flow's promise says nothing about a holder suspended inside a yield:
    // that sibling resolved the same instance before the poison and is still writing
    // with it, so freeing on the evicted flow's settle alone would be a use-after-free.
    // Waiting for BOTH is what makes this a deferral rather than the permanent leak the
    // first cut of this had - every eviction with a prove in flight leaked a client.
    const { mod, free, markPoisoned } = await loadIsolated();
    await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const yielded = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    await jest.advanceTimersByTimeAsync(0);

    let finishWedged!: () => void;
    const wedged = mod.withWasmClientLock(
      () =>
        new Promise<void>(resolve => {
          finishWedged = resolve;
        })
    );
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError' });
    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;
    expect(markPoisoned).toHaveBeenCalledTimes(1);

    // The evicted flow finishes, but the suspended sibling has not - nothing is freed.
    finishWedged();
    await jest.advanceTimersByTimeAsync(0);
    expect(free).not.toHaveBeenCalled();

    // The sibling comes back and finishes too. Now nobody holds that instance.
    releaseYield();
    await yielded;
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('after watchdog recovery the next acquirer gets a freshly constructed client, not the evicted one', async () => {
    const { mod, free, markPoisoned, create } = await loadIsolated();
    const clientBefore = await mod.getMidenClient();

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError' });
    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;

    // MARKED, not freed. The evicted holder is abandoned rather than cancelled and
    // resolved its client inside the hold, so it is still holding that reference and
    // still inside a WASM call; freeing under it fails a transaction that may already
    // have submitted. The property this test is really about - the next acquirer gets
    // a fresh client - is unaffected.
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();
    const clientAfter = await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);
    expect(clientAfter).not.toBe(clientBefore);
  });

  it('a trap while the lock is free still disposes the poisoned singletons', async () => {
    const { mod, free, create } = await loadIsolated();
    const clientBefore = await mod.getMidenClient();

    window.dispatchEvent(
      new ErrorEvent('error', {
        error: new WebAssembly.RuntimeError('unreachable'),
        message: 'Uncaught RuntimeError: unreachable'
      })
    );

    expect(free).toHaveBeenCalledTimes(1);
    const clientAfter = await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);
    expect(clientAfter).not.toBe(clientBefore);
  });

  it('a realm-error eviction also hands the next acquirer a fresh client', async () => {
    const { mod, free, markPoisoned, create } = await loadIsolated();
    const clientBefore = await mod.getMidenClient();

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, {
      name: 'WasmClientPoisonedError',
      reason: 'realm-error'
    });
    await jest.advanceTimersByTimeAsync(0);
    window.dispatchEvent(
      new ErrorEvent('error', {
        error: new WebAssembly.RuntimeError('unreachable'),
        message: 'Uncaught RuntimeError: unreachable'
      })
    );
    await jest.advanceTimersByTimeAsync(0);
    await wedgedRejects;

    // Marked rather than freed, for the same reason as the watchdog eviction above.
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();
    const clientAfter = await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);
    expect(clientAfter).not.toBe(clientBefore);
  });

  it('notifies realms that keep their own client, which the singleton dispose cannot reach', async () => {
    // The offscreen document builds its client with `MidenClientInterface.create`
    // and caches it in a module-local, so `disposeAllInstances()` reaches nothing
    // there - recovery would release the mutex and then hand the next call the
    // same trapped client. That is the realm where the recorded #775 trap
    // happened, so the hook is what makes recovery mean anything there.
    const { mod } = await loadIsolated();
    await mod.getMidenClient();
    const realmDisposer = jest.fn();
    mod.onWasmClientPoisoned(realmDisposer);

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError' });
    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;

    expect(realmDisposer).toHaveBeenCalledTimes(1);
  });

  it('a throwing realm disposer cannot abort recovery - the mutex is still released', async () => {
    const { mod } = await loadIsolated();
    await mod.getMidenClient();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mod.onWasmClientPoisoned(() => {
      throw new Error('realm disposer blew up');
    });

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError' });
    let nextRan = false;
    const next = mod.withWasmClientLock(async () => {
      nextRan = true;
    });

    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;
    await next;
    expect(nextRan).toBe(true);
  });

  it('does not free a client on a trap while a holder is suspended mid-yield - poisons it in place', async () => {
    const { mod, free, create, markPoisoned } = await loadIsolated();
    const clientBefore = await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const op = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    await jest.advanceTimersByTimeAsync(0);

    // The trap fires while the holder has yielded the lock (offscreen-prove
    // window) - disposing here would pull the client out from under the
    // suspended flow past its point of no return.
    window.dispatchEvent(
      new ErrorEvent('error', {
        error: new WebAssembly.RuntimeError('unreachable'),
        message: 'Uncaught RuntimeError: unreachable'
      })
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(free).not.toHaveBeenCalled();
    // Marking is the half that must still happen: every corpse guard
    // (`yieldLockUnlessDisposed`, the sign and local-prove pauses, `Vault`'s
    // re-resolve) reads `isDisposed`, so dropping the reference without marking
    // would leave the suspended flow looking like a healthy owner - free to
    // release a successor's mutex on its next yield.
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    // And the slot is empty, so nobody NEW is handed the trapped client.
    const clientAfter = await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);
    expect(clientAfter).not.toBe(clientBefore);

    releaseYield();
    await op;
  });

  it('evicting a wedged holder while another is mid-yield poisons in place rather than freeing under it', async () => {
    // The shape that makes this reachable: a send holds the lock, yields it
    // around its offscreen prove, and the 1 s sync takes the lock and wedges.
    // The eviction target is the sync, but the client is SHARED - freeing it
    // fails the send, possibly after it has already submitted.
    const { mod, free, markPoisoned } = await loadIsolated();
    await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const yielded = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    await jest.advanceTimersByTimeAsync(0);

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'watchdog' });
    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;

    expect(free).not.toHaveBeenCalled();
    expect(markPoisoned).toHaveBeenCalledTimes(1);

    releaseYield();
    await yielded;
  });

  it('recovers even when disposing the trapped client itself throws', async () => {
    const { mod, create } = await loadIsolated(() => {
      throw new Error('free() called on a trapped module');
    });
    const clientBefore = await mod.getMidenClient();

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError' });
    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;

    const clientAfter = await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);
    expect(clientAfter).not.toBe(clientBefore);
  });

  it('resetMidenClient() still resolves after a recovery (no deadlock against its own lock)', async () => {
    const { mod } = await loadIsolated();
    await mod.getMidenClient();

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError' });
    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;

    await expect(mod.resetMidenClient()).resolves.toBeUndefined();
  });

  it('an endpoint-change reset invalidates client-derived caches, exactly as a recovery does', async () => {
    // `guardian-manager` caches a `MultisigService` built on whatever client was
    // live at the time and re-validates it by comparing generations. A reset
    // discards the client just as thoroughly as a trap recovery does, so the
    // counter has to move for BOTH - it lives on the singleton mutators rather
    // than on the poison notification for that reason.
    const { mod, poison } = await loadIsolated();
    await mod.getMidenClient();

    const before = poison.wasmClientGeneration();
    await mod.resetMidenClient();
    expect(poison.wasmClientGeneration()).toBeGreaterThan(before);
  });

  it('marks the client poisoned when the yield watchdog evicts, without freeing it under the corpse', async () => {
    // This was the one eviction path that left the singletons alone, and that made
    // its corpse read HEALTHY: every corpse-detecting guard keys off `isDisposed`,
    // and two of them (`yieldLockUnlessDisposed`, the sign pause) can pass no hold,
    // so they fall back to trusting whoever holds the mutex. An unmarked corpse's
    // next yield would therefore release a SUCCESSOR's mutex, popping a waiter into
    // a live WASM call - the pre-#775 wedge, reached through the fix's own recovery.
    //
    // Marking, not freeing: the evicted flow is past the mutex and still holds a
    // direct client reference, so `free()` would fail a transaction that may already
    // have submitted.
    const { mod, free, markPoisoned } = await loadIsolated();
    await mod.getMidenClient();

    const op = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => new Promise<never>(() => {}), hold));
    const opRejects = expectRejection(op, { name: 'WasmClientPoisonedError', reason: 'watchdog' });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1_800_000);
    await opRejects;

    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();
  });

  it('reclaims after a yield-watchdog eviction once the yielded flow itself settles', async () => {
    // The yield path has its own eviction and its own retainer census, so the deferral
    // needs its own coverage: the corpse here is the SUSPENDED holder rather than the
    // mutex owner. Left un-reclaimed, an offscreen prove that wedges past the relaxed
    // ceiling leaked a client (a method worker, off mobile) for the realm's lifetime.
    const { mod, free, markPoisoned } = await loadIsolated();
    await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const op = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    const opRejects = expectRejection(op, { name: 'WasmClientPoisonedError', reason: 'watchdog' });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1_800_000);
    await opRejects;

    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    // The prove finally answers. The evicted flow is done with its client, so the
    // instance is reclaimed rather than held to the end of the realm.
    releaseYield();
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);

    // And the corpse must not come back as the mutex OWNER on its way out. Its
    // `finally` reacquires the lock unconditionally; if a killed holder were then
    // reinstated, `endHold` would refuse to release it and the realm would be wedged
    // holding a lock nobody can free - the #775 freeze reached through the recovery
    // path. The successor acquiring proves the reacquire released again.
    expect(mod.isWasmClientBusy()).toBe(false);
    await expect(mod.withWasmClientLock(async () => 'ok')).resolves.toBe('ok');
    expect(mod.getCurrentWasmLockHold()).toBeNull();
  });

  it("keeps a LIVE mutex owner in the yield watchdog's retainer census, so its corpse is not freed under", async () => {
    // The census is `[currentHolder, ...yieldedHolders]`, and the owner is the member
    // that looks redundant: a yielded flow cannot settle while somebody else holds the
    // mutex, so waiting on the yielded one appears to imply waiting on the owner too.
    // That stops being true the moment the owner is ITSELF evicted - the mutex is
    // released while its abandoned callback keeps running, so the yielded flow can
    // settle first and, with the owner omitted, `free()` would land on an instance the
    // owner's corpse still has in hand.
    const { mod, free, markPoisoned } = await loadIsolated();
    await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    let finishOwner!: () => void;
    const ownerGate = new Promise<void>(resolve => {
      finishOwner = resolve;
    });

    const yielded = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    const yieldedRejects = expectRejection(yielded, { name: 'WasmClientPoisonedError', reason: 'watchdog' });
    await jest.advanceTimersByTimeAsync(0);

    // The owner parks in a pause bracket, so it is a legitimate long-lived holder
    // rather than something the normal ceiling evicts first.
    const owner = mod.withWasmClientLock(hold => mod.withWasmLockWatchdogPaused(() => ownerGate, hold));
    const ownerRejects = expectRejection(owner, { name: 'WasmClientPoisonedError', reason: 'watchdog' });
    await jest.advanceTimersByTimeAsync(0);

    // Both relaxed ceilings expire here; the yield's timer was armed first.
    await jest.advanceTimersByTimeAsync(1_800_000);
    await yieldedRejects;
    await ownerRejects;
    expect(markPoisoned).toHaveBeenCalled();
    expect(free).not.toHaveBeenCalled();

    // The yielded flow answers and finishes. The owner's callback is still running,
    // so nothing may be freed yet - this is the assertion the census composition is
    // load-bearing for.
    releaseYield();
    await jest.advanceTimersByTimeAsync(0);
    expect(free).not.toHaveBeenCalled();

    // Only once the owner's corpse settles too.
    finishOwner();
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('a write taking the lock while a holder is mid-yield shares the client: nothing is marked or freed', async () => {
    // Before #878 a write rebuilt the with-options client under a yielded holder, so
    // the old one had to be marked and reclaimed later. Now the realm's one client
    // signs with the realm's installed signer and the write shares it.
    const { mod, free, markPoisoned, create } = await loadIsolated();
    const first = await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const yielded = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    await jest.advanceTimersByTimeAsync(0);

    const second = await mod.withWasmClientLock(() => mod.getMidenClient());
    expect(second).toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
    expect(markPoisoned).not.toHaveBeenCalled();
    expect(free).not.toHaveBeenCalled();

    releaseYield();
    await jest.advanceTimersByTimeAsync(0);
    await expect(yielded).resolves.toBeUndefined();
    expect(free).not.toHaveBeenCalled();
  });

  it('an endpoint-change reset does not free a client a yielded holder still has in hand', async () => {
    // `resetMidenClient` takes the mutex, which a holder suspended mid-yield does NOT
    // hold - so the reset could reach a straight `free()` while that flow still had
    // the instance, the one path left violating the rule every poison path is built
    // around. It is deferred instead, and still reclaimed.
    const { mod, free } = await loadIsolated();
    await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const yielded = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    await jest.advanceTimersByTimeAsync(0);

    await mod.resetMidenClient();
    expect(free).not.toHaveBeenCalled();

    releaseYield();
    await jest.advanceTimersByTimeAsync(0);
    await expect(yielded).resolves.toBeUndefined();
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('restores the suspended count after a yield-watchdog eviction, so a later trap frees rather than poisons', async () => {
    const { mod, free, markPoisoned } = await loadIsolated();
    await mod.getMidenClient();

    const op = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => new Promise<never>(() => {}), hold));
    const opRejects = expectRejection(op, { name: 'WasmClientPoisonedError', reason: 'watchdog' });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1_800_000);
    await opRejects;

    // The eviction itself marks (see above); what this pins is that it also settled
    // the suspended count. Without that, every later recovery would be permanently
    // degraded to poison-in-place by a suspended flow that no longer exists - so the
    // trap below has to reach `free`, and on a client the eviction rebuilt.
    markPoisoned.mockClear();
    await jest.advanceTimersByTimeAsync(10_000); // past the recovery cooldown
    await mod.getMidenClient();
    window.dispatchEvent(
      new ErrorEvent('error', {
        error: new WebAssembly.RuntimeError('unreachable'),
        message: 'Uncaught RuntimeError: unreachable'
      })
    );
    expect(free).toHaveBeenCalledTimes(1);
    expect(markPoisoned).not.toHaveBeenCalled();
  });

  it('a trap its own holder caught retires the client in place and frees it only once that hold settles', async () => {
    const { mod, free, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    const before = await mod.getMidenClient();

    let openGate!: () => void;
    const gate = new Promise<void>(resolve => {
      openGate = resolve;
    });
    let stillOwner = false;
    const one = mod.withWasmClientLock(async hold => {
      await mod.getMidenClient();
      mod.retireWasmClientForCaughtTrap(hold, trap);
      stillOwner = mod.getCurrentWasmLockHold() === hold;
      await gate;
      return true;
    });
    let queuedRan = false;
    const queued = mod.withWasmClientLock(async () => {
      queuedRan = true;
    });
    await jest.advanceTimersByTimeAsync(0);

    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();
    expect(stillOwner).toBe(true);
    expect(queuedRan).toBe(false);
    expect(mod.isWasmClientBusy()).toBe(true);

    openGate();
    await expect(one).resolves.toBe(true);
    await queued;
    expect(queuedRan).toBe(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
    expect(await mod.getMidenClient()).not.toBe(before);
    expect(create).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('a retire through a hold an eviction already replaced does nothing', async () => {
    const { mod, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    await mod.getMidenClient();

    let stale!: WasmLockHold;
    const wedged = mod.withWasmClientLock(hold => {
      stale = hold;
      return new Promise<never>(() => {});
    });
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError' });
    await jest.advanceTimersByTimeAsync(300_000);
    await wedgedRejects;
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    const successor = await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);

    mod.retireWasmClientForCaughtTrap(stale, trap);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await mod.getMidenClient()).toBe(successor);
    expect(create).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('an unheld retire disposes the client at once when nothing holds or yields the lock, once per trap', async () => {
    const { mod, free, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    await mod.getMidenClient();

    mod.retireWasmClientForUnheldTrap(trap);
    mod.retireWasmClientForUnheldTrap(trap);
    await jest.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(free).toHaveBeenCalledTimes(1);
    await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('an unheld retire under a live holder waits for that hold to end, then disposes the client', async () => {
    const { mod, free, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const original = await mod.getMidenClient();

    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const unrelated = mod.withWasmClientLock(
      async () => {
        await mod.getMidenClient();
        await gate;
        return 'its own value';
      },
      { label: 'unrelated read' }
    );
    await jest.advanceTimersByTimeAsync(0);

    mod.retireWasmClientForUnheldTrap(new WebAssembly.RuntimeError('unreachable'));
    await jest.advanceTimersByTimeAsync(0);
    expect(markPoisoned).not.toHaveBeenCalled();
    expect(free).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(mod.getCurrentWasmLockHold()?.killed).toBe(false);
    expect(mod.isWasmClientBusy()).toBe(true);
    expect(await mod.getMidenClient()).toBe(original);
    const unheld = errorSpy.mock.calls.filter(
      ([first]) => typeof first === 'string' && first.includes("caught outside this realm's lock")
    );
    expect(unheld).toHaveLength(1);
    expect(unheld[0]?.[1]).toEqual(expect.objectContaining({ retainer: 'unrelated read' }));
    expect(unheld[0]?.[1]).not.toHaveProperty('landing');
    const misattributed = errorSpy.mock.calls.filter(call =>
      call.some(
        arg => typeof arg === 'string' && (arg.includes('past submit') || arg.includes('caught by its own lock holder'))
      )
    );
    expect(misattributed).toEqual([]);

    release();
    await expect(unrelated).resolves.toBe('its own value');
    expect(free).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(markPoisoned).not.toHaveBeenCalled();
    expect(await mod.getMidenClient()).not.toBe(original);
    expect(create).toHaveBeenCalledTimes(2);
    errorSpy.mockRestore();
    unsubscribe();
  });

  it('an unheld retire under a hold poisons when that hold yields, and the next hold gets a fresh client', async () => {
    const { mod, free, markPoisoned, create } = await loadIsolated();
    const original = await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const holding = mod.withWasmClientLock(async hold => {
      mod.retireWasmClientForUnheldTrap(new WebAssembly.RuntimeError('unreachable'));
      await mod.yieldWasmClientLock(() => yieldGate, hold);
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    const fresh = await mod.withWasmClientLock(async () => mod.getMidenClient());
    expect(create).toHaveBeenCalledTimes(2);
    expect(fresh).not.toBe(original);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    releaseYield();
    await holding;
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
  });

  it('an unheld retire runs inside the recovery cooldown and does not stamp it', async () => {
    const { mod, free, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    await mod.getMidenClient();

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'realm-error' });
    await jest.advanceTimersByTimeAsync(0);
    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);
    await wedgedRejects;
    expect(listener).toHaveBeenCalledTimes(1);
    await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);

    mod.retireWasmClientForUnheldTrap(new WebAssembly.RuntimeError('unreachable'));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).toHaveBeenCalledTimes(1);
    await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(3);

    await jest.advanceTimersByTimeAsync(10_000); // past the eviction's recovery cooldown
    mod.retireWasmClientForUnheldTrap(new WebAssembly.RuntimeError('unreachable'));
    expect(listener).toHaveBeenCalledTimes(3);
    let outcome: unknown;
    void mod
      .withWasmClientLock(() => new Promise<never>(() => {}))
      .catch((error: WasmClientPoisonedError) => {
        outcome = { name: error.name, reason: error.reason };
      });
    await jest.advanceTimersByTimeAsync(0);
    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);

    expect(outcome).toEqual({ name: 'WasmClientPoisonedError', reason: 'realm-error' });
    expect(listener).toHaveBeenCalledTimes(4);
    unsubscribe();
  });

  it('a retire waits for a sibling suspended mid-yield before reclaiming', async () => {
    const { mod, free } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const sibling = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    await jest.advanceTimersByTimeAsync(0);

    await mod.withWasmClientLock(async hold => {
      await mod.getMidenClient();
      mod.retireWasmClientForCaughtTrap(hold, trap);
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    releaseYield();
    await sibling;
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('a retire does not stamp the recovery cooldown, so a trap under the next holder is evicted at once', async () => {
    const { mod } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    await mod.getMidenClient();

    await mod.withWasmClientLock(async hold => {
      await mod.getMidenClient();
      mod.retireWasmClientForCaughtTrap(hold, trap);
    });
    let outcome: unknown;
    void mod
      .withWasmClientLock(() => new Promise<never>(() => {}))
      .catch((error: WasmClientPoisonedError) => {
        outcome = { name: error.name, reason: error.reason };
      });
    await jest.advanceTimersByTimeAsync(0);
    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);

    expect(outcome).toEqual({ name: 'WasmClientPoisonedError', reason: 'realm-error' });
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('a retire inside the cooldown of an eviction still retires the client its own holder saw trap', async () => {
    const { mod, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    await mod.getMidenClient();

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'realm-error' });
    await jest.advanceTimersByTimeAsync(0);
    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);
    await wedgedRejects;

    await mod.withWasmClientLock(async hold => {
      await mod.getMidenClient();
      mod.retireWasmClientForCaughtTrap(hold, trap);
    });
    expect(markPoisoned).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(2);
    await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it('a trap that rejects its hold is retired by the lock, which still hands the mutex on', async () => {
    const { mod, free, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    const before = await mod.getMidenClient();

    const one = mod.withWasmClientLock(async () => {
      await mod.getMidenClient();
      throw trap;
    });
    const outcome = one.catch((error: unknown) => error);
    let queuedRan = false;
    const queued = mod.withWasmClientLock(async () => {
      queuedRan = true;
    });
    expect(await outcome).toBe(trap);
    await queued;
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(queuedRan).toBe(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
    expect(await mod.getMidenClient()).not.toBe(before);
    expect(create).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it.each<[string, unknown]>([
    ['an eviction', new WasmClientPoisonedError('realm-error')],
    ['a plain Error', new Error('boom')],
    ['a trap-shaped string', 'RuntimeError: unreachable']
  ])('a hold rejecting with %s retires nothing', async (_kind, thrown) => {
    const { mod, markPoisoned } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const before = await mod.getMidenClient();

    await expect(
      mod.withWasmClientLock(async () => {
        await mod.getMidenClient();
        throw thrown;
      })
    ).rejects.toBe(thrown);
    expect(markPoisoned).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(await mod.getMidenClient()).toBe(before);
    unsubscribe();
  });

  it('a trap its hold already retired is not retired again by the lock', async () => {
    const { mod, markPoisoned } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    await mod.getMidenClient();

    await expect(
      mod.withWasmClientLock(async hold => {
        await mod.getMidenClient();
        mod.retireWasmClientForCaughtTrap(hold, trap);
        throw trap;
      })
    ).rejects.toBe(trap);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("an evicted hold's late trap leaves the successor's client alone", async () => {
    const { mod, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    await mod.getMidenClient();

    let openFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      openFirst = resolve;
    });
    const corpse = mod.withWasmClientLock(async () => {
      await mod.getMidenClient();
      await firstGate;
      throw trap;
    });
    const corpseRejects = expectRejection(corpse, { name: 'WasmClientPoisonedError' });
    await jest.advanceTimersByTimeAsync(300_000);
    await corpseRejects;
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    const successor = await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);

    let openSecond!: () => void;
    const secondGate = new Promise<void>(resolve => {
      openSecond = resolve;
    });
    const successorHold = mod.withWasmClientLock(async () => {
      await secondGate;
      return mod.getMidenClient();
    });
    openFirst();
    await jest.advanceTimersByTimeAsync(0);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    openSecond();
    await expect(successorHold).resolves.toBe(successor);
    unsubscribe();
  });

  it('a trap that rejects a try-lock hold is retired by that lock', async () => {
    const { mod, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    const before = await mod.getMidenClient();

    await expect(
      mod.tryWithWasmClientLock(async () => {
        await mod.getMidenClient();
        throw trap;
      })
    ).rejects.toBe(trap);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await mod.getMidenClient()).not.toBe(before);
    expect(create).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it.each<[string, (trap: WebAssembly.RuntimeError) => void]>([
    [
      'an unhandled rejection',
      trap => window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: trap }))
    ],
    [
      'an uncaught error',
      trap =>
        window.dispatchEvent(new ErrorEvent('error', { error: trap, message: 'Uncaught RuntimeError: unreachable' }))
    ]
  ])(
    'a trap the lock already retired does not evict the successor when it also arrives as %s',
    async (_kind, deliver) => {
      const { mod, markPoisoned, create } = await loadIsolated();
      const listener = jest.fn();
      const unsubscribe = mod.onWasmClientPoisoned(listener);
      const trap = new WebAssembly.RuntimeError('unreachable');
      await mod.getMidenClient();

      await expect(
        mod.withWasmClientLock(async () => {
          await mod.getMidenClient();
          throw trap;
        })
      ).rejects.toBe(trap);
      expect(markPoisoned).toHaveBeenCalledTimes(1);

      let openGate!: () => void;
      const gate = new Promise<void>(resolve => {
        openGate = resolve;
      });
      let outcome: unknown;
      void mod
        .withWasmClientLock(async () => {
          await mod.getMidenClient();
          await gate;
          return 'done';
        })
        .then(
          value => {
            outcome = { value };
          },
          (error: unknown) => {
            outcome = { error };
          }
        );
      await jest.advanceTimersByTimeAsync(0);
      expect(create).toHaveBeenCalledTimes(2);
      deliver(trap);
      await jest.advanceTimersByTimeAsync(0);
      expect(markPoisoned).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(outcome).toBeUndefined();

      openGate();
      await jest.advanceTimersByTimeAsync(0);
      expect(outcome).toEqual({ value: 'done' });
      unsubscribe();
    }
  );

  it('a landed trap disposes the client at once when nothing holds or yields the lock', async () => {
    const { mod, leaf, free, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    await mod.getMidenClient();

    leaf.retireLandedTrap(new WebAssembly.RuntimeError('unreachable'), 'row-a', undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(free).toHaveBeenCalledTimes(1);
    await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('one trap handed in under two landings is retired once', async () => {
    // The leaf keys by row, so both calls reach the client: its per-cause guard is what retires once.
    const { mod, leaf } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const trap = new WebAssembly.RuntimeError('unreachable');
    await mod.getMidenClient();

    leaf.retireLandedTrap(trap, 'row-b1', undefined);
    leaf.retireLandedTrap(trap, 'row-b2', undefined);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('a landed trap under an unrelated hold poisons in place, frees once that hold settles, and logs the landing with the holder as a retainer', async () => {
    const { mod, leaf, free, markPoisoned } = await loadIsolated();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await mod.getMidenClient();

    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const unrelated = mod.withWasmClientLock(
      async () => {
        await mod.getMidenClient();
        await gate;
        return 'its own value';
      },
      { label: 'unrelated read' }
    );
    await jest.advanceTimersByTimeAsync(0);

    leaf.retireLandedTrap(new WebAssembly.RuntimeError('unreachable'), 'row-c', undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(markPoisoned).not.toHaveBeenCalled();
    expect(free).not.toHaveBeenCalled();
    expect(mod.getCurrentWasmLockHold()?.killed).toBe(false);
    expect(mod.isWasmClientBusy()).toBe(true);
    const pastSubmit = errorSpy.mock.calls.filter(
      ([first]) => typeof first === 'string' && first.includes('past submit')
    );
    expect(pastSubmit).toHaveLength(1);
    expect(pastSubmit[0]?.[1]).toEqual(expect.objectContaining({ landing: 'row-c', retainer: 'unrelated read' }));

    release();
    await expect(unrelated).resolves.toBe('its own value');
    expect(mod.isWasmClientBusy()).toBe(false);
    expect(free).toHaveBeenCalledTimes(1);
    expect(markPoisoned).toHaveBeenCalledTimes(0);

    const caughtByHolder = errorSpy.mock.calls.filter(call =>
      call.some(arg => typeof arg === 'string' && arg.includes('caught by its own lock holder'))
    );
    expect(caughtByHolder).toEqual([]);
    errorSpy.mockRestore();
  });

  it('a landed retire deferred under the current hold poisons once when that hold then traps', async () => {
    const { mod, leaf, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    const before = await mod.getMidenClient();
    const trap = new WebAssembly.RuntimeError('unreachable');

    await expect(
      mod.withWasmClientLock(async () => {
        await mod.getMidenClient();
        leaf.retireLandedTrap(new WebAssembly.RuntimeError('landed'), 'row-then-trap', undefined);
        throw trap;
      })
    ).rejects.toBe(trap);

    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await mod.getMidenClient()).not.toBe(before);
    expect(create).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('a landed retire under a hold poisons when that hold yields, and the next hold gets a fresh client', async () => {
    const { mod, leaf, free, markPoisoned, create } = await loadIsolated();
    const original = await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const holding = mod.withWasmClientLock(async hold => {
      leaf.retireLandedTrap(new WebAssembly.RuntimeError('unreachable'), 'row-yield', undefined);
      await mod.yieldWasmClientLock(() => yieldGate, hold);
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    const fresh = await mod.withWasmClientLock(async () => mod.getMidenClient());
    expect(create).toHaveBeenCalledTimes(2);
    expect(fresh).not.toBe(original);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    releaseYield();
    await holding;
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
  });

  it('a landed retire with a yielded retainer poisons when the holding flow releases, and the next hold gets a fresh client', async () => {
    const { mod, leaf, free, markPoisoned, create } = await loadIsolated();
    const original = await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const yielded = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    await jest.advanceTimersByTimeAsync(0);

    await mod.withWasmClientLock(async () => {
      leaf.retireLandedTrap(new WebAssembly.RuntimeError('unreachable'), 'row-yielder', undefined);
    });
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    const fresh = await mod.withWasmClientLock(async () => mod.getMidenClient());
    expect(create).toHaveBeenCalledTimes(2);
    expect(fresh).not.toBe(original);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    releaseYield();
    await yielded;
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
    expect(markPoisoned).toHaveBeenCalledTimes(1);
  });

  it('a landed trap while a holder is suspended mid-yield frees only once the yield settles', async () => {
    const { mod, leaf, free } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    await mod.getMidenClient();

    let releaseYield!: () => void;
    const yieldGate = new Promise<void>(resolve => {
      releaseYield = resolve;
    });
    const sibling = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
    await jest.advanceTimersByTimeAsync(0);

    leaf.retireLandedTrap(new WebAssembly.RuntimeError('unreachable'), 'row-d', undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();

    releaseYield();
    await sibling;
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('a landed retire runs inside the recovery cooldown and does not stamp it', async () => {
    const { mod, leaf, free, markPoisoned, create } = await loadIsolated();
    const listener = jest.fn();
    const unsubscribe = mod.onWasmClientPoisoned(listener);
    await mod.getMidenClient();

    const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
    const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'realm-error' });
    await jest.advanceTimersByTimeAsync(0);
    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);
    await wedgedRejects;

    await mod.withWasmClientLock(async () => {
      await mod.getMidenClient();
      leaf.retireLandedTrap(new WebAssembly.RuntimeError('unreachable'), 'row-e1', undefined);
    });
    expect(markPoisoned).toHaveBeenCalledTimes(1);
    expect(free).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(2);
    await mod.getMidenClient();
    expect(create).toHaveBeenCalledTimes(3);

    await jest.advanceTimersByTimeAsync(10_000); // past the eviction's recovery cooldown
    leaf.retireLandedTrap(new WebAssembly.RuntimeError('unreachable'), 'row-e2', undefined);
    expect(listener).toHaveBeenCalledTimes(3);
    let outcome: unknown;
    void mod
      .withWasmClientLock(() => new Promise<never>(() => {}))
      .catch((error: WasmClientPoisonedError) => {
        outcome = { name: error.name, reason: error.reason };
      });
    await jest.advanceTimersByTimeAsync(0);
    dispatchTrapEvent();
    await jest.advanceTimersByTimeAsync(0);

    expect(outcome).toEqual({ name: 'WasmClientPoisonedError', reason: 'realm-error' });
    expect(listener).toHaveBeenCalledTimes(4);
    unsubscribe();
  });

  it.each<[string, (mod: IsolatedLockModule) => Promise<() => Promise<unknown>>]>([
    ['with no holder', async () => async () => undefined],
    [
      'while a holder is suspended mid-yield',
      async mod => {
        let releaseYield!: () => void;
        const yieldGate = new Promise<void>(resolve => {
          releaseYield = resolve;
        });
        const sibling = mod.withWasmClientLock(hold => mod.yieldWasmClientLock(() => yieldGate, hold));
        await jest.advanceTimersByTimeAsync(0);
        return async () => {
          releaseYield();
          return sibling;
        };
      }
    ],
    [
      'by evicting the current holder',
      async mod => {
        const wedged = mod.withWasmClientLock(() => new Promise<never>(() => {}));
        const wedgedRejects = expectRejection(wedged, { name: 'WasmClientPoisonedError', reason: 'realm-error' });
        await jest.advanceTimersByTimeAsync(0);
        return () => wedgedRejects;
      }
    ]
  ])(
    'a trap the realm listener retired %s is not retired again when a landed reader hands it in',
    async (_kind, arrange) => {
      const { mod, leaf, free, markPoisoned } = await loadIsolated();
      const listener = jest.fn();
      const unsubscribe = mod.onWasmClientPoisoned(listener);
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const trap = new WebAssembly.RuntimeError('unreachable');
      await mod.getMidenClient();
      const settle = await arrange(mod);

      window.dispatchEvent(new ErrorEvent('error', { error: trap, message: 'Uncaught RuntimeError: unreachable' }));
      await jest.advanceTimersByTimeAsync(0);
      expect(listener).toHaveBeenCalledTimes(1);
      const successor = await mod.getMidenClient();
      const marked = markPoisoned.mock.calls.length;
      const freed = free.mock.calls.length;

      leaf.retireLandedTrap(trap, 'listener-first', undefined);
      await jest.advanceTimersByTimeAsync(0);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(markPoisoned).toHaveBeenCalledTimes(marked);
      expect(free).toHaveBeenCalledTimes(freed);
      const pastSubmit = errorSpy.mock.calls.filter(
        ([first]) => typeof first === 'string' && first.includes('past submit')
      );
      expect(pastSubmit).toEqual([]);
      expect(await mod.getMidenClient()).toBe(successor);

      await settle();
      errorSpy.mockRestore();
      unsubscribe();
    }
  );
});
