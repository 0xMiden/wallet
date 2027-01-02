import { errorNameOf } from 'lib/miden/back/offscreen-codec';
import { DELEGATED_PROVE_TIMEOUT_MS } from 'lib/miden/sdk/delegated-prove-timeout';
import { errorMessageParts, isWasmTrap, markErrorBeforeSubmit, someInCauseChain } from 'lib/miden/sdk/sdk-error-code';
import { WASM_LOCK_WATCHDOG_MS } from 'lib/miden/sdk/wasm-client-poison';
import { runningNow } from 'lib/mobile/background-time';
import {
  annotateProofFreshnessUnknown,
  annotateStaleProof,
  type ProofFreshnessAttempt1TimeoutPath,
  type ProofFreshnessElapsedBucket,
  type ProofFreshnessFirstErrorClass,
  type ProofFreshnessSilentTimeoutPath,
  type ProofFreshnessUnsettledTipReads,
  type StaleProofDiagnostics,
  type StaleProofDominantLeg,
  type StaleProofFallbackReason,
  type StaleProofPace,
  type StaleProofPhase,
  type StaleProofPriorPhase,
  type StaleProofReason,
  type StaleProofReexecutions
} from 'lib/telemetry/proof-freshness-diagnostics';

/**
 * Blocks a proof must outlive the chain tip by when it is sent: the node refuses one once `expiration <= tip + 2`, and
 * the POST itself can take two more blocks. A fee faucet with a transfer policy caps a transaction at 20 blocks from
 * its reference block, so on mainnet a proof goes stale 16 blocks, about 48 s, after that block, whatever delta it asked
 * for.
 */
export const SUBMIT_EXPIRY_MARGIN_BLOCKS = 4;

/** Executions one attempt may add after a stale proof. Each is a fresh execute and prove of the same approval. */
export const MAX_PROOF_REEXECUTIONS = 2;

/** Those 16 blocks at 3 s each. A pass at least this slow comes back stale, and the next at its pace would too. */
export const MAINNET_PROOF_WINDOW_MS = 48_000;

/**
 * Per-attempt RPC timeout for chain-tip reads, strictly below half of `CHAIN_TIP_READ_TIMEOUT_MS` (9 s) so a stalled
 * first `RpcClient` rejects with `RpcTimeoutError` at 4 s and triggers `readTipInTime`'s second attempt on a fresh
 * `RpcClient` instead of dying silently at the outer bound on attempt 1.
 */
export const CHAIN_TIP_RPC_TIMEOUT_MS = 4_000;

/**
 * How long a leaf waits to learn the tip, which it does while holding the WASM lock, before it stops without submitting.
 * Sized to cover two 4 s per-attempt RPC timeouts (`CHAIN_TIP_RPC_TIMEOUT_MS`) plus the retry backoff below.
 */
export const CHAIN_TIP_READ_TIMEOUT_MS = 9_000;

/** Short bounded delay before retrying a failed chain-tip read so transient resets do not burn attempt 2 immediately. */
export const CHAIN_TIP_RETRY_DELAY_MS = 250;

/** Headroom reserved after both chain-tip reads for `submitGate.commit()`, `submit()`, and `applyAfterSubmit()`. */
const POST_PROOF_SUBMIT_HEADROOM_MS = 14_000;

/** Total post-proof reserve: pre-gate and post-gate chain-tip reads plus submit headroom (32 s). */
const POST_PROOF_RESERVE_MS = 2 * CHAIN_TIP_READ_TIMEOUT_MS + POST_PROOF_SUBMIT_HEADROOM_MS;

/**
 * Running time one attempt's passes may reach in the extension's offscreen document, 32 s short of its 180 s write
 * deadline so both pre-gate and post-gate 9 s tip reads leave 14 s for `submitGate.commit()`, `submit()`, and
 * `applyAfterSubmit()`. A kill reads as an unknown outcome on a transaction nothing sent, so a re-execution starts only
 * if, at the last pass's pace, it ends inside this. That covers a 30 s wait on a silent remote prover, its fallback and
 * subsequent local passes.
 */
export const OFFSCREEN_PROOF_BUDGET_MS = 180_000 - POST_PROOF_RESERVE_MS;

/**
 * The same bound for the inline leaf on mobile and desktop, where no write deadline runs. What watches that hold is
 * its normal watchdog ledger, and an eviction reads as the same unknown outcome, so this stops 32 s short of that
 * ledger. Local proves count here though the ledger pauses for them, which can only stop an attempt sooner.
 */
export const INLINE_PROOF_BUDGET_MS = WASM_LOCK_WATCHDOG_MS - POST_PROOF_RESERVE_MS;

/** Every execution an attempt was allowed ended past its submit window. Nothing was sent (#2060). */
export class StaleProofError extends Error {
  readonly errorBeforeSubmit = true;

  constructor() {
    super(`Proof within ${SUBMIT_EXPIRY_MARGIN_BLOCKS} blocks of expiry with no re-execution left in this attempt`);
    this.name = 'StaleProofError';
  }
}

export function isStaleProofError(error: unknown): boolean {
  return someInCauseChain(error, link => link instanceof StaleProofError);
}

export const isProofStale = (expirationBlock: number, tip: number): boolean =>
  expirationBlock <= tip + SUBMIT_EXPIRY_MARGIN_BLOCKS;

/**
 * Tag what a re-execution's sync or execute threw. It left the row on 'proving', where the row alone reads as a failed
 * prove, though no prover ran (#2060). A tag and not a wrapper, since the lock and the classifiers read the error's
 * class. A value that cannot take the property (a frozen error) stays untagged, which only costs the prover copy.
 */
export function markFailedReexecution(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) {
    return Object.assign(new Error(String(error), { cause: error }), { failedReexecution: true });
  }
  try {
    Object.assign(error, { failedReexecution: true });
  } catch {
    // Frozen or a hostile proxy: no tag.
  }
  return error;
}

export const isFailedReexecution = (error: unknown): boolean =>
  someInCauseChain(error, link => 'failedReexecution' in link && link.failedReexecution === true);

const MAX_TIP_ERROR_SUMMARY_CHARS = 300;

const summarizeTipReadError = (cause: unknown): string => {
  let name: string | undefined;
  try {
    if (cause instanceof Error && typeof cause.name === 'string' && cause.name.length > 0) {
      name = cause.name;
    }
  } catch {
    // Guarded: an unreadable name must not lose the error message.
  }
  const detail = errorMessageParts(cause).find(part => part.length > 0);
  if (name && detail) return `${name}: ${detail}`.slice(0, MAX_TIP_ERROR_SUMMARY_CHARS);
  if (detail) return detail.slice(0, MAX_TIP_ERROR_SUMMARY_CHARS);
  if (name) return name.slice(0, MAX_TIP_ERROR_SUMMARY_CHARS);
  try {
    return String(cause).slice(0, MAX_TIP_ERROR_SUMMARY_CHARS);
  } catch {
    return 'unreadable error';
  }
};

/** A proof cannot be sent unless a chain tip establishes its freshness within the bounded read. */
export class ProofFreshnessUnknownError extends Error {
  readonly errorBeforeSubmit = true;

  constructor(message?: string, options?: ErrorOptions) {
    super(message || `Could not establish proof freshness within ${CHAIN_TIP_READ_TIMEOUT_MS} ms`, options);
    this.name = 'ProofFreshnessUnknownError';
  }
}

export const isProofFreshnessUnknownError = (error: unknown): boolean =>
  someInCauseChain(error, link => link instanceof ProofFreshnessUnknownError);

const FAST_PROVE_PACE_MS = MAINNET_PROOF_WINDOW_MS / 3;

const staleProofPaceOf = (provePace: number): StaleProofPace =>
  provePace < FAST_PROVE_PACE_MS ? 'under_16s' : provePace < MAINNET_PROOF_WINDOW_MS ? '16_to_48s' : 'over_48s';

type MeasurableStaleProofLeg = Exclude<StaleProofDominantLeg, 'unavailable'>;

const STALE_PROOF_LEG_PRIORITY: readonly MeasurableStaleProofLeg[] = [
  'prove_local',
  'prove_delegated',
  'execute_request',
  'prepare_tip',
  'read_tip'
];

const dominantLegOf = (legs: Partial<Record<MeasurableStaleProofLeg, number>>): StaleProofDominantLeg => {
  let bestLeg: StaleProofDominantLeg = 'unavailable';
  let bestMs = 0;
  for (const leg of STALE_PROOF_LEG_PRIORITY) {
    const duration = legs[leg];
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > bestMs) {
      bestLeg = leg;
      bestMs = duration;
    }
  }
  return bestLeg;
};

const proofReexecutionsOf = (reexecutions: number): StaleProofReexecutions =>
  reexecutions === 0 ? '0' : reexecutions === 1 ? '1' : '2';

const classifyTipReadError = (
  error: unknown,
  isUnsettledTipRead?: (error: unknown) => boolean
): ProofFreshnessFirstErrorClass => {
  if (someInCauseChain(error, isWasmTrap)) return 'wasm_trap';
  if (isUnsettledTipRead !== undefined && someInCauseChain(error, isUnsettledTipRead)) {
    return 'unsettled_read_cap';
  }
  const parts = errorMessageParts(error).map(part => part.toLowerCase());
  if (
    someInCauseChain(error, link => errorNameOf(link) === 'RpcTimeoutError') ||
    parts.some(
      part =>
        part.includes('timed out') ||
        part.includes('timeout') ||
        part.includes('deadline_exceeded') ||
        part.includes('deadline exceeded')
    )
  ) {
    return 'timeout';
  }
  if (
    parts.some(
      part =>
        part.includes('grpc') ||
        part.includes('status code') ||
        part.includes('rpc error') ||
        part.includes('transport error')
    )
  ) {
    return 'grpc';
  }
  if (
    parts.some(
      part =>
        part.includes('failed to fetch') ||
        part.includes('networkerror') ||
        part.includes('network error') ||
        part.includes('load failed') ||
        part.includes('abort') ||
        part.includes('connection')
    )
  ) {
    return 'network';
  }
  return 'other';
};

const elapsedBucketOf = (elapsedMs: number): ProofFreshnessElapsedBucket =>
  elapsedMs < 5_000 ? '3_to_5s' : elapsedMs < 15_000 ? '5_to_15s' : 'over_15s';

const unsettledTipReadsOf = (getUnsettledTipReads?: () => number): ProofFreshnessUnsettledTipReads | undefined => {
  if (!getUnsettledTipReads) return undefined;
  try {
    const count = getUnsettledTipReads();
    if (typeof count !== 'number' || !Number.isFinite(count)) return undefined;
    return count <= 0 ? '0' : count === 1 ? '1' : count === 2 ? '2' : '3';
  } catch {
    return undefined;
  }
};

type TipReadSilentTimeout = {
  ok: false;
  timedOut: true;
  attempts: 1;
  timeoutPath: ProofFreshnessSilentTimeoutPath;
  elapsedMs: number;
  unsettledTipReads?: ProofFreshnessUnsettledTipReads;
};

type TipReadTimeoutAfterError = {
  ok: false;
  timedOut: true;
  rejection: { error: unknown };
  elapsedMs: number;
  unsettledTipReads?: ProofFreshnessUnsettledTipReads;
} & (
  | { attempts: 1; timeoutPath: ProofFreshnessAttempt1TimeoutPath }
  | { attempts: 2; timeoutPath: ProofFreshnessSilentTimeoutPath }
  | { attempts: 2; timeoutPath: 'retry_rejected_past_bound'; firstRejection: { error: unknown } }
);

type TipReadFastRejection = {
  ok: false;
  timedOut: false;
  attempts: 2;
  rejection: { error: unknown };
};

type TipReadOutcome =
  | { ok: true; tip: number }
  | TipReadSilentTimeout
  | TipReadTimeoutAfterError
  | TipReadFastRejection;

const buildProofFreshnessUnknownError = (
  outcome: TipReadSilentTimeout | TipReadTimeoutAfterError | TipReadFastRejection,
  afterGate: boolean,
  reexecutions: number,
  isUnsettledTipRead?: (error: unknown) => boolean
): ProofFreshnessUnknownError => {
  if ('rejection' in outcome) {
    const error = new ProofFreshnessUnknownError(
      outcome.timedOut
        ? `Could not establish proof freshness within ${CHAIN_TIP_READ_TIMEOUT_MS} ms: ${summarizeTipReadError(outcome.rejection.error)}`
        : `Could not establish proof freshness: ${summarizeTipReadError(outcome.rejection.error)}`,
      { cause: outcome.rejection.error }
    );
    const errorClass = classifyTipReadError(outcome.rejection.error, isUnsettledTipRead);
    if (!outcome.timedOut) {
      annotateProofFreshnessUnknown(error, {
        proofFreshnessReason: 'rejected',
        proofFreshnessPhase: afterGate ? 'after_gate' : 'before_gate',
        proofFreshnessAttempts: '2',
        proofFreshnessErrorClass: errorClass
      });
      return error;
    }
    annotateProofFreshnessUnknown(error, {
      proofFreshnessReason: 'timeout_after_error',
      proofFreshnessPhase: afterGate ? 'after_gate' : 'before_gate',
      proofFreshnessAttempts: outcome.attempts === 1 ? '1' : '2',
      proofFreshnessErrorClass: errorClass,
      ...(outcome.timeoutPath === 'retry_rejected_past_bound'
        ? {
            proofFreshnessFirstErrorClass: classifyTipReadError(outcome.firstRejection.error, isUnsettledTipRead)
          }
        : {}),
      proofFreshnessTimeoutPath: outcome.timeoutPath,
      proofFreshnessElapsedBucket: elapsedBucketOf(outcome.elapsedMs),
      proofFreshnessReexecution: proofReexecutionsOf(reexecutions),
      ...(outcome.unsettledTipReads !== undefined ? { proofFreshnessUnsettledTipReads: outcome.unsettledTipReads } : {})
    });
    return error;
  }
  const error = new ProofFreshnessUnknownError();
  annotateProofFreshnessUnknown(error, {
    proofFreshnessReason: 'timeout_silent',
    proofFreshnessPhase: afterGate ? 'after_gate' : 'before_gate',
    proofFreshnessAttempts: '1',
    proofFreshnessErrorClass: 'none',
    proofFreshnessTimeoutPath: outcome.timeoutPath,
    proofFreshnessElapsedBucket: elapsedBucketOf(outcome.elapsedMs),
    proofFreshnessReexecution: proofReexecutionsOf(reexecutions),
    ...(outcome.unsettledTipReads !== undefined ? { proofFreshnessUnsettledTipReads: outcome.unsettledTipReads } : {})
  });
  return error;
};

/**
 * The timeout abandons a read on an RpcClient of its own, so nothing it leaves running touches the WASM client. A
 * failed read gets one more inside the same bound, because the first request after a resume is the one likely to fail.
 * Measures monotonic wall-clock time (`performance.now()`) rather than running time: block production advances while the
 * app is frozen, so a read spanning a freeze must fail closed and never accept a pre-freeze buffered tip. Check elapsed
 * time when accepting a response as well as when the timer fires: its callback can be delayed.
 */
const readTipInTime = (readTip: () => Promise<number>): Promise<TipReadOutcome> =>
  new Promise(resolve => {
    const startedAt = performance.now();
    let attemptStartedAt = startedAt;
    let settled = false;
    let cancelBound = () => {};
    let cancelRetryDelay = () => {};
    let attempts: 1 | 2 = 1;
    let priorRejection: { error: unknown } | undefined;
    const finish = (outcome: TipReadOutcome): void => {
      if (settled) return;
      settled = true;
      cancelBound();
      cancelRetryDelay();
      priorRejection = undefined;
      resolve(outcome);
    };
    const finishPriorTimeout = (rejection: { error: unknown }, elapsedMs: number): void => {
      finish(
        attempts === 2
          ? { ok: false, timedOut: true, attempts: 2, rejection, timeoutPath: 'timer_fired', elapsedMs }
          : { ok: false, timedOut: true, attempts: 1, rejection, timeoutPath: 'timer_fired', elapsedMs }
      );
    };
    const accept = (tip: number): void => {
      if (settled) return;
      const now = performance.now();
      const elapsedMs = now - startedAt;
      if (elapsedMs >= CHAIN_TIP_READ_TIMEOUT_MS || now - attemptStartedAt >= CHAIN_TIP_RPC_TIMEOUT_MS) {
        console.warn('[Guardian] chain tip read outlasted its bound; freshness is unknown');
        if (priorRejection !== undefined) {
          finish({
            ok: false,
            timedOut: true,
            attempts: 2,
            rejection: priorRejection,
            timeoutPath: 'late_resolve',
            elapsedMs
          });
        } else {
          finish({ ok: false, timedOut: true, attempts: 1, timeoutPath: 'late_resolve', elapsedMs });
        }
      } else {
        finish({ ok: true, tip });
      }
    };
    const boundTimer = setTimeout(() => {
      const elapsedMs = performance.now() - startedAt;
      console.warn('[Guardian] chain tip read outlasted its bound; freshness is unknown');
      if (priorRejection !== undefined) {
        finishPriorTimeout(priorRejection, elapsedMs);
      } else {
        finish({ ok: false, timedOut: true, attempts: 1, timeoutPath: 'timer_fired', elapsedMs });
      }
    }, CHAIN_TIP_READ_TIMEOUT_MS);
    cancelBound = () => clearTimeout(boundTimer);
    void (async () => {
      try {
        accept(await readTip());
      } catch (error) {
        if (settled) return;
        const elapsedMs = performance.now() - startedAt;
        if (elapsedMs >= CHAIN_TIP_READ_TIMEOUT_MS) {
          console.warn('[Guardian] chain tip read outlasted its bound; freshness is unknown', error);
          finish({
            ok: false,
            timedOut: true,
            attempts: 1,
            rejection: { error },
            timeoutPath: 'rejected_past_bound',
            elapsedMs
          });
          return;
        }
        priorRejection = { error };
        const remainingMs = CHAIN_TIP_READ_TIMEOUT_MS - elapsedMs;
        if (remainingMs <= CHAIN_TIP_RETRY_DELAY_MS) {
          console.warn('[Guardian] chain tip read outlasted its bound; freshness is unknown', error);
          finish({
            ok: false,
            timedOut: true,
            attempts: 1,
            rejection: priorRejection,
            timeoutPath: 'remaining_below_retry_delay',
            elapsedMs
          });
          return;
        }
        console.warn('[Guardian] chain tip read failed; reading it once more', error);
        await new Promise<void>(resolveDelay => {
          const delayTimer = setTimeout(() => {
            cancelRetryDelay = () => {};
            resolveDelay();
          }, CHAIN_TIP_RETRY_DELAY_MS);
          cancelRetryDelay = () => {
            cancelRetryDelay = () => {};
            clearTimeout(delayTimer);
            resolveDelay();
          };
        });
        if (settled) return;
        const afterDelayElapsedMs = performance.now() - startedAt;
        if (afterDelayElapsedMs >= CHAIN_TIP_READ_TIMEOUT_MS) {
          console.warn('[Guardian] chain tip read outlasted its bound; freshness is unknown', error);
          finish({
            ok: false,
            timedOut: true,
            attempts: 1,
            rejection: priorRejection,
            timeoutPath: 'retry_delay_expired',
            elapsedMs: afterDelayElapsedMs
          });
          return;
        }
        attempts = 2;
        attemptStartedAt = performance.now();
        try {
          accept(await readTip());
        } catch (retryError) {
          if (settled) return;
          const retryElapsedMs = performance.now() - startedAt;
          const timedOut = retryElapsedMs >= CHAIN_TIP_READ_TIMEOUT_MS;
          console.warn(
            timedOut
              ? '[Guardian] chain tip read outlasted its bound; freshness is unknown'
              : '[Guardian] chain tip read failed; freshness is unknown',
            retryError
          );
          finish(
            timedOut
              ? {
                  ok: false,
                  timedOut: true,
                  attempts: 2,
                  rejection: { error: retryError },
                  firstRejection: priorRejection,
                  timeoutPath: 'retry_rejected_past_bound',
                  elapsedMs: retryElapsedMs
                }
              : { ok: false, timedOut: false, attempts: 2, rejection: { error: retryError } }
          );
        }
      }
    })();
  });

export interface ProofPass {
  /** True on every pass after the first. */
  reexecuting: boolean;
  /** The remote prover cannot help this pass: it failed in this attempt, or one more wait on it cannot pay off. */
  proveLocally: boolean;
  /** This pass's delegated prove failed. Its own fallback still runs. */
  delegatedProveFailed: (reason?: Exclude<StaleProofFallbackReason, 'none'>) => void;
  /** Records elapsed running time for one step in the current pass. */
  recordLeg: (leg: MeasurableStaleProofLeg, durationMs: number) => void;
}

interface FreshProofSteps<T> {
  /** Executes at the current tip and proves. */
  executeAndProve: (pass: ProofPass) => Promise<T>;
  /** The proof's expiration, undefined when it has none to judge. */
  expirationBlockOf: (proven: T) => number | undefined;
  readTip: () => Promise<number>;
  /** Identifies the caller's unsettled-read concurrency-cap refusal without coupling this module to the SDK reader. */
  isUnsettledTipRead?: (error: unknown) => boolean;
  /** Snapshots active unsettled chain-tip reads prior to this call for closed timeout diagnostics. */
  getUnsettledTipReads?: () => number;
  /** Throws once the caller's WASM hold is gone. */
  assertLive: () => void;
  /** Running time the leaf's passes may reach before the limit that watches it. */
  budgetMs: number;
  /** Whether this attempt prefers delegated proving before falling back locally. */
  preferDelegated?: boolean;
  /** Paired submit-gate entry (`commit`) and rollback (`retract`) around the crossing / `'submitting'` write (#2325). */
  submitGate?: {
    commit: (proven: T) => Promise<void>;
    retract: () => Promise<void>;
  };
}

/**
 * Drive one attempt's execute and prove until its proof can still be accepted, before the attempt records a crossing,
 * and verify freshness again immediately after the submission gate / 'submitting' write before broadcast (#2060, #2325).
 * A later execution reference block is a later tip, and the co-signatures bind the proposal's own block rather than
 * that one, so the same approval executes again.
 *
 * An unreadable tip fails before submit: reconciliation cannot establish whether an unchecked proof was accepted.
 * The tip is read every time: a stall can hide in the client's lagging sync height, which no clock here can see.
 *
 * A delegated prove that fails is waited on once. A remote prover's 30 s timeout consumes most of a mainnet proof's
 * 48 s window, so a second pass behind a silent prover is likely to come back stale, and every such wait draws on the
 * hold's normal watchdog ledger. A pass's pace is timed from that failure, since the next pass skips the wait.
 *
 * A prover that answered can still stop answering, and a slowing one is how that starts. A re-execution keeps it only
 * if a whole timeout on top of the last pass's pace fits the budget, and only if that pace gave the proof a chance.
 */
export async function withFreshProof<T>({
  executeAndProve,
  expirationBlockOf,
  readTip,
  isUnsettledTipRead,
  getUnsettledTipReads,
  assertLive,
  budgetMs,
  preferDelegated,
  submitGate
}: FreshProofSteps<T>): Promise<T> {
  const startedAt = runningNow();
  let proveLocally = false;
  let paceFrom = startedAt;
  let priorPhase: StaleProofPriorPhase = 'none';
  let firstFallbackReason: StaleProofFallbackReason = 'none';
  let passStartedLocal = false;
  let passFellBack = false;
  let passLegs: Partial<Record<MeasurableStaleProofLeg, number>> = {};
  const recordLeg = (leg: MeasurableStaleProofLeg, durationMs: number): void => {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    passLegs[leg] = (passLegs[leg] ?? 0) + durationMs;
  };
  const delegatedProveFailed = (reason?: Exclude<StaleProofFallbackReason, 'none'>) => {
    proveLocally = true;
    paceFrom = runningNow();
    passFellBack = true;
    if (preferDelegated !== false && firstFallbackReason === 'none') firstFallbackReason = reason ?? 'error';
  };
  const staleProofDiag = (
    reason: StaleProofReason,
    phase: StaleProofPhase,
    reexecutions: number,
    provePace: number
  ): StaleProofDiagnostics => {
    const base: StaleProofDiagnostics = {
      staleProofReason: reason,
      staleProofPhase: phase,
      staleProofReexecutions: proofReexecutionsOf(reexecutions),
      staleProofPace: staleProofPaceOf(provePace)
    };
    if (preferDelegated === undefined) return base;
    return {
      ...base,
      staleProofPassProver: !preferDelegated
        ? 'local_preferred'
        : passStartedLocal
          ? 'local_forced'
          : passFellBack
            ? 'delegated_fallback'
            : 'delegated',
      staleProofFallbackReason: firstFallbackReason,
      staleProofDominantLeg: dominantLegOf(passLegs),
      staleProofPriorPhase: priorPhase
    };
  };
  const readFreshTip = async (): Promise<TipReadOutcome> => {
    const unsettledTipReads = unsettledTipReadsOf(getUnsettledTipReads);
    const tipStartedAt = runningNow();
    const tipRead = await readTipInTime(readTip);
    recordLeg('read_tip', runningNow() - tipStartedAt);
    assertLive();
    return tipRead.ok || !tipRead.timedOut || unsettledTipReads === undefined
      ? tipRead
      : { ...tipRead, unsettledTipReads };
  };
  const retractBestEffort = async (): Promise<void> => {
    if (!submitGate) return;
    try {
      await submitGate.retract();
    } catch (retractError) {
      console.warn('[Guardian] failed to retract submit gate after freshness check', retractError);
    }
  };
  const advanceOrThrowStale = async (
    reexecutions: number,
    provePace: number,
    expirationBlock: number,
    tip: number,
    afterGate: boolean
  ): Promise<void> => {
    const now = runningNow();
    const elapsed = now - startedAt;
    const pace = now - paceFrom;
    if (reexecutions === MAX_PROOF_REEXECUTIONS || elapsed + pace > budgetMs) {
      if (afterGate) await retractBestEffort();
      const error = new StaleProofError();
      annotateStaleProof(
        error,
        staleProofDiag(
          reexecutions === MAX_PROOF_REEXECUTIONS ? 'max_reexecutions' : 'budget_exceeded',
          afterGate ? 'after_gate' : 'before_gate',
          reexecutions,
          provePace
        )
      );
      throw error;
    }
    if (afterGate && submitGate) {
      try {
        await submitGate.retract();
      } catch (retractError) {
        assertLive();
        console.warn('[Guardian] failed to retract stale submit gate; stopping before retry', retractError);
        const error = new StaleProofError();
        annotateStaleProof(error, staleProofDiag('retract_failed', 'after_gate', reexecutions, provePace));
        throw error;
      }
      assertLive();
    }
    if (provePace >= MAINNET_PROOF_WINDOW_MS || elapsed + DELEGATED_PROVE_TIMEOUT_MS + pace > budgetMs) {
      proveLocally = true;
    }
    priorPhase = afterGate ? 'after_gate' : 'before_gate';
    console.warn(
      afterGate
        ? `[Guardian] proof expires at block ${expirationBlock} with the tip at ${tip} after the submit gate; executing again`
        : `[Guardian] proof expires at block ${expirationBlock} with the tip at ${tip}; executing again`
    );
  };

  for (let reexecutions = 0; ; reexecutions++) {
    paceFrom = runningNow();
    passStartedLocal = proveLocally;
    passFellBack = false;
    passLegs = {};
    const proven = await executeAndProve({
      reexecuting: reexecutions > 0,
      proveLocally,
      delegatedProveFailed,
      recordLeg
    });
    const expirationBlock = expirationBlockOf(proven);
    if (expirationBlock === undefined) {
      if (submitGate) {
        await submitGate.commit(proven);
        try {
          assertLive();
        } catch (error) {
          await retractBestEffort();
          throw error;
        }
      }
      return proven;
    }
    const tipRead = await readFreshTip();
    if (!tipRead.ok)
      throw markErrorBeforeSubmit(buildProofFreshnessUnknownError(tipRead, false, reexecutions, isUnsettledTipRead));
    const provePace = runningNow() - paceFrom;
    if (isProofStale(expirationBlock, tipRead.tip)) {
      await advanceOrThrowStale(reexecutions, provePace, expirationBlock, tipRead.tip, false);
      continue;
    }
    if (!submitGate) return proven;
    await submitGate.commit(proven);
    let postTipRead: TipReadOutcome;
    try {
      assertLive();
      postTipRead = await readFreshTip();
    } catch (error) {
      await retractBestEffort();
      throw error;
    }
    if (!postTipRead.ok) {
      await retractBestEffort();
      throw markErrorBeforeSubmit(buildProofFreshnessUnknownError(postTipRead, true, reexecutions, isUnsettledTipRead));
    }
    if (!isProofStale(expirationBlock, postTipRead.tip)) return proven;
    await advanceOrThrowStale(reexecutions, provePace, expirationBlock, postTipRead.tip, true);
  }
}
