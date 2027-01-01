import { __resetBackgroundTimeForTest, initBackgroundTimeTracking } from 'lib/mobile/background-time';
import { installHiddenDocument } from 'lib/mobile/testing/hidden-document';
import { snapshotProofFreshnessUnknown, snapshotStaleProof } from 'lib/telemetry/proof-freshness-diagnostics';

import {
  CHAIN_TIP_READ_TIMEOUT_MS,
  CHAIN_TIP_RETRY_DELAY_MS,
  CHAIN_TIP_RPC_TIMEOUT_MS,
  INLINE_PROOF_BUDGET_MS,
  isFailedReexecution,
  isProofStale,
  isStaleProofError,
  MAINNET_PROOF_WINDOW_MS,
  markFailedReexecution,
  MAX_PROOF_REEXECUTIONS,
  OFFSCREEN_PROOF_BUDGET_MS,
  ProofFreshnessUnknownError,
  isProofFreshnessUnknownError,
  StaleProofError,
  SUBMIT_EXPIRY_MARGIN_BLOCKS,
  withFreshProof
} from './proof-freshness';
import { DELEGATED_PROVE_TIMEOUT_MS } from '../sdk/delegated-prove-timeout';
import { hasErrorBeforeSubmit, markErrorBeforeSubmit } from '../sdk/sdk-error-code';
import { WASM_LOCK_WATCHDOG_MS, WasmClientPoisonedError } from '../sdk/wasm-client-poison';

const TIP = 1_000;
const FRESH = TIP + SUBMIT_EXPIRY_MARGIN_BLOCKS + 1;
const STALE = TIP + SUBMIT_EXPIRY_MARGIN_BLOCKS;

describe('isProofStale', () => {
  it.each([
    ['past its expiration', TIP - 1, true],
    ['at the tip', TIP, true],
    ['inside the node`s admission slack', TIP + 2, true],
    ['on the margin', STALE, true],
    ['one block clear of the margin', FRESH, false]
  ])('%s', (_label, expirationBlock, stale) => {
    expect(isProofStale(expirationBlock, TIP)).toBe(stale);
  });
});

describe('StaleProofError', () => {
  it('says the attempt ended before its submit', () => {
    const error = new StaleProofError();
    expect(error.name).toBe('StaleProofError');
    expect(hasErrorBeforeSubmit(error)).toBe(true);
    expect(markErrorBeforeSubmit(error)).toBe(error);
  });

  it('is told apart from any other failure, wrapped or not', () => {
    expect(isStaleProofError(new StaleProofError())).toBe(true);
    expect(isStaleProofError(new Error('wrapped', { cause: new StaleProofError() }))).toBe(true);
    expect(isStaleProofError(new Error('StaleProofError'))).toBe(false);
    expect(isStaleProofError('StaleProofError')).toBe(false);
    expect(isStaleProofError(undefined)).toBe(false);
  });
});

describe('ProofFreshnessUnknownError', () => {
  it('defaults to the timeout message with no cause', () => {
    const error = new ProofFreshnessUnknownError();
    expect(error.name).toBe('ProofFreshnessUnknownError');
    expect(error.message).toBe(`Could not establish proof freshness within ${CHAIN_TIP_READ_TIMEOUT_MS} ms`);
    expect(error.cause).toBeUndefined();
    expect(hasErrorBeforeSubmit(error)).toBe(true);
  });

  it('accepts an explicit message and cause option', () => {
    const cause = new TypeError('Failed to fetch');
    const error = new ProofFreshnessUnknownError('Could not establish proof freshness: TypeError: Failed to fetch', {
      cause
    });
    expect(error.message).toBe('Could not establish proof freshness: TypeError: Failed to fetch');
    expect(error.cause).toBe(cause);
    expect(hasErrorBeforeSubmit(error)).toBe(true);
  });
});

describe('markFailedReexecution', () => {
  it('keeps the thrown error, so its class still reaches the lock and the classifiers', () => {
    const failure = new Error('Failed to fetch');
    expect(markFailedReexecution(failure)).toBe(failure);
    expect(isFailedReexecution(failure)).toBe(true);
  });

  it('marks a thrown value that is no object', () => {
    const marked = markFailedReexecution('Failed to fetch');
    expect(String(marked)).toContain('Failed to fetch');
    expect(isFailedReexecution(marked)).toBe(true);
  });

  it('hands back a frozen error untagged rather than throw on the failure path', () => {
    const failure = Object.freeze(new Error('frozen'));
    expect(markFailedReexecution(failure)).toBe(failure);
    expect(isFailedReexecution(failure)).toBe(false);
  });

  it('reads through a wrapper, and leaves any other failure unmarked', () => {
    const failure = markFailedReexecution(new Error('Failed to fetch'));
    expect(isFailedReexecution(new Error('wrapped', { cause: failure }))).toBe(true);
    expect(isFailedReexecution(new Error('Failed to fetch'))).toBe(false);
    expect(isFailedReexecution('Failed to fetch')).toBe(false);
    expect(isFailedReexecution(undefined)).toBe(false);
  });
});

describe('withFreshProof', () => {
  /** One proof per expiration, in order, each read against the matching tip. */
  const run = (
    expirations: (number | undefined)[],
    readTip: () => Promise<number> = async () => TIP,
    assertLive: () => void = () => {}
  ) => {
    const executions: boolean[] = [];
    const pending = withFreshProof({
      executeAndProve: async ({ reexecuting }) => {
        const proof = { expirationBlock: expirations[executions.length] };
        executions.push(reexecuting);
        return proof;
      },
      expirationBlockOf: proof => proof.expirationBlock,
      readTip,
      assertLive,
      budgetMs: OFFSCREEN_PROOF_BUDGET_MS
    });
    return { pending, executions };
  };

  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    jest.useRealTimers();
  });

  it('keeps a fresh proof after its one execution', async () => {
    const { pending, executions } = run([FRESH]);
    await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
    expect(executions).toEqual([false]);
  });

  it('re-executes a stale proof and keeps the fresh one', async () => {
    const { pending, executions } = run([STALE, FRESH]);
    await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
    expect(executions).toEqual([false, true]);
  });

  it('re-executes twice before a fresh proof', async () => {
    const { pending, executions } = run([STALE, STALE, FRESH]);
    await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
    expect(executions).toEqual([false, true, true]);
  });

  it('gives up once the re-executions are spent, with no execution past them', async () => {
    const { pending, executions } = run([STALE, STALE, STALE, FRESH]);
    await expect(pending).rejects.toBeInstanceOf(StaleProofError);
    expect(executions).toHaveLength(1 + MAX_PROOF_REEXECUTIONS);
  });

  it('fails before submit when both bounded tip reads reject, preserving cause without claiming the timeout bound', async () => {
    const failure = new Error('node down');
    const { pending, executions } = run([STALE], async () => {
      throw failure;
    });
    const error = await pending.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
    expect((error as Error).message).toContain('node down');
    expect((error as Error).message).not.toContain(`${CHAIN_TIP_READ_TIMEOUT_MS} ms`);
    expect((error as Error).cause).toBe(failure);
    expect(hasErrorBeforeSubmit(error)).toBe(true);
    expect(isProofFreshnessUnknownError(new Error('wrapped', { cause: error }))).toBe(true);
    expect(executions).toEqual([false]);
  });

  it('guards hostile rejection causes without losing the error message or failing to classify', async () => {
    const hostile = Object.defineProperty(new Error('node unreachable'), 'name', {
      get() {
        throw new Error('throwing name');
      }
    });
    const { pending } = run([STALE], async () => {
      throw hostile;
    });
    const error = await pending.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
    expect((error as Error).message).toContain('node unreachable');
    expect((error as Error).message).not.toContain(`${CHAIN_TIP_READ_TIMEOUT_MS} ms`);
    expect((error as Error).cause).toBe(hostile);
  });

  it('reads the tip once more after a failed read, and judges that answer', async () => {
    const readTip = jest
      .fn<Promise<number>, []>()
      .mockRejectedValueOnce(new Error('connection lost on resume'))
      .mockResolvedValue(TIP);
    const { pending, executions } = run([STALE, FRESH], readTip);
    await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
    expect(executions).toEqual([false, true]);
    expect(readTip).toHaveBeenCalledTimes(3);
  });

  it('reads the tip at most twice for one proof', async () => {
    const readTip = jest.fn<Promise<number>, []>().mockRejectedValue(new Error('node down'));
    const { pending, executions } = run([STALE], readTip);
    await expect(pending).rejects.toMatchObject({ errorBeforeSubmit: true });
    expect(readTip).toHaveBeenCalledTimes(2);
    expect(executions).toEqual([false]);
  });

  it('stops after attempt 1 without starting a retry when remaining time cannot cover the retry delay', async () => {
    jest.useFakeTimers();
    const priorFailure = new Error('connection lost on resume');
    const readTip = jest
      .fn<Promise<number>, []>()
      .mockImplementationOnce(async () => {
        jest.advanceTimersByTime(CHAIN_TIP_READ_TIMEOUT_MS - 1);
        throw priorFailure;
      })
      .mockImplementation(() => new Promise<number>(() => {}));
    const { pending, executions } = run([STALE], readTip);
    const error = await pending.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
    expect((error as Error).message).toContain(`${CHAIN_TIP_READ_TIMEOUT_MS} ms`);
    expect((error as Error).message).toContain('connection lost on resume');
    expect((error as Error).cause).toBe(priorFailure);
    expect(hasErrorBeforeSubmit(error)).toBe(true);
    expect(readTip).toHaveBeenCalledTimes(1);
    expect(snapshotProofFreshnessUnknown(error)).toEqual({
      proofFreshnessReason: 'timeout_after_error',
      proofFreshnessPhase: 'before_gate',
      proofFreshnessAttempts: '1',
      proofFreshnessErrorClass: 'network',
      proofFreshnessTimeoutPath: 'remaining_below_retry_delay',
      proofFreshnessElapsedBucket: '5_to_15s',
      proofFreshnessReexecution: '0'
    });
    expect(jest.getTimerCount()).toBe(0);
    expect(executions).toEqual([false]);
  });

  it('waits CHAIN_TIP_RETRY_DELAY_MS before retrying a failed tip read', async () => {
    jest.useFakeTimers();
    const readTip = jest
      .fn<Promise<number>, []>()
      .mockRejectedValueOnce(new Error('transient grpc 502'))
      .mockResolvedValueOnce(TIP);
    const { pending } = run([FRESH], readTip);
    await Promise.resolve();
    await Promise.resolve();
    expect(readTip).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(CHAIN_TIP_RETRY_DELAY_MS - 1);
    expect(readTip).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
    expect(readTip).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('cancels the retry backoff and does not start attempt 2 when the outer bound expires during the delay', async () => {
    jest.useFakeTimers();
    let now = 5_000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const priorFailure = new TypeError('Failed to fetch');
      const readTip = jest.fn<Promise<number>, []>().mockRejectedValueOnce(priorFailure);
      const { pending } = run([FRESH], readTip);
      const rejected = pending.catch((reason: unknown) => reason);
      await Promise.resolve();
      await Promise.resolve();
      expect(readTip).toHaveBeenCalledTimes(1);

      now = 5_000 + CHAIN_TIP_READ_TIMEOUT_MS;
      await jest.advanceTimersByTimeAsync(CHAIN_TIP_RETRY_DELAY_MS);
      const error = await rejected;
      expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
      expect(readTip).toHaveBeenCalledTimes(1);
      expect(snapshotProofFreshnessUnknown(error)).toEqual({
        proofFreshnessReason: 'timeout_after_error',
        proofFreshnessPhase: 'before_gate',
        proofFreshnessAttempts: '1',
        proofFreshnessErrorClass: 'network',
        proofFreshnessTimeoutPath: 'retry_delay_expired',
        proofFreshnessElapsedBucket: '5_to_15s',
        proofFreshnessReexecution: '0'
      });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('fails closed immediately when the app freezes across the read', async () => {
    jest.useFakeTimers();
    __resetBackgroundTimeForTest();
    const doc = installHiddenDocument();
    try {
      initBackgroundTimeTracking();
      const { pending, executions } = run([STALE], () => new Promise<number>(() => {}));
      const rejected = pending.catch((reason: unknown) => reason);
      await jest.advanceTimersByTimeAsync(0);
      doc.setHidden(true);
      doc.freezeFor(60_000);
      doc.setHidden(false);
      const error = await rejected;
      expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
      expect((error as Error).message).toBe(
        `Could not establish proof freshness within ${CHAIN_TIP_READ_TIMEOUT_MS} ms`
      );
      expect((error as Error).cause).toBeUndefined();
      expect(hasErrorBeforeSubmit(error)).toBe(true);
      expect(executions).toEqual([false]);
    } finally {
      __resetBackgroundTimeForTest();
      doc.restore();
    }
  });

  it('rejects a buffered pre-freeze tip delivered after CHAIN_TIP_RPC_TIMEOUT_MS before the bound timer fires', async () => {
    jest.useFakeTimers();
    let now = 5_000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      let resolveTip!: (tip: number) => void;
      const { pending, executions } = run(
        [FRESH],
        () =>
          new Promise<number>(resolve => {
            resolveTip = resolve;
          })
      );
      const rejected = pending.catch((reason: unknown) => reason);
      await jest.advanceTimersByTimeAsync(0);
      now += CHAIN_TIP_RPC_TIMEOUT_MS;
      resolveTip(TIP);
      const error = await rejected;
      expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
      expect((error as Error).message).toBe(
        `Could not establish proof freshness within ${CHAIN_TIP_READ_TIMEOUT_MS} ms`
      );
      expect(snapshotProofFreshnessUnknown(error)).toMatchObject({
        proofFreshnessReason: 'timeout_silent',
        proofFreshnessTimeoutPath: 'late_resolve'
      });
      expect(hasErrorBeforeSubmit(error)).toBe(true);
      expect(executions).toEqual([false]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rejects attempt 2 when it exceeds CHAIN_TIP_RPC_TIMEOUT_MS even inside the total bound', async () => {
    jest.useFakeTimers();
    let now = 5_000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const priorFailure = new Error('transient reset');
      let resolveRetry!: (tip: number) => void;
      const readTip = jest
        .fn<Promise<number>, []>()
        .mockRejectedValueOnce(priorFailure)
        .mockImplementationOnce(
          () =>
            new Promise<number>(resolve => {
              resolveRetry = resolve;
            })
        );
      const { pending, executions } = run([FRESH], readTip);
      const rejected = pending.catch((reason: unknown) => reason);
      await Promise.resolve();
      await Promise.resolve();
      expect(readTip).toHaveBeenCalledTimes(1);

      now += CHAIN_TIP_RETRY_DELAY_MS;
      await jest.advanceTimersByTimeAsync(CHAIN_TIP_RETRY_DELAY_MS);
      expect(readTip).toHaveBeenCalledTimes(2);

      now += CHAIN_TIP_RPC_TIMEOUT_MS;
      resolveRetry(TIP);
      const error = await rejected;
      expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
      expect((error as Error).message).toContain(`${CHAIN_TIP_READ_TIMEOUT_MS} ms`);
      expect((error as Error).cause).toBe(priorFailure);
      expect(snapshotProofFreshnessUnknown(error)).toEqual({
        proofFreshnessReason: 'timeout_after_error',
        proofFreshnessPhase: 'before_gate',
        proofFreshnessAttempts: '2',
        proofFreshnessErrorClass: 'other',
        proofFreshnessTimeoutPath: 'late_resolve',
        proofFreshnessElapsedBucket: '3_to_5s',
        proofFreshnessReexecution: '0'
      });
      expect(hasErrorBeforeSubmit(error)).toBe(true);
      expect(executions).toEqual([false]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('measures attempt 2 freshness from when attempt 2 starts after a slow failed attempt 1', async () => {
    jest.useFakeTimers();
    let now = 5_000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      let resolveRetry!: (tip: number) => void;
      const readTip = jest
        .fn<Promise<number>, []>()
        .mockImplementationOnce(async () => {
          now += 3_000;
          throw new Error('slow transient reset');
        })
        .mockImplementationOnce(
          () =>
            new Promise<number>(resolve => {
              resolveRetry = resolve;
            })
        );
      const { pending, executions } = run([FRESH], readTip);
      await Promise.resolve();
      await Promise.resolve();
      expect(readTip).toHaveBeenCalledTimes(1);

      now += CHAIN_TIP_RETRY_DELAY_MS;
      await jest.advanceTimersByTimeAsync(CHAIN_TIP_RETRY_DELAY_MS);
      expect(readTip).toHaveBeenCalledTimes(2);

      // Total elapsed is 5,250 ms (> 4,000 ms), while attempt 2 itself took 2,000 ms (< 4,000 ms).
      now += 2_000;
      resolveRetry(TIP);
      await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
      expect(executions).toEqual([false]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('fails before submit when the tip read throws where it is called', async () => {
    const { pending, executions } = run([STALE], () => {
      throw new Error('no endpoint');
    });
    const error = await pending.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
    expect((error as Error).message).toContain('no endpoint');
    expect((error as Error).message).not.toContain(`${CHAIN_TIP_READ_TIMEOUT_MS} ms`);
    expect(hasErrorBeforeSubmit(error)).toBe(true);
    expect(executions).toEqual([false]);
  });

  it('fails before submit when the tip read outlasts its bound, with no cause', async () => {
    jest.useFakeTimers();
    const { pending, executions } = run([STALE], () => new Promise<number>(() => {}));
    const rejected = pending.catch((reason: unknown) => reason);
    await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS);
    const error = await rejected;
    expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
    expect((error as Error).message).toBe(`Could not establish proof freshness within ${CHAIN_TIP_READ_TIMEOUT_MS} ms`);
    expect((error as Error).cause).toBeUndefined();
    expect(hasErrorBeforeSubmit(error)).toBe(true);
    expect(executions).toEqual([false]);
  });

  it('rejects a tip delivered after the deadline before the overdue timer callback runs, with no cause', async () => {
    jest.useFakeTimers();
    let now = performance.now();
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      let answer!: (tip: number) => void;
      const { pending, executions } = run([STALE], () => new Promise<number>(resolve => (answer = resolve)));
      const rejected = pending.catch((reason: unknown) => reason);
      await jest.advanceTimersByTimeAsync(0);
      now += CHAIN_TIP_READ_TIMEOUT_MS;
      answer(TIP);
      const error = await rejected;
      expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
      expect((error as Error).message).toBe(
        `Could not establish proof freshness within ${CHAIN_TIP_READ_TIMEOUT_MS} ms`
      );
      expect((error as Error).cause).toBeUndefined();
      expect(hasErrorBeforeSubmit(error)).toBe(true);
      expect(executions).toEqual([false]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('judges a tip that answers inside the bound', async () => {
    jest.useFakeTimers();
    const tips: ((tip: number) => void)[] = [];
    const { pending, executions } = run([STALE, FRESH], () => new Promise<number>(resolve => tips.push(resolve)));
    await jest.advanceTimersByTimeAsync(CHAIN_TIP_RPC_TIMEOUT_MS - 1);
    tips.shift()!(TIP);
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(CHAIN_TIP_RPC_TIMEOUT_MS - 1);
    tips.shift()!(TIP);
    await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
    expect(executions).toEqual([false, true]);
  });

  it('reads no tip for a proof without an expiration', async () => {
    const readTip = jest.fn(async () => TIP);
    const { pending, executions } = run([undefined], readTip);
    await expect(pending).resolves.toEqual({ expirationBlock: undefined });
    expect(readTip).not.toHaveBeenCalled();
    expect(executions).toEqual([false]);
  });

  it('stops on a hold lost during the tip read, before it judges or executes again', async () => {
    const eviction = new WasmClientPoisonedError('watchdog', new Error('evicted'));
    const { pending, executions } = run([STALE, FRESH], undefined, () => {
      throw eviction;
    });
    await expect(pending).rejects.toBe(eviction);
    expect(executions).toEqual([false]);
  });

  it('asks about the hold once per tip read, after it settles', async () => {
    const order: string[] = [];
    const { pending } = run(
      [STALE, FRESH],
      async () => {
        order.push('tip');
        return TIP;
      },
      () => order.push('live')
    );
    await pending;
    expect(order).toEqual(['tip', 'live', 'tip', 'live']);
  });

  it('asks about the hold after a tip read that failed', async () => {
    const eviction = new WasmClientPoisonedError('watchdog', new Error('evicted'));
    const { pending } = run(
      [STALE],
      async () => {
        throw new Error('node down');
      },
      () => {
        throw eviction;
      }
    );
    await expect(pending).rejects.toBe(eviction);
  });

  it('passes a failed execution through untouched', async () => {
    const failure = new Error('transaction execution failed');
    const pending = withFreshProof({
      executeAndProve: async () => {
        throw failure;
      },
      expirationBlockOf: () => FRESH,
      readTip: async () => TIP,
      assertLive: () => {},
      budgetMs: OFFSCREEN_PROOF_BUDGET_MS
    });
    await expect(pending).rejects.toBe(failure);
  });

  describe('with a prover that failed in this attempt', () => {
    const LOCAL_PROVE_MS = 15_000;
    const EXECUTE_MS = 3_000;

    /** Every delegated prove waits out its timeout and falls back locally, as behind a prover that never answers. */
    const behindAHungProver = (
      localProveMs: number,
      freshOnLocalPass: boolean,
      budgetMs: number = OFFSCREEN_PROOF_BUDGET_MS
    ) => {
      const proveLocally: boolean[] = [];
      const pending = withFreshProof({
        executeAndProve: async pass => {
          proveLocally.push(pass.proveLocally);
          jest.advanceTimersByTime(EXECUTE_MS);
          if (!pass.proveLocally) {
            jest.advanceTimersByTime(DELEGATED_PROVE_TIMEOUT_MS);
            pass.delegatedProveFailed();
          }
          jest.advanceTimersByTime(localProveMs);
          return { expirationBlock: pass.proveLocally && freshOnLocalPass ? FRESH : STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs
      });
      return { pending, proveLocally };
    };

    it('re-executes straight to the local prover, and lands inside the budget', async () => {
      jest.useFakeTimers();
      const { pending, proveLocally } = behindAHungProver(LOCAL_PROVE_MS, true);
      await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
      expect(proveLocally).toEqual([false, true]);
      expect(performance.now()).toBeLessThan(OFFSCREEN_PROOF_BUDGET_MS);
    });

    it('waits on that prover only once, however the attempt ends', async () => {
      jest.useFakeTimers();
      const { pending, proveLocally } = behindAHungProver(LOCAL_PROVE_MS, false);
      await expect(pending).rejects.toBeInstanceOf(StaleProofError);
      expect(proveLocally.filter(local => !local)).toHaveLength(1);
      expect(performance.now()).toBeLessThan(OFFSCREEN_PROOF_BUDGET_MS);
    });

    it('succeeds on a 30s local fallback after a hung remote prover inside OFFSCREEN_PROOF_BUDGET_MS', async () => {
      jest.useFakeTimers();
      const { pending, proveLocally } = behindAHungProver(30_000, true);
      await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
      expect(proveLocally).toEqual([false, true]);
      expect(performance.now()).toBeLessThan(OFFSCREEN_PROOF_BUDGET_MS);
    });

    it('stops rather than start a local pass the budget cannot fit', async () => {
      jest.useFakeTimers();
      const { pending, proveLocally } = behindAHungProver(65_000, true);
      await expect(pending).rejects.toBeInstanceOf(StaleProofError);
      expect(proveLocally).toEqual([false]);
    });

    it('gives the inline leaf the local pass the offscreen budget refuses', async () => {
      jest.useFakeTimers();
      const offscreen = behindAHungProver(65_000, true);
      await expect(offscreen.pending).rejects.toBeInstanceOf(StaleProofError);
      expect(offscreen.proveLocally).toEqual([false]);

      const inline = behindAHungProver(65_000, true, INLINE_PROOF_BUDGET_MS);
      await expect(inline.pending).resolves.toEqual({ expirationBlock: FRESH });
      expect(inline.proveLocally).toEqual([false, true]);
    });

    it('keeps the remote prover for a re-execution when no delegated prove failed', async () => {
      const proveLocally: boolean[] = [];
      const pending = withFreshProof({
        executeAndProve: async pass => {
          proveLocally.push(pass.proveLocally);
          return { expirationBlock: pass.reexecuting ? FRESH : STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS
      });
      await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
      expect(proveLocally).toEqual([false, false]);
    });

    it('a fresh proof from the fallback ends the attempt where it stands', async () => {
      const pending = withFreshProof({
        executeAndProve: async pass => {
          pass.delegatedProveFailed();
          return { expirationBlock: FRESH };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS
      });
      await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
    });
  });

  describe('with a prover that answered, and may not again', () => {
    const LOCAL_PROVE_MS = 15_000;
    const EXECUTE_MS = 3_000;

    /** The first pass proves remotely in `firstPassMs`, stale. A delegated prove after it never answers. */
    const answeredThenHung = (firstPassMs: number, budgetMs: number) => {
      const proveLocally: boolean[] = [];
      const pending = withFreshProof({
        executeAndProve: async pass => {
          proveLocally.push(pass.proveLocally);
          if (!pass.reexecuting) {
            jest.advanceTimersByTime(firstPassMs);
            return { expirationBlock: STALE };
          }
          jest.advanceTimersByTime(EXECUTE_MS);
          if (!pass.proveLocally) {
            jest.advanceTimersByTime(DELEGATED_PROVE_TIMEOUT_MS);
            pass.delegatedProveFailed();
          }
          jest.advanceTimersByTime(LOCAL_PROVE_MS);
          return { expirationBlock: pass.proveLocally ? FRESH : STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs
      });
      return { pending, proveLocally };
    };

    beforeEach(() => {
      jest.useFakeTimers();
    });

    it.each([MAINNET_PROOF_WINDOW_MS, 50_000, 60_000])(
      'skips the remote prover after a %d ms pass once it meets the proof window',
      async firstPassMs => {
        const { pending, proveLocally } = answeredThenHung(firstPassMs, OFFSCREEN_PROOF_BUDGET_MS);
        await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
        expect(proveLocally).toEqual([false, true]);
        expect(performance.now()).toBeLessThan(OFFSCREEN_PROOF_BUDGET_MS);
      }
    );

    it('skips the remote prover when one more DELEGATED_PROVE_TIMEOUT_MS wait would outrun the budget', async () => {
      const { pending, proveLocally } = answeredThenHung(DELEGATED_PROVE_TIMEOUT_MS + 1, 90_000);
      await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
      expect(proveLocally).toEqual([false, true]);
      expect(performance.now()).toBeLessThan(90_000);
    });

    it('waits on the remote prover again while that wait fits the budget, and lands the local pass inside it', async () => {
      const { pending, proveLocally } = answeredThenHung(20_000, OFFSCREEN_PROOF_BUDGET_MS);
      await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
      expect(proveLocally).toEqual([false, false, true]);
      expect(performance.now()).toBeLessThanOrEqual(OFFSCREEN_PROOF_BUDGET_MS);
    });

    it('stops asking a prover too slow for the proof window, though the inline budget would fit the wait', async () => {
      const { pending, proveLocally } = answeredThenHung(MAINNET_PROOF_WINDOW_MS, INLINE_PROOF_BUDGET_MS);
      await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
      expect(proveLocally).toEqual([false, true]);
    });

    it('asks a prover that kept inside the window again, and still lands inside the inline budget', async () => {
      const { pending, proveLocally } = answeredThenHung(MAINNET_PROOF_WINDOW_MS - 1, INLINE_PROOF_BUDGET_MS);
      await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
      expect(proveLocally).toEqual([false, false, true]);
      expect(performance.now()).toBeLessThan(INLINE_PROOF_BUDGET_MS);
    });
  });

  describe('on running time', () => {
    /** Every pass takes `passMs` of running time and proves stale, so only the budget or the count can stop it. */
    const slowPasses = (passMs: number, budgetMs: number = OFFSCREEN_PROOF_BUDGET_MS) => {
      let executions = 0;
      const pending = withFreshProof({
        executeAndProve: async () => {
          executions += 1;
          jest.advanceTimersByTime(passMs);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs
      });
      return { pending, executions: () => executions };
    };

    beforeEach(() => {
      jest.useFakeTimers();
    });

    it.each([
      ['runs every re-execution while each one fits', 49_000, 1 + MAX_PROOF_REEXECUTIONS],
      ['stops before a pass it cannot fit', 60_000, 2],
      ['stops at once when one more pass cannot fit', 90_000, 1]
    ])('%s', async (_label, passMs, executions) => {
      const run = slowPasses(passMs);
      await expect(run.pending).rejects.toBeInstanceOf(StaleProofError);
      expect(run.executions()).toBe(executions);
      expect(performance.now()).toBeLessThanOrEqual(OFFSCREEN_PROOF_BUDGET_MS);
    });

    it.each([
      ['runs every re-execution while each one fits', 85_000, 1 + MAX_PROOF_REEXECUTIONS],
      ['stops before a pass it cannot fit', 100_000, 2]
    ])('inline: %s, short of the watchdog', async (_label, passMs, executions) => {
      const run = slowPasses(passMs, INLINE_PROOF_BUDGET_MS);
      await expect(run.pending).rejects.toBeInstanceOf(StaleProofError);
      expect(run.executions()).toBe(executions);
      expect(performance.now()).toBeLessThan(WASM_LOCK_WATCHDOG_MS);
    });

    it('spends none of its budget on a freeze, which is what it recovers from', async () => {
      __resetBackgroundTimeForTest();
      const doc = installHiddenDocument();
      try {
        initBackgroundTimeTracking();
        const pending = withFreshProof({
          executeAndProve: async ({ reexecuting }) => {
            if (reexecuting) return { expirationBlock: FRESH };
            doc.setHidden(true);
            doc.freezeFor(2 * OFFSCREEN_PROOF_BUDGET_MS);
            doc.setHidden(false);
            return { expirationBlock: STALE };
          },
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: async () => TIP,
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS
        });
        await expect(pending).resolves.toEqual({ expirationBlock: FRESH });
      } finally {
        __resetBackgroundTimeForTest();
        doc.restore();
      }
    });
  });

  describe('with a submit gate (#2325)', () => {
    it('re-checks freshness after submitGate.commit, retracts and re-executes when the chain passed expiry during the gate', async () => {
      let tip = TIP;
      let pass = 0;
      let committedId: number | undefined;
      const trace: string[] = [];
      const proofs = [
        { id: 1, expirationBlock: FRESH },
        { id: 2, expirationBlock: FRESH + 20 }
      ];
      const pending = withFreshProof({
        executeAndProve: async ({ reexecuting }) => {
          trace.push(`exec:${reexecuting}`);
          return proofs[pass++]!;
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => {
          trace.push(`tip:${tip}`);
          return tip;
        },
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async proof => {
            committedId = proof.id;
            trace.push(`gate:${proof.id}`);
            if (proof.id === 1) {
              tip = FRESH;
            }
          },
          retract: async () => {
            trace.push(`retract:${committedId}`);
          }
        }
      });

      await expect(pending).resolves.toBe(proofs[1]);
      expect(trace).toEqual([
        `exec:false`,
        `tip:${TIP}`,
        `gate:1`,
        `tip:${FRESH}`,
        `retract:1`,
        `exec:true`,
        `tip:${FRESH}`,
        `gate:2`,
        `tip:${FRESH}`
      ]);
    });

    it('retracts and throws StaleProofError once re-executions are spent after the gate', async () => {
      const retracted: number[] = [];
      let tip = TIP;
      let pass = 0;
      let committedId = 0;
      const pending = withFreshProof({
        executeAndProve: async () => {
          pass += 1;
          tip = TIP;
          return { id: pass, expirationBlock: FRESH };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => tip,
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async proof => {
            committedId = proof.id;
            tip = FRESH;
          },
          retract: async () => {
            retracted.push(committedId);
          }
        }
      });

      await expect(pending).rejects.toBeInstanceOf(StaleProofError);
      expect(pass).toBe(1 + MAX_PROOF_REEXECUTIONS);
      expect(retracted).toEqual([1, 2, 3]);
    });

    it('retracts and throws StaleProofError when the gate wait exhausts the remaining budget', async () => {
      jest.useFakeTimers();
      let tip = TIP;
      let pass = 0;
      let committedId = 0;
      const retracted: number[] = [];
      const pending = withFreshProof({
        executeAndProve: async () => {
          pass += 1;
          jest.advanceTimersByTime(10_000);
          return { id: pass, expirationBlock: FRESH };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => tip,
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async proof => {
            committedId = proof.id;
            jest.advanceTimersByTime(80_000);
            tip = FRESH;
          },
          retract: async () => {
            retracted.push(committedId);
          }
        }
      });

      await expect(pending).rejects.toBeInstanceOf(StaleProofError);
      expect(pass).toBe(1);
      expect(retracted).toEqual([1]);
    });

    it('retracts and fails closed with ProofFreshnessUnknownError when the post-gate tip read fails', async () => {
      const retracted: number[] = [];
      let reads = 0;
      let committedId = 0;
      const pending = withFreshProof({
        executeAndProve: async () => ({ id: 1, expirationBlock: FRESH }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => {
          reads += 1;
          if (reads === 1) return TIP;
          throw new Error('node offline after gate');
        },
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async proof => {
            committedId = proof.id;
          },
          retract: async () => {
            retracted.push(committedId);
          }
        }
      });

      const error = await pending.catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
      expect((error as Error).message).toContain('node offline after gate');
      expect(hasErrorBeforeSubmit(error)).toBe(true);
      expect(retracted).toEqual([1]);
    });

    it('retracts best-effort when post-gate assertLive throws with undefined expirationBlock', async () => {
      const retracted: number[] = [];
      let committedId = 0;
      let committed = false;
      const eviction = new WasmClientPoisonedError('watchdog', new Error('evicted after gate'));
      const pending = withFreshProof({
        executeAndProve: async () => ({ id: 1, expirationBlock: undefined }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {
          if (committed) throw eviction;
        },
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async proof => {
            committedId = proof.id;
            committed = true;
          },
          retract: async () => {
            retracted.push(committedId);
          }
        }
      });

      await expect(pending).rejects.toBe(eviction);
      expect(retracted).toEqual([1]);
    });

    it('retracts best-effort when post-gate assertLive throws before postTipRead', async () => {
      const retracted: number[] = [];
      let committedId = 0;
      let committed = false;
      const eviction = new WasmClientPoisonedError('watchdog', new Error('evicted right after gate'));
      const pending = withFreshProof({
        executeAndProve: async () => ({ id: 1, expirationBlock: FRESH }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {
          if (committed) throw eviction;
        },
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async proof => {
            committedId = proof.id;
            committed = true;
          },
          retract: async () => {
            retracted.push(committedId);
          }
        }
      });

      await expect(pending).rejects.toBe(eviction);
      expect(retracted).toEqual([1]);
    });

    it('retracts best-effort when post-gate assertLive throws after postTipRead', async () => {
      const retracted: number[] = [];
      let committedId = 0;
      let tipReads = 0;
      const eviction = new WasmClientPoisonedError('watchdog', new Error('evicted after postTipRead'));
      const pending = withFreshProof({
        executeAndProve: async () => ({ id: 1, expirationBlock: FRESH }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => {
          tipReads += 1;
          return TIP;
        },
        assertLive: () => {
          if (tipReads >= 2) throw eviction;
        },
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async proof => {
            committedId = proof.id;
          },
          retract: async () => {
            retracted.push(committedId);
          }
        }
      });

      await expect(pending).rejects.toBe(eviction);
      expect(retracted).toEqual([1]);
    });

    it('still commits the gate without reading any tip when expirationBlock is undefined', async () => {
      const readTip = jest.fn(async () => TIP);
      const commit = jest.fn(async () => {});
      const proof = { id: 1, expirationBlock: undefined };
      await expect(
        withFreshProof({
          executeAndProve: async () => proof,
          expirationBlockOf: item => item.expirationBlock,
          readTip,
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
          submitGate: { commit, retract: async () => {} }
        })
      ).resolves.toBe(proof);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(readTip).not.toHaveBeenCalled();
    });

    it('stops with StaleProofError without re-executing when submitGate.retract fails', async () => {
      let tip = TIP;
      let execs = 0;
      const pending = withFreshProof({
        executeAndProve: async () => {
          execs += 1;
          return { id: execs, expirationBlock: FRESH };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => tip,
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async () => {
            tip = FRESH;
          },
          retract: async () => {
            throw new Error('retract refused');
          }
        }
      });

      await expect(pending).rejects.toBeInstanceOf(StaleProofError);
      expect(execs).toBe(1);
    });

    it('does not count a slow submit gate as a slow remote prover when inline budget still fits', async () => {
      jest.useFakeTimers();
      let tip = TIP;
      const proveLocally: boolean[] = [];
      const pending = withFreshProof({
        executeAndProve: async pass => {
          proveLocally.push(pass.proveLocally);
          jest.advanceTimersByTime(5_000);
          return { id: proveLocally.length, expirationBlock: tip + SUBMIT_EXPIRY_MARGIN_BLOCKS + 10 };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => tip,
        assertLive: () => {},
        budgetMs: INLINE_PROOF_BUDGET_MS,
        submitGate: {
          commit: async () => {
            if (proveLocally.length === 1) {
              jest.advanceTimersByTime(MAINNET_PROOF_WINDOW_MS);
              tip += 20;
            }
          },
          retract: async () => {}
        }
      });

      await expect(pending).resolves.toMatchObject({ id: 2 });
      expect(proveLocally).toEqual([false, false]);
    });
  });

  describe('closed diagnostics', () => {
    it('annotates silent timeout on attempt 1', async () => {
      jest.useFakeTimers();
      const pending = withFreshProof({
        executeAndProve: async () => ({ expirationBlock: FRESH }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: () => new Promise<number>(() => {}),
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS
      });
      const caught = pending.catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS);
      const error = await caught;
      expect(error).toBeInstanceOf(ProofFreshnessUnknownError);
      expect(snapshotProofFreshnessUnknown(error)).toEqual({
        proofFreshnessReason: 'timeout_silent',
        proofFreshnessPhase: 'before_gate',
        proofFreshnessAttempts: '1',
        proofFreshnessErrorClass: 'none',
        proofFreshnessTimeoutPath: 'timer_fired',
        proofFreshnessElapsedBucket: '5_to_15s',
        proofFreshnessReexecution: '0'
      });
    });

    it('annotates silent timeout elapsed buckets, re-execution index, and clamped unsettled tip reads', async () => {
      jest.useFakeTimers();
      let now = 1_000;
      const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
      let execs = 0;
      let secondTipStarted!: () => void;
      const secondTipWaiting = new Promise<void>(resolve => {
        secondTipStarted = resolve;
      });
      try {
        const delayedPending = withFreshProof({
          executeAndProve: async () => {
            execs += 1;
            return { expirationBlock: execs === 1 ? STALE : FRESH };
          },
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: () => {
            if (execs === 1) return Promise.resolve(TIP);
            secondTipStarted();
            return new Promise<number>(() => {});
          },
          getUnsettledTipReads: () => 5,
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS
        });
        const delayedCaught = delayedPending.catch((err: unknown) => err);
        await secondTipWaiting;
        now = 1_000 + 10_000;
        await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS);
        expect(snapshotProofFreshnessUnknown(await delayedCaught)).toEqual({
          proofFreshnessReason: 'timeout_silent',
          proofFreshnessPhase: 'before_gate',
          proofFreshnessAttempts: '1',
          proofFreshnessErrorClass: 'none',
          proofFreshnessTimeoutPath: 'timer_fired',
          proofFreshnessElapsedBucket: '5_to_15s',
          proofFreshnessReexecution: '1',
          proofFreshnessUnsettledTipReads: '3'
        });

        now = 10_000;
        let stalledTipStarted!: () => void;
        const stalledTipWaiting = new Promise<void>(resolve => {
          stalledTipStarted = resolve;
        });
        const stalledPending = withFreshProof({
          executeAndProve: async () => ({ expirationBlock: FRESH }),
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: () => {
            stalledTipStarted();
            return new Promise<number>(() => {});
          },
          getUnsettledTipReads: () => {
            throw new Error('unreadable count');
          },
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS
        });
        const stalledCaught = stalledPending.catch((err: unknown) => err);
        await stalledTipWaiting;
        now = 10_000 + 20_000;
        await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS);
        expect(snapshotProofFreshnessUnknown(await stalledCaught)).toEqual({
          proofFreshnessReason: 'timeout_silent',
          proofFreshnessPhase: 'before_gate',
          proofFreshnessAttempts: '1',
          proofFreshnessErrorClass: 'none',
          proofFreshnessTimeoutPath: 'timer_fired',
          proofFreshnessElapsedBucket: 'over_15s',
          proofFreshnessReexecution: '0'
        });
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('annotates late resolve on attempt 1 as timeout_silent', async () => {
      jest.useFakeTimers();
      let resolveTip!: (tip: number) => void;
      const pending = withFreshProof({
        executeAndProve: async () => ({ expirationBlock: FRESH }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: () =>
          new Promise<number>(resolve => {
            resolveTip = resolve;
          }),
        getUnsettledTipReads: () => 2,
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS
      });
      const caught = pending.catch((err: unknown) => err);
      await Promise.resolve();
      const realNow = performance.now.bind(performance);
      const spy = jest.spyOn(performance, 'now').mockImplementation(() => realNow() + CHAIN_TIP_READ_TIMEOUT_MS + 10);
      try {
        resolveTip(TIP);
        const error = await caught;
        expect(snapshotProofFreshnessUnknown(error)).toEqual({
          proofFreshnessReason: 'timeout_silent',
          proofFreshnessPhase: 'before_gate',
          proofFreshnessAttempts: '1',
          proofFreshnessErrorClass: 'none',
          proofFreshnessTimeoutPath: 'late_resolve',
          proofFreshnessElapsedBucket: '5_to_15s',
          proofFreshnessReexecution: '0',
          proofFreshnessUnsettledTipReads: '2'
        });
      } finally {
        spy.mockRestore();
      }
    });

    it('annotates timeout_after_error on attempt 1 when first read rejects past the bound', async () => {
      jest.useFakeTimers();
      let rejectTip!: (reason: unknown) => void;
      const pending = withFreshProof({
        executeAndProve: async () => ({ expirationBlock: FRESH }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: () =>
          new Promise<number>((_resolve, reject) => {
            rejectTip = reject;
          }),
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS
      });
      const caught = pending.catch((err: unknown) => err);
      await Promise.resolve();
      const realNow = performance.now.bind(performance);
      const spy = jest.spyOn(performance, 'now').mockImplementation(() => realNow() + CHAIN_TIP_READ_TIMEOUT_MS + 10);
      try {
        rejectTip(new TypeError('Failed to fetch'));
        const error = await caught;
        expect(snapshotProofFreshnessUnknown(error)).toEqual({
          proofFreshnessReason: 'timeout_after_error',
          proofFreshnessPhase: 'before_gate',
          proofFreshnessAttempts: '1',
          proofFreshnessErrorClass: 'network',
          proofFreshnessTimeoutPath: 'rejected_past_bound',
          proofFreshnessElapsedBucket: '5_to_15s',
          proofFreshnessReexecution: '0'
        });
      } finally {
        spy.mockRestore();
      }
    });

    it('annotates timeout_after_error on attempt 2 when attempt 1 rejects early and attempt 2 hangs', async () => {
      jest.useFakeTimers();
      let calls = 0;
      const rpcTimeout = Object.assign(new Error('RPC "chain tip" timed out after 5000ms'), {
        name: 'RpcTimeoutError'
      });
      const pending = withFreshProof({
        executeAndProve: async () => ({ expirationBlock: FRESH }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: () => {
          calls += 1;
          return calls === 1 ? Promise.reject(rpcTimeout) : new Promise<number>(() => {});
        },
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS
      });
      const caught = pending.catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS);
      const error = await caught;
      expect(calls).toBe(2);
      expect(snapshotProofFreshnessUnknown(error)).toEqual({
        proofFreshnessReason: 'timeout_after_error',
        proofFreshnessPhase: 'before_gate',
        proofFreshnessAttempts: '2',
        proofFreshnessErrorClass: 'timeout',
        proofFreshnessTimeoutPath: 'timer_fired',
        proofFreshnessElapsedBucket: '5_to_15s',
        proofFreshnessReexecution: '0'
      });
    });

    it('annotates timeout_after_error with firstErrorClass, path, elapsed bucket, reexecution, and unsettled reads without leaking secrets', async () => {
      jest.useFakeTimers();
      let now = 1_000;
      const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
      const fakeId = 'req-9876543210';
      const fakeHex = '0x' + 'ab'.repeat(32);
      const fakeAddress = 'mtst1qsecretaddr000000000000000';
      const fakeAmount = '123456.789';
      try {
        // 1. retry_rejected_past_bound after distinct attempt 1 (network) and attempt 2 (timeout) errors on reexecution 1, after_gate.
        let execs = 0;
        let tipCalls = 0;
        const firstErr = new TypeError(`Failed to fetch ${fakeId} ${fakeHex} ${fakeAddress} amount=${fakeAmount}`);
        const secondErr = Object.assign(
          new Error(`RPC "chain tip" timed out after 4000ms ${fakeId} ${fakeHex} ${fakeAddress} amount=${fakeAmount}`),
          { name: 'RpcTimeoutError' }
        );
        const retryBoundPending = withFreshProof({
          executeAndProve: async () => {
            execs += 1;
            return { expirationBlock: execs === 1 ? STALE : FRESH };
          },
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: () => {
            tipCalls += 1;
            if (tipCalls === 1) return Promise.resolve(TIP);
            if (tipCalls === 2) return Promise.resolve(TIP);
            if (tipCalls === 3) return Promise.reject(firstErr);
            now += CHAIN_TIP_READ_TIMEOUT_MS + 7_000;
            return Promise.reject(secondErr);
          },
          getUnsettledTipReads: () => 2,
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
          submitGate: { commit: async () => {}, retract: async () => {} }
        });
        const retryBoundCaught = retryBoundPending.catch((err: unknown) => err);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        now += CHAIN_TIP_RETRY_DELAY_MS;
        await jest.advanceTimersByTimeAsync(CHAIN_TIP_RETRY_DELAY_MS);
        const retryBoundError = await retryBoundCaught;
        const retryBoundDiag = snapshotProofFreshnessUnknown(retryBoundError);
        expect(retryBoundDiag).toEqual({
          proofFreshnessReason: 'timeout_after_error',
          proofFreshnessPhase: 'after_gate',
          proofFreshnessAttempts: '2',
          proofFreshnessErrorClass: 'timeout',
          proofFreshnessFirstErrorClass: 'network',
          proofFreshnessTimeoutPath: 'retry_rejected_past_bound',
          proofFreshnessElapsedBucket: 'over_15s',
          proofFreshnessReexecution: '1',
          proofFreshnessUnsettledTipReads: '2'
        });
        const retryBoundSerialized = JSON.stringify(retryBoundDiag);
        for (const secret of [fakeId, fakeHex, fakeAddress, fakeAmount]) {
          expect(retryBoundSerialized).not.toContain(secret);
        }
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('annotates timer_fired during retry delay with attempts=1 and no firstErrorClass', async () => {
      jest.useFakeTimers();
      let now = 1_000;
      const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
      let rejectFirst!: (reason: unknown) => void;
      try {
        const pending = withFreshProof({
          executeAndProve: async () => ({ expirationBlock: FRESH }),
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: () =>
            new Promise<number>((_resolve, reject) => {
              rejectFirst = reject;
            }),
          getUnsettledTipReads: () => 3,
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS
        });
        const caught = pending.catch((err: unknown) => err);
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS - 100);
        now = 1_000 + CHAIN_TIP_READ_TIMEOUT_MS - 300;
        rejectFirst(new Error('grpc-status 503 transient'));
        await Promise.resolve();
        await Promise.resolve();
        now = 1_000 + CHAIN_TIP_READ_TIMEOUT_MS + 5;
        await jest.advanceTimersByTimeAsync(100);
        const error = await caught;
        expect(snapshotProofFreshnessUnknown(error)).toEqual({
          proofFreshnessReason: 'timeout_after_error',
          proofFreshnessPhase: 'before_gate',
          proofFreshnessAttempts: '1',
          proofFreshnessErrorClass: 'grpc',
          proofFreshnessTimeoutPath: 'timer_fired',
          proofFreshnessElapsedBucket: '5_to_15s',
          proofFreshnessReexecution: '0',
          proofFreshnessUnsettledTipReads: '3'
        });
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('annotates remaining_below_retry_delay with unsettledTipReads', async () => {
      jest.useFakeTimers();
      let now = 1_000;
      const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
      const fakeHex = '0x' + 'cd'.repeat(32);
      try {
        const pending = withFreshProof({
          executeAndProve: async () => ({ expirationBlock: FRESH }),
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: async () => {
            now += CHAIN_TIP_READ_TIMEOUT_MS - CHAIN_TIP_RETRY_DELAY_MS;
            throw new TypeError(`Load failed ${fakeHex}`);
          },
          getUnsettledTipReads: () => 0,
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS
        });
        const error = await pending.catch((err: unknown) => err);
        const diag = snapshotProofFreshnessUnknown(error);
        expect(diag).toEqual({
          proofFreshnessReason: 'timeout_after_error',
          proofFreshnessPhase: 'before_gate',
          proofFreshnessAttempts: '1',
          proofFreshnessErrorClass: 'network',
          proofFreshnessTimeoutPath: 'remaining_below_retry_delay',
          proofFreshnessElapsedBucket: '5_to_15s',
          proofFreshnessReexecution: '0',
          proofFreshnessUnsettledTipReads: '0'
        });
        expect(JSON.stringify(diag)).not.toContain(fakeHex);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('does not retry readTip or emit warnings after the bound timer settles', async () => {
      jest.useFakeTimers();
      let now = 1_000;
      const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
      let calls = 0;
      let rejectFirst!: (reason: unknown) => void;
      try {
        const pending = withFreshProof({
          executeAndProve: async () => ({ expirationBlock: FRESH }),
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: () => {
            calls += 1;
            if (calls === 1) {
              return new Promise<number>((_resolve, reject) => {
                rejectFirst = reject;
              });
            }
            return new Promise<number>(() => {});
          },
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS
        });
        const caught = pending.catch((err: unknown) => err);
        await Promise.resolve();
        // Advance to 0.5 ms short of the bound and fire the timer.
        now = 1_000 + CHAIN_TIP_READ_TIMEOUT_MS - 0.5;
        await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS);
        const error = await caught;
        expect(snapshotProofFreshnessUnknown(error)).toEqual({
          proofFreshnessReason: 'timeout_silent',
          proofFreshnessPhase: 'before_gate',
          proofFreshnessAttempts: '1',
          proofFreshnessErrorClass: 'none',
          proofFreshnessTimeoutPath: 'timer_fired',
          proofFreshnessElapsedBucket: '5_to_15s',
          proofFreshnessReexecution: '0'
        });
        const warnCountAtSettle = warnSpy.mock.calls.length;
        rejectFirst(new Error('late reject inside sub-1ms gap'));
        await Promise.resolve();
        await Promise.resolve();
        expect(calls).toBe(1);
        expect(warnSpy).toHaveBeenCalledTimes(warnCountAtSettle);

        // Late resolve inside the sub-1ms gap also stays silent.
        let resolveLate!: (tip: number) => void;
        now = 2_000;
        const latePending = withFreshProof({
          executeAndProve: async () => ({ expirationBlock: FRESH }),
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: () =>
            new Promise<number>(resolve => {
              resolveLate = resolve;
            }),
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS
        });
        const lateCaught = latePending.catch((err: unknown) => err);
        await Promise.resolve();
        now = 2_000 + CHAIN_TIP_READ_TIMEOUT_MS - 0.5;
        await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS);
        await lateCaught;
        const warnCountAfterLate = warnSpy.mock.calls.length;
        now = 2_000 + CHAIN_TIP_READ_TIMEOUT_MS + 10;
        resolveLate(TIP);
        await Promise.resolve();
        await Promise.resolve();
        expect(warnSpy).toHaveBeenCalledTimes(warnCountAfterLate);

        // Late retry rejection inside the sub-1ms gap also stays silent.
        let retryCalls = 0;
        let rejectSecond!: (reason: unknown) => void;
        now = 3_000;
        const retryPending = withFreshProof({
          executeAndProve: async () => ({ expirationBlock: FRESH }),
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: () => {
            retryCalls += 1;
            if (retryCalls === 1) return Promise.reject(new Error('first fast reject'));
            return new Promise<number>((_resolve, reject) => {
              rejectSecond = reject;
            });
          },
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS
        });
        const retryCaught = retryPending.catch((err: unknown) => err);
        await Promise.resolve();
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(CHAIN_TIP_RETRY_DELAY_MS);
        now = 3_000 + CHAIN_TIP_READ_TIMEOUT_MS - 0.5;
        await jest.advanceTimersByTimeAsync(CHAIN_TIP_READ_TIMEOUT_MS);
        await retryCaught;
        const warnCountAfterRetry = warnSpy.mock.calls.length;
        rejectSecond(new Error('late retry reject'));
        await Promise.resolve();
        await Promise.resolve();
        expect(warnSpy).toHaveBeenCalledTimes(warnCountAfterRetry);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it.each([
      ['unsettled_read_cap', new Error('chain tip: too many unsettled node reads'), true],
      ['timeout', new Error('request deadline_exceeded'), false],
      ['grpc', new Error('grpc-status header missing, mapped from HTTP status code 502'), false],
      ['network', new TypeError('Load failed'), false],
      ['wasm_trap', new WebAssembly.RuntimeError('unreachable'), false],
      ['other', new Error('completely opaque node answer 0xdeadbeef'), false]
    ] as const)(
      'classifies fast rejection %s with zero raw text in diagnostics',
      async (errorClass, tipError, isCap) => {
        const pending = withFreshProof({
          executeAndProve: async () => ({ expirationBlock: FRESH }),
          expirationBlockOf: proof => proof.expirationBlock,
          readTip: async () => {
            throw tipError;
          },
          isUnsettledTipRead: err => isCap && err === tipError,
          assertLive: () => {},
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS
        });
        const error = await pending.catch((err: unknown) => err);
        expect(snapshotProofFreshnessUnknown(error)).toEqual({
          proofFreshnessReason: 'rejected',
          proofFreshnessPhase: 'before_gate',
          proofFreshnessAttempts: '2',
          proofFreshnessErrorClass: errorClass
        });
      }
    );

    it('annotates after_gate on post-gate tip failure and guards throwing isUnsettledTipRead/name', async () => {
      let calls = 0;
      const hostile = Object.defineProperty(new Error('opaque'), 'name', {
        get() {
          throw new Error('throwing name');
        }
      });
      const pending = withFreshProof({
        executeAndProve: async () => ({ expirationBlock: FRESH }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => {
          calls += 1;
          if (calls === 1) return TIP;
          throw hostile;
        },
        isUnsettledTipRead: () => {
          throw new Error('predicate boom');
        },
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: { commit: async () => {}, retract: async () => {} }
      });
      const error = await pending.catch((err: unknown) => err);
      expect(snapshotProofFreshnessUnknown(error)).toEqual({
        proofFreshnessReason: 'rejected',
        proofFreshnessPhase: 'after_gate',
        proofFreshnessAttempts: '2',
        proofFreshnessErrorClass: 'other'
      });
    });

    it('annotates stale_proof for max_reexecutions, budget_exceeded, retract_failed, and pace buckets', async () => {
      // max_reexecutions, before_gate, 2, under_16s
      const maxRes = await run([STALE, STALE, STALE]).pending.catch((err: unknown) => err);
      expect(snapshotStaleProof(maxRes)).toEqual({
        staleProofReason: 'max_reexecutions',
        staleProofPhase: 'before_gate',
        staleProofReexecutions: '2',
        staleProofPace: 'under_16s'
      });

      // budget_exceeded, before_gate, 0, over_48s (50s pace > 48s window and 50s + 50s > 80s budget)
      jest.useFakeTimers();
      const budgetErr = await withFreshProof({
        executeAndProve: async () => {
          jest.advanceTimersByTime(MAINNET_PROOF_WINDOW_MS + 2_000);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: 80_000
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(budgetErr)).toEqual({
        staleProofReason: 'budget_exceeded',
        staleProofPhase: 'before_gate',
        staleProofReexecutions: '0',
        staleProofPace: 'over_48s'
      });

      // retract_failed, after_gate, 1, 16_to_48s
      let tip = TIP;
      let pass = 0;
      const retractErr = await withFreshProof({
        executeAndProve: async () => {
          pass += 1;
          jest.advanceTimersByTime(20_000);
          return { expirationBlock: pass === 1 ? STALE : tip + SUBMIT_EXPIRY_MARGIN_BLOCKS + 10 };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => tip,
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async () => {
            tip += 20;
          },
          retract: async () => {
            throw new Error('retract refused');
          }
        }
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(retractErr)).toEqual({
        staleProofReason: 'retract_failed',
        staleProofPhase: 'after_gate',
        staleProofReexecutions: '1',
        staleProofPace: '16_to_48s'
      });
    });

    it('annotates max_reexecutions with after_gate phase when post-gate check exhausts retries', async () => {
      let tip = TIP;
      const pending = withFreshProof({
        executeAndProve: async () => ({ expirationBlock: tip + SUBMIT_EXPIRY_MARGIN_BLOCKS + 10 }),
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => tip,
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async () => {
            tip += 20;
          },
          retract: async () => {}
        }
      });
      const error = await pending.catch((err: unknown) => err);
      expect(snapshotStaleProof(error)).toEqual({
        staleProofReason: 'max_reexecutions',
        staleProofPhase: 'after_gate',
        staleProofReexecutions: '2',
        staleProofPace: 'under_16s'
      });
    });

    it('emits 8-field stale_proof diagnostics with prover, fallback reason, dominant leg, and prior phase when preferDelegated is set', async () => {
      jest.useFakeTimers();

      // 1a. local_preferred across before_gate -> after_gate -> max_reexecutions; per-pass reset clears larger pass-1 prove_local.
      let tip = TIP;
      let passNum = 0;
      const localPreferredErr = await withFreshProof({
        preferDelegated: false,
        executeAndProve: async ({ recordLeg }) => {
          passNum += 1;
          if (passNum === 1) {
            recordLeg('prove_local', 900);
            return { expirationBlock: STALE };
          }
          recordLeg('prepare_tip', 50);
          recordLeg('execute_request', 100);
          return { expirationBlock: tip + SUBMIT_EXPIRY_MARGIN_BLOCKS + 10 };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => {
          jest.advanceTimersByTime(10);
          return tip;
        },
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async () => {
            tip += 20;
          },
          retract: async () => {}
        }
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(localPreferredErr)).toEqual({
        staleProofReason: 'max_reexecutions',
        staleProofPhase: 'after_gate',
        staleProofReexecutions: '2',
        staleProofPace: 'under_16s',
        staleProofPassProver: 'local_preferred',
        staleProofFallbackReason: 'none',
        staleProofDominantLeg: 'execute_request',
        staleProofPriorPhase: 'after_gate'
      });

      // 1b. read_tip accumulates across pre-gate and post-gate reads (400 + 400 > 500; single 400 < 500).
      let accumTip = TIP;
      const accumErr = await withFreshProof({
        preferDelegated: false,
        executeAndProve: async ({ recordLeg }) => {
          recordLeg('execute_request', 500);
          return { expirationBlock: accumTip + SUBMIT_EXPIRY_MARGIN_BLOCKS + 10 };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => {
          jest.advanceTimersByTime(400);
          return accumTip;
        },
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async () => {
            accumTip += 20;
          },
          retract: async () => {
            throw new Error('retract refused');
          }
        }
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(accumErr)).toEqual({
        staleProofReason: 'retract_failed',
        staleProofPhase: 'after_gate',
        staleProofReexecutions: '0',
        staleProofPace: 'under_16s',
        staleProofPassProver: 'local_preferred',
        staleProofFallbackReason: 'none',
        staleProofDominantLeg: 'read_tip',
        staleProofPriorPhase: 'none'
      });

      // 1c. recordLeg ignores non-positive and non-finite inputs independently of dominantLegOf.
      const filterNaNErr = await withFreshProof({
        preferDelegated: false,
        executeAndProve: async ({ recordLeg }) => {
          jest.advanceTimersByTime(50_000);
          recordLeg('prove_local', 500);
          recordLeg('prove_local', -400);
          recordLeg('prove_local', 0);
          recordLeg('prove_local', Number.NaN);
          recordLeg('prove_local', Number.POSITIVE_INFINITY);
          recordLeg('execute_request', 300);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: 80_000
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(filterNaNErr)?.staleProofDominantLeg).toBe('prove_local');

      const filterNegInfErr = await withFreshProof({
        preferDelegated: false,
        executeAndProve: async ({ recordLeg }) => {
          jest.advanceTimersByTime(50_000);
          recordLeg('prove_local', -500);
          recordLeg('prove_local', 200);
          recordLeg('execute_request', 100);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: 80_000
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(filterNegInfErr)?.staleProofDominantLeg).toBe('prove_local');

      // 2. delegated with dominant leg tie-breaking: prove_delegated > execute_request > prepare_tip > read_tip.
      const delegatedErr = await withFreshProof({
        preferDelegated: true,
        executeAndProve: async ({ recordLeg }) => {
          jest.advanceTimersByTime(50_000);
          recordLeg('read_tip', 300);
          recordLeg('prepare_tip', 300);
          recordLeg('execute_request', 300);
          recordLeg('prove_delegated', 300);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: 80_000
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(delegatedErr)).toEqual({
        staleProofReason: 'budget_exceeded',
        staleProofPhase: 'before_gate',
        staleProofReexecutions: '0',
        staleProofPace: 'over_48s',
        staleProofPassProver: 'delegated',
        staleProofFallbackReason: 'none',
        staleProofDominantLeg: 'prove_delegated',
        staleProofPriorPhase: 'none'
      });

      const execTieErr = await withFreshProof({
        preferDelegated: true,
        executeAndProve: async ({ recordLeg }) => {
          jest.advanceTimersByTime(50_000);
          recordLeg('read_tip', 300);
          recordLeg('prepare_tip', 300);
          recordLeg('execute_request', 300);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: 80_000
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(execTieErr)?.staleProofDominantLeg).toBe('execute_request');

      const prepTieErr = await withFreshProof({
        preferDelegated: true,
        executeAndProve: async ({ recordLeg }) => {
          jest.advanceTimersByTime(50_000);
          recordLeg('read_tip', 300);
          recordLeg('prepare_tip', 300);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: 80_000
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(prepTieErr)?.staleProofDominantLeg).toBe('prepare_tip');

      // 3. delegated_fallback on pass 0 keeps first fallback reason and prefers prove_local on tie.
      const fallbackErr = await withFreshProof({
        preferDelegated: true,
        executeAndProve: async ({ delegatedProveFailed, recordLeg }) => {
          delegatedProveFailed('timeout');
          delegatedProveFailed('error');
          jest.advanceTimersByTime(50_000);
          recordLeg('prove_delegated', 500);
          recordLeg('prove_local', 500);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: 80_000
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(fallbackErr)).toEqual({
        staleProofReason: 'budget_exceeded',
        staleProofPhase: 'before_gate',
        staleProofReexecutions: '0',
        staleProofPace: 'over_48s',
        staleProofPassProver: 'delegated_fallback',
        staleProofFallbackReason: 'timeout',
        staleProofDominantLeg: 'prove_local',
        staleProofPriorPhase: 'none'
      });

      // 4. local_forced on pass 1 after prior fallback defaults undefined reason to 'error', unavailable leg when no positive durations.
      let forcedPass = 0;
      let forcedTip = TIP;
      const forcedErr = await withFreshProof({
        preferDelegated: true,
        executeAndProve: async ({ delegatedProveFailed }) => {
          forcedPass += 1;
          if (forcedPass === 1) {
            delegatedProveFailed();
            return { expirationBlock: STALE };
          }
          return { expirationBlock: forcedTip + SUBMIT_EXPIRY_MARGIN_BLOCKS + 10 };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => forcedTip,
        assertLive: () => {},
        budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
        submitGate: {
          commit: async () => {
            forcedTip += 20;
          },
          retract: async () => {
            throw new Error('retract refused');
          }
        }
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(forcedErr)).toEqual({
        staleProofReason: 'retract_failed',
        staleProofPhase: 'after_gate',
        staleProofReexecutions: '1',
        staleProofPace: 'under_16s',
        staleProofPassProver: 'local_forced',
        staleProofFallbackReason: 'error',
        staleProofDominantLeg: 'unavailable',
        staleProofPriorPhase: 'before_gate'
      });

      // 5. local_forced on pass 1 after slow pass with no fallback retains fallbackReason 'none'.
      const slowForcedErr = await withFreshProof({
        preferDelegated: true,
        executeAndProve: async ({ recordLeg }) => {
          jest.advanceTimersByTime(MAINNET_PROOF_WINDOW_MS);
          recordLeg('prepare_tip', 250);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: 120_000
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(slowForcedErr)).toEqual({
        staleProofReason: 'budget_exceeded',
        staleProofPhase: 'before_gate',
        staleProofReexecutions: '1',
        staleProofPace: 'over_48s',
        staleProofPassProver: 'local_forced',
        staleProofFallbackReason: 'none',
        staleProofDominantLeg: 'prepare_tip',
        staleProofPriorPhase: 'before_gate'
      });

      // 6. preferDelegated: false ignores delegatedProveFailed fallback reason so validator never drops all 8 fields.
      const mismatchedFallbackErr = await withFreshProof({
        preferDelegated: false,
        executeAndProve: async ({ delegatedProveFailed }) => {
          delegatedProveFailed('timeout');
          jest.advanceTimersByTime(50_000);
          return { expirationBlock: STALE };
        },
        expirationBlockOf: proof => proof.expirationBlock,
        readTip: async () => TIP,
        assertLive: () => {},
        budgetMs: 80_000
      }).catch((err: unknown) => err);
      expect(snapshotStaleProof(mismatchedFallbackErr)).toEqual({
        staleProofReason: 'budget_exceeded',
        staleProofPhase: 'before_gate',
        staleProofReexecutions: '0',
        staleProofPace: 'over_48s',
        staleProofPassProver: 'local_preferred',
        staleProofFallbackReason: 'none',
        staleProofDominantLeg: 'unavailable',
        staleProofPriorPhase: 'none'
      });
    });
  });
});
