// SW-side `MidenClientProxy` — the thin forwarder half of the offscreen
// WASM-client rehost (issue #260, slice 1).
//
// Today the wallet's singleton WASM `MidenClient` runs inline on the MV3
// service-worker thread, so a wedged WASM op holds locks that only a full
// realm teardown (SW eviction) can clear. Slice 1 proves the mechanism that
// fixes this: move a method (`getAccount`, here) into the `chrome.offscreen`
// document and forward the call over IPC, carrying a per-op `deadline_ms`.
// When a deadline fires, the SW `closeDocument()`s the offscreen realm — the
// wedged WASM call dies with it — reopens a fresh doc, and rejects the
// in-flight op(s) with `OperationAbortedError`.
//
// This is behind `MIDEN_USE_OFFSCREEN_CLIENT` (see the flag's own doc below for
// the per-bundle defaults — ON in the extension service worker, off elsewhere).
// With the flag off, every method here is a strict pass-through to the inline
// `getMidenClient()` singleton.

import { Account, getWasmOrThrow, Note, TransactionResult, type NoteQuery } from '@miden-sdk/miden-sdk/lazy';
import { Buffer } from 'buffer';
import { z } from 'zod';

import type { BuiltCreateRedPacketResult } from 'lib/miden/claim-links/lifecycle';
import type {
  BuildClaimPacketCreateInput,
  BuiltClaimPacketCreateWireResult,
  IConsumeClaimPacketLink
} from 'lib/miden/claim-links/types';
import { TRANSACTION_STAGES } from 'lib/miden/db/types';
import {
  readExistingGuardianHistoryGeneration,
  readGuardianHistoryGeneration,
  withWalletRecoveryLifetime
} from 'lib/miden/guardian/history-storage';
import { ProofFreshnessUnknownError, StaleProofError } from 'lib/miden/guardian/proof-freshness';
import { CalendarRecallReviewRequiredError } from 'lib/miden/helpers';
import type { NoteExportType } from 'lib/miden/sdk/constants';
import type { ConsumableNoteDto } from 'lib/miden/sdk/consumable-notes';
import { dryRunRequest, type DryRunResult } from 'lib/miden/sdk/dry-run-request';
import { collectInputNoteDetails } from 'lib/miden/sdk/input-note-detail';
import type { InputNoteSummaryDto } from 'lib/miden/sdk/input-note-summary';
import { reduceInputNoteSummary } from 'lib/miden/sdk/input-note-summary';
import {
  getMidenClient,
  getCurrentWasmLockHold,
  assertWasmHoldCurrent,
  withHoldSigner,
  withWasmClientLock,
  retireWasmClientForUnheldTrap,
  type WasmLockHold
} from 'lib/miden/sdk/miden-client';
import type {
  AssertLive,
  DetailsCommitmentMatches,
  InputNoteDetails,
  PswapCancelRequestOptions,
  PswapConsumeRequestInputs,
  RecoveryRangeResult,
  SwapNoteVerificationStep,
  TransactionCommitState
} from 'lib/miden/sdk/miden-client-interface';
import type { PswapLineageDto } from 'lib/miden/sdk/pswap-lineage';
import { reducePswapLineage } from 'lib/miden/sdk/pswap-lineage';
import {
  PartialPublicNoteMissingError,
  readGuardianHistoryP2ideNoteFiles,
  readRecoverablePublicNotes,
  resolveRecoveryScanRange
} from 'lib/miden/sdk/recovery-public-notes';
import { hasErrorBeforeSubmit, markErrorBeforeSubmit, markLockEvictedError } from 'lib/miden/sdk/sdk-error-code';
import { annotateServiceAccountReadOutcome } from 'lib/miden/sdk/service-account-read-error';
import {
  fetchPublicAccountStateB64,
  readRecoveryNoteFilesPage,
  restoreVerifiedRecoveryStoreInClient,
  type RecoveryNoteFilesPage,
  type RecoveryNoteFilesPageQuery,
  type RestoreVerifiedRecoveryStoreInput,
  type RestoreVerifiedRecoveryStoreResult
} from 'lib/miden/sdk/storage-recovery-ops';
import { observeVaultShortfallInHold } from 'lib/miden/sdk/vault-shortfall-observer';
import {
  WasmClientPoisonedError,
  isWasmClientPoisonReason,
  isWasmClientPoisonedError,
  WASM_LOCK_SYNC_WATCHDOG_MS
} from 'lib/miden/sdk/wasm-client-poison';
import {
  checkStorage,
  isStorageStalledNow,
  StorageStalledError,
  WalletStorageUnavailableError
} from 'lib/miden/storage-health';
import { readSwapFeeContext, type SwapFeeContext } from 'lib/miden/swap/fee-context';
import { tagLockedSignReason } from 'lib/miden/transaction/sign-callback';
import {
  getEffectiveFeeFaucetId,
  getEffectiveRpcUrl,
  getEndpointState,
  sameEndpointState,
  whenEndpointOverridesLoaded,
  type EndpointState
} from 'lib/miden-chain/effective-endpoints';
import { cacheScope, getNativeAssetIdSync, getVerificationBaseFeeSync } from 'lib/miden-chain/native-asset';
import type { BalanceVaultSnapshotDto, SerializedInputNoteDetail } from 'lib/shared/types';
import { safeOwnDiagnosticData } from 'lib/telemetry/closed-root-diagnostics';
import {
  annotateKernelProgram,
  isKernelProgramOffscreenMethod,
  validateKernelProgramDiagnostics
} from 'lib/telemetry/kernel-program-diagnostics';
import {
  annotateOffscreenDeadline,
  annotateOffscreenTransport,
  annotateTimeoutOrigin,
  classifyOffscreenTransportError,
  OFFSCREEN_DEADLINE_METHODS,
  validateTimeoutOrigin,
  type OffscreenDeadlineStage,
  type OffscreenTransportCallSite
} from 'lib/telemetry/offscreen-deadline-diagnostics';
import {
  annotateOffscreenGuardian,
  readSubmitGateRecordFailureReason,
  validateOffscreenGuardianDiagnostics
} from 'lib/telemetry/offscreen-guardian-diagnostics';
import {
  annotateProofFreshnessUnknown,
  annotateStaleProof,
  validateProofFreshnessUnknownDiagnostics,
  validateStaleProofDiagnostics
} from 'lib/telemetry/proof-freshness-diagnostics';
import {
  annotatePurchaseBuild,
  snapshotPurchaseBuild,
  validatePurchaseBuildDiagnostics
} from 'lib/telemetry/purchase-build-diagnostics';
import { annotatePreflightSyncError, validatePreflightSyncErrorClass } from 'lib/telemetry/state-conflict-diagnostics';
import {
  annotateTransactionExecution,
  validateTransactionExecutionDiagnostics
} from 'lib/telemetry/transaction-execution-diagnostics';
import {
  annotateVaultShortfall,
  isVaultShortfallErrorValue,
  validateVaultShortfallDiagnostics
} from 'lib/telemetry/vault-shortfall-diagnostics';

import {
  OFFSCREEN_CALL,
  OFFSCREEN_CANCEL,
  OFFSCREEN_RELOAD_ENDPOINTS,
  OFFSCREEN_TARGET,
  OperationAbortedError,
  b64ToBytes,
  bytesToB64,
  encodeArg,
  isOffscreenReconstructedErrorName,
  isOperationAbortedError,
  isVaultShortfallOffscreenMethod,
  type GuardianPipelineArgs,
  type OffscreenDeadlineTimer,
  type OffscreenReconstructedErrorName,
  type OffscreenTransportReason,
  type OffscreenCallRequest,
  type OffscreenCallResponse,
  type OffscreenSendDto,
  type OffscreenReloadEndpointsRequest,
  type OffscreenReloadEndpointsResponse,
  type OffscreenSignRequest,
  type OffscreenSignResponse,
  type OffscreenSubmitGateRequest,
  type OffscreenSubmitGateResponse
} from './offscreen-codec';
import {
  decrementCriticalOp,
  ensureOffscreenDocument,
  forceCloseOffscreenDocument,
  hasOffscreenDocument,
  incrementCriticalOp,
  isCriticalOpInFlight,
  isOffscreenAvailable
} from './offscreen-prover';
import type { Vault } from './vault';
import type {
  ConsumeTransaction,
  ITransactionStage,
  SendTransaction,
  StageDetail,
  SubmitEvidenceFields,
  SwapTransaction
} from '../db/types';
import {
  GuardianHistoryDataError,
  GuardianHistoryFeeLookupError,
  GuardianHistoryFeeUnavailableError
} from '../guardian/history-errors';
import {
  decodeGuardianSummaryWithCandidates,
  guardianSummarySchema,
  type DecodedGuardianHistory,
  type GuardianHistoryP2ideCandidates
} from '../sdk/guardian-history';
import type { SdkRecoveryStore } from '../sdk/store-name';
import { buildSignCallbackError, type SignCallbackReason } from '../transaction/sign-callback';
import type { NoteType } from '../types';

/**
 * Feature flag: route proxied methods through the offscreen document.
 *
 * Read as a module constant (mirroring `USE_OFFSCREEN_PROVING`) so a build with
 * the flag off dead-code-eliminates the offscreen branch.
 *
 * Defaults per bundle, which decide whether an op has a deadline at all:
 *   - extension service worker (`vite.background.config.ts`): ON. Ops are
 *     dispatched to the offscreen realm and DO get their `deadlineMs`.
 *   - extension UI, desktop, content scripts: OFF (env-overridable).
 *   - mobile: hardcoded off (no `chrome.offscreen` in WKWebView / Android
 *     WebView).
 *
 * So a backend op runs offscreen-with-deadline on the extension and INLINE WITH
 * NO DEADLINE on mobile and desktop. Anything long-running has to bound itself;
 * it cannot rely on a deadline to cut it off.
 */
const USE_OFFSCREEN_CLIENT = process.env.MIDEN_USE_OFFSCREEN_CLIENT === 'true';

/**
 * True when a proxy call would run its WASM in THIS realm rather than crossing to
 * the offscreen document — the flag off, or no `chrome.offscreen` (Firefox).
 *
 * Callers need this to reason about what a JS-level timeout actually buys them. A
 * timeout that rejects out of a `withWasmClientLock` callback RELEASES the mutex
 * while the underlying call keeps running; that is harmless when the WASM lives in
 * another realm behind its own mutex, or when the abandoned tail makes no WASM call
 * after its first suspension except on objects the flow built itself from plain
 * inputs (such as a signer key from a seed), never the client or any object a
 * client call returned. Otherwise it is a double borrow of the single-threaded client.
 */
export function runsWasmInThisRealm(): boolean {
  return !USE_OFFSCREEN_CLIENT || !isOffscreenAvailable();
}

/**
 * Per-op deadline (ms) for a pure read. A `getAccount` that hasn't returned in
 * this long is a wedge candidate; the deadline kill reclaims the realm.
 */
const READ_DEADLINE_MS = 15_000;

const balanceVaultSnapshotSchema = z
  .object({
    accountNonce: z.string().regex(/^\d+$/),
    vaultAssets: z.array(z.object({ faucetId: z.string().min(1), amountBaseUnits: z.string().regex(/^\d+$/) }))
  })
  .nullable();

const recoveryNoteFilesPageSchema = z.object({
  files: z.array(z.string()),
  consumed: z.array(z.tuple([z.string(), z.string()])),
  nextCursor: z.string().nullable()
});

const restoreVerifiedRecoveryStoreSchema = z.object({
  verifiedAccounts: z.number().int().nonnegative(),
  verifiedNotes: z.number().int().nonnegative()
});

/** A cancel-request build that may read its order note on the node: the read deadline plus its two 5 s node reads. */
const NODE_NOTE_CANCEL_DEADLINE_MS = READ_DEADLINE_MS + 10_000;

/**
 * Per-op deadline (ms) for a `syncState`. Sync is legitimately slow on testnet
 * — the balance/notes sync loop already wraps it in its own 30s
 * `SYNC_TIMEOUT_MS` — so this backstop sits ABOVE that: the caller's own timeout
 * fires first for an ordinary-slow sync, and this deadline kill only reclaims a
 * genuinely-wedged realm (design §1.2 `SYNC_DEADLINE`).
 */
const SYNC_DEADLINE_MS = 45_000;

/**
 * Per-op deadline (ms) for one pending-note recovery chunk (transport drain,
 * proposal-note import, or the import of one public-backfill range's notes; the
 * backfill's node reads take no op at all). Recovery is deliberately chunked into ops of this size - a single
 * long-held op starves queued reads past their dispatch-armed deadlines and
 * gets the realm killed.
 */
const NOTE_RECOVERY_CHUNK_DEADLINE_MS = 60_000;

/**
 * Per-op deadline (ms) for a dry run of one transaction request. Its execution reads the chain tip, so it sits above
 * a read's; a read's deadline is re-armed when the op wins the offscreen mutex, so this counts execution only.
 */
const DRY_RUN_DEADLINE_MS = 30_000;

/**
 * Decode one recovery chunk's JSON payload. Recovery decides whether to clear
 * the one-shot pending flag from these numbers, so a malformed payload has to
 * throw rather than degrade: an absent `failures` would otherwise make the
 * orchestrator's `sourceFailures` accumulator NaN, and `NaN > 0` is false —
 * reading as "every source succeeded" over a chunk that reported nothing.
 */
function parseRecoveryResult(method: string, resultB64: string | null): unknown {
  if (resultB64 == null) throw new Error(`${method}: offscreen document returned no result`);
  return JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64)));
}

function readRecoveryCount(method: string, parsed: unknown, field: string): number {
  const value = parsed && typeof parsed === 'object' ? Reflect.get(parsed, field) : undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${method}: offscreen document returned a malformed ${field}`);
  }
  return value;
}

function parseRecoveryCounts(method: string, resultB64: string | null): { imported: number; failures: number } {
  const parsed = parseRecoveryResult(method, resultB64);
  return {
    imported: readRecoveryCount(method, parsed, 'imported'),
    failures: readRecoveryCount(method, parsed, 'failures')
  };
}

/**
 * A recovery read runs in THIS realm on an `RpcClient` of its own, so it needs
 * this realm's WASM module and its effective endpoint, not the offscreen ones.
 */
async function prepareRecoveryRead(): Promise<void> {
  await whenEndpointOverridesLoaded();
  await getWasmOrThrow();
}

/**
 * The public backfill's node changed, or the wallet was replaced, between the read and the use of
 * its result. Not a pipeline kill: the pass fails the source and does not resume it.
 */
export class RecoveryContextReplacedError extends Error {
  constructor() {
    super('recovery context replaced');
    this.name = 'RecoveryContextReplacedError';
  }
}

/** Wallet and node ownership for a public recovery pass or a standalone read. */
export interface RecoveryBoundContext {
  generation: string;
  endpoints: EndpointState;
}

function bindRecoveryContext(generation: string, expected?: RecoveryBoundContext): RecoveryBoundContext {
  if (expected) {
    assertRecoveryContext(expected, generation);
    return expected;
  }
  return { generation, endpoints: getEndpointState() };
}

function assertRecoveryContext(bound: RecoveryBoundContext, generation: string | null): void {
  if (generation !== bound.generation || !sameEndpointState(bound.endpoints, getEndpointState())) {
    throw new RecoveryContextReplacedError();
  }
}

/**
 * Per-op deadline (ms) for a whole-op offscreen WRITE (`consumeNoteId`).
 *
 * This is the funds-risk knob (design §3.4). It must clear a legitimate
 * `execute (~1s) + prove (~3–10s MT) + submit + apply (~ms)` with wide margin,
 * yet sit far below the 30-min `MAX_WAIT_BEFORE_CANCEL` reaper. Crucially it is
 * PAUSED for the entire duration of every reverse-IPC sign round-trip
 * (`pauseDeadline`/`resumeDeadline`, design §2.5), so a slow Face-ID / unlock
 * sign is NEVER mistaken for a wedge — the deadline measures only WASM-execution
 * time between sign round-trips. When it does fire, the wedge is overwhelmingly
 * pre-submit (the multi-second WASM steps), which is fully safe (nothing on
 * chain); a mid-submit fire is left to node adjudication + `syncState` reconcile
 * (design §4), the same risk profile as today's eviction, now time-bounded.
 *
 * Overridable by the build ONLY so the E2E stack can retune it (#718). Every
 * shipping bundle leaves it at 180s, which each vite config's define sets: only
 * Jest reads the fallback below (`write-deadline-define-parity.test.ts`). It was
 * 90s, sized when a local prove could not finish at all (below), and that was
 * shorter than the slowest write the wallet itself allows: a delegated prove
 * may take `DELEGATED_PROVE_TIMEOUT_MS`
 * (30s) and then still has to submit and apply. Once local proving ran in the
 * prove worker (#945), a legitimate on-device proof of a multi-note claim ran
 * past 90s too, and each cut-off kept a Guardian proposal that blocked the
 * account (#1644). 180s covers the delegated timeout with margin, and the claim
 * cap (`MAX_NOTES_PER_UNATTENDED_CLAIM`) bounds what one local prove is asked to
 * do. The cost is 90s more realm time per genuine wedge. Raising it further on
 * the strength of a CI timing would trade a visible CI failure for an invisible
 * production hang, which is the one thing this knob exists to prevent.
 *
 * One op can run its execute and prove more than once: a Guardian leaf executes
 * again when a proof goes stale before its submit, and `withFreshProof` stops it at
 * `OFFSCREEN_PROOF_BUDGET_MS` so that ends as a failed row, not a kill here (#2060).
 *
 * The E2E override is pinned by a window at BOTH ends, so it is not a free knob:
 *
 *   slowest legitimate write  <  override  <  Playwright per-test timeout (300s,
 *                                             playwright.e2e.config.ts)
 *
 * Below the per-test timeout, or this deadline can never fire inside a test and
 * the wedge-reclaim built for exactly that case is dead code there — the spec
 * always dies first, turning a bounded, logged abort into an unexplained 300s
 * timeout with no Failed row. An earlier 600s override did precisely that.
 *
 * Above the slowest legitimate write — which, on the 0.16 SDK line, is never a
 * local prove. Local proving does not finish at all in a browser there: it traps a
 * few milliseconds in on a thread spawn wasm cannot service, and because the trap
 * leaves its promise unsettled rather than rejected, the prove neither returns nor
 * throws (see the quarantine note on `send-public-local-prove.spec.ts`). That makes
 * this deadline the only thing that reclaims the realm afterwards, and it means no
 * override could have let such a write through — an earlier 180s value was read as
 * having cut a legitimately-slow local prove short, but that prove had already
 * crashed and was never going to finish at any deadline. The bound that actually
 * binds is the delegated one: `DELEGATED_PROVE_TIMEOUT_MS` (30s), plus the execute,
 * submit and apply around it.
 *
 * 240s clears that with margin and stays well under the per-test timeout. It leaves
 * the healthy case untouched either way — delegated consumes that completed on the
 * same 2-core runner took 12.1s and 9.9s end to end.
 */
const WRITE_DEADLINE_MS = Number(process.env.MIDEN_WRITE_DEADLINE_MS ?? '180000');

/**
 * Dispatch-time BACKSTOP deadline (ms) for a whole-op offscreen WRITE (issue #260
 * flip-prep, defense-in-depth).
 *
 * A critical write's REAL {@link WRITE_DEADLINE_MS} is armed only at EXECUTION
 * START (`markOpStarted`, on the offscreen doc's `OFFSCREEN_OP_STARTED` signal),
 * so queue-wait behind other ops is off-budget and can't false-kill a healthy
 * queued write. But if that start signal is ever DROPPED while the SW stays alive,
 * the write would run — or wait — with NO timer and could hang until SW eviction
 * (a funds-path write stuck forever). To bound that, `dispatchOp` arms THIS
 * generous backstop at dispatch, which `markOpStarted` REPLACES with the real
 * `WRITE_DEADLINE_MS` on start. It is set far ABOVE any legitimate queue-wait so it
 * CANNOT false-kill a write merely queued behind slow ops — the exact bug arm-on-start
 * fixed — yet is bounded so a dropped-start op is eventually reclaimed instead of
 * hanging forever. The worst-case contiguous mutex-hold by other ops is a full
 * `syncState` (~45s) plus a write (~180s) ≈ 225s; the commit-wait, though its own
 * ceiling is now 150s, YIELDS the mutex during its inter-poll sleeps (follow-up #1),
 * so a queued write runs DURING those sleeps rather than waiting the whole poll — it
 * does not dominate queue-wait. 5min keeps headroom above 225s.
 * Normal path: dispatch → backstop(5min) → start → real(~180s). Dropped start:
 * dispatch → backstop(5min) fires → op killed (bounded, not hung).
 */
const CRITICAL_DISPATCH_BACKSTOP_MS = 300_000;

/**
 * Per-op deadline (ms) for `waitForTransactionCommit`. This op BLOCKS inside the
 * offscreen realm on an in-realm poll loop that reproduces the SDK's
 * `transactions.waitFor(id)` semantics (chain sync → id filter →
 * committed/discarded/timeout), throwing "Transaction confirmation timed out"
 * after its own ~60s poll window.
 *
 * WHY 150s and not the SDK's ~60s + a little: the offscreen commit-wait now YIELDS
 * the offscreen WASM mutex during each WASM-free inter-poll sleep (issue #260
 * post-flip follow-up #1), so other ops (balance polls, reads, queued writes) run
 * during those ~55s of sleep instead of being blocked for the whole poll. The
 * flip side is that THIS op's wall-clock — which this deadline measures from
 * execution start — now also includes the time OTHER ops hold the mutex during its
 * sleeps. On a busy realm that inflates a legitimate 60s poll's wall-clock well
 * beyond 70s, which the old value would false-kill. 150s gives clear headroom above
 * the 60s poll window plus realistic contention, while still bounding a genuinely
 * wedged realm. A killed commit-wait is recoverable, not funds-critical: the op
 * rejects with `OperationAbortedError`, which the structural guardian path treats
 * exactly like flag-off's waitFor timeout (→ cancelTransaction → Failed → completion
 * not run, recoverable by re-run) — so raising the ceiling trades a slightly later
 * reclaim of a truly-wedged wait for not false-killing a healthy contended one.
 * NOT a read's short `READ_DEADLINE_MS` (15s).
 */
const COMMIT_WAIT_DEADLINE_MS = 150_000;

interface InFlightOp {
  /** Resolve the caller's promise with the raw `resultB64` (or `null`). */
  resolveResult: (resultB64: string | null) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
  method: string;
  boundContext?: RecoveryBoundContext;
  /** The op's full deadline (ms), retained so a paused deadline can be re-armed
   * from scratch after a sign round-trip. `null` ⇒ no deadline. */
  deadlineMs: number | null;
  /** True for a whole-op offscreen WRITE. A critical op's OWN deadline MAY kill
   * the realm (the wedge case, design §3.3); a NON-critical (read) op's deadline
   * coincident with a critical op in flight downgrades to reject-without-kill. */
  critical: boolean;
  /** True while a reverse-IPC sign round-trip is outstanding for this op — its
   * deadline timer is cleared and re-armed on the sign response (design §2.5). */
  paused: boolean;
  /** Which timer is armed now, so a deadline abort can say which one fired. */
  timerPhase: OffscreenDeadlineTimer;
  /** True once the offscreen doc reported the op won its WASM mutex. */
  started: boolean;
  lastObservedStage: OffscreenDeadlineStage;
}

/**
 * op_id → in-flight op. A `closeDocument()` kill rejects EVERY entry, because
 * closing the doc kills every concurrent op's realm (design §1.3, §3.2).
 */
const inFlight = new Map<string, InFlightOp>();

/** The RAW hex-in/bytes-out sign callback shape the tx loop supplies (the SW's
 * `swSignCallback`). Flag-ON it crosses into the reverse-IPC handler, where the
 * offscreen document builds its byte-shaped keystore `sign` from it via
 * `buildSdkSignCallback`; flag-OFF it signs for the write's own WASM lock hold
 * (`withHoldSigner`), while every other hold keeps the realm signer (#878). */
type RawSignCallback = (publicKey: string, signingInputs: string) => Promise<Uint8Array>;

/** The per-step stage stamp the tx loop supplies for a staged write (PR #524) —
 * in practice `stage => setTransactionStage(row.id, stage)`. Same shape the SDK's
 * `MidenClientInterface.sendTransaction(tx, onStage)` takes, so the flag-OFF path
 * can hand it straight through unmodified. */
/**
 * A per-step stage stamp (PR #524).
 *
 * `detail.reliable === false` marks a stamp REPLAYED FROM THE OFFSCREEN REALM: it
 * crossed `chrome.runtime` fire-and-forget, so it carries no delivery or ordering
 * guarantee relative to the op's own reply. The stamp is still good enough to time
 * a step, but NOT to drive a control decision — see the funds-safety note in
 * `setTransactionStage`. A replayed 'submitting' stamp's detail also carries the
 * evidence the offscreen leaf read before its submit (#1081). An inline leaf passes
 * its evidence the same way and omits `reliable`.
 */
type StageCallback = (stage: ITransactionStage, detail?: StageDetail) => Promise<void> | void;

/**
 * op_id → the RAW `(publicKeyHex, signingInputsHex) => signatureBytes` callback
 * for that write op's mid-execute signing (design §2.7). The write dispatch
 * registers it before sending the OFFSCREEN_CALL and deletes it on settle/kill,
 * so the secret-touching callback is scoped to the op's lifetime. The reverse-IPC
 * handler looks it up when the offscreen doc requests a signature.
 */
const opSignCallbacks = new Map<string, RawSignCallback>();
const opRecoveryVaults = new Map<string, Vault>();
let recoveryVaultReader: (() => Vault | null) | undefined;
const recoveryPinSource = newOpId();
let recoveryPinEpoch = 0;
let pinnedRecoveryStore: { rpcUrl: string; usesCedarStore: boolean | null; epoch: number } | undefined;

/** Installs the SW vault reader so offscreen ops bind recovery writes to their initiating vault without a store cycle. */
export function setRecoveryVaultReader(reader: () => Vault | null): void {
  recoveryVaultReader = reader;
}

/** Returns the vault that initiated an in-flight offscreen op, or undefined once it settles. */
export function getOpRecoveryVault(opId: string): Vault | undefined {
  return opRecoveryVaults.get(opId);
}

/**
 * Ops that may sign with the reverse-IPC handler's default signer: a read that executes a
 * transaction (the dry run) and so has no callback of its own. Added before dispatch and
 * removed when the op settles, so a sign request naming any other op, or one of these after
 * it settled, is refused instead of reaching the vault.
 */
const opDefaultSignerOps = new Set<string>();

/**
 * op_id → the classified reason of that op's LAST failed reverse-IPC sign
 * (design §2.6). Recorded by the reverse-IPC handler only while the op still
 * holds a signer, and read by the write path after `inFlight` drops the op, so
 * a locked-mid-sign failure can be re-tagged onto the thrown error, making
 * `isLockedError(err)` in the tx loop DEFER (not Fail) the consume — the issue
 * #313 note-loss guard. Released with the signer: the write `finally`, a signing
 * read's `finally`, and the test critical dispatch. Op-scoped (keyed by op_id)
 * so it cannot bleed across ops.
 */
const opSignReasons = new Map<string, SignCallbackReason>();

/**
 * op_id → the per-step stage stamp for that write op (PR #524, preserved across
 * the rehost). Registered and torn down on the EXACT same lines as
 * {@link opSignCallbacks} — before dispatch, deleted in the write's `finally` —
 * because it is the same op-scoped-map pattern: the offscreen realm knows only
 * the `op_id`, so an inbound {@link OFFSCREEN_STAGE_EVENT} is mapped back to the
 * right transaction row purely through this entry.
 *
 * Consequences of the op-scoped lifetime, both deliberate: a stamp for an op that
 * already settled (or was killed) finds no entry and is dropped, and an op whose
 * caller passed no `onStage` registers nothing at all. Both are silent — a stage
 * stamp is TELEMETRY for the timing UI, never transaction state, so it must not be
 * able to fail a write.
 */
const opStageCallbacks = new Map<string, StageCallback>();

/**
 * Records an offscreen leaf's submit crossing before its realm may submit (#1644; the single-key send, swap and custom
 * writes since #1081, and a reviewed bridge source), and says whether it may: false once the leaf has settled. A throw
 * refuses the gate too, since a crossing that cannot be recorded must not happen.
 */
export type SubmitGate = ((evidence?: SubmitEvidenceFields) => Promise<boolean>) & {
  recheck?: () => Promise<boolean>;
  retract?: () => Promise<boolean>;
  settle?: () => void;
  failClosed?: () => Promise<void>;
  track?: (task: Promise<unknown>) => void;
};

/** op_id → that write's {@link SubmitGate}, on the same lifetime as {@link opStageCallbacks}. */
const opSubmitGates = new Map<string, SubmitGate>();

/**
 * op_id -> why that write's {@link SubmitGate} could not record the crossing, on the same lifetime as the gate. The
 * offscreen leaf gets only text for an answer, and a refusal always stops it, so {@link attachSubmitRefusal} gives the
 * failure back to the write's own rejection.
 */
const opSubmitRefusals = new Map<string, Error>();

/** op_id -> monotonic generation for the active submit-gate record attempt. */
const opSubmitRefusalGens = new Map<string, number>();

/**
 * Start a new submit-gate record attempt for an active in-flight op, clearing any prior refusal for that op.
 * Returns the generation token to pass to {@link recordOffscreenSubmitRefusal}, or `undefined` if the op is no longer
 * in flight with a live gate.
 */
export function beginOffscreenSubmitRecord(op_id: string): number | undefined {
  if (!inFlight.has(op_id) || !opSubmitGates.has(op_id)) return undefined;
  const recordGen = (opSubmitRefusalGens.get(op_id) ?? 0) + 1;
  opSubmitRefusalGens.set(op_id, recordGen);
  opSubmitRefusals.delete(op_id);
  return recordGen;
}

/**
 * Record why an op's submit gate refused before {@link handleOffscreenSubmitGate} ran (for example, when storage
 * health failed in the service-worker listener). Same guard as `handleOffscreenSubmitGate`: only while `op_id`
 * is still in flight and holds its gate, and only for the active record generation, so the write's `finally` removes it.
 */
export function recordOffscreenSubmitRefusal(op_id: string, err: unknown, recordGen?: number): boolean {
  if (!inFlight.has(op_id) || !opSubmitGates.has(op_id) || !(err instanceof Error)) return false;
  if (opSubmitRefusalGens.get(op_id) !== recordGen) return false;
  const reason = readSubmitGateRecordFailureReason(err);
  console.warn(`[submit-gate] op ${op_id} could not record its submit, reason: ${reason}`, err);
  opSubmitRefusals.set(op_id, err);
  return true;
}

/**
 * Make the recorded refusal the cause of the write's rejection, so this realm reads it as the inline path does: the row
 * gets the copy of an unrecorded crossing, and a wallet lock puts it back in the queue. Only an error that the leaf
 * raised before its submit qualifies. A kill is never tagged so, and its pipeline can still run.
 */
function attachSubmitRefusal(err: unknown, op_id: string): void {
  const refusal = opSubmitRefusals.get(op_id);
  if (refusal === undefined || !(err instanceof Error) || !hasErrorBeforeSubmit(err)) return;
  err.cause ??= refusal;
  if (safeOwnDiagnosticData(refusal, 'reason') === 'locked') tagLockedSignReason(err, 'locked');
}

function newOpId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  // Fallback for environments without crypto.randomUUID; op ids only need to be
  // unique within this SW, not cryptographically strong.
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Remove and return an op, clearing its deadline timer. Returns undefined if
 * it was already settled (e.g. a kill got there first) — callers no-op then. */
function takeInFlight(op_id: string): InFlightOp | undefined {
  const op = inFlight.get(op_id);
  if (!op) return undefined;
  opSubmitGates.get(op_id)?.settle?.();
  if (op.timer) clearTimeout(op.timer);
  inFlight.delete(op_id);
  opRecoveryVaults.delete(op_id);
  return op;
}

interface ReconstructedErrorFields {
  opId: unknown;
  error: unknown;
  errorReason: unknown;
}

function inspectOwnData(resp: unknown, key: string): { value: unknown; ownValid: boolean } {
  if (typeof resp !== 'object' || resp === null) return { value: undefined, ownValid: false };
  try {
    const descriptor = Object.getOwnPropertyDescriptor(resp, key);
    if (descriptor === undefined) {
      return { value: undefined, ownValid: !(key in resp) };
    }
    if (!Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      return { value: undefined, ownValid: false };
    }
    return { value: descriptor.value, ownValid: true };
  } catch {
    return { value: undefined, ownValid: false };
  }
}

function safeErrorText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return String(value ?? '');
  } catch {
    return 'unreadable error';
  }
}

/** Settle an op from a well-formed offscreen response (or `undefined` = doc
 * closed/reaped → treat as an abort, design §3.1). */
const RECONSTRUCTED_OFFSCREEN_ERRORS: Record<
  OffscreenReconstructedErrorName,
  (fields: ReconstructedErrorFields, op_id: string) => Error | undefined
> = {
  WasmClientPoisonedError: ({ error, errorReason }) => {
    const reason = isWasmClientPoisonReason(errorReason) ? errorReason : 'watchdog';
    const reconstructed = new WasmClientPoisonedError(reason, new Error(safeErrorText(error)));
    markLockEvictedError(reconstructed);
    return reconstructed;
  },
  StaleProofError: () => new StaleProofError(),
  ProofFreshnessUnknownError: ({ error }) => new ProofFreshnessUnknownError(safeErrorText(error)),
  CalendarRecallReviewRequiredError: () => new CalendarRecallReviewRequiredError(),
  GuardianHistoryFeeUnavailableError: () => new GuardianHistoryFeeUnavailableError(),
  GuardianHistoryFeeLookupError: () => new GuardianHistoryFeeLookupError(),
  GuardianHistoryDataError: ({ error }) => new GuardianHistoryDataError(safeErrorText(error)),
  RecoveryContextReplacedError: () => new RecoveryContextReplacedError(),
  WalletStorageUnavailableError: ({ opId }, op_id) => (opId === op_id ? new WalletStorageUnavailableError() : undefined)
};

function finishOp(op_id: string, resp: OffscreenCallResponse | undefined): void {
  const op = takeInFlight(op_id);
  if (!op) return;
  if (resp === undefined) {
    op.reject(new OperationAbortedError(op_id, 'doc-closed', { started: op.started }));
    return;
  }
  try {
    if (typeof resp !== 'object' || resp === null) {
      op.reject(new Error(`Offscreen call '${op.method}' failed: unreadable response`));
      return;
    }
    const okField = inspectOwnData(resp, 'ok');
    if (okField.ownValid && okField.value === true) {
      const resultField = inspectOwnData(resp, 'resultB64');
      if (
        resultField.ownValid &&
        (resultField.value === null || resultField.value === undefined || typeof resultField.value === 'string')
      ) {
        op.resolveResult(resultField.value ?? null);
        return;
      }
      op.reject(new Error(`Offscreen call '${op.method}' failed: unreadable response`));
      return;
    }
    if (!okField.ownValid || okField.value !== false) {
      op.reject(new Error(`Offscreen call '${op.method}' failed: unreadable response`));
      return;
    }
    const respOpId = safeOwnDiagnosticData(resp, 'op_id');
    const respError = safeOwnDiagnosticData(resp, 'error');
    const respErrorReason = safeOwnDiagnosticData(resp, 'errorReason');
    const respErrorCode = safeOwnDiagnosticData(resp, 'errorCode');
    const respErrorLanded = safeOwnDiagnosticData(resp, 'errorLanded');
    const respErrorBeforeSubmit = safeOwnDiagnosticData(resp, 'errorBeforeSubmit');
    const errorName = inspectOwnData(resp, 'errorName');
    const reject = (error: Error) => {
      try {
        if (respOpId === op_id) {
          const execution = validateTransactionExecutionDiagnostics(
            safeOwnDiagnosticData(resp, 'errorTransactionExecution')
          );
          if (
            (op.method === 'newTransaction' && execution?.executionRoute === 'ordinary_new_transaction') ||
            (op.method === 'guardianPipeline' && execution?.executionRoute === 'guardian_signed_request')
          ) {
            annotateTransactionExecution(error, execution);
          }
          if (op.method === 'buildPswapConsumeRequest') {
            const purchaseBuild = validatePurchaseBuildDiagnostics({
              purchaseBuildReason: safeOwnDiagnosticData(resp, 'errorPurchaseBuildReason')
            });
            if (purchaseBuild) {
              annotatePurchaseBuild(error, purchaseBuild);
            }
          }
          if (op.method === 'guardianPipeline') {
            if (error instanceof ProofFreshnessUnknownError) {
              const unknown = validateProofFreshnessUnknownDiagnostics(
                safeOwnDiagnosticData(resp, 'errorProofFreshnessUnknown')
              );
              if (unknown) annotateProofFreshnessUnknown(error, unknown);
            } else if (error instanceof StaleProofError) {
              const stale = validateStaleProofDiagnostics(safeOwnDiagnosticData(resp, 'errorStaleProof'));
              if (stale) annotateStaleProof(error, stale);
            }
          }
          if (isVaultShortfallOffscreenMethod(op.method) && isVaultShortfallErrorValue(error)) {
            const shortfall = validateVaultShortfallDiagnostics(safeOwnDiagnosticData(resp, 'errorVaultShortfall'));
            if (shortfall) annotateVaultShortfall(error, shortfall);
          }
          if (op.method === 'syncState') {
            const preflightSyncErrorClass = validatePreflightSyncErrorClass(
              safeOwnDiagnosticData(resp, 'errorPreflightSyncErrorClass')
            );
            if (preflightSyncErrorClass) annotatePreflightSyncError(error, preflightSyncErrorClass);
          }
          if (op.method === 'getAccount') {
            annotateServiceAccountReadOutcome(error, safeOwnDiagnosticData(resp, 'errorServiceAccountReadOutcome'));
          }
          if (
            isKernelProgramOffscreenMethod(op.method) &&
            errorName.ownValid &&
            errorName.value === undefined &&
            error.name === 'Error'
          ) {
            const kernelProgram = validateKernelProgramDiagnostics(safeOwnDiagnosticData(resp, 'errorKernelProgram'));
            if (kernelProgram) annotateKernelProgram(error, kernelProgram);
          }
          if (op.method === 'guardianPipeline' && errorName.ownValid && error.name === 'Error') {
            const offscreenGuardian = validateOffscreenGuardianDiagnostics(
              safeOwnDiagnosticData(resp, 'errorOffscreenGuardian')
            );
            if (offscreenGuardian) annotateOffscreenGuardian(error, offscreenGuardian);
          }
          if (
            errorName.ownValid &&
            (errorName.value === undefined ||
              (typeof errorName.value === 'string' && !isOffscreenReconstructedErrorName(errorName.value))) &&
            error.name === 'Error'
          ) {
            const timeoutOrigin = validateTimeoutOrigin(safeOwnDiagnosticData(resp, 'errorTimeoutOrigin'));
            if (timeoutOrigin && timeoutOrigin !== 'unclassified') annotateTimeoutOrigin(error, timeoutOrigin);
          }
        }
      } catch {
        /* Diagnostic reads cannot replace the operation's rejection. */
      }
      op.reject(error);
    };
    // Preserve the SDK's stable error code end-to-end (issue #260, funds-critical).
    // Re-attach it onto the rejection under `errorCode`, one of the two names
    // `extractSdkErrorCode` reads. That code - which the wallet's own
    // `ApplyAfterSubmitError` sets - is what lets the SW classify a round-tripped
    // apply-after-submit failure (`isApplyAfterSubmitError`) identically to the
    // flag-off inline path: its row takes its type's landed verdict and is never
    // requeued into a second submit. The rejection's MESSAGE also embeds the offscreen
    // realm's verbatim text, which the classifier reads as a fallback. The landed
    // transaction's id and private output note count ride along as one `landed` object,
    // the name `extractLanded` reads, so the row still records them (#1233).
    // Shared by all five writes via `dispatchOffscreenWrite`/this single choke point. A
    // code-less failure (`undefined`) leaves the error untagged, exactly as before.
    //
    // A lock-recovery eviction inside the offscreen realm is rebuilt as the same
    // TYPE it was thrown as (issue #775). It has to be: that error means "the op
    // was abandoned, outcome unknown", and the classifiers that act on it —
    // `tryCompleteKilledConsume`'s node adjudication, and the may-have-submitted
    // crossing in `cancelTransactionAfterPipelineStopped` — key off the class,
    // not off a code. Arriving as a bare `Error` it read as an ordinary failure,
    // which for a send lets Retry mint a second payment while the abandoned
    // offscreen op is still able to submit. Same argument as `finishOpError`'s.
    if (isOffscreenReconstructedErrorName(errorName.value)) {
      const reconstructed = RECONSTRUCTED_OFFSCREEN_ERRORS[errorName.value](
        { opId: respOpId, error: respError, errorReason: respErrorReason },
        op_id
      );
      if (reconstructed !== undefined) {
        reject(reconstructed);
        return;
      }
    }
    const err = new Error(`Offscreen call '${op.method}' failed: ${safeErrorText(respError)}`);
    if (typeof respErrorCode === 'string') (err as { errorCode?: string }).errorCode = respErrorCode;
    if (respErrorLanded !== undefined) Object.assign(err, { landed: respErrorLanded });
    if (respErrorBeforeSubmit === true) markErrorBeforeSubmit(err);
    reject(err);
  } catch {
    op.reject(new Error(`Offscreen call '${op.method}' failed: unreadable response`));
  }
}

const TRANSPORT_MESSAGES: ReadonlyArray<readonly [string, OffscreenTransportReason]> = [
  ['The message port closed before a response was received.', 'response_channel_closed'],
  [
    'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received.',
    'response_channel_closed'
  ],
  ['Extension context invalidated.', 'context_invalidated'],
  ['Could not establish connection. Receiving end does not exist.', 'no_receiver']
];

function transportReasonOf(error: unknown): OffscreenTransportReason {
  const message = typeof error === 'string' ? error : safeOwnDiagnosticData(error, 'message');
  if (typeof message !== 'string') return 'unknown';
  return (
    TRANSPORT_MESSAGES.find(([prefix]) => message === prefix || message.startsWith(`${prefix} `))?.[1] ?? 'unknown'
  );
}

/** Preserve the abort class for settlement, whatever caused the browser messaging failure. */
function finishOpError(op_id: string, err: unknown, callSite: OffscreenTransportCallSite = 'async_reject'): void {
  const op = takeInFlight(op_id);
  if (!op) return;
  const aborted = new OperationAbortedError(op_id, 'transport', {
    started: op.started,
    transportReason: transportReasonOf(err)
  });
  annotateOffscreenTransport(aborted, classifyOffscreenTransportError(err, callSite));
  aborted.cause = err;
  op.reject(aborted);
}

/** Reject every still-in-flight op with a deadline abort naming the op whose deadline closed the document. */
function rejectAllInFlight(
  killerId: string,
  deadline: { timer: OffscreenDeadlineTimer; killer: 'write' | 'read' }
): void {
  for (const op_id of Array.from(inFlight.keys())) {
    const op = takeInFlight(op_id);
    if (op) {
      const error = new OperationAbortedError(op_id, 'deadline', {
        started: op.started,
        deadline: { ...deadline, owner: op_id === killerId ? 'own' : 'collateral' }
      });
      if (op_id === killerId && deadline.killer === 'write' && op.started && deadline.timer === 'started')
        annotateOffscreenDeadline(error, {
          offscreenDeadlineMethod: OFFSCREEN_DEADLINE_METHODS.find(method => method === op.method) ?? 'unobserved',
          offscreenDeadlineStage: op.lastObservedStage
        });
      op.reject(error);
    }
  }
}

/** The reject-without-kill a read deadline uses when it must not tear the realm down. */
function rejectDeadlineNoKill(op_id: string, op: InFlightOp): void {
  const taken = takeInFlight(op_id);
  taken?.reject(
    new OperationAbortedError(op_id, 'deadline-no-kill', {
      started: op.started,
      deadline: { owner: 'own', timer: op.timerPhase, killer: 'read' }
    })
  );
  if (taken && !op.started) {
    try {
      void Promise.resolve(
        chrome.runtime.sendMessage({
          target: OFFSCREEN_TARGET,
          type: OFFSCREEN_CANCEL,
          op_id
        })
      ).catch(() => {});
    } catch {
      /* Extension context invalidated or messaging unavailable; caller is already rejected. */
    }
  }
}

const RESTORE_NOTE_CHUNK_SIZE = 32;

const swapNoteVerificationsSchema = z.object({
  result: z
    .object({
      noteId: z.string(),
      orderId: z.string(),
      verified: z.boolean(),
      error: z.string().optional()
    })
    .nullable(),
  hasMore: z.boolean()
});

function shouldDowngradeReadDeadline(op: InFlightOp): boolean {
  if (op.critical) return false;
  if (isCriticalOpInFlight()) return true;
  const activeOps = Array.from(inFlight.values());
  if (
    (!op.started || op.method !== 'restoreVerifiedRecoveryStore') &&
    activeOps.some(active => active !== op && active.started && active.method === 'restoreVerifiedRecoveryStore')
  ) {
    return true;
  }
  if (
    !op.started &&
    activeOps.some(active => active !== op && active.started && active.method === 'verifyUnverifiedSwapNotes')
  ) {
    return true;
  }
  if (!op.started && activeOps.some(active => active !== op && active.started && active.method === 'importNoteBytes')) {
    return true;
  }
  return !op.started && activeOps.some(active => active !== op && active.started && active.method === 'syncState');
}

function downgradeReadDeadline(op_id: string, op: InFlightOp): boolean {
  if (!shouldDowngradeReadDeadline(op)) return false;
  // The read can expire while the worker finishes a critical operation or an observed sync.
  rejectDeadlineNoKill(op_id, op);
  return true;
}

/**
 * The deadline handler (design §3.2, §3.3). Who may kill during a critical op:
 *   - a NON-critical (read) op's deadline while ANY critical op is in flight →
 *     DOWNGRADE to a reject-without-kill of just this op; the realm (and the live
 *     write / prove) survives. This is the whole point of `criticalOpCount`.
 *   - a critical op's OWN deadline (the wedge case #260 targets) → MAY kill.
 *   - a queued non-critical op's deadline during an observed sync → fail only that op.
 *   - other read deadlines with no critical or protected started op in flight → kill + reopen as before.
 */
async function onDeadline(op_id: string): Promise<void> {
  const op = inFlight.get(op_id);
  if (!op) return; // already settled
  // Defensive: a paused op's timer is cleared, so onDeadline shouldn't fire for
  // it — but if a stale timer callback races the pause, do nothing.
  if (op.paused) return;
  // The timer that fired is the op's current one at entry; a start signal or sign resume arms a new one.
  const firedTimer = op.timer;
  const isCurrent = () => inFlight.get(op_id) === op && !op.paused && op.timer === firedTimer;

  if (downgradeReadDeadline(op_id, op)) return;

  // Either this IS the critical op whose own deadline fired (kill the wedge), or
  // a read deadline with no active operation to preserve (kill + reopen).
  // Read before the close: a start signal or sign resume during it re-arms this op's timer.
  const deadline = { timer: op.timerPhase, killer: op.critical ? 'write' : 'read' } as const;
  // A deadline on a browser whose IndexedDB is not answering is that stall, not a wedged realm: the reopened document
  // would open the same database and hang again, an endless close/reopen loop (#2148). A read just fails; a write
  // still tears down the realm it may be wedging, but nothing is reopened.
  const storageStalled = await checkStorage();
  // The probe can take seconds: the op may settle or pause, or a write or sync may start.
  // A re-armed op has a fresh deadline of its own and a newer firing; this one is superseded.
  if (!isCurrent()) return;
  if (storageStalled && !op.critical) {
    takeInFlight(op_id)?.reject(new StorageStalledError());
    return;
  }
  if (downgradeReadDeadline(op_id, op)) return;
  // The close waits on the lifecycle lock and on hasOffscreenDocument, so it asks again just before closeDocument: a
  // start signal or sign resume may have superseded this firing, or an operation to preserve may have started.
  const closeResult = await forceCloseOffscreenDocument(() => isCurrent() && !shouldDowngradeReadDeadline(op));
  // Not closed, and no longer the current firing: leave the replacement timer or the paused sign.
  if (closeResult !== 'closed' && !isCurrent()) return;
  if (closeResult === 'blocked') {
    // Only this read fails, even if the operation that blocked the close has already finished.
    rejectDeadlineNoKill(op_id, op);
    return;
  }
  if (closeResult === 'absent' && downgradeReadDeadline(op_id, op)) return;
  // Closing the doc killed every concurrent op's realm — reject them all.
  // A start signal that lands while closeDocument itself is in flight does not supersede that kill.
  // TODO(slice 4): there is a small window where an op whose sendMessage is
  // mid-flight (but whose result would have been fine) gets rejected as a
  // collateral 'deadline' abort. Harmless for idempotent reads; slice 4 must
  // weigh this against the write kill-window taxonomy (design §5) before routing
  // writes through here.
  rejectAllInFlight(op_id, deadline);
  if (closeResult === 'closed' && !storageStalled) {
    // Reopen eagerly so the next call doesn't pay the cold start on its own
    // critical path. Best-effort: the next call's ensureOffscreenDocument()
    // would recreate it anyway.
    await ensureOffscreenDocument().catch(() => {});
  }
}

/**
 * The low-level dispatch (design §1.2 `call` + §3). Forwards a method call to
 * the offscreen doc under a caller-supplied `op_id` and enforces the per-op
 * deadline. `critical` marks a whole-op write so `onDeadline` treats its own
 * deadline as killable while shielding it from coincident read deadlines.
 * Resolves with the raw `resultB64` (base64 result, or `null`).
 */
async function dispatchOp(
  op_id: string,
  method: string,
  args: unknown[],
  deadlineMs: number | null,
  critical: boolean,
  submitGated = false,
  boundContext?: RecoveryBoundContext
): Promise<string | null> {
  const initiatingVault = recoveryVaultReader?.() ?? null;
  if (initiatingVault) opRecoveryVaults.set(op_id, initiatingVault);
  // Both run before the op exists, so a failure here means it never ran: tagged, and nothing is registered whose
  // deadline could later close the document under every write in flight (#1081).
  try {
    // While storage is stalled nothing may be dispatched: every op would park on the same stuck database and pile up.
    if (await isStorageStalledNow()) throw new StorageStalledError();
    await ensureOffscreenDocument();
  } catch (error) {
    opRecoveryVaults.delete(op_id);
    throw markErrorBeforeSubmit(error);
  }
  // The `miden-sync` alarm can get here before start() has loaded this realm's override, when the state the
  // envelope carries would still be the build's network. The load settles even when it fails.
  await whenEndpointOverridesLoaded();
  let argsB64: string[];
  try {
    argsB64 = args.map(encodeArg);
  } catch (error) {
    opRecoveryVaults.delete(op_id);
    throw markErrorBeforeSubmit(error);
  }
  // Only a bound public import re-reads here. The generation read is the last await; the compare, the
  // in-flight registration and the send are one turn, so a context that moved is refused before the envelope.
  if (boundContext) {
    try {
      const generation = await readExistingGuardianHistoryGeneration();
      assertRecoveryContext(boundContext, generation);
    } catch (error) {
      opRecoveryVaults.delete(op_id);
      throw error;
    }
  }
  return new Promise<string | null>((resolve, reject) => {
    // A whole-op WRITE (critical) does NOT arm its REAL deadline at dispatch: that
    // is armed at EXECUTION START via `markOpStarted` when the op wins the offscreen
    // WASM mutex (issue #260 flip-prep #3), so queue-wait behind other ops on that
    // single mutex is off-budget and can't false-kill a healthy write. Instead it
    // arms a GENEROUS `CRITICAL_DISPATCH_BACKSTOP_MS` backstop here (defense-in-depth):
    // if the `OFFSCREEN_OP_STARTED` signal is ever dropped, the write can't hang
    // timer-less until SW eviction — the backstop eventually reclaims it — yet the
    // backstop sits far above any legitimate queue-wait, so it can't false-kill a
    // merely-queued write. `markOpStarted` REPLACES it with the real `deadlineMs`.
    // A read (non-critical) keeps arming its real deadline at dispatch — it covers
    // the whole round-trip — and `markOpStarted` merely re-arms it fresh at start.
    // Either way `op.deadlineMs` retains the REAL deadline, so the on-start re-arm
    // uses it, not the backstop.
    const timer =
      deadlineMs != null
        ? setTimeout(
            () => {
              void onDeadline(op_id);
            },
            critical ? CRITICAL_DISPATCH_BACKSTOP_MS : deadlineMs
          )
        : null;
    inFlight.set(op_id, {
      resolveResult: resolve,
      reject,
      timer,
      method,
      deadlineMs,
      critical,
      paused: false,
      timerPhase: critical ? 'backstop' : 'dispatch',
      started: false,
      lastObservedStage: 'not_observed',
      ...(boundContext ? { boundContext } : {})
    });

    const endpoints = getEndpointState();
    const envelope: OffscreenCallRequest = {
      target: OFFSCREEN_TARGET,
      type: OFFSCREEN_CALL,
      op_id,
      method,
      argsB64,
      deadline_ms: deadlineMs,
      endpoints,
      ...(pinnedRecoveryStore && pinnedRecoveryStore.rpcUrl === getEffectiveRpcUrl()
        ? {
            recoveryUsesCedarStore: pinnedRecoveryStore.usesCedarStore,
            recoveryPinEpoch: pinnedRecoveryStore.epoch,
            recoveryPinSource
          }
        : {}),
      ...(isVaultShortfallOffscreenMethod(method)
        ? {
            feeConfig: {
              scope: cacheScope(),
              feeFaucetId: getEffectiveFeeFaucetId() ?? null,
              nativeAssetId: getNativeAssetIdSync(),
              verificationBaseFee: getVerificationBaseFeeSync()
            }
          }
        : {}),
      ...(submitGated ? { submitGated: true } : {})
    };
    // Settle both rejected promises and synchronous messaging errors through the registered op.
    try {
      Promise.resolve(chrome.runtime.sendMessage(envelope)).then(
        resp => finishOp(op_id, resp as OffscreenCallResponse | undefined),
        err => finishOpError(op_id, err, 'async_reject')
      );
    } catch (err) {
      finishOpError(op_id, err, 'sync_throw');
    }
  });
}

/** The generic (non-critical) RPC entry: generate an op_id and dispatch a read. */
function dispatchWithDeadline(
  method: string,
  args: unknown[],
  deadlineMs: number | null,
  boundContext?: RecoveryBoundContext
): Promise<string | null> {
  return dispatchOp(newOpId(), method, args, deadlineMs, false, false, boundContext);
}

/** A read whose op may sign with the reverse-IPC default signer while it runs (see {@link opDefaultSignerOps}). */
async function dispatchSigningRead(method: string, args: unknown[], deadlineMs: number | null): Promise<string | null> {
  const op_id = newOpId();
  opDefaultSignerOps.add(op_id);
  try {
    return await dispatchOp(op_id, method, args, deadlineMs, false);
  } finally {
    opDefaultSignerOps.delete(op_id);
    opSignReasons.delete(op_id);
  }
}

// --- Reverse-IPC sign channel (issue #260, slice 5, design §2) --------------

/**
 * PAUSE an op's deadline for the duration of an outstanding sign round-trip
 * (design §2.5). A sign can block indefinitely on the user (Face ID, an unlock
 * prompt); the write's deadline must not count that wall-clock, or a slow sign
 * would be mistaken for a wedge and kill a healthy write. Clears the timer and
 * marks the op paused; no-op if the op already settled.
 */
function pauseDeadline(op_id: string): void {
  const op = inFlight.get(op_id);
  if (!op || op.paused) return;
  if (op.timer) clearTimeout(op.timer);
  op.timer = null;
  op.paused = true;
}

/**
 * RE-ARM an op's deadline after its sign round-trip resolved (design §2.5). The
 * deadline restarts from scratch, so it measures only WASM-execution time
 * BETWEEN sign round-trips. No-op if the op already settled while paused (e.g. a
 * kill got there first).
 */
function resumeDeadline(op_id: string): void {
  const op = inFlight.get(op_id);
  if (!op || !op.paused) return;
  op.paused = false;
  op.timerPhase = 'resumed';
  if (op.deadlineMs != null) {
    op.timer = setTimeout(() => {
      void onDeadline(op_id);
    }, op.deadlineMs);
  }
}

/**
 * ARM (or re-arm) an op's deadline at EXECUTION START (issue #260 flip-prep #3).
 * Called from the SW reverse-IPC listener when the offscreen doc posts
 * `OFFSCREEN_OP_STARTED` — i.e. the op has won the single offscreen WASM mutex and
 * is about to execute. This is where a WRITE's REAL deadline is armed: writes are
 * not armed with their real deadline at dispatch (only the generous
 * `CRITICAL_DISPATCH_BACKSTOP_MS` backstop is), so their queue-wait is off-budget;
 * this REPLACES that backstop with the real `op.deadlineMs`. For a read it resets
 * the dispatch-armed timer so the read's budget also measures only execution time,
 * not queue-wait. Clears any existing timer (backstop or real) and unpauses first
 * (defensive — a sign round-trip can only begin after execution starts), then arms
 * the REAL `op.deadlineMs` afresh. No-op for an op that already settled or was
 * never dispatched here.
 */
export function markOpStarted(op_id: string): void {
  const op = inFlight.get(op_id);
  if (!op) return;
  if (op.timer) clearTimeout(op.timer);
  op.paused = false;
  op.started = true;
  op.timerPhase = 'started';
  op.timer =
    op.deadlineMs != null
      ? setTimeout(() => {
          void onDeadline(op_id);
        }, op.deadlineMs)
      : null;
}

export function acknowledgeRecoveryImportStart(opId: string): Promise<{ ok: boolean }> | undefined {
  const op = inFlight.get(opId);
  const bound = op?.boundContext;
  if (op?.method !== 'importRecoveryNoteFiles' || !bound) return undefined;

  // The receiver holds the shared turn while waiting for this reply.
  return readExistingGuardianHistoryGeneration()
    .then(generation => {
      const current = inFlight.get(opId);
      if (current !== op || current.method !== 'importRecoveryNoteFiles' || current.boundContext !== bound) {
        return { ok: false };
      }
      assertRecoveryContext(bound, generation);
      return { ok: true };
    })
    .catch(() => ({ ok: false }));
}

/**
 * SW-side reverse-IPC sign handler (design §2.4). The offscreen client's
 * `keystore.sign` stub posts an {@link OffscreenSignRequest}; this signs via the
 * op's registered callback, or `defaultSignCallback` (the EXISTING vault signer)
 * for an op in {@link opDefaultSignerOps}, and returns raw signature bytes. Only
 * bytes cross; no SDK handle. Any other op is refused before its deadline is
 * touched: this worker signs only for an op it started and still runs.
 *
 * Deadline pause (§2.5): the op's deadline is cleared on entry and re-armed on
 * exit, so a slow/blocked sign never trips a kill.
 *
 * Locked-defer (§2.6, issue #313): on a sign failure the raw error is classified
 * exactly as the inline path does (`buildSignCallbackError`). The reason is
 * recorded PER-OP only while the op still holds a signer, so the write path can
 * re-tag the thrown error for `isLockedError`. A sign that fails after the op
 * released its signer still returns the classified `{ ok: false }` and records
 * nothing (issue #260 flip-prep #1 removed the redundant global slot).
 * A `WebAssembly.RuntimeError` is not classified. It is retired and rethrown;
 * the IPC rejection then answers the offscreen sign as a failed sign.
 */
export async function handleOffscreenSignRequest(
  msg: OffscreenSignRequest,
  defaultSignCallback: RawSignCallback
): Promise<OffscreenSignResponse> {
  const { op_id, sign_id } = msg;
  const cb = opSignCallbacks.get(op_id) ?? (opDefaultSignerOps.has(op_id) ? defaultSignCallback : undefined);
  if (cb === undefined) {
    return { ok: false, sign_id, error: `offscreen sign: op ${op_id} is not awaiting a signature`, reason: 'rejected' };
  }
  pauseDeadline(op_id);
  try {
    const publicKeyHex = Buffer.from(b64ToBytes(msg.publicKeyB64)).toString('hex');
    const signingInputsHex = Buffer.from(b64ToBytes(msg.signingInputsB64)).toString('hex');
    try {
      const signature = await cb(publicKeyHex, signingInputsHex);
      return { ok: true, sign_id, signatureB64: bytesToB64(signature) };
    } catch (rawErr) {
      // The service worker holds no client lock around this decode, so a current hold is
      // another flow's (or a signing dry run waiting on this op) and the retire waits for
      // it to stop holding. Rethrown unclassified; classifying it would hide the RuntimeError.
      if (rawErr instanceof WebAssembly.RuntimeError) {
        retireWasmClientForUnheldTrap(rawErr);
        throw rawErr;
      }
      // Classify identically to the inline path so a locked vault DEFERS. Record
      // the reason only while this op still holds a signer: the write catch reads
      // it after `inFlight` drops the op, and a failure after the op released its
      // signer must not leave an entry behind.
      const classified = buildSignCallbackError(rawErr);
      if (opSignCallbacks.has(op_id) || opDefaultSignerOps.has(op_id)) {
        opSignReasons.set(op_id, classified.reason);
      }
      return { ok: false, sign_id, error: classified.message, reason: classified.reason };
    }
  } finally {
    resumeDeadline(op_id);
  }
}

/**
 * Answer an offscreen leaf's submit gate (#1644). Opens only for an op this worker still runs and whose leaf records
 * the crossing: an op a kill, a lost reply or its own settle took out of `inFlight` is refused, so the offscreen leaf
 * of an op whose outcome this worker already decided never submits. Its deadline keeps running: a kill that lands
 * while the crossing is written finds it recorded, which only keeps the candidate.
 */
export async function handleOffscreenSubmitGate(
  msg: OffscreenSubmitGateRequest,
  expectedRecordGen?: number
): Promise<OffscreenSubmitGateResponse> {
  const { op_id } = msg;
  const gate = opSubmitGates.get(op_id);
  if (!inFlight.has(op_id) || gate === undefined) {
    return { ok: false, error: `op ${op_id} is not awaiting a submit`, reason: 'not_awaiting_submit' };
  }
  let run: () => Promise<boolean>;
  let verb: 'retract' | 'record' | 'recheck';
  let recordGen: number | undefined;
  if (msg.action === 'recheck') {
    if (!gate.recheck) return { ok: false, error: 'No active withdrawal review' };
    run = gate.recheck;
    verb = 'recheck';
  } else if (msg.action === 'retract') {
    const retract = gate.retract;
    if (retract === undefined) {
      return { ok: false, error: `op ${op_id} does not support retracting its submit`, reason: 'retract_unsupported' };
    }
    run = () => retract();
    verb = 'retract';
  } else {
    run = () => gate(msg.evidence);
    verb = 'record';
    recordGen = expectedRecordGen ?? beginOffscreenSubmitRecord(op_id);
    if (recordGen !== undefined && opSubmitRefusalGens.get(op_id) !== recordGen) {
      return { ok: false, error: `op ${op_id} record attempt was superseded`, reason: 'other' };
    }
  }
  const task = (async (): Promise<OffscreenSubmitGateResponse> => {
    let allowed: boolean;
    try {
      allowed = await run();
    } catch (err) {
      const reason = verb === 'record' ? readSubmitGateRecordFailureReason(err) : 'other';
      // The reason is a closed code, and the error object shows its causes: this line is how a console tells why.
      if (verb !== 'record' || !recordOffscreenSubmitRefusal(op_id, err, recordGen)) {
        console.warn(`[submit-gate] op ${op_id} could not ${verb} its submit, reason: ${reason}`, err);
      }
      return {
        ok: false,
        error: `op ${op_id} could not ${verb} its submit: ${String(err)}`,
        ...(hasErrorBeforeSubmit(err) ? { errorBeforeSubmit: true } : {}),
        reason
      };
    }
    if (
      verb === 'record' &&
      ((allowed && inFlight.has(op_id)) || (recordGen !== undefined && opSubmitRefusalGens.get(op_id) === recordGen))
    ) {
      opSubmitRefusals.delete(op_id);
    }
    if (!allowed) {
      return { ok: false, error: `op ${op_id} has already settled`, reason: 'already_settled' };
    }
    if (inFlight.has(op_id)) {
      return { ok: true };
    }
    if (verb === 'record') await gate.failClosed?.();
    return {
      ok: false,
      error: `op ${op_id} ended while ${verb}ing its submit`,
      reason: verb === 'record' ? 'op_ended_during_record' : 'other'
    };
  })();
  gate.track?.(task);
  return task;
}

/**
 * Send the OFFSCREEN realm this realm's endpoint state, so it adopts it and drops
 * its client singleton.
 *
 * Needed because BOTH the override cache (`lib/miden-chain/effective-endpoints`)
 * and the Miden client singleton are module-scoped, and module scope is per realm.
 * The SW's `loadEndpointOverrides()` + `resetMidenClient()` therefore reach only
 * the SW realm — while flag-on it is the OFFSCREEN client that executes writes,
 * runs `syncState` and talks to the node, and that realm has no extension storage
 * to read the override from (#1482). Every OFFSCREEN_CALL carries the same state,
 * so this message drops the client before the next call rather than with it.
 *
 * Chosen over closing the document (`forceCloseOffscreenDocument`) because a close
 * is only safe when {@link isCriticalOpInFlight} is false, and skipping the
 * invalidation whenever a critical op IS in flight would silently leave the realm
 * pointed at the old node. This message needs no such gate: the offscreen handler
 * runs no WASM and clears only a module slot, so a running write finishes on the
 * client it already captured while the next one is built against the new endpoints.
 *
 * Resolves false — doing nothing — when the flag is off, when there is no
 * `chrome.offscreen` API, or when NO document is currently open. In the last case
 * there is nothing to invalidate and a document opened later gets the state with
 * its first call, so this never creates one (contrast `dispatchOp`, which always
 * `ensureOffscreenDocument()`s first).
 *
 * An ordinary endpoint reload reports whether it got an ack. Recovery requires the
 * existing realm to acknowledge the selected store, or to have gone away.
 */
export async function reloadOffscreenEndpointOverrides(recoveryStore?: SdkRecoveryStore): Promise<boolean> {
  if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) return false;
  await whenEndpointOverridesLoaded();
  const rpcUrl = getEffectiveRpcUrl();
  if (recoveryStore && recoveryStore.rpcUrl !== rpcUrl) throw new WalletStorageUnavailableError();
  const myEpoch = ++recoveryPinEpoch;
  const nextPin = recoveryStore ? { rpcUrl, usesCedarStore: recoveryStore.usesCedarStore, epoch: myEpoch } : undefined;
  const hasDoc = await hasOffscreenDocument();
  if (recoveryStore && (myEpoch !== recoveryPinEpoch || getEffectiveRpcUrl() !== rpcUrl)) {
    throw new WalletStorageUnavailableError();
  }
  if (!hasDoc) {
    if (myEpoch === recoveryPinEpoch) pinnedRecoveryStore = nextPin;
    return false;
  }
  const envelope: OffscreenReloadEndpointsRequest = {
    target: OFFSCREEN_TARGET,
    type: OFFSCREEN_RELOAD_ENDPOINTS,
    endpoints: getEndpointState(),
    recoveryUsesCedarStore: recoveryStore ? recoveryStore.usesCedarStore : null,
    recoveryPinEpoch: myEpoch,
    recoveryPinSource
  };
  try {
    const resp = (await chrome.runtime.sendMessage(envelope)) as OffscreenReloadEndpointsResponse | undefined;
    if (resp?.ok === true) {
      if (recoveryStore && (myEpoch !== recoveryPinEpoch || getEffectiveRpcUrl() !== rpcUrl)) {
        throw new WalletStorageUnavailableError();
      }
      if (myEpoch === recoveryPinEpoch) pinnedRecoveryStore = nextPin;
      return true;
    }
  } catch (error) {
    if (error instanceof WalletStorageUnavailableError) throw error;
    // Chrome can reap the document between the existence check and the message.
  }
  if (recoveryStore && (myEpoch !== recoveryPinEpoch || getEffectiveRpcUrl() !== rpcUrl)) {
    throw new WalletStorageUnavailableError();
  }
  const stillOpen = await hasOffscreenDocument();
  if (recoveryStore && (myEpoch !== recoveryPinEpoch || getEffectiveRpcUrl() !== rpcUrl)) {
    throw new WalletStorageUnavailableError();
  }
  if (!stillOpen) {
    if (myEpoch === recoveryPinEpoch) pinnedRecoveryStore = nextPin;
    return false;
  }
  if (recoveryStore) {
    throw new Error('Offscreen SDK did not adopt the wallet recovery store');
  }
  // Keep an explicit null unpin pending so the next same-RPC call clears the live offscreen realm.
  if (myEpoch === recoveryPinEpoch) pinnedRecoveryStore = { rpcUrl, usesCedarStore: null, epoch: myEpoch };
  return false;
}

/**
 * SW-side handler for the offscreen realm's per-step stage stamp (PR #524 across
 * the issue #260 boundary). Called from the SW reverse-IPC listener when the
 * offscreen doc posts an {@link OffscreenStageEvent}: look up the op's registered
 * stage callback and forward the stamp, which lands on the transaction row as
 * `stageTimestamps[stage]` for the generating-transaction screen's per-step
 * durations.
 *
 * Deliberately the mirror-image of {@link handleOffscreenSignRequest}'s
 * strictness, because the two channels carry opposite risk:
 *   - NO response, and no deadline pause. The offscreen side does not await this,
 *     so nothing on the write's critical path can block on the SW.
 *   - An event for an unknown / already-settled op is IGNORED, silently. The op
 *     entry is torn down the instant the write settles, so a stamp racing the
 *     final response legitimately arrives late; that must be a no-op, not a throw.
 *   - A throwing or rejecting `onStage` is SWALLOWED (logged only). The stamp is
 *     telemetry; a Dexie hiccup writing it must never fail a funds-moving write.
 */
export function handleOffscreenStageEvent(
  op_id: string,
  stage: ITransactionStage,
  evidence?: SubmitEvidenceFields
): void {
  const onStage = opStageCallbacks.get(op_id);
  if (!onStage) return;
  const op = inFlight.get(op_id);
  if (op && TRANSACTION_STAGES.some(value => value === stage)) op.lastObservedStage = stage;
  try {
    // `Promise.resolve` covers both callback shapes (`Promise<void> | void`) with
    // one catch; the result is intentionally not awaited — see above.
    // `reliable: false` — this stamp crossed the realm boundary fire-and-forget, so
    // it may be dropped or reordered against the op's reply. It must therefore time
    // a step without authoring the control `stage` field that the guardian requeue
    // gates read (see `setTransactionStage`).
    void Promise.resolve(onStage(stage, { reliable: false, evidence })).catch((err: unknown) => {
      console.warn(`[MidenClientProxy] stage stamp '${stage}' for op ${op_id} rejected; ignoring`, err);
    });
  } catch (err) {
    // A SYNCHRONOUS throw from the callback lands here (a rejected promise lands
    // in the catch above); both are equally non-fatal to the op.
    console.warn(`[MidenClientProxy] stage stamp '${stage}' for op ${op_id} threw; ignoring`, err);
  }
}

/**
 * The minimal, JSON-clean write DTOs that cross to the offscreen realm
 * (design §6.1). Each write method reads ONLY a handful of fields off its tx
 * row, and the full tx carries a BigInt `amount` that `JSON.stringify` can't
 * encode — so we ship exactly what the op needs, no more. BigInt amounts cross
 * as decimal strings and are re-widened to BigInt inside the offscreen dispatch.
 */
type OffscreenConsumeDto = {
  accountId: string;
  noteId: string;
  noteIds: string[];
  delegateTransaction?: boolean;
};

type OffscreenSwapFeeContextDto = Omit<SwapFeeContext, 'baseFee'> & { baseFee: string };

/** The fee context is resolved before dispatch because each realm has separate native-asset caches. */
type OffscreenSwapDto = {
  accountId: string;
  faucetId: string;
  amount: string;
  delegateTransaction?: boolean;
  /** The order note's type as the row keeps it; absent means public. */
  noteType?: NoteType;
  extraInputs: { requestedFaucetId: string; requestedAmount: string; balanceScope?: string };
  swapFeeContext: OffscreenSwapFeeContextDto;
};

/**
 * Run a whole-op offscreen WRITE (design §6.2, Option A): the entire
 * execute→prove→submit→apply chain runs inside ONE offscreen op, so a wedge
 * anywhere in it is killable via `closeDocument()`. Only plain bytes cross — a
 * JSON/bytes DTO in, the serialized `TransactionResult` out; the intermediate
 * `TransactionResult`/`ProvenTransaction`/request handles stay opaque in-realm.
 *
 * Shared by EVERY non-guardian write — `consumeNoteId` (slice 5a) and
 * `sendTransaction`/`swapTransaction`/`newTransaction` (slice 5b) — so each runs
 * on the SAME proven machinery: an op-scoped reverse-IPC sign callback (§2.7),
 * the op-keyed locked-reason tag (§2.6, issue #313), `criticalOpCount`
 * bracketing (§3), and the sign-paused 180s `WRITE_DEADLINE_MS` kill (§3.4). The
 * ONLY per-method variation is the `method` name and the DTO/bytes `args`.
 *
 * The SW WASM lock is deliberately NOT held: the write serializes inside the
 * offscreen doc's own mutex, and holding the SW lock would both stall SW sync /
 * balance for the whole (multi-second) op and block the reverse-IPC sign handler
 * that must run SW-side mid-op (design §7.1).
 *
 * `onStage` (optional) is the write's per-step stage stamp (PR #524). Every write
 * that can cross its submit supplies one (#1081): the send, consume, swap and
 * execute leaves and the guardian leaf. Steps other than submitting still arrive
 * as `OFFSCREEN_STAGE_EVENT`s, which `handleOffscreenStageEvent` forwards with
 * `reliable: false`. A write that passes `submitGate` waits on that gate for its
 * 'submitting' stamp before submitting (#1081). A write called without either
 * callback registers nothing.
 */
async function dispatchOffscreenWrite(
  method: string,
  args: unknown[],
  signCallback: RawSignCallback,
  onStage?: StageCallback,
  submitGate?: SubmitGate
): Promise<TransactionResult> {
  const op_id = newOpId();
  // Register BEFORE dispatch so a sign request (which can only arrive AFTER the
  // OFFSCREEN_CALL is sent, from inside the offscreen execute) always finds it.
  // The op's locked-mid-sign reason is recorded OP-KEYED in `opSignReasons`
  // (keyed by this `op_id`), so no cross-op slate-clearing is needed — the tag is
  // inherently isolated per op (issue #260 flip-prep #1). The stage stamp registers
  // on the same line and for the same reason: an OFFSCREEN_STAGE_EVENT can only
  // arrive after this dispatch, from inside the offscreen execute.
  opSignCallbacks.set(op_id, signCallback);
  if (onStage) opStageCallbacks.set(op_id, onStage);
  if (submitGate) {
    opSubmitGates.set(op_id, submitGate);
  }
  incrementCriticalOp();
  try {
    const resultB64 = await dispatchOp(
      op_id,
      method,
      args,
      WRITE_DEADLINE_MS,
      /* critical */ true,
      submitGate !== undefined
    );
    if (resultB64 == null) {
      // Every offscreen write yields a TransactionResult; a null here means the
      // offscreen op produced nothing, a hard error.
      throw new Error(`${method}: offscreen document returned no TransactionResult bytes`);
    }
    // The SW needs its own WASM instance to re-hydrate the result for the
    // completion handlers (`.executedTransaction()...`, `.serialize()`).
    // Deserialize is fast + non-wedging — the expensive work ran offscreen.
    await getWasmOrThrow();
    return TransactionResult.deserialize(b64ToBytes(resultB64));
  } catch (err) {
    // If this op's failure was a LOCKED sign, the tag on the thrown error is what
    // makes the tx loop DEFER (not Fail) the write - the issue #313 note-loss guard.
    tagLockedSignReason(err, opSignReasons.get(op_id));
    attachSubmitRefusal(err, op_id);
    throw err;
  } finally {
    decrementCriticalOp();
    opSignCallbacks.delete(op_id);
    opSignReasons.delete(op_id);
    opSubmitRefusals.delete(op_id);
    opSubmitRefusalGens.delete(op_id);
    // Same lifetime as the sign callback: the op is over, so a stamp that lands
    // from here on has nowhere to go and is dropped by `handleOffscreenStageEvent`.
    opStageCallbacks.delete(op_id);
    opSubmitGates.delete(op_id);
  }
}

/**
 * Run a GUARDIAN write LEAF PIPELINE offscreen (issue #260, slice 6a).
 *
 * A guardian tx's co-signature is contributed BEFORE execute, so by the time the
 * SW reaches this point `tr` is a fully-signed, guardian-co-signed
 * `TransactionRequest` whose `serialize()` preserves the extended advice map (the
 * co-signatures). Only the leaf `executeRequest → prove → submit → apply` crosses
 * — the identical op-shape as every non-guardian write — so this delegates to the
 * SAME `dispatchOffscreenWrite` machinery: the op-scoped reverse-IPC sign callback
 * (the executeRequest keystore sign, over the EXISTING OFFSCREEN_SIGN_REQUEST
 * channel), `criticalOp` bracketing, the sign-paused 180s `WRITE_DEADLINE_MS` kill,
 * and `finishOp`'s `errorCode` re-attach (so a round-tripped
 * `ApplyTransactionAfterSubmitFailed` reaches the SW GUARDIAN classifier intact).
 * `trBytes` is `tr.serialize()`; it crosses as raw bytes (`encodeArg`), never JSON.
 *
 * The whole guardian graph — `MultisigService`, guardian HTTP co-sign, cold-key
 * co-sign, `signWord`, `abandonCandidate`, `waitForTransactionCommit` — stays on
 * the SW thread, unmodified, before/after this call.
 *
 * `onStage` (optional) is the leaf's per-step stage stamp (PR #524), carried the
 * same way {@link dispatchOffscreenWrite}'s other staged caller — the non-guardian
 * send — carries it: registered op-scoped here, replayed from the offscreen realm's
 * `OFFSCREEN_STAGE_EVENT`s. It exists because the offscreen leaf must stamp the same
 * `executing` / `proving` / `submitting` boundaries the SW-inline `runGuardianPipeline`
 * stamps, or the guardian send — the wallet's DEFAULT account type — loses its
 * per-step durations on the one build that defaults the flag ON.
 */
export function dispatchGuardianPipeline(
  accountId: string,
  trBytes: Uint8Array,
  delegateTransaction: boolean | undefined,
  signCallback: RawSignCallback,
  onStage?: StageCallback,
  // #784: the proposal metadata's base64 anchor. It still fills the 4th slot, for
  // wire compatibility only: the offscreen leaf reads nothing from it and executes
  // at the tip against the block the request's auth args bind.
  chainAnchorB64?: string,
  // The leaf's submit gate (#1644): the offscreen leaf submits only once it opened.
  submitGate?: SubmitGate,
  oneClickDeadline?: string,
  oneClickRequired = false,
  testAuthorizationKind?: GuardianPipelineArgs[6],
  sepoliaExpiresAt?: number
): Promise<TransactionResult> {
  // Typed against the shared wire contract so a dropped or reordered slot is a
  // compile error here rather than an argument the offscreen leaf silently misreads.
  const args: GuardianPipelineArgs = [
    accountId,
    trBytes,
    delegateTransaction ?? null,
    chainAnchorB64 ?? null,
    oneClickDeadline ?? null,
    oneClickRequired
  ];
  if (testAuthorizationKind !== undefined || sepoliaExpiresAt !== undefined) args.push(testAuthorizationKind ?? null);
  if (sepoliaExpiresAt !== undefined) args.push(sepoliaExpiresAt);
  return dispatchOffscreenWrite('guardianPipeline', args, signCallback, onStage, submitGate);
}

/**
 * The SW-side proxy. Presents (a slice of) the `MidenClientInterface` surface
 * but forwards to the offscreen doc when the flag is on. With the flag off it
 * is a strict pass-through to the inline singleton — a no-op vs. today.
 */
export const midenClientProxy = {
  /** Generic RPC — forward `method(args)` to the offscreen doc, deadline-guarded. */
  call(
    method: string,
    args: unknown[],
    opts?: { deadlineMs?: number | null; boundContext?: RecoveryBoundContext }
  ): Promise<string | null> {
    return dispatchWithDeadline(method, args, opts?.deadlineMs ?? null, opts?.boundContext);
  },

  /**
   * Read an account by id.
   *
   * Flag off (default): inline `getMidenClient().getAccount(id)` — identical to
   * production today. Flag on: forward to the offscreen doc, which serializes
   * the `Account` to bytes; the SW re-hydrates it here (via `Account.deserialize`)
   * so callers still get a live `Account` they can reach through
   * (`.vault().fungibleAssets()` etc.).
   */
  async getAccount(accountId: string): Promise<Account | null> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      // W2 — CALLER-SIDE LOCKING IS THE CALLER'S JOB ON THIS PATH. This raw
      // `getMidenClient().getAccount(id)` does NOT take the WASM client lock.
      // That is correct because it exactly preserves today's behavior: every
      // current caller supplies its own serialization around getAccount — the
      // balance read (fetchBalances) uses `tryWithWasmClientLock` for a refresh and
      // `withWasmClientLock` for a first read, and
      // vault / guardian-sync use `withWasmClientLock`. An unlocked read fired
      // inside a transaction's `_withInnerWebClient` window double-borrows the
      // WASM RefCell and crashes (see `sdk/miden-client.ts` isWasmClientBusy).
      // => Slice 2, when it rewires call sites onto this proxy, MUST keep the
      //    caller-side lock wrapping the proxy call, or it reintroduces that
      //    crash on the flag-OFF path. (Flag-ON serializes inside the offscreen
      //    doc via its own mutex; flag-OFF has no such safety net here.)
      return (await getMidenClient()).getAccount(accountId);
    }
    const resultB64 = await this.call('getAccount', [accountId], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) return null;
    // The SW no longer owns the client, but still needs its own WASM instance
    // loaded to reconstruct the returned Account object. `Account.deserialize`
    // is a fast, non-wedging op — the expensive DB read ran offscreen.
    await getWasmOrThrow();
    return Account.deserialize(b64ToBytes(resultB64));
  },

  async listRecoveryNoteFilesPage(
    query: RecoveryNoteFilesPageQuery,
    assertLive: () => void = () => {}
  ): Promise<RecoveryNoteFilesPage> {
    if (runsWasmInThisRealm()) {
      const { client } = await getMidenClient();
      assertLive();
      return readRecoveryNoteFilesPage(client, query, assertLive);
    }
    assertLive();
    const resultB64 = await this.call(
      'listRecoveryNoteFilesPage',
      [
        query.after ?? null,
        [...query.retainedIdentities],
        [...query.quarantinedIds],
        [...query.quarantinedCommitments]
      ],
      { deadlineMs: READ_DEADLINE_MS }
    );
    assertLive();
    return recoveryNoteFilesPageSchema.parse(parseRecoveryResult('listRecoveryNoteFilesPage', resultB64));
  },

  async importPublicAccountBytes(accountId: string, assertLive: () => void = () => {}): Promise<string> {
    const expectedRpcUrl = getEffectiveRpcUrl();
    await getWasmOrThrow();
    assertLive();
    const stateB64 = await fetchPublicAccountStateB64(expectedRpcUrl, accountId, assertLive);
    assertLive();
    if (getEffectiveRpcUrl() !== expectedRpcUrl) throw new WalletStorageUnavailableError();
    return stateB64;
  },

  async restoreVerifiedRecoveryStore(
    input: RestoreVerifiedRecoveryStoreInput,
    assertLive: () => void = () => {}
  ): Promise<RestoreVerifiedRecoveryStoreResult> {
    const expectedRpcUrl = getEffectiveRpcUrl();
    if (runsWasmInThisRealm()) {
      const { client } = await getMidenClient();
      assertLive();
      if (getEffectiveRpcUrl() !== expectedRpcUrl) throw new WalletStorageUnavailableError();
      return restoreVerifiedRecoveryStoreInClient(client, input, assertLive);
    }
    const chunks: string[][] = [];
    for (let i = 0; i < input.noteFilesB64.length; i += RESTORE_NOTE_CHUNK_SIZE) {
      chunks.push(input.noteFilesB64.slice(i, i + RESTORE_NOTE_CHUNK_SIZE));
    }
    if (!chunks.length) chunks.push([]);
    let verifiedNotes = 0;
    for (let i = 0; i < chunks.length; i++) {
      assertLive();
      if (getEffectiveRpcUrl() !== expectedRpcUrl) throw new WalletStorageUnavailableError();
      const accountBatch = i === 0 ? [...input.accountStatesB64] : [];
      const resultB64 = await this.call('restoreVerifiedRecoveryStore', [accountBatch, chunks[i]!, expectedRpcUrl], {
        deadlineMs: NOTE_RECOVERY_CHUNK_DEADLINE_MS
      });
      assertLive();
      if (getEffectiveRpcUrl() !== expectedRpcUrl) throw new WalletStorageUnavailableError();
      const parsed = restoreVerifiedRecoveryStoreSchema.parse(
        parseRecoveryResult('restoreVerifiedRecoveryStore', resultB64)
      );
      if (parsed.verifiedAccounts !== accountBatch.length) {
        throw new WalletStorageUnavailableError();
      }
      verifiedNotes += parsed.verifiedNotes;
    }
    return { verifiedAccounts: input.accountStatesB64.length, verifiedNotes };
  },

  async getGuardianDriftCommitment(accountId: string, assertLive: AssertLive): Promise<string | null> {
    if (runsWasmInThisRealm()) {
      const client = await getMidenClient();
      assertLive('after building the Guardian drift client');
      return client.getGuardianDriftCommitment(accountId, assertLive);
    }
    const scope = cacheScope();
    const resultB64 = await this.call('getGuardianDriftCommitment', [accountId], { deadlineMs: READ_DEADLINE_MS });
    assertLive('after the offscreen Guardian drift read');
    if (cacheScope() !== scope) throw new Error('Guardian drift account read endpoint changed');
    return z
      .string()
      .regex(/^[0-9a-f]{64}$/i)
      .nullable()
      .parse(parseRecoveryResult('getGuardianDriftCommitment', resultB64));
  },

  async getBalanceVaultSnapshot(accountId: string, assertLive?: AssertLive): Promise<BalanceVaultSnapshotDto | null> {
    if (runsWasmInThisRealm()) {
      const client = await getMidenClient();
      assertLive?.('after the balance vault client build');
      return client.getBalanceVaultSnapshot(accountId, assertLive);
    }
    const resultB64 = await this.call('getBalanceVaultSnapshot', [accountId], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) throw new Error('getBalanceVaultSnapshot: offscreen document returned no result');
    return balanceVaultSnapshotSchema.parse(JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64))));
  },

  /** A fee probe skips a busy offscreen mutex; inline reads remain under the caller's hold. */
  async tryGetAccount(accountId: string): Promise<{ ran: false } | { ran: true; account: Account | null }> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      const hold = getCurrentWasmLockHold();
      const client = await getMidenClient();
      if (hold) assertWasmHoldCurrent(hold, 'reading a claim fee account', 'after the client build');
      return { ran: true, account: await client.getAccount(accountId) };
    }
    const resultB64 = await this.call('tryGetAccount', [accountId], { deadlineMs: READ_DEADLINE_MS });
    const result = parseRecoveryResult('tryGetAccount', resultB64);
    if (!result || typeof result !== 'object') throw new Error('tryGetAccount: malformed offscreen result');
    const ran: unknown = Reflect.get(result, 'ran');
    if (ran === false) return { ran: false };
    const accountB64: unknown = Reflect.get(result, 'accountB64');
    if (ran !== true || (accountB64 !== null && typeof accountB64 !== 'string')) {
      throw new Error('tryGetAccount: malformed offscreen account');
    }
    if (accountB64 === null) return { ran: true, account: null };
    await getWasmOrThrow();
    return { ran: true, account: Account.deserialize(b64ToBytes(accountB64)) };
  },

  /**
   * Sync local state against the node.
   *
   * Flag off (default): inline `getMidenClient().syncState()` — identical to
   * production today, and (like getAccount, W2) the CALLER owns the WASM lock;
   * this method never takes one on the flag-off path. Every rewired call site
   * wraps this in its existing `withWasmClientLock`, so flag-off is byte-for-byte
   * the same as before.
   *
   * Flag on: forward to the offscreen doc. Every SW-side caller `await`s and
   * DISCARDS the returned `SyncSummary` (verified across all call sites), so the
   * offscreen side runs the sync and returns `null` — nothing is serialized and
   * nothing is re-hydrated back on the SW thread. That is deliberate: the whole
   * point of the rehost is to keep WASM work OFF the SW, and re-hydrating a
   * `SyncSummary` no caller reads would drag a WASM call back onto it.
   */
  async syncState(): Promise<void> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      // No ownership re-check across this await, unlike the frontend loop's own
      // hold (`useSyncTrigger`) and every other lock-held flow: the proxy does not
      // own the lock on this path (the caller does, above) and is not handed the
      // hold, so it cannot ask the question. What covers it instead is the
      // singleton's generation check — a poison bumps the generation, so a build
      // that raced one is freed and handed back TERMINATED, and the call below
      // throws from the SDK's own assert rather than running unmutexed.
      await (await getMidenClient()).syncState();
      return;
    }
    await this.call('syncState', [], { deadlineMs: SYNC_DEADLINE_MS });
  },

  /**
   * Wait for a submitted transaction to be committed on chain (issue #260, slice 6b).
   *
   * This MUST poll the SAME client that applied the tx, mirroring the `syncState` /
   * `getAccount` forwarding above:
   *
   *   Flag off (default): BYTE-IDENTICAL to production today — the exact
   *   `withWasmClientLock(async () => { const c = await getMidenClient(); await
   *   c.waitForTransactionCommit(id); })` block the structural guardian completion
   *   path used to run inline. The SW client applied the tx flag-off, so it owns the
   *   committed state and (as with the other flag-off pass-throughs, W2) the caller
   *   need not — and does not — hold the lock: it is taken here.
   *
   *   Flag on: the whole leaf pipeline ran in the OFFSCREEN realm, so the SW client
   *   is dormant/unsynced and would time out. Forward the wait to the offscreen doc,
   *   which polls the realm that owns the applied state (driving the poll loop in-realm
   *   so it can yield the offscreen mutex during its sleeps — follow-up #1). It is a
   *   READ-style wait — no sign callback, NOT a `criticalOp`/write — but it legitimately
   *   BLOCKS up to the ~60s poll window AND its wall-clock now absorbs other ops'
   *   mutex-holds during those yielded sleeps, so it carries its own
   *   `COMMIT_WAIT_DEADLINE_MS` (150s), well above 60s, rather than a read's short
   *   `READ_DEADLINE_MS`. The offscreen side discards the void result (nothing to
   *   re-hydrate).
   */
  async waitForTransactionCommit(transactionId: string): Promise<void> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      await withWasmClientLock(async () => {
        const midenClient = await getMidenClient();
        await midenClient.waitForTransactionCommit(transactionId);
      });
      return;
    }
    await this.call('waitForTransactionCommit', [transactionId], { deadlineMs: COMMIT_WAIT_DEADLINE_MS });
  },

  /**
   * Relay a just-created PRIVATE note via the transport layer.
   *
   * Always the SW client, whatever the flag: offscreen fetch to a localnet
   * transport (`127.0.0.1:57292`) is CORS-blocked even with host_permissions,
   * and the SW fetch is not. `sendPrivateOutput` resolves the note by id from the
   * SW client's store, which holds the output note the offscreen client applied.
   */
  async sendPrivateNote(note: Note, recipientAccountId: string): Promise<void> {
    await withWasmClientLock(async () => {
      const midenClient = await getMidenClient();
      await midenClient.sendPrivateNote(note, recipientAccountId);
    });
  },

  /**
   * Re-push of an already-relayed private note, by id.
   *
   * Runs where {@link sendPrivateNote} runs, the SW client, for the same reasons:
   * it is the identical transport call and the identical store lookup, differing
   * only in that the sweep has no live `Note` to hand over (see
   * `MidenClientInterface.relayPrivateNoteById`).
   *
   * Unlike the user's own relay it is a timer-driven hold, so it is bounded at the
   * sync ceiling and labelled; the sweep reports its outcome to the 'note-delivery'
   * fuse and consults that fuse before it pushes.
   */
  async relayPrivateNoteById(noteId: string, recipientAccountId: string): Promise<void> {
    await withWasmClientLock(
      async () => {
        const midenClient = await getMidenClient();
        await midenClient.relayPrivateNoteById(noteId, recipientAccountId);
      },
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'note-delivery-push' }
    );
  },

  /**
   * Relay an authenticated private note from serialized `NoteFile` bytes on the
   * SW client, mirroring {@link relayPrivateNoteById} so localnet transport
   * fetches avoid offscreen CORS blocks.
   */
  async relayPrivateNoteFileBytes(noteFileBytes: Uint8Array, recipientAccountId: string): Promise<void> {
    await withWasmClientLock(
      async hold => {
        const midenClient = await getMidenClient();
        const assertLive = () => assertWasmHoldCurrent(hold, 'note-delivery-push: relayPrivateNoteFileBytes');
        assertLive();
        await midenClient.relayPrivateNoteFileBytes(noteFileBytes, recipientAccountId, assertLive);
      },
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'note-delivery-push' }
    );
  },

  async relayPrivateNoteB64(noteB64: string, recipientAccountId: string): Promise<Uint8Array> {
    return withWasmClientLock(
      async hold => {
        const midenClient = await getMidenClient();
        const assertLive = () => assertWasmHoldCurrent(hold, 'note-delivery-push: relayPrivateNoteB64');
        assertLive();
        return midenClient.relayPrivateNoteB64(noteB64, recipientAccountId, assertLive);
      },
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'note-delivery-push' }
    );
  },

  /**
   * Whether one of this client's own output notes is consumed on chain — the
   * sweep's delivery receipt (see `MidenClientInterface.isOutputNoteConsumed`).
   *
   * A plain read: short deadline, not a `criticalOp`. Losing it costs one sweep
   * cycle, and the sweep's default answer ("not proven delivered") is the safe one.
   */
  async isOutputNoteConsumed(noteId: string): Promise<boolean> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      // A local store read the sweep makes on a timer: bounded and labelled, and fused by the
      // sweep under this label, apart from the push, since either can park while the other does not.
      return await withWasmClientLock(
        async () => {
          const midenClient = await getMidenClient();
          return await midenClient.isOutputNoteConsumed(noteId);
        },
        { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'note-delivery-receipt' }
      );
    }
    const resultB64 = await this.call('isOutputNoteConsumed', [noteId], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) return false;
    return new TextDecoder().decode(b64ToBytes(resultB64)) === 'true';
  },

  /**
   * Export a note to serialized bytes.
   *
   * Flag off: inline (caller owns the lock). Flag on: forward — the SDK's
   * `exportNote` already returns note bytes, so they ride the wire base64 and
   * are handed back verbatim (no live SDK object to re-hydrate; the caller wants
   * the raw bytes to ship over the intercom).
   *
   * `assertLive` is the caller's post-await ownership re-check, forwarded on the
   * INLINE branch only. It cannot cross the wire, and it must not: on the
   * offscreen branch the reach-through happens in the offscreen realm under the
   * offscreen hold, and that dispatch injects its own check. The caller's hold is
   * the wrong hold to ask about there.
   */
  async exportNote(noteId: string, exportType: NoteExportType, assertLive?: AssertLive): Promise<Uint8Array> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).exportNote(noteId, exportType, assertLive);
    }
    const resultB64 = await this.call('exportNote', [noteId, exportType], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) {
      // exportNote always yields bytes; a null here means the offscreen op
      // produced nothing, which is a hard error rather than an empty result.
      throw new Error('exportNote: offscreen document returned no bytes');
    }
    return b64ToBytes(resultB64);
  },

  /**
   * Read reduced note details.
   *
   * This exercises the §1.4-rule-"a" serialization path — a PLAIN DTO — distinct
   * from getAccount's serialize()-bytes path. The interface method already
   * reduces each live `InputNoteRecord` to a JSON-safe `InputNoteDetails` (string
   * ids/assets/nullifier, NUMERIC `NoteType` / `InputNoteState` enums), so the
   * offscreen side JSON-encodes that DTO to bytes and the SW parses it back.
   * Nothing reaches through to a live wasm-bindgen object, so there is nothing to
   * re-hydrate — which is exactly why (unlike `getConsumableNotes` /
   * `getInputNote`, whose raw `InputNoteRecord` has no serializer and IS
   * reached-through) this method CAN cross the boundary.
   *
   * Flag off: inline (caller owns the lock). Flag on: forward + JSON round-trip.
   *
   * `assertLive` is the caller's post-await ownership re-check, forwarded on the
   * INLINE branch only. It cannot cross the wire, and it must not: on the
   * offscreen branch the reach-through happens in the offscreen realm under the
   * offscreen hold, and that dispatch injects its own check. The caller's hold is
   * the wrong hold to ask about there.
   */
  async getInputNoteDetails(query?: NoteQuery, assertLive?: AssertLive): Promise<InputNoteDetails[]> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).getInputNoteDetails(query, assertLive);
    }
    const resultB64 = await this.call('getInputNoteDetails', [query], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) return [];
    return JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64))) as InputNoteDetails[];
  },

  /**
   * The candidate records for each details commitment (#1389), as plain DTOs in the realm that owns the store,
   * scoped by candidate note ids like {@link getInputNoteDetails}. `assertLive` goes to the inline branch only.
   */
  async getDetailsCommitmentMatches(
    commitments: string[],
    candidateIds: string[],
    assertLive?: AssertLive
  ): Promise<DetailsCommitmentMatches[]> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).getDetailsCommitmentMatches(commitments, candidateIds, assertLive);
    }
    const resultB64 = await this.call('getDetailsCommitmentMatches', [commitments, candidateIds], {
      deadlineMs: READ_DEADLINE_MS
    });
    if (resultB64 == null) return commitments.map(() => ({ notes: [], uncommitted: 0 }));
    const matches: DetailsCommitmentMatches[] = JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64)));
    return matches;
  },

  /**
   * Node-authoritative commit state of a tx by hex id (see
   * MidenClientInterface.getTransactionCommitState). Backs the send/swap
   * idempotent-retry guard so a Failed row whose submit actually landed is never
   * resubmitted (double-send).
   *
   * Both flag paths must really answer. This used to return a hardcoded
   * 'not-found' when the flag was on, described as conservative — it is the
   * opposite. `verifySendLanded` maps 'not-found' to 'unknown', its "cannot
   * prove it landed" verdict, and the retry goes ahead on that: the guard exists
   * precisely to catch the case the stub silently waved through. And the flag is
   * ON by default in the service worker, so the shipping path was the one with
   * no guard at all.
   *
   * A dispatch failure therefore throws rather than degrading to a verdict. The
   * caller's own catch treats a throw as indeterminate, which is the same
   * conservative answer — but it logs, instead of quietly reporting a state the
   * client never checked.
   */
  async getTransactionCommitState(txId: string): Promise<TransactionCommitState> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).getTransactionCommitState(txId);
    }
    const resultB64 = await this.call('getTransactionCommitState', [txId], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) {
      throw new Error('getTransactionCommitState: offscreen returned no result');
    }
    return JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64))) as TransactionCommitState;
  },

  /**
   * Read consumable notes as plain {@link ConsumableNoteDto}s (issue #260, slice 4).
   *
   * This is the behavior-AFFECTING move: the return shape changes from live
   * `InputNoteRecord[]` (which callers reached through via `.id()/.metadata()/…`)
   * to a plain DTO that carries every field those callers read. It is
   * behavior-PRESERVING because both flag paths reduce through the SAME
   * `getConsumableNoteDtos` reducer:
   *   - flag off (default): the SW-inline client reduces — the reclaim gate uses
   *     the SW client's own sync height, exactly as before this slice (the
   *     reduction just relocated out of each caller into one place).
   *   - flag on: the OFFSCREEN client reduces — the reclaim gate uses the
   *     offscreen (sync-running) realm's height, which is the whole fix: a single
   *     client owns the sync state, so the gate can't go stale (was: SW-inline
   *     gate reading a stale height after an offscreen sync → wrongly filtered
   *     funds-bearing notes). The DTO array JSON-round-trips across the boundary.
   *
   * Callers are flag-agnostic: they consume the DTO and apply their own per-note
   * skip rule (some skip on `!noteId`, the dApp handler on `!noteId || !nullifier`).
   *
   * `assertLive` is the caller's post-await ownership re-check, forwarded on the
   * INLINE branch only. It cannot cross the wire, and it must not: on the
   * offscreen branch the reach-through happens in the offscreen realm under the
   * offscreen hold, and that dispatch injects its own check. The caller's hold is
   * the wrong hold to ask about there.
   */
  async getConsumableNotes(accountId: string, assertLive?: AssertLive): Promise<ConsumableNoteDto[]> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).getConsumableNoteDtos(accountId, assertLive);
    }
    const resultB64 = await this.call('getConsumableNotes', [accountId], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) return [];
    return JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64))) as ConsumableNoteDto[];
  },

  /**
   * Build the exact fee-aware request used to reclaim a creator-owned depth-0
   * PSWAP tip. The output-note record and request builder must live in the realm
   * that owns the synchronized client; only the serialized request crosses the
   * offscreen boundary.
   */
  async buildPswapCancelRequest(
    accountId: string,
    noteId: string,
    assertLive?: AssertLive,
    { allowNodeNote = false, orderNoteBytes }: PswapCancelRequestOptions = {}
  ): Promise<Uint8Array> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).buildPswapCancelRequest(accountId, noteId, assertLive, {
        allowNodeNote,
        ...(orderNoteBytes === undefined ? {} : { orderNoteBytes })
      });
    }
    // The order note crosses as base64, like the request bytes that come back. A call without it keeps three
    // arguments, so the message is the same as before private orders.
    const args =
      orderNoteBytes === undefined
        ? [accountId, noteId, allowNodeNote]
        : [accountId, noteId, allowNodeNote, bytesToB64(orderNoteBytes)];
    const resultB64 = await this.call('buildPswapCancelRequest', args, {
      deadlineMs: allowNodeNote ? NODE_NOTE_CANCEL_DEADLINE_MS : READ_DEADLINE_MS
    });
    if (resultB64 == null) {
      throw new Error('buildPswapCancelRequest: offscreen document returned no request bytes');
    }
    return b64ToBytes(resultB64);
  },

  /**
   * Build the fee-aware request that fills a public PSWAP sale note from this account's vault (an Arcade GC
   * purchase). Like the cancel above, only the serialized request crosses the offscreen boundary; the note is read
   * on the node inside the build, so the call takes the node-note deadline.
   */
  async buildPswapConsumeRequest(
    accountId: string,
    inputs: PswapConsumeRequestInputs,
    assertLive?: AssertLive
  ): Promise<Uint8Array> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).buildPswapConsumeRequest(accountId, inputs, assertLive);
    }
    // A bigint does not survive the message boundary: the fill crosses as a decimal string.
    const fillAmount = inputs.fillAmount.toString();
    let resultB64: string | null;
    try {
      resultB64 = await this.call(
        'buildPswapConsumeRequest',
        [accountId, inputs.noteId, fillAmount, inputs.creatorAccountId],
        { deadlineMs: NODE_NOTE_CANCEL_DEADLINE_MS }
      );
    } catch (error) {
      if (!snapshotPurchaseBuild(error)) {
        const abortReason = isOperationAbortedError(error) ? safeOwnDiagnosticData(error, 'reason') : undefined;
        if (abortReason !== 'deadline' && abortReason !== 'deadline-no-kill' && !isWasmClientPoisonedError(error)) {
          annotatePurchaseBuild(error, { purchaseBuildReason: 'offscreen_call_failed' });
        }
      }
      throw error;
    }
    if (resultB64 == null) {
      const error = new Error('buildPswapConsumeRequest: offscreen document returned no request bytes');
      annotatePurchaseBuild(error, { purchaseBuildReason: 'offscreen_empty_bytes' });
      throw error;
    }
    return b64ToBytes(resultB64);
  },

  async buildClaimPacketConsumeRequest(
    accountId: string,
    slots: readonly IConsumeClaimPacketLink[],
    secretWordBytes32?: Uint8Array,
    assertLive?: AssertLive
  ): Promise<Uint8Array> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).buildClaimPacketConsumeRequest(accountId, slots, secretWordBytes32, assertLive);
    }
    const resultB64 = await this.call(
      'buildClaimPacketConsumeRequest',
      [accountId, JSON.stringify(slots), secretWordBytes32 ? bytesToB64(secretWordBytes32) : ''],
      { deadlineMs: NODE_NOTE_CANCEL_DEADLINE_MS }
    );
    if (resultB64 == null) {
      throw new Error('buildClaimPacketConsumeRequest: offscreen document returned no request bytes');
    }
    return b64ToBytes(resultB64);
  },

  async buildClaimPacketCreateRequest(
    input: BuildClaimPacketCreateInput,
    assertLive?: AssertLive
  ): Promise<BuiltCreateRedPacketResult> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).buildClaimPacketCreateRequest(input, assertLive);
    }
    const resultB64 = await this.call('buildClaimPacketCreateRequest', [JSON.stringify(input)], {
      deadlineMs: NODE_NOTE_CANCEL_DEADLINE_MS
    });
    if (resultB64 == null) {
      throw new Error('buildClaimPacketCreateRequest: offscreen document returned no payload');
    }
    const wire = JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64))) as BuiltClaimPacketCreateWireResult;
    const { requestBytesB64, ...rest } = wire;
    return {
      ...rest,
      requestBytes: b64ToBytes(requestBytesB64)
    };
  },

  /**
   * Read the client's sync height (issue #260, slice 7a).
   *
   * The guardian recallable-send request build reads the reclaim baseline off the
   * client's sync height. Under the flag the offscreen client owns the synced
   * height and the SW client is dormant, so a SW-inline read is STALE — which would
   * understate the absolute reclaim height and can get an Epoch-bridge / earn
   * collateral note rejected by the solver's allocator. Route it through the realm
   * that owns the sync state.
   *
   * `fresh` mirrors the caller's `freshSync` branch: `true` forces a network sync
   * first and returns the just-synced block (`(await client.sync()).blockNum()`);
   * `false` (default) reads the last-synced height (`client.getSyncHeight()`).
   *
   * Flag off (default): BYTE-IDENTICAL to the guardian path's inline read — the
   * exact `(await getMidenClient()).client.sync().blockNum()` / `.getSyncHeight()`
   * call, no internal lock (the caller owns it). Flag on: forward to the offscreen
   * doc; a `fresh` read carries the sync backstop deadline (it runs a network sync),
   * a plain read the short read deadline. The number crosses as JSON.
   */
  async getSyncHeight(opts?: { fresh?: boolean }): Promise<number> {
    const fresh = opts?.fresh ?? false;
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      const hold = getCurrentWasmLockHold();
      const client = await getMidenClient();
      if (hold) assertWasmHoldCurrent(hold, 'reading synchronized height');
      if (!fresh) return client.client.getSyncHeight();
      const summary = await client.syncState();
      if (hold) assertWasmHoldCurrent(hold, 'reading synchronized height summary');
      return summary.blockNum();
    }
    const resultB64 = await this.call('getSyncHeight', [fresh], {
      deadlineMs: fresh ? SYNC_DEADLINE_MS : READ_DEADLINE_MS
    });
    if (resultB64 == null) {
      // getSyncHeight always yields a number; a null here is a hard error.
      throw new Error('getSyncHeight: offscreen document returned no height');
    }
    return JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64))) as number;
  },

  /**
   * Read a PSWAP order's lineage as a plain {@link PswapLineageDto} (issue #260,
   * slice 7a). The live `PswapLineageRecord` has no serializer and callers reach
   * through to `.currentTipNoteId()/.currentDepth()/.state()/.orderId()/…` — none of
   * which can cross postMessage — so the shared `reducePswapLineage` reducer runs in
   * whichever realm owns the client and only the JSON-safe DTO crosses.
   *
   * Flag off (default): the SW-inline client reduces here (behavior-preserving — the
   * exact reach-through the callers used, relocated into one reducer; caller owns the
   * lock). Flag on: the OFFSCREEN client — which owns the synced lineage — reduces,
   * so a settlement / tracking read can't go stale against a dormant SW client.
   * `orderId` crosses as a string (a BigInt can't be JSON-encoded).
   */
  async getPswapLineage(orderId: string | bigint): Promise<PswapLineageDto | null> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return reducePswapLineage(await (await getMidenClient()).client.pswap.lineage(orderId));
    }
    const resultB64 = await this.call('getPswapLineage', [String(orderId)], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) return null;
    return JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64))) as PswapLineageDto;
  },

  /** Read a complete lineage snapshot from the realm that owns the synced client. */
  async getPswapLineages(assertLive: AssertLive): Promise<PswapLineageDto[]> {
    assertLive();
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      const client = (await getMidenClient()).client;
      assertLive();
      const records = await client.pswap.lineages();
      assertLive();
      return records.map(reducePswapLineage).filter((lineage): lineage is PswapLineageDto => lineage !== null);
    }
    const resultB64 = await this.call('getPswapLineages', [], { deadlineMs: READ_DEADLINE_MS });
    assertLive();
    if (resultB64 == null) throw new Error('getPswapLineages: offscreen document returned no snapshot');
    const lineages: PswapLineageDto[] = JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64)));
    return lineages;
  },

  /**
   * Read a to-be-consumed note's summary as a plain {@link InputNoteSummaryDto}
   * (issue #260, slice 7a). `getInputNote` returns a live `InputNoteRecord` the
   * caller needs for its note type and fee assets; the record can't cross
   * postMessage, so `reduceInputNoteSummary` reduces it under the owning hold and
   * only the JSON-safe facts cross. `null` (not found) is preserved so the caller's
   * "note not found" throw is unchanged.
   *
   * Flag off (default): the SW-inline client's `getInputNote` reduces here
   * (caller owns the lock). Flag on: the OFFSCREEN client, which owns the
   * imported/synced note, reduces, so the read can't miss a note the
   * dormant SW client never received.
   */
  async getInputNoteSummary(noteId: string): Promise<InputNoteSummaryDto | null> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      const hold = getCurrentWasmLockHold();
      const client = await getMidenClient();
      if (hold) assertWasmHoldCurrent(hold, 'reading an input note summary');
      const record = await client.getInputNote(noteId);
      if (hold) assertWasmHoldCurrent(hold, 'reducing an input note summary');
      return reduceInputNoteSummary(record);
    }
    const resultB64 = await this.call('getInputNoteSummary', [noteId], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) return null;
    const summary: InputNoteSummaryDto = JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64)));
    return summary;
  },

  /**
   * Read invalid-note detail for a set of claimable notes as plain, wire-shaped
   * {@link SerializedInputNoteDetail}s (issue #260, slice 7-reads).
   *
   * The `GetInputNoteDetailsRequest` handler (popup invalid-note detection, via
   * `useClaimNotes` under `isExtension()`) reaches through each live `InputNoteRecord`
   * `getInputNote(id)` returns for its assets / processing `state()` / `nullifier()`.
   * Under the flag the offscreen client owns that synced note state and the SW client
   * is dormant, so a SW-inline read is STALE — an "Invalid" note the offscreen realm
   * knows about would never surface. Route the whole batch through the realm that owns
   * the notes; the shared `collectInputNoteDetails` runs the per-id loop + reduction in
   * ONE op, so only the plain DTO array crosses (the live records never do).
   *
   * Flag off (default): BYTE-IDENTICAL to the inline handler — the same per-id
   * `getInputNote` loop + reach-through, reduced here (caller owns the WASM lock, as
   * with the other flag-off reads). Flag on: forward + JSON round-trip. This is
   * DISTINCT from {@link getInputNoteDetails}, which returns the numeric-`state`
   * `InputNoteDetails` shape a different (non-extension) caller consumes.
   */
  async getSerializedInputNoteDetails(noteIds: string[]): Promise<SerializedInputNoteDetail[]> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      const client = await getMidenClient();
      return collectInputNoteDetails(noteId => client.getInputNote(noteId), noteIds);
    }
    const resultB64 = await this.call('getSerializedInputNoteDetails', [noteIds], { deadlineMs: READ_DEADLINE_MS });
    if (resultB64 == null) return [];
    return JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64))) as SerializedInputNoteDetail[];
  },

  /**
   * Dry-run a transaction request for its effects ({@link dryRunRequest}): no sync, no note import, nothing proved or
   * submitted. The USDCx burn fee probe runs on it so the service worker never builds or syncs its own client beside
   * the offscreen document's, which is the realm that syncs on the extension (#1493).
   *
   * Flag off: inline under the CALLER's lock, whose `hold` the dry run re-checks after every await. Flag on: one op
   * with {@link DRY_RUN_DEADLINE_MS}, run under the offscreen document's own hold; the result crosses as JSON.
   */
  async dryRunTransaction(accountIdHex: string, requestBytes: Uint8Array, hold: WasmLockHold): Promise<DryRunResult> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return dryRunRequest(await getMidenClient(), accountIdHex, requestBytes, hold);
    }
    // A single-key account's dry run signs mid-execute, with no write callback of its own.
    const resultB64 = await dispatchSigningRead('dryRunTransaction', [accountIdHex, requestBytes], DRY_RUN_DEADLINE_MS);
    if (resultB64 == null) throw new Error('dryRunTransaction: offscreen document returned no result');
    const result: DryRunResult = JSON.parse(new TextDecoder().decode(b64ToBytes(resultB64)));
    return result;
  },

  /**
   * Import a serialized note (NoteFile / Note bytes) into the client's store (issue
   * #260, slice 7a). This is a STORE WRITE, not a read: under the flag the note MUST
   * land in the OFFSCREEN client's store, else that client — the one that syncs and
   * consumes — never sees the note (a private note whose bytes are its only copy
   * would be lost to the dormant SW store).
   *
   * Flag off (default): BYTE-IDENTICAL — inline `(await getMidenClient()).
   * importNoteBytes(bytes, hold)` under the caller's lock, whose hold retires a
   * trap the import catches. Flag on: forward to the
   * offscreen doc so the import hits the realm that owns the synced store. It is a
   * quick store op (no prove / sign — NOT a `criticalOp`); a wedge is reclaimed by
   * the read deadline. Returns the imported note's id / details commitment (the
   * `importAllNotes` caller discards it).
   */
  async importNoteBytes(noteBytes: Uint8Array, hold: WasmLockHold): Promise<string> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).importNoteBytes(noteBytes, hold);
    }
    const resultB64 = await this.call('importNoteBytes', [noteBytes], {
      deadlineMs: NOTE_RECOVERY_CHUNK_DEADLINE_MS
    });
    if (resultB64 == null) {
      // importNoteBytes always yields the imported id/commitment string; a null
      // here means the offscreen op produced nothing, a hard error.
      throw new Error('importNoteBytes: offscreen document returned no note id');
    }
    return new TextDecoder().decode(b64ToBytes(resultB64));
  },

  /**
   * Import the Unverified swap notes of `orderIds` again with their inclusion proofs, so that they become Committed and
   * settlement can claim them (`verifyUnverifiedSwapNotes` in the client interface). This is a store write, so under
   * the flag it runs in the offscreen realm, which syncs and consumes. Each import reads the node (nullifier heights
   * and one block header), so the deadline is the note-recovery chunk's.
   */
  async verifyUnverifiedSwapNotes(
    orderIds: readonly string[],
    hold: WasmLockHold,
    skipNoteIds: readonly string[] = [],
    orderRequestedFaucets?: Readonly<Record<string, readonly string[]>>,
    priorityOrderIds?: readonly string[]
  ): Promise<SwapNoteVerificationStep> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return (await getMidenClient()).verifyUnverifiedSwapNotes(
        orderIds,
        hold,
        skipNoteIds,
        orderRequestedFaucets,
        priorityOrderIds
      );
    }
    const resultB64 = await this.call(
      'verifyUnverifiedSwapNotes',
      [[...orderIds], [...skipNoteIds], orderRequestedFaucets ?? null, priorityOrderIds ? [...priorityOrderIds] : null],
      { deadlineMs: NOTE_RECOVERY_CHUNK_DEADLINE_MS }
    );
    return swapNoteVerificationsSchema.parse(parseRecoveryResult('verifyUnverifiedSwapNotes', resultB64));
  },

  /** Pending-note recovery chunk: drain the private-note transport backlog. */
  async drainPrivateNoteTransport(): Promise<void> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return withWasmClientLock(async () => (await getMidenClient()).drainPrivateNoteTransport());
    }
    await this.call('drainPrivateNoteTransport', [], { deadlineMs: NOTE_RECOVERY_CHUNK_DEADLINE_MS });
  },

  /** Pending-note recovery chunk: import proposal-embedded note bytes. */
  async decodeGuardianHistory(encoded: string) {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return withWasmClientLock(async hold => (await getMidenClient()).decodeGuardianHistory(encoded, hold));
    }
    const result = await this.call('decodeGuardianHistory', [encoded], { deadlineMs: 15_000 });
    if (!result) throw new Error('Missing Guardian summary response');
    const text = new TextDecoder().decode(b64ToBytes(result));
    try {
      return guardianSummarySchema.parse(JSON.parse(text));
    } catch (cause) {
      throw new GuardianHistoryDataError('Guardian summary fails its schema', { cause });
    }
  },

  async importGuardianHistoryP2ideNotes(encoded: string, accountId: string, noteId: string): Promise<void> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      await withWasmClientLock(async hold =>
        (await getMidenClient()).importGuardianHistoryP2ideNotes(encoded, accountId, noteId, hold)
      );
      return;
    }
    await this.call('importGuardianHistoryP2ideNotes', [encoded, accountId, noteId], {
      deadlineMs: NOTE_RECOVERY_CHUNK_DEADLINE_MS
    });
  },

  /**
   * Decode a Guardian history summary and collect P2IDE candidates in one pass. Runs without the client lock on the
   * extension service worker (where unheld traps still retire any SW singleton); inline builds keep the client lock.
   */
  async decodeGuardianHistoryWithP2ideCandidates(
    encoded: string,
    accountId: string,
    expected?: RecoveryBoundContext
  ): Promise<DecodedGuardianHistory> {
    await prepareRecoveryRead();
    let bound: RecoveryBoundContext;
    if (expected) {
      assertRecoveryContext(expected, await readExistingGuardianHistoryGeneration());
      bound = expected;
    } else {
      bound = bindRecoveryContext(await readGuardianHistoryGeneration());
    }
    const decoded =
      !USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()
        ? await withWasmClientLock(async hold => {
            assertWasmHoldCurrent(hold, 'decoding Guardian history summary', 'before decoding');
            return decodeGuardianSummaryWithCandidates(encoded, accountId, hold);
          })
        : await decodeGuardianSummaryWithCandidates(encoded, accountId);
    assertRecoveryContext(bound, await readExistingGuardianHistoryGeneration());
    return decoded;
  },

  /**
   * Fetch proofs and partial public bodies for recovered P2IDE candidates outside the WASM client lock, then import
   * the serialized NoteFiles in bounded batches under the lock.
   */
  async importGuardianHistoryP2ideNoteCandidates(
    candidates: GuardianHistoryP2ideCandidates,
    accountId: string,
    expected?: RecoveryBoundContext,
    checkYield?: () => Promise<void>
  ): Promise<void> {
    if (candidates.fullNotes.length === 0 && candidates.partialPublicNoteIds.length === 0) return;
    await prepareRecoveryRead();
    let bound: RecoveryBoundContext;
    if (expected) {
      assertRecoveryContext(expected, await readExistingGuardianHistoryGeneration());
      bound = expected;
    } else {
      bound = bindRecoveryContext(await readGuardianHistoryGeneration());
    }
    if (checkYield) await checkYield();
    const importBatches = async (files: Uint8Array[]) => {
      const batchSize = 50;
      for (let start = 0; start < files.length; start += batchSize) {
        if (checkYield) await checkYield();
        const batch = files.slice(start, start + batchSize);
        const imports = await this.importRecoveryNoteFiles(batch, bound);
        if (imports.failures > 0) throw new Error('Could not import a recovered P2IDE note');
      }
    };
    let noteFiles: Uint8Array[];
    try {
      noteFiles = await readGuardianHistoryP2ideNoteFiles(candidates, accountId, checkYield);
    } catch (error) {
      if (error instanceof PartialPublicNoteMissingError && error.noteFiles.length > 0) {
        assertRecoveryContext(bound, await readExistingGuardianHistoryGeneration());
        await importBatches(error.noteFiles);
      }
      throw error;
    }
    assertRecoveryContext(bound, await readExistingGuardianHistoryGeneration());
    await importBatches(noteFiles);
  },

  async getGuardianResultCommitment(bytes: Uint8Array): Promise<string> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return withWasmClientLock(async hold => (await getMidenClient()).getGuardianResultCommitment(bytes, hold));
    }
    const result = await this.call('getGuardianResultCommitment', [bytesToB64(bytes)], { deadlineMs: 15_000 });
    if (!result) throw new Error('Missing Guardian commitment response');
    return new TextDecoder().decode(b64ToBytes(result));
  },

  async importRecoveryNoteBytes(proposalNoteBytes: Uint8Array[]): Promise<{ imported: number; failures: number }> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return withWasmClientLock(async hold =>
        (await getMidenClient()).importRecoveryNoteBytes(proposalNoteBytes, hold)
      );
    }
    const encodedNotes = proposalNoteBytes.map(bytesToB64);
    const resultB64 = await this.call('importRecoveryNoteBytes', [encodedNotes], {
      deadlineMs: NOTE_RECOVERY_CHUNK_DEADLINE_MS
    });
    return parseRecoveryCounts('importRecoveryNoteBytes', resultB64);
  },

  /** Import the serialized `NoteFile`s a public-backfill read kept, under the client lock. */
  async importRecoveryNoteFiles(
    noteFiles: Uint8Array[],
    boundContext: RecoveryBoundContext
  ): Promise<{ imported: number; failures: number }> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return withWasmClientLock(async hold => {
        const client = await getMidenClient();
        assertWasmHoldCurrent(hold, 'importing recovery note files', 'after the client build');
        return withWalletRecoveryLifetime(async () => {
          assertWasmHoldCurrent(hold, 'importing recovery note files', 'after acquiring the recovery lifetime turn');
          const generation = await readExistingGuardianHistoryGeneration();
          assertWasmHoldCurrent(hold, 'importing recovery note files', 'after reading the recovery generation');
          assertRecoveryContext(boundContext, generation);
          return client.importRecoveryNoteFiles(noteFiles, hold);
        }, hold.aborted);
      });
    }
    const resultB64 = await this.call('importRecoveryNoteFiles', [noteFiles.map(bytesToB64)], {
      deadlineMs: NOTE_RECOVERY_CHUNK_DEADLINE_MS,
      boundContext
    });
    return parseRecoveryCounts('importRecoveryNoteFiles', resultB64);
  },

  /**
   * Pending-note recovery: resolve the creation-block scan range. Node reads
   * only, so it runs in this realm without the client lock (#2266).
   */
  async resolveRecoveryScanRange(
    createdAtSeconds: number,
    expected?: RecoveryBoundContext
  ): Promise<{ startBlock: number; latestBlock: number }> {
    await prepareRecoveryRead();
    const bound = bindRecoveryContext(await readGuardianHistoryGeneration(), expected);
    const range = await resolveRecoveryScanRange(createdAtSeconds);
    const generation = await readGuardianHistoryGeneration();
    assertRecoveryContext(bound, generation);
    return range;
  },

  /**
   * Pending-note recovery chunk: public backfill over ONE bounded block range.
   *
   * The node reads and the filters run in this realm without the client lock;
   * only the import of the notes they keep takes it, and only when there is one
   * (#2266). A read that held the lock for its network time kept queued reads
   * waiting past their deadline, and the deadline kill took the chunk with it.
   */
  async recoverPublicNotesRange(
    accountId: string,
    blockFrom: number,
    blockTo: number,
    noteOffset = 0,
    expected?: RecoveryBoundContext
  ): Promise<RecoveryRangeResult> {
    await prepareRecoveryRead();
    const bound = bindRecoveryContext(await readGuardianHistoryGeneration(), expected);
    const read = await readRecoverablePublicNotes(accountId, blockFrom, blockTo, noteOffset);
    const generation = await readGuardianHistoryGeneration();
    assertRecoveryContext(bound, generation);
    if (read.saturated) return { imported: 0, failures: read.failures, saturated: true };
    const imports =
      read.noteFiles.length > 0
        ? await this.importRecoveryNoteFiles(read.noteFiles, bound)
        : { imported: 0, failures: 0 };
    return {
      imported: imports.imported,
      failures: read.failures + imports.failures,
      saturated: false,
      nextNoteOffset: read.nextNoteOffset
    };
  },

  /**
   * Consume (claim) notes — the first WRITE moved offscreen (issue #260, slice 5a).
   *
   * `signCallback` is the RAW `(publicKeyHex, signingInputsHex) => signatureBytes`
   * the tx loop supplies (the SW's `swSignCallback`). It is used two ways:
   *
   *   Flag OFF (default) / offscreen unavailable: the consume runs inline on the
   *   realm's one client under the WASM lock, `withWasmClientLock(() =>
   *   getMidenClient().consumeNoteId(tx, onStage))`, and `signCallback` signs for
   *   that hold in place of the realm signer `Actions.init` installed
   *   (`withHoldSigner`), so the loop's per-write check covers it (#2147).
   *
   *   Flag ON: the whole execute→prove→submit→apply chain runs in the offscreen
   *   realm as ONE killable op; the SDK keystore reaches the vault mid-execute via
   *   the reverse-IPC sign channel (which invokes THIS `signCallback` on the SW).
   *   The SW WASM lock is NOT held (design §7.1) — the offscreen doc's own mutex
   *   serializes the write.
   *
   * `onStage` rides both paths as it does on {@link sendTransaction} (#1081).
   */
  async consumeNoteId(
    transaction: ConsumeTransaction,
    signCallback: RawSignCallback,
    onStage?: StageCallback
  ): Promise<TransactionResult> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return withWasmClientLock(async hold =>
        withHoldSigner(hold, signCallback, async () => {
          const client = await getMidenClient();
          try {
            return await client.consumeNoteId(transaction, onStage);
          } catch (error) {
            const count = transaction.noteIds?.length > 0 ? transaction.noteIds.length : transaction.noteId ? 1 : 0;
            await observeVaultShortfallInHold({
              error,
              hold,
              readAccount: () => client.client.accounts.get(transaction.accountId),
              consumeNoteCount: count === 1 ? 'one' : count > 1 ? 'multiple' : 'unavailable'
            });
            throw error;
          }
        })
      );
    }
    const dto: OffscreenConsumeDto = {
      accountId: transaction.accountId,
      noteId: transaction.noteId,
      noteIds: transaction.noteIds,
      delegateTransaction: transaction.delegateTransaction
    };
    return dispatchOffscreenWrite('consumeNoteId', [dto], signCallback, onStage);
  },

  /**
   * Send (create a P2ID / recallable-P2IDE note) — moved offscreen (issue #260,
   * slice 5b). Same shape as {@link consumeNoteId}: flag-OFF runs inline under
   * the WASM lock on the realm's one client, signed by `signCallback` for that
   * hold (`withHoldSigner`); flag-ON runs the whole
   * execute→prove→submit→apply chain in the offscreen realm as one killable op,
   * with that argument as the op's reverse-IPC signer.
   *
   * The minimal DTO carries EXACTLY the fields `MidenClientInterface.sendTransaction`
   * reads off the row — `accountId`, `secondaryAccountId`, `faucetId`, `noteType`,
   * `amount` (BigInt → decimal string), `delegateTransaction`, and
   * the approved recall term and any 1Click cutoff. `completeSendTransaction` (SW-side)
   * consumes the round-tripped `TransactionResult` identically; any private-note
   * relay it does runs on the SW's own inline client (no further offscreen call).
   *
   * `onStage` is the per-step stage stamp (PR #524) and is honoured on BOTH paths,
   * because on the extension — the one build that defaults the flag ON — flag-ON is
   * the production path, so a flag-ON-only gap would silently delete the timings:
   *   Flag OFF: handed straight to the inline `sendTransaction(tx, onStage)`, which
   *   is precisely the call the tx loop used to make itself (byte-identity holds
   *   with the callback, not without it).
   *   Flag ON: registered op-scoped in `opStageCallbacks`; the offscreen realm posts
   *   an `OFFSCREEN_STAGE_EVENT` per step and the SW reverse-IPC listener replays it
   *   through this same callback. The row id never crosses the boundary — the op_id
   *   is the whole correspondence.
   *
   * `submitGate` is the attempt's {@link SubmitGate}, which flag-ON makes the
   * 'submitting' stamp the submit's precondition, as the inline leaf's awaited
   * stamp already is (#1081). Flag-OFF it has nothing to add and is not used.
   */
  async sendTransaction(
    transaction: SendTransaction,
    signCallback: RawSignCallback,
    onStage?: StageCallback,
    submitGate?: SubmitGate
  ): Promise<TransactionResult> {
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return withWasmClientLock(async hold =>
        withHoldSigner(hold, signCallback, async () => {
          let client: Awaited<ReturnType<typeof getMidenClient>>;
          try {
            client = await getMidenClient();
          } catch (error) {
            throw submitGate ? markErrorBeforeSubmit(error) : error;
          }
          try {
            return await client.sendTransaction(transaction, onStage);
          } catch (error) {
            await observeVaultShortfallInHold({
              error,
              hold,
              readAccount: () => client.client.accounts.get(transaction.accountId),
              outgoing: { faucetId: transaction.faucetId, amount: transaction.amount },
              consumeNoteCount: 'not_applicable'
            });
            throw error;
          }
        })
      );
    }
    const dto: OffscreenSendDto = {
      accountId: transaction.accountId,
      secondaryAccountId: transaction.secondaryAccountId,
      faucetId: transaction.faucetId,
      noteType: transaction.noteType,
      amount: transaction.amount.toString(),
      delegateTransaction: transaction.delegateTransaction,
      extraInputs: {
        recallBlocks: transaction.extraInputs?.recallBlocks,
        calendarRecallTarget: transaction.extraInputs?.calendarRecallTarget,
        ...(transaction.extraInputs?.oneClick
          ? {
              oneClick: {
                ...(transaction.extraInputs.oneClick.fundingDeadline === undefined
                  ? {}
                  : { fundingDeadline: transaction.extraInputs.oneClick.fundingDeadline }),
                request: { deadline: transaction.extraInputs.oneClick.request.deadline },
                quote: { quote: { deadline: transaction.extraInputs.oneClick.quote.quote.deadline } }
              }
            }
          : {})
      }
    };
    return dispatchOffscreenWrite('sendTransaction', [dto], signCallback, onStage, submitGate);
  },

  /**
   * Create a partial-swap (PSWAP) note — moved offscreen (issue #260, slice 5b).
   * Same flag-OFF inline + flag-ON whole-op contract as {@link sendTransaction}.
   * The DTO carries EXACTLY what `MidenClientInterface.swapTransaction` reads —
   * `accountId`, `faucetId`, the offered `amount` (BigInt → string),
   * `delegateTransaction`, `extraInputs.{requestedFaucetId, requestedAmount}`
   * (BigInt → string), the queued `balanceScope`, and the caller-resolved fee
   * context. `completeSwapTransaction` consumes the round-tripped
   * `TransactionResult` identically (no further client call). `submitGate` as on
   * {@link sendTransaction}.
   */
  async swapTransaction(
    transaction: SwapTransaction,
    signCallback: RawSignCallback,
    onStage?: StageCallback,
    submitGate?: SubmitGate
  ): Promise<TransactionResult> {
    const feeContext = await readSwapFeeContext(transaction.extraInputs.balanceScope);
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      return withWasmClientLock(async hold =>
        withHoldSigner(hold, signCallback, async () => {
          let client: Awaited<ReturnType<typeof getMidenClient>>;
          try {
            client = await getMidenClient();
          } catch (error) {
            throw submitGate ? markErrorBeforeSubmit(error) : error;
          }
          try {
            return await client.swapTransaction(transaction, onStage, feeContext);
          } catch (error) {
            const baseFee = Number(feeContext.baseFee);
            await observeVaultShortfallInHold({
              error,
              hold,
              readAccount: () => client.client.accounts.get(transaction.accountId),
              outgoing: { faucetId: transaction.faucetId, amount: transaction.amount },
              nativeAssetId: feeContext.nativeAssetId,
              verificationBaseFee: Number.isSafeInteger(baseFee) ? baseFee : null,
              consumeNoteCount: 'not_applicable'
            });
            throw error;
          }
        })
      );
    }
    const dto: OffscreenSwapDto = {
      accountId: transaction.accountId,
      faucetId: transaction.faucetId,
      amount: transaction.amount.toString(),
      delegateTransaction: transaction.delegateTransaction,
      // The ORDER note's type; the leaf refuses a value that is not a note type before it builds anything.
      ...(transaction.noteType === undefined ? {} : { noteType: transaction.noteType }),
      extraInputs: {
        requestedFaucetId: transaction.extraInputs.requestedFaucetId,
        requestedAmount: transaction.extraInputs.requestedAmount.toString(),
        balanceScope: transaction.extraInputs.balanceScope
      },
      swapFeeContext: { ...feeContext, baseFee: feeContext.baseFee.toString() }
    };
    return dispatchOffscreenWrite('swapTransaction', [dto], signCallback, onStage, submitGate);
  },

  /**
   * Execute a pre-built custom `TransactionRequest` (custom-tx / execute) —
   * moved offscreen (issue #260, slice 5b). Same flag-OFF inline +
   * flag-ON whole-op contract as the other writes. This one takes POSITIONAL args
   * mirroring `MidenClientInterface.newTransaction(accountId, requestBytes,
   * delegateTransaction)` — `requestBytes` crosses as raw bytes (`encodeArg`
   * base64), never JSON — because the request is opaque serialized bytes, not a
   * field-set. `completeCustomTransaction` consumes the round-tripped
   * `TransactionResult` identically; any private-note relay it does runs on the
   * SW's own inline client. `submitGate` as on {@link sendTransaction}, except that the inline path awaits it in place
   * of the 'submitting' stamp too: a reviewed bridge source's gate is what checks that source before its submit.
   */
  async newTransaction(
    accountId: string,
    requestBytes: Uint8Array,
    delegateTransaction: boolean | undefined,
    signCallback: RawSignCallback,
    onStage?: StageCallback,
    submitGate?: SubmitGate,
    sepolia?: { expiresAt: number; assertCurrent: () => void }
  ): Promise<TransactionResult> {
    const guardedStage: StageCallback | undefined = submitGate
      ? async (stage, detail) => {
          if (stage === 'submitting') {
            if (!(await submitGate(detail?.evidence))) throw markErrorBeforeSubmit(new Error('Submit was refused'));
          } else await onStage?.(stage, detail);
        }
      : onStage;
    if (!USE_OFFSCREEN_CLIENT || !isOffscreenAvailable()) {
      const recheck = submitGate?.recheck;
      const beforeSubmit = recheck
        ? Object.assign(
            () => {
              sepolia?.assertCurrent();
            },
            {
              recheck: async () => {
                if (!(await recheck())) throw markErrorBeforeSubmit(new Error('Submit review was refused'));
              }
            }
          )
        : sepolia?.assertCurrent;
      return withWasmClientLock(async hold =>
        withHoldSigner(hold, signCallback, async () => {
          let client: Awaited<ReturnType<typeof getMidenClient>>;
          try {
            client = await getMidenClient();
          } catch (error) {
            throw submitGate ? markErrorBeforeSubmit(error) : error;
          }
          try {
            return await client.newTransaction(
              accountId,
              requestBytes,
              delegateTransaction,
              guardedStage,
              ...(beforeSubmit ? [beforeSubmit] : [])
            );
          } catch (error) {
            await observeVaultShortfallInHold({
              error,
              hold,
              readAccount: () => client.client.accounts.get(accountId),
              consumeNoteCount: 'unavailable'
            });
            throw error;
          }
        })
      );
    }
    return dispatchOffscreenWrite(
      'newTransaction',
      submitGate
        ? [accountId, requestBytes, delegateTransaction, true, ...(sepolia ? [sepolia.expiresAt] : [])]
        : [accountId, requestBytes, delegateTransaction],
      signCallback,
      onStage,
      submitGate
    );
  }
};

// Test-only accessors for the in-flight bookkeeping. Not part of the public
// contract; used to assert the kill path rejects every pending op and to drive
// the reverse-IPC sign + deadline-pause machinery deterministically.
export const __test = {
  inFlightSize: () => inFlight.size,
  inFlightOpIds: () => Array.from(inFlight.keys()),
  isOpPaused: (op_id: string) => inFlight.get(op_id)?.paused ?? false,
  hasOpTimer: (op_id: string) => inFlight.get(op_id)?.timer != null,
  opSignCallbacksSize: () => opSignCallbacks.size,
  opSignReasonsSize: () => opSignReasons.size,
  opStageCallbacksSize: () => opStageCallbacks.size,
  isOffscreenClientEnabled: () => USE_OFFSCREEN_CLIENT,
  writeDeadlineMs: () => WRITE_DEADLINE_MS,
  criticalDispatchBackstopMs: () => CRITICAL_DISPATCH_BACKSTOP_MS,
  /**
   * Dispatch a CRITICAL op with a caller-chosen deadline — a test hook that
   * exercises the real `dispatchOp` + `onDeadline` critical path (own-deadline
   * kill, sign-pause) without waiting the production 180s `WRITE_DEADLINE_MS`.
   * Mirrors the `criticalOp` bracketing `dispatchOffscreenConsume` performs.
   */
  dispatchCritical: (method: string, args: unknown[], deadlineMs: number | null) => {
    incrementCriticalOp();
    const op_id = newOpId();
    // Its sign round-trips go through the default signer, which serves only an op allowed to use it.
    opDefaultSignerOps.add(op_id);
    const promise = dispatchOp(op_id, method, args, deadlineMs, true).finally(() => {
      decrementCriticalOp();
      opDefaultSignerOps.delete(op_id);
      opSignReasons.delete(op_id);
    });
    return { op_id, promise };
  },
  /** Let `op_id` sign with the default signer, as a running dry run may; returns the undo. */
  allowDefaultSigner: (op_id: string): (() => void) => {
    opDefaultSignerOps.add(op_id);
    return () => {
      opDefaultSignerOps.delete(op_id);
    };
  }
};
