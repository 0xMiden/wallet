// Offscreen document: runs the wallet's WASM client, and proves in a worker of its own.
//
// Why this exists: the wallet's MV3 service worker can't spawn Web Workers,
// so wasm-bindgen-rayon's `initThreadPool(n)` would fail there (or, worse,
// silently spin up a 1-thread pool that pretends to be parallel). The
// offscreen API exists for exactly this kind of "I need a real document
// context for Workers / SAB" need. The SW creates this doc once; this doc
// brings up its client's rayon pool, and every LOCAL prove runs in its prove
// worker (`prove-worker.ts`, #945), a second WASM instance with its own pool, so
// the prove never blocks this document's thread, which the side panel and
// popup share.
//
// Lifecycle: created lazily by the SW on first prove (see src/workers/sw
// init). Not closed proactively — Chrome may reap it under memory pressure;
// SW handles recreation. ~120-150 MB always-resident while the doc lives, plus
// the prove worker's instance during a burst of local proves and 60 s after.
//
// Message protocol (chrome.runtime), two families sharing this one doc/channel:
//   OFFSCREEN_PROVE (proved in the prove worker, #945):
//     request:  { target: "offscreen", type: "OFFSCREEN_PROVE",
//                 txResultB64: string, proverDescriptor: string | null }
//               null or "local" proves locally; any other string answers
//               { ok: false, error: "unsupported prover descriptor" }
//     response: { ok: true, provenB64: string, durationMs: number }
//             | { ok: false, error: string }
//   OFFSCREEN_CALL (issue #260 — generalized WASM-client method dispatch):
//     request:  { target: "offscreen", type: "OFFSCREEN_CALL", op_id, method,
//                 argsB64: string[], deadline_ms: number | null, endpoints }
//     response: { ok: true, op_id, resultB64: string | null, durationMs }
//             | { ok: false, op_id, error: string, errorCode?: string }
//   OFFSCREEN_RELOAD_ENDPOINTS (an endpoint change, or a client discard):
//     request:  { target: "offscreen", type: "OFFSCREEN_RELOAD_ENDPOINTS", endpoints }
//     response: { ok: true } | { ok: false, error: string }
//   See src/lib/miden/back/offscreen-codec.ts for the shared wire format, which
//   also defines the REVERSE (offscreen → SW) families this realm posts: the sign
//   round-trip, the execution-start signal, the per-step stage stamps, and
//   OFFSCREEN_CONNECTIVITY_EVENT (this realm's connectivity observations, reported
//   into the SW-owned snapshot rather than written to storage here).

import * as sdk from '@miden-sdk/miden-sdk/lazy';

import { isExtensionPageSender, isExtensionServiceWorkerSender } from 'lib/intercom/sender';
import { isLikelyNetworkError } from 'lib/miden/activity/connectivity-classify';
import {
  clearConnectivityIssue,
  markConnectivityIssue,
  setConnectivityReporter,
  type ConnectivityCategory
} from 'lib/miden/activity/connectivity-state';
import {
  isOffscreenReconstructedErrorName,
  isVaultShortfallOffscreenMethod,
  OFFSCREEN_CALL,
  OFFSCREEN_CANCEL,
  OFFSCREEN_CONNECTIVITY_EVENT,
  OFFSCREEN_OP_STARTED,
  OFFSCREEN_NATIVE_ASSET_EVENT,
  OFFSCREEN_RELOAD_ENDPOINTS,
  OFFSCREEN_SIGN_REQUEST,
  OFFSCREEN_STAGE_EVENT,
  OFFSCREEN_SUBMIT_GATE,
  OFFSCREEN_TELEMETRY_EVENT,
  SW_TARGET,
  b64ToBytes,
  type GuardianPipelineArgs,
  bytesToB64,
  decodeArg,
  errorNameOf,
  type OffscreenCallRequest,
  type OffscreenCancelRequest,
  type OffscreenFeeConfig,
  type OffscreenSendDto,
  type OffscreenConnectivityEvent,
  type OffscreenOpStarted,
  type OffscreenReloadEndpointsRequest,
  type OffscreenReloadEndpointsResponse,
  type OffscreenSignResponse,
  type OffscreenStageEvent,
  type OffscreenSubmitGateRequest,
  type OffscreenSubmitGateResponse
} from 'lib/miden/back/offscreen-codec';
import type {
  ConsumeTransaction,
  ITransactionStage,
  SendTransaction,
  StageDetail,
  SubmitEvidenceFields,
  SwapTransaction
} from 'lib/miden/db/types';
import { withWalletRecoveryLifetime } from 'lib/miden/guardian/history-storage';
import { OFFSCREEN_PROOF_BUDGET_MS, type ProofPass, withFreshProof } from 'lib/miden/guardian/proof-freshness';
import { assertIgnoredInputNotesConsumed, prepareGuardianTipExecution } from 'lib/miden/guardian/tip-execution';
import { applyAfterSubmit } from 'lib/miden/sdk/apply-after-submit';
import { COMMIT_WAIT_POLL_INTERVAL_MS } from 'lib/miden/sdk/constants';
import { dryRunRequest } from 'lib/miden/sdk/dry-run-request';
import { collectInputNoteDetails } from 'lib/miden/sdk/input-note-detail';
import { reduceInputNoteSummary } from 'lib/miden/sdk/input-note-summary';
import { classifyKernelProgramDiagnostics } from 'lib/miden/sdk/kernel-program-error';
import {
  installLocalProveTransport,
  proveInWorker,
  proveWorkerErrorDetail,
  recordProveTiming as recordSharedProveTiming
} from 'lib/miden/sdk/local-prove-transport';
import {
  type WasmLockHold,
  assertWasmHoldCurrent,
  getCurrentWasmLockHold,
  onWasmClientPoisoned,
  retireWasmClientForCaughtTrap,
  tryWithWasmClientLock,
  withWasmClientLock,
  yieldWasmClientLock
} from 'lib/miden/sdk/miden-client';
import {
  clearSdkRecoveryStorePin,
  isDelegatedProveTimeoutError,
  MidenClientInterface,
  remoteProver,
  useSdkRecoveryStore,
  withDelegatedProveTimeout
} from 'lib/miden/sdk/miden-client-interface';
import { classifyPreflightSyncError } from 'lib/miden/sdk/preflight-sync-error';
import { reducePswapLineage } from 'lib/miden/sdk/pswap-lineage';
import { getUnsettledChainTipReadCount, isPswapReadUnsettledError, readChainTip } from 'lib/miden/sdk/pswap-order-note';
import {
  extractLanded,
  extractSdkErrorCode,
  hasErrorBeforeSubmit,
  markErrorBeforeSubmit,
  SubmitCrossingUnrecordedError,
  type LandedTransaction,
  ApplyAfterSubmitError
} from 'lib/miden/sdk/sdk-error-code';
import { classifyServiceAccountReadError } from 'lib/miden/sdk/service-account-read-error';
import { readRecoveryNoteFilesPage, restoreVerifiedRecoveryStoreInClient } from 'lib/miden/sdk/storage-recovery-ops';
import { readSubmitEvidence } from 'lib/miden/sdk/submit-evidence';
import { syncAndRecordFeeFaucet } from 'lib/miden/sdk/sync-and-record-fee-faucet';
import { observeTransactionExecutionRequest } from 'lib/miden/sdk/transaction-execution-diagnostics';
import { observeVaultShortfallInHold } from 'lib/miden/sdk/vault-shortfall-observer';
import {
  poisonReasonOf,
  WASM_LOCK_SYNC_WATCHDOG_MS,
  wasmClientGeneration,
  WasmClientPoisonedError
} from 'lib/miden/sdk/wasm-client-poison';
import { WalletStorageUnavailableError } from 'lib/miden/storage-health';
import { assertSwapFeeContextMatches, readSwapFeeContext, type SwapFeeContext } from 'lib/miden/swap/balance';
import {
  adoptEndpointState,
  getEffectiveFeeFaucetId,
  getEffectiveRpcUrl,
  sameEndpointState,
  type EndpointState
} from 'lib/miden-chain/effective-endpoints';
import { cacheScope, setNativeAssetPublisher } from 'lib/miden-chain/native-asset';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';
import { runningNow } from 'lib/mobile/background-time';
import { assertOneClickDeadline } from 'lib/one-click/deadline';
import { safeOwnDiagnosticData } from 'lib/telemetry/closed-root-diagnostics';
import { isKernelProgramOffscreenMethod } from 'lib/telemetry/kernel-program-diagnostics';
import { classifyTimeoutOrigin } from 'lib/telemetry/offscreen-deadline-diagnostics';
import {
  annotateOffscreenGuardian,
  buildOffscreenGuardianDiagnostics,
  markOffscreenSignFailure,
  markSubmitGateRefusal,
  snapshotOffscreenGuardian,
  toOffscreenSignFailureReason,
  toOffscreenSubmitGateFailureReason,
  type OffscreenGuardianPass,
  type OffscreenGuardianSignFailureReason,
  type OffscreenGuardianSubstep
} from 'lib/telemetry/offscreen-guardian-diagnostics';
import { snapshotProofFreshnessUnknown, snapshotStaleProof } from 'lib/telemetry/proof-freshness-diagnostics';
import { snapshotPurchaseBuild } from 'lib/telemetry/purchase-build-diagnostics';
import { reportProve, setOperationTransport } from 'lib/telemetry/report-operation';
import {
  annotateTransactionExecution,
  snapshotTransactionExecution,
  unobservedTransactionExecution
} from 'lib/telemetry/transaction-execution-diagnostics';
import {
  isVaultShortfallErrorValue,
  snapshotVaultShortfall,
  type VaultShortfallNoteCount
} from 'lib/telemetry/vault-shortfall-diagnostics';

import { ProveWorkerClient } from './prove-worker-client';
import { proveThreadCount } from './prove-worker-protocol';
import { assertTestGuardianRequestAuthorization } from '../lib/miden/sdk/test-guardian-authorization';

const TAG = '[offscreen-prover]';

// Mark THIS realm as the offscreen document (issue #260 flip-prep #4). Set at
// module top, before any client is created or any write executes, so the
// version-independent `isInOffscreenDocument()` recursion guard
// (offscreen-prover.ts) can short-circuit `isOffscreenAvailable()` to false here.
// That keeps a non-guardian offscreen write from re-dispatching OFFSCREEN_PROVE to
// the SW's own path, which cannot reach this doc from inside it and would fail
// EVERY such write; its local prove goes to the prove worker instead (#945). It does
// NOT depend on `chrome.offscreen` being absent inside the doc (an unreliable
// Chrome quirk); the guard reads this deterministic global.
(globalThis as { __MIDEN_IN_OFFSCREEN_DOC__?: boolean }).__MIDEN_IN_OFFSCREEN_DOC__ = true;

// --- E2E-only per-call markers for THIS realm (#718) ------------------------
//
// The realm that runs every wallet write is the one realm the Playwright harness
// cannot attach a console to: the offscreen document is a hidden target, absent
// from `context.pages()`. `recordProveMarker` is the way out — it relays each line
// to the service worker, which appends it to `miden_prove_markers_offscreen` for
// the harness's prove-telemetry probe to read.
//
// WHY THIS FILE NEEDS ITS OWN MARKERS, given that `MidenClientInterface` is already
// instrumented and IS bundled into this realm (it reaches here through the shared
// `chunks/miden-client.*.js` that `offscreen.js` imports — a `grep offscreen.js`
// alone misses it and reads as "not instrumented"): the interface's markers only
// narrate the writes that go THROUGH it. The dispatch table below reaches past it
// in two places that then narrate nothing at all — `guardianPipeline`, which drives
// the raw `client.client.transactions` API itself, and the op ENVELOPE in
// `handleCall`, which is where an op waits on the WASM mutex, builds the client and
// hydrates WASM. A guardian write — the wallet's DEFAULT account type — is
// therefore entirely invisible today, which is exactly the write that hangs.
//
// Settle-time prove telemetry cannot answer this either: it records once a prove
// FINISHES, so a prove that never returns contributes nothing and its absence is
// indistinguishable from "no prove was attempted". These markers are written as
// they happen, so the LAST one names the call this realm is still sitting in.
//
// Gated on the E2E build flag inside the shared helper, so production records
// nothing; this realm's markers only add its tag.
function recordProveTiming(message: string): void {
  recordSharedProveTiming(`${TAG} ${message}`);
}

// --- Connectivity marks REPORT to the SW, they do not write storage ---------
//
// `lib/miden/activity/connectivity-state` keeps its snapshot in module scope — i.e.
// PER REALM — and mirrors the WHOLE snapshot to the single shared storage key the
// banner reads. Both realms reach that module: the SW marks `node`/`network` from
// sync-manager AND `prover` from the guardian requeue branch of the transaction loop
// it owns (`transaction/index.ts`), while THIS realm marks/clears `prover` on every
// write it executes (`proveWithFallback`). Neither has seen the other's issues, so
// whichever writes last replaces the entire picture — an offscreen prover SUCCESS
// would clear a real "node unreachable" banner, which is precisely the surface
// telling the user whether the wallet can reach the network.
//
// So this realm becomes a REPORTER: every mark/clear is forwarded to the SW, which
// owns the snapshot and applies it category-by-category. Installed at module top,
// before any client exists and before any handler can run, so no observation in this
// realm can take the storage-writing path.
//
// Fire-and-forget, and safe to drop / delay / reorder by construction: a reporting
// realm keeps no local state and so never de-duplicates — it RE-SENDS rather than
// sending deltas (see `setConnectivityReporter`) — and the SW applies each report by
// writing it THROUGH (`applyConnectivityReport` — the de-duplicating mutators would
// skip the storage mirror a re-send has to repair). Those two halves together are what
// bound a lost event to a stale banner instead of a latched wrong state; the only
// consumer is the banner, and nothing downstream makes a correctness decision on it.
//
// The re-send CADENCE, precisely, is `proveWithFallback`'s two call sites
// (`sdk/miden-client-interface.ts`): `prover: false` after every prove that succeeds on
// its first attempt, and `prover: true` after every DELEGATED prove that fails with a
// transport-shaped error. Nothing is sent when a non-delegated prove throws, when a
// delegated failure is not transport-shaped, or on the local re-prove that rescues a
// delegated failure. So a dropped clear costs staleness until the next first-attempt
// success and a dropped mark until the next delegated network failure — bounded and
// cosmetic, but not literally "the next prove".
function postConnectivityEvent(category: ConnectivityCategory, active: boolean): void {
  const event: OffscreenConnectivityEvent = {
    target: SW_TARGET,
    type: OFFSCREEN_CONNECTIVITY_EVENT,
    category,
    active
  };
  try {
    // Same two-layer swallow as `postStageEvent`: `Promise.resolve(...)` tolerates a
    // mock/polyfilled sendMessage returning a non-promise and absorbs a rejection
    // (no SW receiver), the outer catch absorbs a synchronous throw (torn-down port).
    // Both matter more here than for a stamp: these calls sit INSIDE the prove path's
    // success/failure handlers, where a throw would be read as a prove failure.
    void Promise.resolve(chrome.runtime.sendMessage(event)).catch(() => {});
  } catch {
    /* a synchronous sendMessage throw must not reach the prove — see above */
  }
}

setConnectivityReporter(postConnectivityEvent);
setNativeAssetPublisher(async (id, scope) => {
  const response: unknown = await withRpcTimeout(
    () =>
      chrome.runtime.sendMessage({
        target: SW_TARGET,
        type: OFFSCREEN_NATIVE_ASSET_EVENT,
        id,
        scope
      }),
    'offscreen-native-asset-publication',
    { retries: 0 }
  );
  if (!response || typeof response !== 'object' || !('ok' in response) || response.ok !== true) {
    throw new Error('service worker did not persist synchronized fee identity');
  }
});

// --- The network THIS realm runs on (#1482) ---------------------------------
//
// This realm has no chrome.storage, so it cannot load the endpoint override the way
// the SW and the page do, and every `getEffective*()` here would answer the BUILD
// DEFAULT: the client's node, the bech32 prefix, the native-asset scope. The SW sends
// its endpoint state with every OFFSCREEN_CALL (and with OFFSCREEN_RELOAD_ENDPOINTS),
// `adoptEndpoints` installs it, and a call that carries none is refused rather than
// run on the build's network.
let adoptedEndpoints: EndpointState | undefined;
let adoptedRecoveryStorePin:
  | { rpcUrl: string; usesCedarStore: boolean | null; epoch: number; source?: string }
  | undefined;

function applyRecoveryStorePin(
  rpcUrl: string,
  pin: boolean | null | undefined,
  epoch: number | undefined,
  source: string | undefined
): boolean {
  if (pin !== true && pin !== false && pin !== null) return true;
  const sameSource = source !== undefined && adoptedRecoveryStorePin?.source === source;
  if (sameSource && epoch !== undefined && epoch <= adoptedRecoveryStorePin!.epoch) return false;
  if (adoptedRecoveryStorePin?.rpcUrl === rpcUrl && adoptedRecoveryStorePin.usesCedarStore === pin) {
    if (source !== undefined) adoptedRecoveryStorePin.source = source;
    if (epoch !== undefined) adoptedRecoveryStorePin.epoch = epoch;
    return true;
  }
  adoptedRecoveryStorePin = {
    rpcUrl,
    usesCedarStore: pin,
    epoch: epoch ?? (sameSource ? adoptedRecoveryStorePin!.epoch : 0),
    source: source ?? adoptedRecoveryStorePin?.source
  };
  if (pin === null) clearSdkRecoveryStorePin();
  else {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- SDK store selector, not a React hook
    useSdkRecoveryStore(rpcUrl, pin);
  }
  clientPromise = null;
  return true;
}

// Telemetry reported from THIS realm has to be forwarded, and nothing else would
// do it. `report-operation.ts` sends directly when it is the worker and uses an
// installed transport when it is a page; this document is neither. It has a
// `window`, so it takes the page branch, and it never loads the React app, so
// nothing installs a transport — every event would be dropped on the floor.
//
// That matters here specifically because this realm's writes are the ones that
// prove, whenever the offscreen client is on, which is the default for the
// extension: locally, in this document's own prove worker (#945), or delegated
// to a remote prover as a network call the document awaits. Either way the
// document itself only executes, signs, submits and applies. Without this,
// `prove_delegate`, `prove_local`, `prove_fallback` and the prover-outage
// events never leave the device: exactly the signals that answer "was the
// remote prover down when this failed".
setOperationTransport(async event => {
  await chrome.runtime.sendMessage({ target: SW_TARGET, type: OFFSCREEN_TELEMETRY_EVENT, event });
});

// Every local prove this document runs goes to its prove worker (#945): a prove on
// this document's thread spins for its whole length, and the side panel and popup
// share that thread. Installed at module top, before any handler can reach a prove
// site; the worker itself is spawned only by the first local prove.
const proveWorker = new ProveWorkerClient();
installLocalProveTransport(proveWorker);

let initPromise: Promise<void> | null = null;

async function init() {
  if (process.env.MIDEN_E2E_TEST === 'true') {
    const { restoreOffscreenFetchFaults } = await import('./e2e-fetch-faults');
    await restoreOffscreenFetchFaults();
  }
  // Force WASM init (lazy entry doesn't auto-load) so the wasm-bindgen `wasm`
  // namespace is populated and `initThreadPool` can call into it.
  // getWasmOrThrow → ensureWasm → loadWasm → import('Cargo-*.js') + __wbg_init
  await (sdk as any).getWasmOrThrow();

  // Bring up the rayon thread pool inside THIS document's WASM instance, which
  // runs execute and every other client call; the prove worker starts its own.
  // Each context (SW, offscreen, popup, worker) has its own per-instance
  // global rayon pool — initialization in one doesn't propagate. SAB +
  // crossOriginIsolated are the prerequisites; the manifest's COOP/COEP
  // grant both for chrome-extension:// pages.
  // eslint-disable-next-line no-restricted-globals -- offscreen doc IS a window-like global; `self.crossOriginIsolated` is the canonical check.
  if (!self.crossOriginIsolated) {
    console.warn(
      `${TAG} crossOriginIsolated=false — SharedArrayBuffer unavailable, mt-wasm will fall back to single-thread`
    );
  }
  const initThreadPool = (sdk as any).initThreadPool;
  if (typeof initThreadPool === 'function') {
    // The #847 cap; the benchmark behind it lives with `proveThreadCount`.
    const threads = proveThreadCount(navigator.hardwareConcurrency);
    const t = performance.now();
    await initThreadPool(threads);
    console.log(`${TAG} initThreadPool(${threads}) took ${(performance.now() - t).toFixed(0)}ms`);
  } else {
    console.warn(`${TAG} initThreadPool not exported — SDK build is single-threaded`);
  }
}

function ensureInit(): Promise<void> {
  if (!initPromise) initPromise = init();
  return initPromise;
}

// One-shot signal so the SW can tell whether the doc finished bringing up
// the rayon pool. The SW does ensureOffscreenDocument() then waits for
// `OFFSCREEN_READY`, so the first prove doesn't race against the cold start.
ensureInit()
  .then(() => {
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_READY' }).catch(() => {
      /* SW may not be listening yet — that's fine, it'll ping us */
    });
  })
  .catch(err => {
    console.error(`${TAG} init failed:`, err);
  });

// --- Reverse-IPC sign stub (issue #260, slice 5, design §2.4) ---------------
//
// The offscreen client is created with `keystore.sign = offscreenSignViaSW`, so
// when a write op's execute step needs a signature the SDK invokes THIS stub. It
// can't reach the SW's decrypted vault directly, so the sign REVERSES across the
// bus: post the raw `(pubkey, signingInputs)` bytes to the SW tagged for its
// reverse-IPC handler, await the raw signature bytes. Only bytes cross — no SDK
// handle is ever involved in signing.

// The op_id of the OFFSCREEN_CALL currently executing in this realm. Stashed by
// `handleCall` right before it invokes the DISPATCH fn (under the WASM mutex, so
// only one op runs at a time — no concurrent overwrite) so the sign stub can tag
// its request with the write op the signature belongs to (design §2.4, §2.5).
//
// Post-flip hazard 2 (issue #260 follow-up #2): now that the commit-wait dispatch
// YIELDS the WASM mutex during its inter-poll sleeps (follow-up #1), an interloper
// op runs during that sleep and overwrites/clears this global. The commit-wait
// never signs, so this is harmless for the wait itself, but the invariant "the sign
// stub reads THIS op's id" is restored as insurance (and to unblock a future
// in-doc prove-yield): each dispatch that yields captures `reassertCurrentOpId`
// LOCALLY (below) before its first yield and re-asserts after each one.
let currentOpId: string | null = null;
let currentDispatchContext: DispatchContext | null = null;

// Re-asserts `currentOpId` to the op that is currently executing. `handleCall` sets
// this to a fresh closure BOUND to the op's id (alongside `currentOpId`), and a
// dispatch that yields the WASM mutex captures it into a LOCAL variable before its
// first yield. Local capture is what makes it interloper-proof: an op that runs
// during the yield overwrites this module global with ITS own reassert, but the
// yielding op already holds a reference to its own, so calling that restores the
// correct id (issue #260 follow-up #2).
let reassertCurrentOpId: () => void = () => {};

function newSignId(): string {
  // The offscreen document is a window context, so `crypto.randomUUID` is always
  // present (unlike the SW's defensive `newOpId` fallback).
  return crypto.randomUUID();
}

/**
 * Per-client liveness for the sign stub (issue #775).
 *
 * `currentOpId` is a module global, so clearing it at eviction only covers the
 * window before a SUCCESSOR op sets its own — after that, an abandoned
 * dispatch's mid-execute sign would read the successor's id and look perfectly
 * well-formed. The corpse and the successor cannot be told apart by the id;
 * they CAN be told apart by the client, because recovery rebuilds it. So each
 * created client gets its own sign closure over its own liveness token, and
 * poisoning marks that token: the corpse's sign then fails on its own identity
 * no matter whose id is ambient.
 */
type SignLiveness = { poisoned: boolean };

/**
 * Liveness of the most recently CREATED client — the one to mark on poison.
 *
 * Deliberately not "the one in `clientPromise`": an endpoint change
 * clears that slot without touching this, so between a reload and the next
 * `getOrCreateClient()` this names a client no longer installed. That is still
 * the right target, because it is the client any in-flight dispatch is running
 * on, and a trap aborts the WASM module they all share.
 */
let currentSignLiveness: SignLiveness | null = null;

const makeOffscreenSignViaSW =
  (liveness: SignLiveness) =>
  async (publicKey: Uint8Array, signingInputs: Uint8Array): Promise<Uint8Array> => {
    if (liveness.poisoned) {
      // This client was displaced by lock recovery, so whoever is calling is an
      // abandoned dispatch (issue #775). Its signature would be attributed to
      // whichever op holds the lock NOW — pausing that op's write deadline and
      // letting this failure land in the successor's `locked` slot.
      throw new Error('offscreen sign: this client was poisoned by WASM lock recovery');
    }
    return offscreenSignViaSW(publicKey, signingInputs, liveness);
  };

async function offscreenSignViaSW(
  publicKey: Uint8Array,
  signingInputs: Uint8Array,
  liveness: SignLiveness
): Promise<Uint8Array> {
  const op_id = currentOpId;
  if (!op_id) {
    // A sign fired outside an OFFSCREEN_CALL — should be impossible (signing only
    // happens inside a dispatched write op). Fail loud rather than sign untagged.
    const err = new Error('offscreen sign: no ambient op_id (sign fired outside an OFFSCREEN_CALL)');
    markOffscreenSignFailure(err, 'no_ambient_op');
    throw err;
  }
  const signContext = currentDispatchContext?.op_id === op_id ? currentDispatchContext : null;
  const sign_id = newSignId();
  // A sign that never answers stalls the execute step with the WASM mutex held, and
  // is invisible from the SW side because the op's deadline is PAUSED for the whole
  // round-trip (design §2.5) — so it cannot even be distinguished from a slow prove.
  recordProveTiming(`sign requested op=${op_id} sign=${sign_id}`);
  const canUpdateSignContext = () =>
    signContext !== null &&
    !liveness.poisoned &&
    !signContext.settled &&
    !signContext.gateClosed &&
    currentDispatchContext === signContext;
  let resp: OffscreenSignResponse | undefined;
  try {
    resp = (await chrome.runtime.sendMessage({
      target: SW_TARGET,
      type: OFFSCREEN_SIGN_REQUEST,
      op_id,
      sign_id,
      publicKeyB64: bytesToB64(publicKey),
      signingInputsB64: bytesToB64(signingInputs)
    })) as OffscreenSignResponse | undefined;
  } catch (sendError) {
    if (canUpdateSignContext()) signContext!.lastSignFailure = 'no_response';
    markOffscreenSignFailure(sendError, 'no_response');
    throw sendError;
  }
  recordProveTiming(`sign answered op=${op_id} sign=${sign_id} ok=${resp?.ok === true}`);
  if (!resp || !resp.ok) {
    // Throw so the SDK's WebKeyStore captures it (offscreen `lastAuthError`) and
    // the execute fails; the SW-side handler already recorded the classified
    // reason authoritatively for the locked-defer path (design §2.6).
    const reason: OffscreenGuardianSignFailureReason = !resp
      ? 'no_response'
      : toOffscreenSignFailureReason(resp.reason);
    if (canUpdateSignContext()) signContext!.lastSignFailure = reason;
    const err = new Error(`offscreen sign failed: ${resp && !resp.ok ? resp.error : 'no response from SW'}`);
    markOffscreenSignFailure(err, reason);
    throw err;
  }
  if (canUpdateSignContext()) signContext!.lastSignFailure = undefined;
  return b64ToBytes(resp.signatureB64);
}

// --- Reverse per-step stage stamps (PR #524 across the #260 boundary) --------
//
// The staged send drives execute → prove → submit itself so the UI can time each
// step; those stamps live on the SW's transaction ROW, which this realm knows
// nothing about. So the stamp reverses across the bus tagged with an op_id, and
// the SW maps it back to the row via the stage callback it registered for that op.
//
// The op_id is PASSED IN, on the context `handleCall` threads into every
// dispatch — deliberately not read from the ambient `currentOpId` at post time, which the
// sign stub has to do because the SDK invokes it with no context of its own. A
// stamp is not attribution-neutral: `stageStampFor` turns a 'submitting' stamp
// into `markMayHaveSubmitted(txId)`, so an evicted dispatch that kept running
// and stamped under the ambient id would mark the SUCCESSOR's row as
// possibly-broadcast and make the wallet refuse to retry a send that never
// happened (issue #775).
//
// Three ways this deliberately differs from `offscreenSignViaSW`, all because a
// stamp is telemetry and a signature is the transaction:
//   1. FIRE-AND-FORGET. Nothing is awaited, so the prove path is never gated on
//      the SW answering (or existing).
//   2. NEVER THROWS. A `sendMessage` that rejects (no receiver) or throws
//      synchronously (a torn-down port) is swallowed — losing a stamp costs one
//      blank duration in the UI; throwing here would fail a funds-moving send.
//   3. A MISSING op_id is skipped, not fatal. Signing fails loud without one
//      because an untagged signature is a bug; an untagged stamp is simply
//      undeliverable, so there is nothing to do but drop it.
//
// A stamp from a dispatch that has already SETTLED is dropped too. Binding the
// id fixes attribution but not time: an evicted dispatch keeps running, and a
// stamp it fires afterwards is correctly addressed to a row the SW has already
// moved past — 'proving' arriving after the row completed would rewind the UI,
// and 'submitting' would set may-have-submitted on a row already adjudicated.
// An offscreen leaf's submit gate (#1644). Unlike a stage stamp it is AWAITED, and only an `ok` from the service
// worker lets the leaf submit: the worker records the crossing before it answers, so an attempt it never let through
// provably never called submit, and the candidate a kill left can be abandoned instead of held for the Guardian's grace.
// A missing op_id, a settled dispatch, a refusal or no answer at all all mean no submit, failed before it like any other
// pre-submit step.
async function sendSubmitGate(request: OffscreenSubmitGateRequest, refusalLabel: string): Promise<void> {
  let resp: OffscreenSubmitGateResponse | undefined;
  try {
    resp = (await chrome.runtime.sendMessage(request)) as OffscreenSubmitGateResponse | undefined;
  } catch (sendError) {
    markSubmitGateRefusal(sendError, 'no_response');
    throw sendError;
  }
  if (resp?.ok !== true) {
    const err = new Error(`${refusalLabel}: ${resp && !resp.ok ? resp.error : 'no response from SW'}`);
    markSubmitGateRefusal(
      err,
      !resp ? 'no_response' : toOffscreenSubmitGateFailureReason(safeOwnDiagnosticData(resp, 'reason'))
    );
    if (resp && !resp.ok && resp.errorBeforeSubmit) markErrorBeforeSubmit(err);
    throw err;
  }
}

async function passSubmitGate(context: DispatchContext, evidence?: SubmitEvidenceFields): Promise<void> {
  const { op_id } = context;
  if (!op_id || context.settled || context.gateClosed) {
    const err = new Error('offscreen submit gate: no live op to submit for');
    markSubmitGateRefusal(err, 'offscreen_inactive');
    throw err;
  }
  await sendSubmitGate(
    {
      target: SW_TARGET,
      type: OFFSCREEN_SUBMIT_GATE,
      op_id,
      ...(evidence === undefined ? {} : { evidence })
    },
    'offscreen submit gate refused'
  );
}

// The initial gate records the crossing. An inner client acquisition or final chain tip can still wait after it.
// Ask the same live SW operation to verify its review and unlocked session, then check local time and ownership.
async function recheckSepoliaSubmit(context: DispatchContext, expiresAt: number): Promise<void> {
  assertSepoliaDeadline(expiresAt);
  const { op_id } = context;
  if (!op_id || context.settled || context.gateClosed) throw new Error('No live withdrawal operation');
  await sendSubmitGate(
    { target: SW_TARGET, type: OFFSCREEN_SUBMIT_GATE, op_id, action: 'recheck' },
    'offscreen submit review refused'
  );
  if (context.settled || context.gateClosed) throw new Error('Withdrawal operation ended');
  assertWasmHoldCurrent(context.hold, 'after the withdrawal review');
}

async function retractSubmitGate(context: DispatchContext): Promise<void> {
  const { op_id } = context;
  if (!op_id || context.settled || context.gateClosed) {
    const err = new Error('offscreen submit gate retract: no live op to retract');
    markSubmitGateRefusal(err, 'offscreen_inactive');
    throw err;
  }
  await sendSubmitGate(
    {
      target: SW_TARGET,
      type: OFFSCREEN_SUBMIT_GATE,
      op_id,
      action: 'retract'
    },
    'offscreen submit gate retract refused'
  );
}

function postStageEvent(context: DispatchContext, stage: ITransactionStage, evidence?: SubmitEvidenceFields): void {
  const { op_id } = context;
  if (!op_id || context.settled) return;
  const event: OffscreenStageEvent = {
    target: SW_TARGET,
    type: OFFSCREEN_STAGE_EVENT,
    op_id,
    stage,
    ...(evidence === undefined ? {} : { evidence })
  };
  try {
    // `Promise.resolve(...)` tolerates a mock/polyfilled sendMessage that returns a
    // non-promise, exactly as the OFFSCREEN_OP_STARTED post does; the response (if
    // any) is intentionally ignored.
    void Promise.resolve(chrome.runtime.sendMessage(event)).catch(() => {});
  } catch {
    /* a synchronous sendMessage throw must not reach the write — see (2) above */
  }
}

// The SW checks the complete operation in its submit gate. The response and final tip read can still park.
function assertSepoliaDeadline(expiresAt: number | undefined): void {
  if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || Date.now() >= expiresAt))
    throw new Error('Circle withdrawal requires a new review');
}

// A single-key write's stage stamps. Where the service worker gates the op (`gated`: the call's `submitGated`, or the
// positional flag a gated newTransaction also carries), its 'submitting' stamp is that gate, awaited before the submit (#1081): posted
// fire-and-forget, a stamp whose one write failed left an attempt that crossed with no record of its notes. A refusal is
// no prover failure, so it leaves as an unrecorded crossing that nothing re-proves, tagged as before the submit. The
// await parks inside this op's hold, so the client asks ownership again before it submits.
function leafStageStamp(
  context: DispatchContext,
  gated = context.submitGated
): (stage: ITransactionStage, detail?: StageDetail) => Promise<void> | void {
  return (stage, detail) => {
    if (stage !== 'submitting' || !gated) return postStageEvent(context, stage, detail?.evidence);
    return passSubmitGate(context, detail?.evidence)
      .catch(error => {
        throw new SubmitCrossingUnrecordedError(context.op_id, error);
      })
      .then(() => {
        if (context.settled) throw new Error('offscreen submit gate: no live op to submit for');
        assertWasmHoldCurrent(context.hold, 'after the submit gate');
      });
  };
}

// --- Generalized OFFSCREEN_CALL surface (issue #260, slice 1) ---------------
//
// The offscreen doc owns the FULL MidenClientInterface singleton (design §3.4), the
// same client the SW used to run inline. `OFFSCREEN_CALL` messages dispatch a method against it
// and stream the (serialized) result back. Slice 1 wired `getAccount`; slice 3
// extends the DISPATCH table with the remaining serialization-clean reads
// (`syncState`, `exportNote`, `getInputNoteDetails`); slice 4 added
// `getConsumableNotes`; slice 5 adds the first WRITE, `consumeNoteId`.
//
// State-across-reopen correctness rests on IndexedDB: `closeDocument()` discards
// the WASM heap by design, and a reopened client re-attaches to the same store.

/** method -> (context, client, ...decodedArgs) -> serialized result bytes (or
 * null). Each entry serializes its own result so the transport only base64-encodes
 * bytes (design §1.4 rule 1: pass `serialize()` bytes where the SDK exposes them).
 * The context is a REQUIRED first parameter, threaded by `handleCall` (#788
 * F-234): every dispatch holds its own identity without opting in, so the
 * post-await hold re-checks can never be lost to a forgotten opt-in — the
 * publish/consume dance this replaces reached only the three dispatches that
 * remembered to take it. An entry with no post-await WASM touch names the
 * parameter `_context`. */
type DispatchFn = (
  context: DispatchContext,
  client: MidenClientInterface,
  ...args: any[]
) => Promise<Uint8Array | null>;

/**
 * One dispatch's own identity: the op it serves and the WASM lock hold it runs
 * under, plus whether it has settled.
 *
 * It exists because none of the three can be read safely later. `currentOpId` is
 * overwritten by the next op, and `getCurrentWasmLockHold()` returns whoever
 * holds the mutex NOW — which for an evicted dispatch that kept running is the
 * successor. Anything read at that point silently belongs to somebody else: a
 * stage stamp lands on the successor's row, and a watchdog pause silences the
 * successor's backstop (issue #775).
 */
type DispatchContext = {
  readonly op_id: string;
  /**
   * Non-nullable on purpose. `handleCall` is the only producer and builds it
   * from the hold `withWasmClientLock` handed that callback, so there is no
   * legitimate null — and `assertWasmHoldCurrent` FAILS CLOSED on one, unlike
   * the permissive `holdIsCurrent`. A nullable field would turn a future
   * producer's omission into every guarded dispatch abandoning itself at
   * runtime; this makes it a compile error instead.
   */
  readonly hold: WasmLockHold;
  /** Whether the service worker registered a submit gate for the op; see `leafStageStamp`. */
  readonly submitGated: boolean;
  /** Optional fee-config snapshot sent by the SW for vault-shortfall classification in this storage-less realm. */
  readonly feeConfig?: OffscreenFeeConfig;
  /** Endpoint scope and fee-faucet override captured alongside the client inside the lock. */
  readonly feeScope?: string;
  readonly feeFaucetId?: string | null;
  /** Set by `handleCall` when the dispatch settles; see `postStageEvent`. */
  settled: boolean;
  /** Set by `handleCall` catch before `sendResponse` so abandoned dispatches cannot open or retract gates after reply. */
  gateClosed?: boolean;
  /** Best-effort pre-submit gate retraction while `guardianPipeline` waits between gate entry and `attempt.submit()`. */
  retractPreSubmitGate?: () => Promise<void>;
  /** Shared raw `retractSubmitGate` promise so `handleCall` eviction cleanup awaits an in-flight retract without duplicating IPC. */
  activeRetract?: Promise<void>;
  /** Last reverse-IPC sign rejection reason captured during this dispatch's active `executeRequest`. */
  lastSignFailure?: OffscreenGuardianSignFailureReason;
};

/** One execute and prove of a guardian leaf, ready for its submit. */
type GuardianLeafAttempt = {
  txResult: sdk.TransactionResult;
  // The delegated branch submits its own proof; a worker proof goes back through `submitProven` with the result it was
  // made from.
  submit: () => Promise<sdk.TransactionSubmission>;
  evidence: SubmitEvidenceFields;
  canarySubmitDeadline?: number;
};

const wrappedPreSubmitPrimitives = new WeakMap<object, unknown>();

function tagBeforeSubmit(error: unknown): unknown {
  const tagged = markErrorBeforeSubmit(error);
  if (
    (typeof error !== 'object' || error === null) &&
    tagged !== error &&
    typeof tagged === 'object' &&
    tagged !== null
  ) {
    wrappedPreSubmitPrimitives.set(tagged, error);
  }
  return tagged;
}

function unwrapBeforeSubmitPrimitive(error: unknown): unknown {
  if (typeof error === 'object' && error !== null && wrappedPreSubmitPrimitives.has(error)) {
    return wrappedPreSubmitPrimitives.get(error);
  }
  return error;
}

// A write's arguments decoded before its leaf runs: a failure here is before the submit by construction (#1081).
function decodeBeforeSubmit<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    throw tagBeforeSubmit(error);
  }
}

// The realm's own steps before any leaf runs, its init and the client build, fail before the submit too (#1081).
async function stepBeforeSubmit<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    throw tagBeforeSubmit(error);
  }
}

/**
 * The bytes of a result its leaf already submitted and applied. A trap here is the client failing past the submit, so
 * it is retired through the dispatch's own hold and crosses as `ApplyAfterSubmitError` that says only `applied`: the
 * result's handles borrow the trapped client and are not read again, and the service worker settles the row through
 * its landed arm instead of failing a write the node holds. The store holds the transaction's notes, so a landed
 * private send owes the ones its submit stamp recorded. Any other failure keeps its own shape.
 */
function serializeLandedResult(context: DispatchContext, result: { serialize(): Uint8Array }): Uint8Array {
  try {
    return result.serialize();
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error;
    try {
      retireWasmClientForCaughtTrap(context.hold, error);
    } catch (retireError) {
      // The retire costs only itself: replacing the landed verdict would offer a Retry that submits the write again.
      console.error(`${TAG} retiring a trap past the submit failed; the landed verdict stands`, { error, retireError });
    }
    throw new ApplyAfterSubmitError(error, { applied: true });
  }
}

const MAX_PLAUSIBLE_BASE_FEE = 1e7;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string');
}

function validateOffscreenFeeConfig(value: unknown): OffscreenFeeConfig | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const scope = safeOwnDiagnosticData(value, 'scope');
  const feeFaucetId = safeOwnDiagnosticData(value, 'feeFaucetId');
  const nativeAssetId = safeOwnDiagnosticData(value, 'nativeAssetId');
  const verificationBaseFee = safeOwnDiagnosticData(value, 'verificationBaseFee');
  const validScope = typeof scope === 'string' && scope.length > 0;
  const validFeeFaucet = feeFaucetId === null || (typeof feeFaucetId === 'string' && feeFaucetId.length > 0);
  const validNative = nativeAssetId === null || (typeof nativeAssetId === 'string' && nativeAssetId.length > 0);
  const validBaseFee =
    verificationBaseFee === null ||
    (typeof verificationBaseFee === 'number' &&
      Number.isFinite(verificationBaseFee) &&
      verificationBaseFee >= 0 &&
      verificationBaseFee <= MAX_PLAUSIBLE_BASE_FEE);
  if (!validScope || !validFeeFaucet || !validNative || !validBaseFee) return undefined;
  return { scope, feeFaucetId, nativeAssetId, verificationBaseFee };
}

async function observeOffscreenVaultShortfall(
  error: unknown,
  context: DispatchContext,
  client: MidenClientInterface,
  accountId: string,
  options?: {
    outgoing?: { faucetId: string; amount: bigint };
    nativeAssetId?: string | null;
    verificationBaseFee?: number | null;
    consumeNoteCount?: VaultShortfallNoteCount;
  }
): Promise<void> {
  const hasExplicitPair = options?.nativeAssetId !== undefined || options?.verificationBaseFee !== undefined;
  const feeConfig = context.feeConfig;
  const matchesClient =
    feeConfig !== undefined &&
    feeConfig.scope === context.feeScope &&
    feeConfig.feeFaucetId === (context.feeFaucetId ?? null);
  await observeVaultShortfallInHold({
    error,
    hold: context.hold,
    readAccount: () => client.client.accounts.get(accountId),
    ...options,
    nativeAssetId: hasExplicitPair
      ? (options?.nativeAssetId ?? null)
      : matchesClient
        ? feeConfig.nativeAssetId
        : undefined,
    verificationBaseFee: hasExplicitPair
      ? (options?.verificationBaseFee ?? null)
      : matchesClient
        ? feeConfig.verificationBaseFee
        : undefined
  });
}

const DISPATCH: Record<string, DispatchFn> = {
  tryGetAccount: async (context, client, accountId: string) => {
    const account = await client.getAccount(accountId);
    assertWasmHoldCurrent(context.hold, 'in offscreen tryGetAccount before serializing the account');
    return new TextEncoder().encode(
      JSON.stringify({ ran: true, accountB64: account ? bytesToB64(account.serialize()) : null })
    );
  },

  getAccount: async (context, client, accountId: string) => {
    const account = await client.getAccount(accountId);
    // The Account is a borrow of the shared client's RefCell, not a snapshot — if
    // the read parked long enough for the watchdog to hand the mutex on, the
    // serialize below would be a second borrow alongside the successor (#788).
    assertWasmHoldCurrent(context.hold, 'in offscreen getAccount before serializing the account');
    // `Account` exposes serialize()/deserialize() (verified in the SDK types),
    // so we ship the full object as bytes and the SW re-hydrates it.
    return account ? (account.serialize() as Uint8Array) : null;
  },

  // Read-method surface (issue #260, slices 3+). Each stays serialization-clean:
  // its result crosses the message boundary either as SDK-serialized bytes, a
  // plain-JSON DTO, or nothing at all. The raw `InputNoteRecord` / consumable-note
  // records still have no serialize() and can't themselves cross — but the reads
  // that reach through them (`getConsumableNotes`, slice 4; `getInputNoteSummary`
  // and `getSerializedInputNoteDetails`, slice 7-reads) now run their reduction
  // HERE, in-realm, so only the reduced plain DTO crosses. That in-realm reduction
  // is the whole point once the flag is on: the offscreen client owns the canonical
  // synced state, so these reads no longer go stale against the dormant SW client.

  syncState: async (context, client) => {
    // Run the sync; every SW-side caller discards the returned `SyncSummary`,
    // so return null. Nothing to serialize here means nothing to re-hydrate on
    // the SW — serializing a result no one reads would be pure waste.
    await client.syncState(() => assertWasmHoldCurrent(context.hold, 'after offscreen sync'));
    return null;
  },

  exportNote: async (context, client, noteId: string, exportType) => {
    // `exportNote` already returns serialized note bytes — ship them verbatim;
    // the SW hands them straight to the intercom without re-hydrating.
    // The serialize happens INSIDE the interface method, on a live borrow of the
    // shared client, so the re-check has to go in with it — same shape as
    // `getAccount` above, just one call frame deeper (#788).
    return await client.exportNote(noteId, exportType, () =>
      assertWasmHoldCurrent(context.hold, 'in offscreen exportNote before serializing the export')
    );
  },

  getInputNoteDetails: async (context, client, query) => {
    // Plain-DTO result (§1.4 rule "a"): the interface method already reduces
    // each `InputNoteRecord` to a JSON-safe DTO, so JSON-encode it to bytes.
    // `?? undefined` maps a JSON-`null` arg (an `undefined` query round-tripped
    // through encodeArg) back to the SDK's optional-query shape.
    // That reduction reaches through every listed record — each a borrow of the
    // shared client — so it is refused once the hold is stale, the same as the
    // reductions this table does inline (#788).
    const details = await client.getInputNoteDetails(query ?? undefined, () =>
      assertWasmHoldCurrent(context.hold, 'in offscreen getInputNoteDetails before reducing the records')
    );
    return new TextEncoder().encode(JSON.stringify(details));
  },

  // Only the candidate records for each details commitment (#1389) are hashed and reduced here.
  getDetailsCommitmentMatches: async (context, client, commitments: string[], candidateIds: string[]) => {
    const matches = await client.getDetailsCommitmentMatches(commitments, candidateIds, () =>
      assertWasmHoldCurrent(context.hold, 'in offscreen getDetailsCommitmentMatches before reducing the records')
    );
    return new TextEncoder().encode(JSON.stringify(matches));
  },

  // Node-authoritative commit state of one tx id, backing the send/swap
  // idempotent-retry guard. A plain string union, so JSON like the DTO reads
  // above. Its absence here was not neutral: the SW-side stub returned
  // 'not-found', which `verifySendLanded` maps to 'unknown' — "cannot prove it
  // landed" — and the retry proceeds on that. So on the flag-on path, which is
  // the default in the service worker, the guard could never fire and a Failed
  // row whose submit had actually landed was resubmitted.
  getTransactionCommitState: async (_context, client, txId: string) => {
    const state = await client.getTransactionCommitState(txId);
    return new TextEncoder().encode(JSON.stringify(state));
  },

  // Consumable notes (issue #260, slice 4). The RECLAIM GATE
  // (`consumableAfterBlock() <= getSyncHeight()`) lives inside
  // `getConsumableNoteDtos` → so running it HERE, in the offscreen realm that
  // also ran `syncState`, is the whole point: the gate uses this realm's sync
  // height, not the stale SW-inline one. Result is a plain JSON-safe DTO array
  // carrying every field each caller reads (the live `InputNoteRecord` — with no
  // serializer and callers reaching through to `.id()/.metadata()/…` — cannot
  // itself cross the boundary; the reduced DTO can).
  getConsumableNotes: async (context, client, accountId: string) => {
    // The listing runs on the realm's separate reader client, but the reads around
    // it are calls on this shared client (and the reader lookup itself must not be
    // reached by a dead flow), so each needs the hold to still be ours (#788).
    const dtos = await client.getConsumableNoteDtos(accountId, step =>
      assertWasmHoldCurrent(context.hold, 'in offscreen getConsumableNotes', step)
    );
    return new TextEncoder().encode(JSON.stringify(dtos));
  },

  getGuardianDriftCommitment: async (context, client, accountId: string) => {
    const commitment = await client.getGuardianDriftCommitment(accountId, step =>
      assertWasmHoldCurrent(context.hold, 'in offscreen getGuardianDriftCommitment', step)
    );
    return new TextEncoder().encode(JSON.stringify(commitment));
  },

  getBalanceVaultSnapshot: async (context, client, accountId: string) => {
    const snapshot = await client.getBalanceVaultSnapshot(accountId, step =>
      assertWasmHoldCurrent(context.hold, 'in offscreen getBalanceVaultSnapshot', step)
    );
    return new TextEncoder().encode(JSON.stringify(snapshot));
  },

  // Fee-aware depth-0 PSWAP reclaim request. The full output-note record exists
  // only in the creator's canonical realm; return the serialized request, never
  // a live note or request object. The third argument lets the build read the
  // note on the node when no record exists, as for a recovered order (#1487). The fourth argument is the row's own
  // copy of the order note in base64 (a private order has no body on the node), or null.
  buildPswapCancelRequest: async (
    context,
    client,
    accountId: string,
    noteId: string,
    allowNodeNote?: boolean,
    orderNoteB64?: string | null
  ) =>
    client.buildPswapCancelRequest(
      accountId,
      noteId,
      step => assertWasmHoldCurrent(context.hold, 'in offscreen buildPswapCancelRequest', step),
      {
        allowNodeNote: allowNodeNote === true,
        ...(typeof orderNoteB64 === 'string' ? { orderNoteBytes: b64ToBytes(orderNoteB64) } : {})
      }
    ),

  // Fee-aware fill of a public PSWAP sale note (an Arcade GC purchase). The note is read on the
  // node inside the build; the fill crosses as a decimal string, since a bigint cannot.
  buildPswapConsumeRequest: async (
    context,
    client,
    accountId: string,
    noteId: string,
    fillAmount: string,
    creatorAccountId: string
  ) =>
    client.buildPswapConsumeRequest(accountId, { noteId, fillAmount: BigInt(fillAmount), creatorAccountId }, step =>
      assertWasmHoldCurrent(context.hold, 'in offscreen buildPswapConsumeRequest', step)
    ),

  buildClaimPacketConsumeRequest: async (context, client, accountId: string, slotsJson: string, secretB64: string) => {
    const slots = JSON.parse(slotsJson);
    let secretBytes: Uint8Array | undefined;
    if (secretB64) {
      secretBytes = b64ToBytes(secretB64);
    }
    try {
      return await client.buildClaimPacketConsumeRequest(
        accountId,
        slots,
        secretBytes,
        step => assertWasmHoldCurrent(context.hold, 'in offscreen buildClaimPacketConsumeRequest', step),
        context.op_id
      );
    } finally {
      secretBytes?.fill(0);
    }
  },

  buildClaimPacketCreateRequest: async (context, client, inputJson: string) => {
    const input = JSON.parse(inputJson);
    const { requestBytes, ...rest } = await client.buildClaimPacketCreateRequest(input, step =>
      assertWasmHoldCurrent(context.hold, 'in offscreen buildClaimPacketCreateRequest', step)
    );
    return new TextEncoder().encode(
      JSON.stringify({
        ...rest,
        requestBytesB64: bytesToB64(requestBytes)
      })
    );
  },

  // Deferred reach-through READS moved offscreen (issue #260, slice 7a). Each reads
  // the OFFSCREEN client's canonical synced state — the whole point, since flag-on
  // the SW client is dormant and these formerly read stale data off it. The results
  // are all trivially / cleanly serializable (a number, a plain-JSON DTO, a plain
  // DTO, a string), so nothing reaches through a live wasm-bindgen object across the
  // boundary; the reduction (for the two live-record reads) runs HERE, in-realm.

  // The reclaim-baseline sync height (guardian recallable-send). `fresh` forces a
  // network sync first and returns the just-synced block; otherwise the last-synced
  // height. The number crosses as JSON.
  getSyncHeight: async (context, client, fresh: boolean) => {
    let height: number;
    if (fresh) {
      const summary = await client.syncState(() => assertWasmHoldCurrent(context.hold, 'after offscreen fresh sync'));
      // The summary is a live borrow of the client the sync ran on — reading its
      // block number after an eviction would double-borrow alongside the
      // successor, so re-check before touching it (#788). The non-fresh branch
      // needs no guard: its await already yields the plain number.
      assertWasmHoldCurrent(context.hold, 'in offscreen getSyncHeight before reading the synced block number');
      height = summary.blockNum();
    } else {
      height = await client.client.getSyncHeight();
    }
    return new TextEncoder().encode(JSON.stringify(height));
  },

  // A PSWAP order's lineage, reduced in-realm to a plain JSON DTO (the live
  // `PswapLineageRecord` has no serializer and callers reach through its methods).
  // Returns null (→ resultB64 null) when the client isn't tracking the order.
  getPswapLineage: async (context, client, orderId: string) => {
    const record = await client.client.pswap.lineage(orderId);
    // The record is live — the reduction reaches through its WASM methods, each a
    // borrow of the shared client — so an eviction during the lineage read must
    // stop the dispatch before the first touch (#788).
    assertWasmHoldCurrent(context.hold, 'in offscreen getPswapLineage before reducing the record');
    const dto = reducePswapLineage(record);
    return dto ? new TextEncoder().encode(JSON.stringify(dto)) : null;
  },

  getPswapLineages: async (context, client) => {
    const records = await client.client.pswap.lineages();
    assertWasmHoldCurrent(context.hold, 'in offscreen getPswapLineages before reducing the records');
    return new TextEncoder().encode(JSON.stringify(records.map(reducePswapLineage)));
  },

  // Note type and fee assets cross as JSON; null means not found, while a found
  // note whose assets cannot be read carries assets:null so the fee gate admits it.
  getInputNoteSummary: async (context, client, noteId: string) => {
    const record = await client.getInputNote(noteId);
    // A displaced hold cannot authorize metadata or asset reads on this record (#788).
    assertWasmHoldCurrent(context.hold, 'in offscreen getInputNoteSummary before reducing the record');
    const dto = reduceInputNoteSummary(record);
    return dto ? new TextEncoder().encode(JSON.stringify(dto)) : null;
  },

  // Invalid-note detail for a batch of claimable notes (popup invalid-note detection).
  // Each live `InputNoteRecord` is reduced in-realm to the wire-shaped
  // `SerializedInputNoteDetail` (assets / processing-state string / nullifier string)
  // via the SAME shared loop the SW-inline (flag-off) path runs, so only the plain JSON
  // DTO array crosses. A not-found / un-reducible note is skipped inside the loop.
  getSerializedInputNoteDetails: async (context, client, noteIds: string[]) => {
    // The liveness question here is PER-ITERATION (the loop rule): each lap makes
    // two WASM borrows — the fetch, and the reduction of the record it returned —
    // and an eviction can land inside any lap's await. The shared loop swallows
    // per-note throws (a not-found note is a skip), so a thrown re-check cannot
    // stop the loop itself — but thrown from INSIDE the fetch callback it keeps
    // the loop off WASM entirely: the pre-fetch check refuses the next
    // iteration's fetch once the hold is stale, and the post-await check refuses
    // the just-fetched record's reduction. A corpse thus degrades to skipping
    // every remaining note — a partial result its already-rejected caller never
    // sees — instead of double-borrowing alongside the successor (#788).
    const details = await collectInputNoteDetails(async noteId => {
      assertWasmHoldCurrent(context.hold, 'in offscreen getSerializedInputNoteDetails before a note read');
      const record = await client.getInputNote(noteId);
      assertWasmHoldCurrent(context.hold, 'in offscreen getSerializedInputNoteDetails before a note reduction');
      return record;
    }, noteIds);
    return new TextEncoder().encode(JSON.stringify(details));
  },

  // The USDCx burn fee probe: execute one request for its effects, with no sync and no note import, on the client
  // that owns the synced state. `dryRunRequest` re-checks this dispatch's hold after every await; the summary or the
  // executed result crosses back as plain base64 strings in JSON.
  dryRunTransaction: async (context, client, accountIdHex: string, requestBytes: Uint8Array) => {
    const result = await dryRunRequest(client, accountIdHex, requestBytes, context.hold);
    return new TextEncoder().encode(JSON.stringify(result));
  },

  // Import serialized note bytes into THIS (offscreen) client's store — a store
  // WRITE so the offscreen realm (which syncs + consumes) can see the note. Ships the
  // imported note id / details-commitment string back as UTF-8 bytes.
  importNoteBytes: async (context, client, noteBytes: Uint8Array) => {
    const id = await client.importNoteBytes(noteBytes, context.hold, { opId: context.op_id });
    return new TextEncoder().encode(id);
  },

  listRecoveryNoteFilesPage: async (
    context,
    client,
    after: string | null,
    retainedIdentities: unknown,
    quarantinedIds: unknown,
    quarantinedCommitments: unknown
  ) => {
    if (
      (after !== null && after !== undefined && typeof after !== 'string') ||
      !isStringArray(retainedIdentities) ||
      !isStringArray(quarantinedIds) ||
      !isStringArray(quarantinedCommitments)
    ) {
      throw new Error('listRecoveryNoteFilesPage: malformed arguments');
    }
    const page = await readRecoveryNoteFilesPage(
      client.client,
      { after: after ?? null, retainedIdentities, quarantinedIds, quarantinedCommitments },
      () => assertWasmHoldCurrent(context.hold, 'in offscreen listRecoveryNoteFilesPage')
    );
    return new TextEncoder().encode(JSON.stringify(page));
  },

  restoreVerifiedRecoveryStore: async (
    context,
    client,
    accountStatesB64: unknown,
    noteFilesB64: unknown,
    expectedRpcUrl: unknown
  ) => {
    if (
      !isStringArray(accountStatesB64) ||
      !isStringArray(noteFilesB64) ||
      typeof expectedRpcUrl !== 'string' ||
      expectedRpcUrl.length === 0
    ) {
      throw new Error('restoreVerifiedRecoveryStore: malformed payload');
    }
    if (getEffectiveRpcUrl() !== expectedRpcUrl) throw new WalletStorageUnavailableError();
    const result = await restoreVerifiedRecoveryStoreInClient(client.client, { accountStatesB64, noteFilesB64 }, () =>
      assertWasmHoldCurrent(context.hold, 'in offscreen restoreVerifiedRecoveryStore')
    );
    return new TextEncoder().encode(JSON.stringify(result));
  },

  // Import the Unverified swap payback notes of the given orders again with their inclusion proofs (a store WRITE, in
  // the realm that syncs and consumes). At most one note is imported per call; the step crosses as JSON.
  verifyUnverifiedSwapNotes: async (
    context,
    client,
    orderIds: unknown,
    skipNoteIds: unknown = [],
    orderRequestedFaucets: unknown = null,
    priorityOrderIds: unknown = null
  ) => {
    if (
      !isStringArray(orderIds) ||
      !isStringArray(skipNoteIds) ||
      (priorityOrderIds !== null && priorityOrderIds !== undefined && !isStringArray(priorityOrderIds))
    ) {
      throw new Error('verifyUnverifiedSwapNotes: malformed payload');
    }
    let faucets: Record<string, string[]> | undefined;
    if (orderRequestedFaucets !== null && orderRequestedFaucets !== undefined) {
      if (typeof orderRequestedFaucets !== 'object' || Array.isArray(orderRequestedFaucets)) {
        throw new Error('verifyUnverifiedSwapNotes: malformed payload');
      }
      faucets = {};
      for (const [key, value] of Object.entries(orderRequestedFaucets)) {
        if (!isStringArray(value)) throw new Error('verifyUnverifiedSwapNotes: malformed payload');
        faucets[key] = value;
      }
    }
    const step = await client.verifyUnverifiedSwapNotes(
      orderIds,
      context.hold,
      skipNoteIds,
      faucets,
      priorityOrderIds ?? undefined
    );
    return new TextEncoder().encode(JSON.stringify(step));
  },

  // Pending-note recovery chunks (guardian seed recovery). Each is a short op
  // so the SW can interleave syncs/reads between chunks and report progress.
  drainPrivateNoteTransport: async (_context, client) => {
    await client.drainPrivateNoteTransport();
    return null;
  },

  decodeGuardianHistory: async (context, client, encoded: string) => {
    return new TextEncoder().encode(JSON.stringify(await client.decodeGuardianHistory(encoded, context.hold)));
  },
  importGuardianHistoryP2ideNotes: async (context, client, encoded: string, accountId: string, noteId: string) => {
    await client.importGuardianHistoryP2ideNotes(encoded, accountId, noteId, context.hold, context.op_id);
    return null;
  },
  getGuardianResultCommitment: async (context, client, encoded: string) => {
    return new TextEncoder().encode(await client.getGuardianResultCommitment(b64ToBytes(encoded), context.hold));
  },
  importRecoveryNoteBytes: async (context, client, encodedProposalNotes: string[]) => {
    const result = await client.importRecoveryNoteBytes(
      encodedProposalNotes.map(b64ToBytes),
      context.hold,
      context.op_id
    );
    return new TextEncoder().encode(JSON.stringify(result));
  },

  // The public backfill's reads run in the service worker without this mutex (#2266); only the
  // import of the notes they keep comes here.
  importRecoveryNoteFiles: async (context, client, encodedNoteFiles: string[]) => {
    const result = await client.importRecoveryNoteFiles(encodedNoteFiles.map(b64ToBytes), context.hold, context.op_id);
    return new TextEncoder().encode(JSON.stringify(result));
  },

  // Delivery receipt read for the sweep, routed here as reads are under the flag. The
  // relays themselves run on the SW client (`midenClientProxy.sendPrivateNote`), whose
  // store holds the output notes this client applied. Returns the boolean as UTF-8
  // bytes because the op channel carries bytes, not values.
  isOutputNoteConsumed: async (_context, client, noteId: string) => {
    const consumed = await client.isOutputNoteConsumed(noteId);
    return new TextEncoder().encode(consumed ? 'true' : 'false');
  },

  // The first WRITE moved offscreen (issue #260, slice 5a). The WHOLE
  // execute→prove→submit→apply chain runs here as one op, so a wedge anywhere in
  // it is killable via `closeDocument()`. Inside this doc `isOffscreenAvailable()`
  // is false (the `isInOffscreenDocument()` recursion guard, keyed off the
  // `__MIDEN_IN_OFFSCREEN_DOC__` marker set at this module's top), so
  // `client.consumeNoteId` never re-dispatches OFFSCREEN_PROVE. A delegated
  // attempt proves remotely; a local one is staged and proves in the prove worker
  // installed above (#945). The mid-execute signature is fetched from the SW via
  // the reverse-IPC stub. Only the final serialized `TransactionResult` crosses
  // back; the intermediate handles stay opaque in-realm (design §6.2).
  consumeNoteId: async (
    context,
    client,
    dto: {
      accountId: string;
      noteId: string;
      noteIds: string[];
      delegateTransaction?: boolean;
    }
  ) => {
    let result;
    try {
      result = await client.consumeNoteId(dto as unknown as ConsumeTransaction, leafStageStamp(context));
    } catch (error) {
      const count = dto.noteIds?.length > 0 ? dto.noteIds.length : dto.noteId ? 1 : 0;
      await observeOffscreenVaultShortfall(error, context, client, dto.accountId, {
        consumeNoteCount: count === 1 ? 'one' : count > 1 ? 'multiple' : 'unavailable'
      });
      throw error;
    }
    // Deliberately NO hold re-check before the serialize (#788): `consumeNoteId`
    // has submitted (and applied) by the time it returns, on either leg, so the
    // consume may already be broadcast. Completing beats aborting past
    // a possible submit — refusing to serialize would abandon the applied result
    // of a write the network may have accepted.
    return serializeLandedResult(context, result);
  },

  // The remaining non-guardian WRITES moved offscreen (issue #260, slice 5b),
  // each mirroring `consumeNoteId`: the whole execute→prove→submit→apply chain
  // runs here as one killable op (never OFFSCREEN_PROVE, for the same recursion
  // guard), a local prove runs in the prove worker (#945), and
  // the mid-execute signature is fetched from the SW via the reverse-IPC stub. Only
  // the final serialized `TransactionResult` crosses back. The BigInt amounts that
  // crossed as decimal strings are re-widened to BigInt so the reconstructed row
  // matches exactly what `MidenClientInterface` reads on the SW-inline (flag-off)
  // path.
  sendTransaction: async (context, client, dto: OffscreenSendDto) => {
    // `context` arrived bound to THIS op (threaded by `handleCall` before any
    // await), so a stamp fired late (an evicted dispatch still running) carries
    // its own op_id rather than the successor's — see `postStageEvent` (#775).
    const tx = decodeBeforeSubmit(() => ({ ...dto, amount: BigInt(dto.amount) }) as unknown as SendTransaction);
    // The per-step stage stamps (PR #524) are the ONE piece of this write the
    // caller still needs mid-flight, so they reverse to the SW as they happen
    // rather than riding the final result. `MidenClientInterface.sendTransaction`
    // drives execute → prove → submit as distinct stages and invokes `onStage` on
    // every prover branch - delegated, the prove worker (#945), and the SW's
    // offscreen-prover one - so the stamps do not depend on which branch runs here.
    let result;
    try {
      result = await client.sendTransaction(tx, leafStageStamp(context));
    } catch (error) {
      await observeOffscreenVaultShortfall(error, context, client, tx.accountId, {
        outgoing: { faucetId: tx.faucetId, amount: tx.amount },
        consumeNoteCount: 'not_applicable'
      });
      throw error;
    }
    // Deliberately NO hold re-check before the serialize (#788): the staged
    // pipeline inside `sendTransaction` has submitted (and applied) by the time
    // it returns, so the send may be broadcast — completing beats aborting.
    return serializeLandedResult(context, result);
  },

  swapTransaction: async (
    context,
    client,
    dto: {
      accountId: string;
      faucetId: string;
      amount: string;
      delegateTransaction?: boolean;
      noteType?: string;
      extraInputs: { requestedFaucetId: string; requestedAmount: string; balanceScope?: string };
      swapFeeContext: { scope: string; nativeAssetId: string; feeFaucetId: string | null; baseFee: string };
    },
    feeContext: SwapFeeContext
  ) => {
    const tx = decodeBeforeSubmit(
      () =>
        ({
          accountId: dto.accountId,
          faucetId: dto.faucetId,
          amount: BigInt(dto.amount),
          delegateTransaction: dto.delegateTransaction,
          // The leaf reads it with `isPrivateNoteType` and refuses a value that is not a note type before the build.
          noteType: dto.noteType,
          extraInputs: {
            requestedFaucetId: dto.extraInputs.requestedFaucetId,
            requestedAmount: BigInt(dto.extraInputs.requestedAmount),
            balanceScope: dto.extraInputs.balanceScope
          }
        }) as unknown as SwapTransaction
    );
    let result;
    try {
      result = await client.swapTransaction(tx, leafStageStamp(context), feeContext);
    } catch (error) {
      const baseFee = Number(feeContext.baseFee);
      await observeOffscreenVaultShortfall(error, context, client, tx.accountId, {
        outgoing: { faucetId: tx.faucetId, amount: tx.amount },
        nativeAssetId: feeContext.nativeAssetId,
        verificationBaseFee: Number.isSafeInteger(baseFee) ? baseFee : null,
        consumeNoteCount: 'not_applicable'
      });
      throw error;
    }
    // Deliberately NO hold re-check (#788): `swapTransaction` has submitted (and
    // applied) by the time it returns, through its staged submit (in this realm, or
    // `submitProven` for a worker proof), so the PSWAP note may already be on the
    // network. Post-submit, completing beats aborting.
    return serializeLandedResult(context, result);
  },

  // Positional args (accountId, requestBytes, delegateTransaction) mirroring the SDK signature, then the submit-gate
  // flag the proxy sends with every gated call, beside the envelope's `submitGated`. `requestBytes` crossed as raw
  // bytes, not JSON. `?? undefined` maps a JSON-`null` delegate arg (an `undefined` round-tripped through encodeArg)
  // back to the SDK's optional-boolean shape.
  newTransaction: async (
    context,
    client,
    accountId: string,
    requestBytes: Uint8Array,
    delegateTransaction?: boolean,
    submitGateRequired = false,
    sepoliaExpiresAt?: number
  ) => {
    let result;
    try {
      result = await client.newTransaction(
        accountId,
        requestBytes,
        delegateTransaction ?? undefined,
        leafStageStamp(context, submitGateRequired || context.submitGated),
        ...(sepoliaExpiresAt === undefined
          ? []
          : [
              Object.assign(() => assertSepoliaDeadline(sepoliaExpiresAt), {
                recheck: () => recheckSepoliaSubmit(context, sepoliaExpiresAt)
              })
            ])
      );
    } catch (error) {
      await observeOffscreenVaultShortfall(error, context, client, accountId, {
        consumeNoteCount: 'unavailable'
      });
      throw error;
    }
    // Deliberately NO hold re-check (#788): `newTransaction` stages
    // execute → prove → submit internally, but by the time it RETURNS it has
    // submitted and applied — its pre-submit seams live inside
    // `MidenClientInterface`, not here. The request may be broadcast, so the
    // serialize completes rather than aborts.
    return serializeLandedResult(context, result);
  },

  // The GUARDIAN write LEAF PIPELINE moved offscreen (issue #260, slice 6a). A
  // guardian tx's co-signature is contributed BEFORE execute, so `trBytes` is the
  // serialized, fully-signed, guardian-co-signed `TransactionRequest` (its
  // extended advice map — carrying the co-signatures — survives
  // `TransactionRequest.serialize()`; §4.0). We deserialize it and run the SAME
  // leaf as the SW-inline path — execute→prove→submit→apply — driving the RAW
  // client transactions API directly (`client.client.transactions.executeRequest`),
  // not a bundled `MidenClientInterface` write method, because the request is
  // pre-built. The mid-execute keystore signature is fetched from the SW via the
  // reverse-IPC stub. Only the final serialized `TransactionResult` crosses back.
  //
  // Prover selection replicates the inline block, minus one branch: the mobile
  // `newCallbackProver` case is OMITTED because the offscreen document is
  // extension-only (no chrome.offscreen in mobile WebViews; mobile stays flag-off
  // inline), so that branch is unreachable here. Delegated proves remote with a local
  // fallback on remote failure, as the SW path does; every LOCAL prove, first attempt
  // or fallback, runs in the prove worker and comes back through `submitProven` (#945).
  //
  // The three `postStageEvent` calls replicate `runGuardianPipeline`'s
  // `setStage('executing'|'proving'|'submitting')` at the SAME boundaries, so a
  // guardian send times its steps identically whichever realm ran the leaf. Unlike
  // the send dispatch — where the stamps come out of the SDK's own `onStage` hook —
  // this pipeline drives the raw transactions API itself, so it stamps the
  // boundaries itself too. Fire-and-forget (see `postStageEvent`): a lost stamp
  // costs a blank duration, never the transaction.
  // Args are destructured from the SHARED `GuardianPipelineArgs` tuple rather
  // than re-declared here, so this list and the SW-side packer cannot drift.
  // The historical anchor slot remains on the wire; execution uses the request's bound block at the tip.
  guardianPipeline: async (context, client, ...args: GuardianPipelineArgs) => {
    let execution = unobservedTransactionExecution('guardian_signed_request');
    let escaped:
      | {
          error: unknown;
          substep: OffscreenGuardianSubstep;
          pass: OffscreenGuardianPass;
          signReason?: OffscreenGuardianSignFailureReason;
        }
      | undefined;
    let latestPass: OffscreenGuardianPass = 'unavailable';
    const runSync = <T>(substep: OffscreenGuardianSubstep, pass: OffscreenGuardianPass, fn: () => T): T => {
      try {
        return fn();
      } catch (error) {
        escaped = { error, substep, pass };
        throw error;
      }
    };
    const runAsync = async <T>(
      substep: OffscreenGuardianSubstep,
      pass: OffscreenGuardianPass,
      fn: () => Promise<T>
    ): Promise<T> => {
      try {
        return await fn();
      } catch (error) {
        escaped = { error, substep, pass };
        throw error;
      }
    };
    try {
      const [
        accountId,
        trBytes,
        delegateTransaction,
        ,
        oneClickDeadline,
        oneClickRequired,
        testAuthorizationKind,
        sepoliaExpiresAt
      ] = args;
      // This op's own id and lock hold, threaded in by `handleCall` before any
      // await so both are provably ours (issue #775). The hold is what keeps a pause from
      // silencing the watchdog of whichever holder took the lock after an
      // eviction; the id is what keeps a late 'submitting' stamp off the
      // successor's row.
      const { hold } = context;
      recordProveTiming(`guardianPipeline entered delegateTransaction=${delegateTransaction}`);
      // Overlaps the worker's WASM load and pool start with execute and its sign.
      if (!delegateTransaction) proveWorker.prewarm();
      // Declared outside the pre-submit try below, because the submit and the apply use it.
      let attempt: GuardianLeafAttempt;
      try {
        const tr = runSync('request_deserialize', 'unavailable', () =>
          (sdk as any).TransactionRequest.deserialize(trBytes)
        );
        postStageEvent(context, 'executing');
        const executeAndProve = async ({
          reexecuting,
          proveLocally,
          delegatedProveFailed,
          recordLeg
        }: ProofPass): Promise<GuardianLeafAttempt> => {
          const pass: OffscreenGuardianPass = reexecuting ? 'reexecution' : 'initial';
          latestPass = pass;
          recordProveTiming('guardianPipeline preparing current tip');
          const prepareTipStartedAt = runningNow();
          await runAsync('prepare_tip', pass, () =>
            prepareGuardianTipExecution(client.client, tr, () =>
              assertWasmHoldCurrent(hold, 'in the guardian pipeline while preparing tip execution')
            )
          );
          recordLeg('prepare_tip', runningNow() - prepareTipStartedAt);
          assertWasmHoldCurrent(hold, 'in the guardian pipeline before executing at the tip');
          const canarySubmitDeadline = await runAsync('request_guard', pass, () =>
            assertTestGuardianRequestAuthorization(accountId, tr, testAuthorizationKind ?? undefined)
          );
          assertWasmHoldCurrent(hold, 'after exact Guardian authorization verification');
          recordProveTiming('guardianPipeline calling executeRequest at current tip');
          execution = runSync('request_observation', pass, () =>
            observeTransactionExecutionRequest(tr, 'guardian_signed_request')
          );
          context.lastSignFailure = undefined;
          let executedTx;
          const executeStartedAt = runningNow();
          try {
            executedTx = await client.client.transactions.executeRequest(accountId, tr);
          } catch (error) {
            const signReason = context.lastSignFailure;
            escaped = { error, substep: 'execute_request', pass, ...(signReason ? { signReason } : {}) };
            throw error;
          } finally {
            context.lastSignFailure = undefined;
          }
          recordLeg('execute_request', runningNow() - executeStartedAt);
          recordProveTiming('guardianPipeline executeRequest returned; proving');
          // `executeRequest` is a network round trip on the NORMAL ceiling (the pause
          // brackets below cover proving, not this), so a node that accepts and never
          // answers is evicted here - and an eviction abandons this callback rather than
          // stopping it, so what resumes would prove and submit with no mutex held,
          // alongside the successor that legitimately holds it. Checked at each of the two
          // points that are still provably PRE-SUBMIT, so the throw cannot cost a write
          // that already reached the network.
          assertWasmHoldCurrent(hold, 'in the guardian pipeline before proving');
          runSync('ignored_input_notes', pass, () =>
            assertIgnoredInputNotesConsumed(tr, () => executedTx.result.executedTransaction())
          );
          // A re-execution stays on 'proving', as the inline pipeline does.
          if (!reexecuting) postStageEvent(context, 'proving');
          const txResult = executedTx.result;
          let submit: GuardianLeafAttempt['submit'];
          let proven: sdk.ProvenTransaction;
          // Reported from here as well as from the two inline copies, because on the
          // extension THIS is the copy that runs: every guardian leaf type is offscreen
          // routable and the flag defaults on, so instrumenting only the inline path
          // left guardian operations contributing nothing to prover health on the build
          // almost everyone uses.
          const proveStartedAt = performance.now();
          if (!delegateTransaction || proveLocally) {
            recordProveTiming('guardianPipeline proving in the prove worker');
            // Unbounded like every local prove: `proveInWorker` relaxes the watchdog under
            // this hold, and an eviction cancels the worker (#775, #945).
            const localProveLegStartedAt = runningNow();
            try {
              const proof = await proveInWorker(txResult, hold);
              recordLeg('prove_local', runningNow() - localProveLegStartedAt);
              proven = proof;
              submit = () => client.client.transactions.submitProven(proof, txResult);
              reportProve({ startedAt: proveStartedAt, step: 'prove_local' });
            } catch (proveError) {
              reportProve({ startedAt: proveStartedAt, step: 'prove_local', error: proveError });
              escaped = { error: proveError, substep: 'prove_local', pass };
              throw proveError;
            }
          } else {
            let delegatedProver: ReturnType<typeof remoteProver> = undefined;
            const delegatedProveLegStartedAt = runningNow();
            try {
              // Explicit remote prover rather than `prove({})`, and BOUNDED: the same fix
              // the inline `runGuardianPipeline` (transaction/index.ts) and
              // `MidenClientInterface.newTransaction` already carry. It was missed here, and
              // here is the copy that actually runs on Chrome: the service-worker bundle
              // DEFAULTS `MIDEN_USE_OFFSCREEN_CLIENT` to 'true', so a guardian write takes
              // `dispatchGuardianPipeline` into this realm and the fixed inline pipeline is
              // dead code on the shipping path. Two independent failures rode on that:
              //   1. The empty `prove({})` selects the SDK's DEFAULT-PROVER FALLBACK, which
              //      requires an initialized client and so never dispatches from one that
              //      never called createClient() - the remote prover logs no request at all
              //      and the await never settles (#718).
              //   2. There was no client-side ceiling, unlike both fixed call sites, so
              //      nothing could convert that silence into the rejection the local
              //      fallback below needs. The write simply held the offscreen WASM mutex
              //      until the SW's write deadline killed the whole document.
              // Safe to bound here in the strongest sense available, exactly as inline: this
              // pipeline drives execute/prove/submit itself, so the deadline provably
              // expires BEFORE any submit and the local re-prove cannot broadcast twice.
              // Unlike those two, this copy calls `withDelegatedProveTimeout` directly, without
              // `proveDelegated`'s freeze retry: the extension never starts the running-time
              // clock (`initBackgroundTimeTracking` runs only at mobile startup), so `frozenMs()`
              // never grows in this realm and a retry could never fire.
              delegatedProver = remoteProver();
              recordProveTiming(
                `guardianPipeline delegated prove, remoteProver=${delegatedProver ? 'set' : 'unavailable'}`
              );
              const provenTx = await withDelegatedProveTimeout(
                executedTx.prove(delegatedProver ? { prover: delegatedProver } : {}),
                'Delegated guardian prove'
              );
              if (delegatedProver) recordLeg('prove_delegated', runningNow() - delegatedProveLegStartedAt);
              proven = provenTx.proof;
              submit = () => provenTx.submit();
              reportProve({ startedAt: proveStartedAt, step: 'prove_delegate' });
              clearConnectivityIssue('prover');
            } catch (proveError) {
              if (delegatedProver) recordLeg('prove_delegated', runningNow() - delegatedProveLegStartedAt);
              // Same rule as the inline pipeline: the delegated prove was this hold's
              // longest parking await, and the fallback is a WASM call on `executedTx`,
              // itself a borrow of the client's RefCell. An eviction while the delegated
              // prove was parked leaves this catch running on an abandoned callback, so
              // ownership is re-checked BEFORE the re-prove, not only after it. Still
              // pre-submit - nothing has been broadcast.
              assertWasmHoldCurrent(hold, 'in the guardian pipeline before the local prove fallback');
              // A trap is not a prover failure: the dispatch's lock retires it, and a re-prove would run on the trapped
              // client.
              if (proveError instanceof WebAssembly.RuntimeError) {
                escaped = { error: proveError, substep: 'prove_delegate', pass };
                throw proveError;
              }
              console.warn(`${TAG} delegated guardian prove failed; retrying with local prover`, proveError);
              delegatedProveFailed(
                !delegatedProver ? 'remote_unavailable' : isDelegatedProveTimeoutError(proveError) ? 'timeout' : 'error'
              );
              // Marked HERE, in the realm that watched the prove fail, and not left to
              // the worker's catch. That catch gates its own `markConnectivityIssue`
              // on the row's stage being `proving`, which only the inline leaf ever
              // stamps: this one reports no stages back at all, so the row is still
              // frozen at `sending` and the gate cannot fire. On the default build
              // that gate covers nothing, and a prover that failed only on guardian
              // operations would produce no `service_prover` event from anywhere.
              //
              // Same realm marks and clears, so the outage gets a duration rather
              // than a start with no end.
              if (isLikelyNetworkError(proveError)) markConnectivityIssue('prover');
              recordProveTiming(`guardianPipeline delegated prove FAILED (${String(proveError)}); re-proving locally`);
              const fallbackProveLegStartedAt = runningNow();
              try {
                const proof = await proveInWorker(txResult, hold);
                recordLeg('prove_local', runningNow() - fallbackProveLegStartedAt);
                proven = proof;
                submit = () => client.client.transactions.submitProven(proof, txResult);
                reportProve({ startedAt: proveStartedAt, step: 'prove_fallback' });
              } catch (fallbackError) {
                reportProve({ startedAt: proveStartedAt, step: 'prove_fallback', error: fallbackError });
                escaped = { error: fallbackError, substep: 'prove_fallback', pass };
                throw fallbackError;
              }
            }
          }
          recordProveTiming('guardianPipeline prove returned; submitting');
          // The prove is the longest await in the pipeline - delegated over the network or
          // local under a relaxed ceiling - so the same question has to be asked again.
          // Still pre-submit: nothing has been broadcast at this point.
          assertWasmHoldCurrent(hold, 'in the guardian pipeline before submit');
          return {
            txResult,
            submit,
            canarySubmitDeadline,
            evidence: runSync('proof_evidence', pass, () =>
              readSubmitEvidence(txResult, proven, () => getCurrentWasmLockHold() === hold)
            )
          };
        };
        const startGateRetract = (): Promise<void> => {
          context.retractPreSubmitGate = undefined;
          if (context.activeRetract) return context.activeRetract;
          const pending = retractSubmitGate(context).finally(() => {
            if (context.activeRetract === pending) context.activeRetract = undefined;
          });
          // Suppress spurious unhandledRejection when eviction interrupts the caller awaiting `submitGate.retract()`.
          void pending.catch(() => {});
          context.activeRetract = pending;
          return pending;
        };
        const retractGateBestEffort = async (): Promise<void> => {
          try {
            await startGateRetract();
          } catch (retractError) {
            console.warn(`${TAG} failed to retract submit gate`, retractError);
          }
        };
        attempt = await withFreshProof({
          executeAndProve,
          expirationBlockOf: proven => proven.evidence.expirationBlock,
          readTip: readChainTip,
          isUnsettledTipRead: isPswapReadUnsettledError,
          getUnsettledTipReads: getUnsettledChainTipReadCount,
          assertLive: () => assertWasmHoldCurrent(hold, 'in the guardian pipeline after reading the chain tip'),
          budgetMs: OFFSCREEN_PROOF_BUDGET_MS,
          preferDelegated: Boolean(delegateTransaction),
          submitGate: {
            commit: async proven => {
              if (oneClickRequired) {
                runSync('one_click_deadline', latestPass, () => assertOneClickDeadline(oneClickDeadline ?? undefined));
              }
              context.retractPreSubmitGate = retractGateBestEffort;
              try {
                // Read under this op's own hold before the gate, so the service worker can record what the attempt was (#1081).
                await runAsync('submit_gate', latestPass, () => passSubmitGate(context, proven.evidence));
              } catch (gateError) {
                context.retractPreSubmitGate = undefined;
                throw gateError;
              }
              // The gate's round trip parks this dispatch, so ownership is asked once more before the submit.
              try {
                assertWasmHoldCurrent(hold, 'in the guardian pipeline after its submit gate');
              } catch (error) {
                await retractGateBestEffort();
                throw error;
              }
            },
            retract: () => startGateRetract()
          }
        });
        try {
          if (oneClickRequired) {
            runSync('one_click_deadline', latestPass, () => assertOneClickDeadline(oneClickDeadline ?? undefined));
          }
          if (sepoliaExpiresAt !== undefined) await recheckSepoliaSubmit(context, sepoliaExpiresAt);
          assertSepoliaDeadline(sepoliaExpiresAt);
          if (attempt.canarySubmitDeadline !== undefined && Date.now() >= attempt.canarySubmitDeadline) {
            const canaryError = new Error('Wallet canary slot expired before submitting the order');
            escaped = { error: canaryError, substep: 'canary_deadline', pass: latestPass };
            throw canaryError;
          }
        } catch (error) {
          await retractGateBestEffort();
          throw error;
        }
      } catch (preSubmitError) {
        // Everything above precedes the submit call, so this attempt provably never crossed (#1081). A kill keeps its
        // own shape: markErrorBeforeSubmit never tags one.
        const tagged = tagBeforeSubmit(preSubmitError);
        if (escaped !== undefined && Object.is(escaped.error, preSubmitError)) {
          escaped = { ...escaped, error: tagged };
        }
        throw tagged;
      }
      context.retractPreSubmitGate = undefined;
      const submittedTx = await attempt.submit();
      recordProveTiming('guardianPipeline submit returned; applying');
      // Same rule and the same retry as the inline pipeline (#1233): once submit resolved the node has
      // the write, so a failed local apply is retried in this hold while that is safe, and one that
      // outlasts the retries crosses back as submitted. Its code survives the crossing and its cause
      // does not, so each failed attempt names the store's reason on the harness's own record.
      await applyAfterSubmit({
        apply: () => submittedTx.apply(),
        result: attempt.txResult,
        readLocalAccount: accountId => client.client.accounts.get(accountId),
        holdIsCurrent: () => getCurrentWasmLockHold() === hold,
        retireTrap: cause => retireWasmClientForCaughtTrap(hold, cause),
        onApplyFailed: error => recordProveTiming(`guardianPipeline apply FAILED after submit (${String(error)})`)
      });
      recordProveTiming('guardianPipeline apply returned');
      return serializeLandedResult(context, attempt.txResult);
    } catch (error) {
      await observeOffscreenVaultShortfall(error, context, client, args[0], {
        consumeNoteCount: 'unavailable'
      });
      annotateTransactionExecution(error, execution);
      const matched = escaped !== undefined && Object.is(escaped.error, error) ? escaped : undefined;
      annotateOffscreenGuardian(
        error,
        buildOffscreenGuardianDiagnostics(
          unwrapBeforeSubmitPrimitive(error),
          matched?.substep ?? 'unobserved',
          matched?.pass ?? 'unavailable',
          matched?.signReason
        )
      );
      throw error;
    }
  },

  // Post-pipeline commit-wait for the STRUCTURAL guardian completions (issue #260,
  // slice 6b — switch-guardian / replace-hot-key / update-procedure-threshold). It
  // MUST poll the SAME client that applied the tx: under the flag the whole leaf
  // ran here in the offscreen realm, so the SW client is dormant/unsynced and would
  // never see the committed record (it would time out at ~60s, fall through the
  // guardian catch to Failed, and SKIP the structural completion — leaving e.g.
  // replace-hot-key's on-chain rotation done but the local hot-key pointer stale).
  // Running the wait HERE polls the realm that owns the applied state.
  //
  // We DRIVE the poll loop in-realm (rather than calling the SDK's own
  // `transactions.waitFor`, which `MidenClientInterface.waitForTransactionCommit`
  // wraps) so we can YIELD the offscreen WASM mutex during the WASM-free inter-poll
  // sleep (issue #260 follow-up #1). Under `handleCall`'s `withWasmClientLock`, the
  // SDK's own waitFor would hold the single offscreen mutex for the ENTIRE ~60s poll
  // even though ~55s of it is pure `setTimeout` sleeps touching no WASM — blocking
  // balance polls, reads, and queued writes the whole time. This loop reproduces the
  // SDK `waitFor` semantics EXACTLY (chain-only sync → filter by id → committed
  // returns / discarded throws / timeout throws; SDK ref
  // `dist/mt/index.js` `TransactionsResource.waitFor`) but releases the mutex ONLY
  // around the sleep, where no WASM call is in flight (each `syncChain` /
  // `transactions.list` fully returns before the sleep, so the RefCell borrow is
  // clean at the yield boundary). A void result: the SW-side caller only awaits it,
  // so nothing serializes back.
  waitForTransactionCommit: async (context, client, transactionId: string) => {
    // Mutable: the client this loop polls can be REPLACED under it (see the
    // `isDisposed` branch below), and every later lap must use the replacement.
    let polling = client;
    // Capture THIS op's reassert BEFORE the first yield (follow-up #2). While a
    // sleep yields the mutex, an interloper op runs and clears/overwrites the module
    // global `currentOpId`; re-asserting after each yield restores the invariant that
    // the sign stub reads this op's id. Local capture makes it immune to the
    // interloper also overwriting `reassertCurrentOpId`.
    const reassertOpId = reassertCurrentOpId;
    // This op's own lock hold, threaded in by `handleCall` before the first yield
    // so it is provably ours (issue #775). Without it, a yield performed after this op had
    // been evicted would release whichever holder owns the mutex NOW — popping a
    // waiter into a concurrent WASM call alongside that live holder, then
    // leaving the mutex owned by nobody when this loop reacquired. The loop is
    // not cancelled by the eviction, so it would do that on every poll.
    const { hold } = context;
    const timeout = 60_000;
    const interval = COMMIT_WAIT_POLL_INTERVAL_MS;
    const start = Date.now();
    for (;;) {
      // Stop if this loop can no longer poll safely. Two ways in: this dispatch was
      // evicted (which rejects the SW-side caller but does NOT stop the loop, and once
      // the hold is stale the yield below no longer touches the mutex — so each
      // remaining lap ran two WASM calls with NO mutex held, alongside the successor
      // that legitimately holds it, which is the "recursive use of an object" crash
      // the mutex exists to prevent), or the client was poisoned under us by a trap
      // in another flow, where the next call would fail anyway.
      //
      // THROWS rather than returning: the committed path returns `null`, so bailing
      // with `null` would report a commit that never happened. For the evicted case
      // that is unobservable (the caller has already been rejected), but the poisoned
      // case can fire while this dispatch is still live and awaited — and a guardian
      // leaf reads a false commit as licence to run its structural completion.
      //
      // And it throws a POISON error specifically, which the dispatch serializes with
      // its reason and the SW rebuilds. That matters because the tx a plain `Error`
      // reaches gets written Failed like any ordinary failure, when what actually
      // happened is that this confirmation was ABANDONED — the submit may well have
      // landed. `isWasmClientPoisonedError` is what every kill classifier reads to
      // tell those apart.
      if (getCurrentWasmLockHold() !== context.hold) {
        console.warn('[offscreen] abandoning a confirmation poll whose lock hold is gone (at the loop top)');
        throw new WasmClientPoisonedError('watchdog', new Error(`confirmation poll abandoned for ${transactionId}`));
      }
      // Ahead of the rebuild below: a poll already past its deadline has no business
      // building a client it will never use, least of all in the realm where that
      // build's own genesis fetch goes to the node that parked us.
      if (Date.now() - start >= timeout) {
        throw new Error(`Transaction confirmation timed out after ${timeout}ms`);
      }
      // A poisoned client while the hold is still OURS is a different situation, and
      // it is recoverable: an interloper op that took the mutex during one of our
      // sleeps was evicted, so the singleton was replaced under us while the realm
      // stayed healthy. Bailing here abandoned a structural guardian op — whose
      // rotation may already be on chain — over somebody else's eviction. Rebuild and
      // keep polling: the applied record lives in this realm's store either way, and
      // the poison hook has already dropped the slot so this returns a fresh client.
      if (polling.isDisposed) {
        console.warn(`${TAG} confirmation poll's client was replaced under it; rebuilding and continuing`);
        try {
          polling = await getOrCreateClient();
        } catch (e) {
          // Kept in the POISON family rather than surfacing as a plain error. The
          // submit behind this confirmation may well have landed, and a plain error
          // is written Failed like any ordinary failure — which for a structural
          // guardian op means skipping a completion step for a rotation that is on
          // chain. What happened here is still an abandonment, so it is reported as
          // one; the cause carries why the rebuild failed.
          throw new WasmClientPoisonedError('watchdog', e instanceof Error ? e : new Error(String(e)));
        }
        // The rebuild is an await like any other, so the hold can go stale across it —
        // and the first WASM call below would then run with no mutex held. Same guard,
        // same reason, as the one after the sync.
        if (getCurrentWasmLockHold() !== context.hold) {
          console.warn('[offscreen] abandoning a confirmation poll whose lock hold is gone (after the rebuild)');
          throw new WasmClientPoisonedError('watchdog', new Error(`confirmation poll abandoned for ${transactionId}`));
        }
      }
      try {
        // Chain-only sync (matches the SDK): confirmation needs on-chain state only,
        // and skipping NTL keeps polling alive when note transport is unavailable.
        const pollingClient = polling.client;
        await syncAndRecordFeeFaucet(
          pollingClient,
          () => pollingClient.syncChain(),
          () => assertWasmHoldCurrent(context.hold, 'after offscreen confirmation sync')
        );
      } catch (e) {
        if (e instanceof WebAssembly.RuntimeError || e instanceof WasmClientPoisonedError) throw e;
        // Ordinary transport failures remain non-fatal, while traps and poison
        // propagate above. A sync that fails EVERY lap makes the poll run blind: it lists
        // transactions against state that never advances, so the only outcome
        // left is the timeout, reported as "confirmation timed out" with nothing
        // anywhere saying the chain was never read.
        console.warn(`${TAG} confirmation poll sync failed for ${transactionId}; continuing to poll:`, e);
      }
      // Re-checked after the sync: an eviction landing during that await (whose own
      // ordinary failure is logged above) would otherwise let this second WASM call
      // run unmutexed, which is the whole hazard the loop-top guard exists for.
      if (getCurrentWasmLockHold() !== context.hold) {
        console.warn('[offscreen] abandoning a confirmation poll whose lock hold is gone (after the sync)');
        throw new WasmClientPoisonedError('watchdog', new Error(`confirmation poll abandoned for ${transactionId}`));
      }
      const txs = await polling.client.transactions.list({ ids: [transactionId] });
      // The list is an await of its own, and the records it returns are borrows
      // of the shared client — a status read after an eviction landing inside the
      // list would double-borrow alongside the successor, and a COMMITTED answer
      // read that way would report a commit on somebody else's watch. A read-only
      // poll, so the never-guard-post-submit rule does not apply (#788).
      if (getCurrentWasmLockHold() !== context.hold) {
        // Narrate like the loop's other bail-outs; the shared re-check below
        // does the throwing — same poison classification, same cause shape.
        console.warn('[offscreen] abandoning a confirmation poll whose lock hold is gone (after the list)');
      }
      assertWasmHoldCurrent(context.hold, 'in the offscreen commit-wait before reading the transaction status');
      const status = txs?.[0]?.transactionStatus?.();
      if (status?.isCommitted()) return null;
      if (status?.isDiscarded()) {
        throw new Error(`Transaction rejected: ${transactionId}`);
      }
      // Release the offscreen WASM mutex for the WASM-free inter-poll sleep only, so
      // other ops run during it; `yieldWasmClientLock` reacquires before we resume.
      await yieldWasmClientLock(() => new Promise(resolve => setTimeout(resolve, interval)), hold);
      // An interloper op that ran during the sleep cleared `currentOpId`; restore
      // it — but only while this flow still OWNS the lock. Eviction rejects the
      // SW-side caller without stopping this loop, so a corpse keeps polling for
      // up to a minute, and its yield no longer touches the mutex (the hold is
      // stale), so it resumes here with a successor genuinely holding. Stamping
      // its dead id back would route that successor's reverse-IPC sign to the
      // wrong op — pausing a write deadline that is not the signing op's, and
      // letting a corpse's sign failure land a `locked` reason in the successor's
      // slot. Comparing the captured hold against the current one is the only
      // question that distinguishes the two; `context.settled` cannot, because an
      // evicted dispatch has NOT settled — that is what makes it a corpse.
      if (getCurrentWasmLockHold() === context.hold) reassertOpId();
    }
  }
};

// The offscreen-owned client singleton, created lazily on first OFFSCREEN_CALL.
let clientPromise: Promise<MidenClientInterface> | null = null;

/**
 * How many times a reload has discarded the client. A same-endpoint reload still nulls `clientPromise`
 * without changing `adoptedEndpoints`, so a queued recovery import compares this count, not the state alone.
 * Not bumped from `adoptEndpoints`: a call adopting its own envelope is not a discard.
 */
let clientDiscardCount = 0;

function recoveryContextReplacedError(): Error {
  const error = new Error('recovery context replaced');
  error.name = 'RecoveryContextReplacedError';
  return error;
}

/**
 * Drop this realm's client when lock recovery declares it poisoned (issue #775).
 *
 * Recovery's own `replaceClientSingletons()` reaches only `midenClientSingleton`,
 * and this document deliberately does NOT use it — the client here is built with
 * `signCallback` + `useWorker:false` and cached in `clientPromise` above. Without
 * this hook recovery would release the mutex and then hand the next
 * OFFSCREEN_CALL the very client that just trapped, so the freeze would clear
 * and every following op would fail instead. That matters most in this realm,
 * because this is where the writes and proves run.
 *
 * Clearing the slot is all that is needed to keep future callers off it —
 * deliberately no `free()`, for the reason `adoptEndpoints` documents
 * below: a dispatch that yielded the mutex resumes on its captured reference,
 * and terminating under it would fail an op that may still be healthy. The
 * displaced client goes with the realm when the document closes.
 *
 * It is however MARKED poisoned, which is not the same thing. The client's own
 * corpse guards key off that flag: `yieldLockUnlessDisposed` (so an evicted
 * dispatch cannot release the successor's mutex) and the keystore sign wrapper
 * (so an evicted dispatch reaching a sign cannot pause the successor's
 * watchdog). Those guards are the reason an eviction in this realm is
 * survivable, and dropping the reference alone would leave them switched off
 * for exactly the flows that were in flight — the ones that need them.
 *
 * The prove worker is left alone (#945): its WASM instance is separate, so a trap
 * here does not abort it, and a prove held by an evicted flow is already cancelled
 * through that hold.
 */
onWasmClientPoisoned(() => {
  const poisoned = clientPromise;
  clientPromise = null;
  // Synchronous, unlike `markPoisoned` below: the sign closure is created with
  // the client (not resolved from it), so the guard is armed before control ever
  // returns to an abandoned dispatch.
  if (currentSignLiveness) currentSignLiveness.poisoned = true;
  currentSignLiveness = null;
  if (!poisoned) return;
  console.warn(`${TAG} WASM client poisoned — dropping this realm's client so the next call rebuilds`);
  // Marking needs the resolved instance, so it lands a microtask later than the
  // synchronous drop above. A create still in flight resolves to a client built
  // on the poisoned module, which is equally untrustworthy; a rejected one has
  // nothing to mark.
  void poisoned?.then(client => client.markPoisoned()).catch(() => {});
});
function getOrCreateClient(): Promise<MidenClientInterface> {
  if (!clientPromise) {
    // Fail closed: a client built before any state arrived would run on the build's network.
    if (!adoptedEndpoints) return Promise.reject(new Error('no network state adopted from the service worker'));
    // Created with two Slice-5 overrides vs. the SW's plain singleton:
    //   - `signCallback: offscreenSignViaSW` — the reverse-IPC keystore stub, so
    //     a write op's mid-execute signing reaches the SW-resident vault (§2).
    //   - `useWorker: false` - REQUIRED (design §5.2). The SDK worker shim
    //     (`useWorker:true`, the browser default) would move the whole client
    //     into its method worker, where the keystore callbacks answer within a
    //     hard 30 s (a sign waits on the user for as long as they take) and
    //     `lastAuthError` reads null (SDK: "meaningful only with
    //     useWorker:false"). `false` pins the client to THIS doc's WASM instance,
    //     whose rayon pool `init()` brought up; local proving is the one step that
    //     leaves it, for the prove worker (#945).
    // `create` reads `getEffectiveRpcUrl()` / `getEffectiveProverUrl()` /
    // `getEffectiveNoteTransportUrl()` and bakes them into the client for its whole
    // lifetime, which is why `adoptEndpoints` drops this slot on a changed state.
    // S1: null the cached promise if the create rejects (e.g. a transient RPC
    // genesis fetch failure) so the NEXT OFFSCREEN_CALL retries within this same
    // doc — otherwise a one-off failure would stick until the next kill/reopen.
    // Guarded on identity so a late rejection can only clear ITS OWN slot: a reload
    // that lands while this create is in flight already replaced the slot, and
    // blindly nulling would discard that healthy successor too.
    // One liveness token per created client, so poisoning can switch off THIS
    // client's sign without touching a successor's (issue #775).
    const liveness: SignLiveness = { poisoned: false };
    currentSignLiveness = liveness;
    const startedGeneration = wasmClientGeneration();
    recordProveTiming('getOrCreateClient: creating the offscreen client');
    const created: Promise<MidenClientInterface> = MidenClientInterface.create({
      signCallback: makeOffscreenSignViaSW(liveness),
      useWorker: false
    })
      .then(client => {
        recordProveTiming('getOrCreateClient: client created');
        // A poisoning that lands while this create is in flight nulls the memo
        // synchronously, but a dispatch already awaiting THIS promise is ahead
        // of the poison hook's own `.then(markPoisoned)` in the microtask queue
        // — it would receive a live, unmarked client built on the poisoned
        // module, and its disposed-keyed guards (`yieldLockUnlessDisposed`, the
        // sign/prove pauses) would all read "healthy". Mark BEFORE resolving,
        // keyed on the cross-module generation both replace paths bump, so no
        // awaiter can ever observe the client unmarked (issue #775).
        if (wasmClientGeneration() !== startedGeneration) {
          client.markPoisoned();
        }
        return client;
      })
      .catch((err: unknown) => {
        if (clientPromise === created) clientPromise = null;
        throw err;
      });
    clientPromise = created;
  }
  return clientPromise;
}

/**
 * Adopt the SW's endpoint state and, when it differs from the adopted one, drop the
 * client singleton, so the NEXT `getOrCreateClient()` rebuilds against the new
 * endpoints. Driven by the state every OFFSCREEN_CALL carries and by the SW's
 * `OFFSCREEN_RELOAD_ENDPOINTS`; the SW's own `resetMidenClient()` reaches only the
 * SW realm.
 *
 * It deliberately touches NOTHING in flight, which is what makes it safe to run at
 * any moment, including mid-write:
 *   - it runs no WASM call and takes no WASM mutex, so it neither queues behind a
 *     running op nor interrupts one;
 *   - `handleCall` captures its client in a LOCAL before dispatching, so clearing
 *     the module slot leaves a running op on the client it already holds. That op
 *     finishes against the endpoints it was created with, which is the only coherent
 *     outcome — its transaction was built for that node.
 * For the same reason the displaced client is NOT `free()`d: a dispatch that yields
 * the WASM mutex (the commit-wait, during its inter-poll sleeps) resumes on its
 * captured reference, and freeing the underlying WASM client under it would fail
 * that op. The displaced client is released with the rest of the realm when the
 * document closes.
 */
function adoptEndpoints(state: EndpointState): void {
  if (adoptedEndpoints !== undefined && sameEndpointState(adoptedEndpoints, state)) return;
  adoptEndpointState(state);
  adoptedEndpoints = state;
  clientPromise = null;
}

const MAX_CANCELLED_OP_IDS = 256;
const cancelledOpIds = new Set<string>();

function recordCancelledOpId(opId: string): void {
  if (cancelledOpIds.has(opId)) return;
  if (cancelledOpIds.size >= MAX_CANCELLED_OP_IDS) {
    const oldest = cancelledOpIds.values().next().value;
    if (oldest !== undefined) cancelledOpIds.delete(oldest);
  }
  cancelledOpIds.add(opId);
}

function throwIfCancelled(opId: string): void {
  if (!cancelledOpIds.delete(opId)) return;
  const cancelled = new Error('Offscreen operation cancelled');
  cancelled.name = 'OperationAbortedError';
  throw cancelled;
}

async function handleCall(msg: OffscreenCallRequest, sendResponse: (r?: unknown) => void): Promise<void> {
  const t = performance.now();
  // Envelope markers (#718). Everything between here and the dispatch can block
  // without any existing signal reaching the harness: `ensureInit` hydrates WASM and
  // brings up the rayon pool, `getOrCreateClient` performs the client's eager RPC
  // genesis fetch, and `withWasmClientLock` can queue behind another op for as long
  // as that op runs. Naming each boundary is what separates "the write is stuck in
  // the SDK" from "the write never started" — the SW-side deadline cannot tell them
  // apart, because a write's real deadline is armed at execution START and its
  // dispatch-time backstop is a flat 5 minutes either way.
  recordProveTiming(`call '${msg?.method}' op=${msg?.op_id} entered`);
  let activeContext: DispatchContext | undefined;
  try {
    // On receipt, before any await: a reload that arrives while this call waits on a cold
    // init is newer, and adopting after the await would let this older state win.
    if (!msg.endpoints) {
      const error = `offscreen call '${msg.method}' carries no network state from the service worker`;
      sendResponse({
        ok: false,
        op_id: msg.op_id,
        error,
        errorBeforeSubmit: true,
        errorPreflightSyncErrorClass: msg.method === 'syncState' ? 'other' : undefined,
        errorOffscreenGuardian:
          msg.method === 'guardianPipeline'
            ? {
                offscreenGuardianSubstep: 'unobserved',
                offscreenGuardianPass: 'unavailable',
                offscreenGuardianErrorClass: 'error',
                offscreenGuardianSignReason: 'none',
                offscreenGuardianSubmitGateReason: 'none'
              }
            : undefined
      });
      return;
    }
    // The recovery import's fence is the envelope it was admitted with and the discard count at that
    // moment. Both are read before any await, so a reload that lands while init or the mutex waits is visible.
    const recoveryImport = msg.method === 'importRecoveryNoteFiles';
    const recoveryEndpoints = recoveryImport ? msg.endpoints : undefined;
    const recoveryDiscardCount = recoveryImport ? clientDiscardCount : 0;
    adoptEndpoints(msg.endpoints);
    applyRecoveryStorePin(
      getEffectiveRpcUrl(),
      msg.recoveryUsesCedarStore,
      msg.recoveryPinEpoch,
      msg.recoveryPinSource
    );
    await stepBeforeSubmit(ensureInit);
    const dispatch = DISPATCH[msg.method];
    if (!dispatch) {
      sendResponse({
        ok: false,
        op_id: msg.op_id,
        error: `Unknown offscreen method '${msg.method}'`,
        errorCode: 'UNKNOWN_METHOD'
      });
      return;
    }
    // NOTE: the client is deliberately NOT resolved here — it is resolved inside
    // the lock below, at execution start (issue #775).
    const args = decodeBeforeSubmit(() => msg.argsB64.map(decodeArg));
    let executionFeeContext: SwapFeeContext | undefined;
    if (msg.method === 'swapTransaction') {
      executionFeeContext = await stepBeforeSubmit(async () => {
        const dto = args[0] as {
          extraInputs?: { balanceScope?: string };
          swapFeeContext: { scope: string; nativeAssetId: string; feeFaucetId: string | null; baseFee: string };
        };
        const queuedFeeContext = decodeBeforeSubmit(() => ({
          ...dto.swapFeeContext,
          baseFee: BigInt(dto.swapFeeContext.baseFee)
        }));
        const scope = dto.extraInputs?.balanceScope ?? queuedFeeContext.scope;
        const currentFeeContext = await readSwapFeeContext(scope);
        return assertSwapFeeContextMatches(queuedFeeContext, currentFeeContext, scope);
      });
    }
    recordProveTiming(`call '${msg.method}' init ready; awaiting WASM mutex`);
    // W1: serialize actual WASM entry inside THIS doc's own mutex (design §5,
    // §8-risk-5). The offscreen realm has its own module-level `wasmClientMutex`
    // (imported here in the offscreen bundle — distinct from the SW's instance),
    // so two concurrent OFFSCREEN_CALLs can't double-borrow the WASM client's
    // RefCell ("recursive use of an object" crash). The IPC layer already
    // supports >1 in-flight op; this is where they queue. Slice 4's concurrent
    // routes inherit this serialization for free.
    // A pure-sync dispatch takes the sync ceiling (#777), like every other hold whose
    // whole job is a sync. The service worker's 30s `withTimeout` bounds ITS OWN
    // promise, not this hold: the offscreen call keeps running, so a node that accepts
    // SyncChainMmr and never answers held THIS realm's mutex — the one every send and
    // claim queues behind — until the five-minute last resort, with the SW having
    // discarded the answer four and a half minutes earlier. Only the sync gets it: the
    // writes are legitimately long (they sign and prove) and have their own deadlines.
    const lockOptions =
      msg.method === 'syncState'
        ? { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'offscreen-sync' }
        : msg.method === 'getGuardianDriftCommitment'
          ? { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'offscreen-guardian-drift-read' }
          : msg.method === 'verifyUnverifiedSwapNotes'
            ? { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'swap-note-verify' }
            : undefined;
    const execute = async (hold: WasmLockHold) => {
      throwIfCancelled(msg.op_id);
      // Resolved INSIDE the lock, deliberately. Reading the slot before queueing
      // would pin this op to the client that was current when it arrived — and
      // the ops most likely to be queued are the ones waiting behind the holder
      // that just trapped, so every one of them would run on the poisoned client
      // the poison hook had already dropped (issue #775). Same reasoning as the
      // ambient op_id below: what matters is the state at EXECUTION start.
      recordProveTiming(`call '${msg.method}' won WASM mutex; getting client`);
      let client: MidenClientInterface | undefined;
      let builtPin: typeof adoptedRecoveryStorePin;
      for (let attempt = 0; attempt < 3; attempt++) {
        const pinBeforeCreate = adoptedRecoveryStorePin;
        const candidate = await stepBeforeSubmit(getOrCreateClient);
        if (getCurrentWasmLockHold() !== hold) {
          console.warn(`${TAG} abandoning call '${msg.method}' whose lock hold is gone (after the client build)`);
          throw new WasmClientPoisonedError('watchdog', new Error(`offscreen call abandoned for ${msg.op_id}`));
        }
        if (adoptedRecoveryStorePin === pinBeforeCreate) {
          client = candidate;
          builtPin = pinBeforeCreate;
          break;
        }
      }
      if (!client) {
        throw markErrorBeforeSubmit(new Error(`recovery store pin changed during client build for ${msg.op_id}`));
      }
      throwIfCancelled(msg.op_id);
      const clientFeeScope = cacheScope();
      const clientFeeFaucetId = getEffectiveFeeFaucetId() ?? null;
      return recoveryImport
        ? withWalletRecoveryLifetime(
            () => executeReady(hold, client, clientFeeScope, clientFeeFaucetId, builtPin),
            hold.aborted
          )
        : executeReady(hold, client, clientFeeScope, clientFeeFaucetId, builtPin);
    };
    const executeReady = async (
      hold: WasmLockHold,
      client: MidenClientInterface,
      clientFeeScope: string,
      clientFeeFaucetId: string | null,
      builtPin: typeof adoptedRecoveryStorePin
    ) => {
      // The client build and recovery-turn wait are parking awaits inside the hold — an
      // eviction abandons this callback instead of stopping it, and what resumes would
      // overwrite the successor's ambient `currentOpId` and `reassertCurrentOpId`, routing
      // the successor's mid-execute sign to the corpse's callbacks and deadline, and then
      // clear the id on its own way out. Placed before the first ambient write, not just
      // before the dispatch.
      if (getCurrentWasmLockHold() !== hold) {
        console.warn(`${TAG} abandoning call '${msg.method}' whose lock hold is gone (after the client build)`);
        throw new WasmClientPoisonedError('watchdog', new Error(`offscreen call abandoned for ${msg.op_id}`));
      }
      if (recoveryImport) {
        if (
          adoptedEndpoints === undefined ||
          recoveryEndpoints === undefined ||
          !sameEndpointState(adoptedEndpoints, recoveryEndpoints) ||
          clientDiscardCount !== recoveryDiscardCount ||
          adoptedRecoveryStorePin !== builtPin
        ) {
          throw recoveryContextReplacedError();
        }
      }
      // Stash the ambient op_id for the duration of the WASM op so the reverse-IPC
      // sign stub (invoked mid-execute) can tag its request with this op (design
      // §2.4). Scoped tightly to the locked section: the mutex serializes ops, so
      // Now that this op has WON the WASM mutex and is about to execute, tell the
      // SW to arm its write deadline at execution start. A recovery import also needs
      // the SW to confirm its storage context after the queue wait.
      const started: OffscreenOpStarted = { target: SW_TARGET, type: OFFSCREEN_OP_STARTED, op_id: msg.op_id };
      if (recoveryImport) {
        const assertStartHold = (step: string) => {
          if (getCurrentWasmLockHold() !== hold) {
            console.warn(`${TAG} abandoning call '${msg.method}' whose lock hold is gone (${step})`);
            throw new WasmClientPoisonedError('watchdog', new Error(`offscreen call abandoned for ${msg.op_id}`));
          }
        };
        let reply: unknown;
        try {
          reply = await chrome.runtime.sendMessage(started);
        } catch {
          assertStartHold('after start acknowledgement failed');
          throw recoveryContextReplacedError();
        }
        assertStartHold('after the start acknowledgement');
        if (
          typeof reply !== 'object' ||
          reply === null ||
          Reflect.ownKeys(reply).length !== 1 ||
          Reflect.ownKeys(reply)[0] !== 'ok' ||
          !('ok' in reply) ||
          reply.ok !== true ||
          adoptedEndpoints === undefined ||
          recoveryEndpoints === undefined ||
          !sameEndpointState(adoptedEndpoints, recoveryEndpoints) ||
          clientDiscardCount !== recoveryDiscardCount ||
          adoptedRecoveryStorePin !== builtPin
        ) {
          throw recoveryContextReplacedError();
        }
      } else {
        void Promise.resolve(chrome.runtime.sendMessage(started)).catch(() => {});
      }
      recordProveTiming(`call '${msg.method}' client ready; dispatching`);
      // The dispatch's own identity, built from the hold the lock handed THIS
      // callback — the only point at which "the op that owns this hold" is
      // knowable (issue #775) — and threaded in as the dispatch's first
      // parameter (#788), so every dispatch can re-check ownership after its
      // parking awaits without opting in.
      const context: DispatchContext = {
        op_id: msg.op_id,
        hold,
        submitGated: msg.submitGated === true,
        feeConfig: isVaultShortfallOffscreenMethod(msg.method)
          ? validateOffscreenFeeConfig(safeOwnDiagnosticData(msg, 'feeConfig'))
          : undefined,
        feeScope: clientFeeScope,
        feeFaucetId: clientFeeFaucetId,
        settled: false
      };
      activeContext = context;
      currentDispatchContext = context;
      currentOpId = msg.op_id;
      reassertCurrentOpId = () => {
        currentOpId = msg.op_id;
        currentDispatchContext = context;
      };
      try {
        const dispatchArgs = executionFeeContext ? [...args, executionFeeContext] : args;
        return await dispatch(context, client, ...dispatchArgs);
      } finally {
        // Closes the window for late stage stamps: whatever the dispatch does
        // after this point, its stamps are about a step the SW has already been
        // told the outcome of (see `postStageEvent`).
        context.settled = true;
        context.lastSignFailure = undefined;
        // Only if it is still OURS. An evicted dispatch keeps running and can
        // settle long after a successor installed its own id; clearing blindly
        // would leave the healthy successor with no ambient id, so its
        // mid-execute sign would fail on the no-ambient-id guard (issue #775).
        if (currentDispatchContext === context) {
          currentDispatchContext = null;
          currentOpId = null;
          reassertCurrentOpId = () => {};
        }
        recordProveTiming(`call '${msg.method}' dispatch settled; releasing WASM mutex`);
      }
    };
    let resultBytes: Uint8Array | null;
    if (msg.method === 'tryGetAccount') {
      const read = await tryWithWasmClientLock(execute, {
        watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
        label: 'claim-fee'
      });
      resultBytes = read.ran ? read.value : new TextEncoder().encode(JSON.stringify({ ran: false }));
    } else {
      resultBytes = await withWasmClientLock(execute, lockOptions);
    }
    sendResponse({
      ok: true,
      op_id: msg.op_id,
      resultB64: resultBytes ? bytesToB64(resultBytes) : null,
      durationMs: performance.now() - t
    });
  } catch (err) {
    console.error(`${TAG} call '${msg?.method}' failed:`, err);
    // Telemetry must survive a hostile thrown value whose every getter throws
    // (the same reason the error extraction below is guarded) — a crash here
    // would swallow the SW's error response entirely.
    let failDetail = 'unreadable error';
    try {
      failDetail = String((err as { message?: string })?.message ?? err);
      // A `ProveWorkerError`'s own `.message` is closed wallet text; its worker-side
      // detail is what actually says why the prove failed (#945).
      const proveDetail = proveWorkerErrorDetail(err);
      if (proveDetail !== undefined) failDetail += ` detail=${proveDetail}`;
    } catch {
      /* keep the placeholder */
    }
    recordProveTiming(`call '${msg?.method}' FAILED ${failDetail}`);
    // A lock-recovery eviction rejects the WAITER while the dispatch runs on, so
    // the `finally` that clears the ambient id never ran and this op's id is
    // still installed (issue #775). The next op overwrites it with its own, and
    // the abandoned dispatch's sign would then be tagged with the SUCCESSOR's
    // op_id — pausing that op's write deadline, and letting a corpse's sign
    // failure write a `locked` reason into the successor's slot, which the SW
    // re-tags onto the successor's own error. Clear it while it is still
    // provably ours; a corpse sign then fails loudly on the no-ambient-id guard.
    if (activeContext) activeContext.lastSignFailure = undefined;
    if (activeContext && currentDispatchContext === activeContext) {
      currentDispatchContext = null;
      currentOpId = null;
      reassertCurrentOpId = () => {};
    }
    // Preserve the SDK's stable error code when it sets one (issue #260,
    // funds-critical). The offscreen client runs `useWorker:false`, so a failed
    // write throws the RAW main-thread JsError — extract the code with the SAME
    // helper the SW-inline classifier uses. web-sdk 0.16 leaves most failures
    // code-less, so the funds-critical apply-after-submit case is carried by the
    // `error` TEXT below instead and re-classified SW-side by
    // `isApplyAfterSubmitError`; forwarding the message verbatim is what makes the
    // round trip classify identically to flag-off (marked Completed, NOT Failed →
    // requeue → double-spend). `undefined` for a code-less error keeps the reply
    // shape unchanged (mirrors the flag-off path).
    const errorName = errorNameOf(err);
    if (errorName === 'WasmClientPoisonedError' && activeContext && !activeContext.settled) {
      if (activeContext.retractPreSubmitGate) {
        const retract = activeContext.retractPreSubmitGate;
        activeContext.retractPreSubmitGate = undefined;
        await retract();
      } else if (activeContext.activeRetract) {
        try {
          await activeContext.activeRetract;
        } catch (retractError) {
          console.warn(`${TAG} failed to retract submit gate`, retractError);
        }
      }
    }
    // Keep `settled` controlled by `execute`'s `finally` so evicted un-gated writes can still post stage evidence (#775),
    // while `gateClosed` blocks late `OFFSCREEN_SUBMIT_GATE` open/retract messages once the reply tears down SW gates.
    if (activeContext) activeContext.gateClosed = true;
    // Guarded for the same reason `errorName` is: both reads touch a value of
    // unknown provenance, and `message` can be an accessor that throws just as
    // `name` can. A throw escaping here skips `sendResponse` entirely, which the
    // SW cannot distinguish from a wedged realm — it waits out the per-op
    // deadline and closes the document rather than getting the failure it is
    // owed. A placeholder string is worth strictly more than that.
    let error = 'offscreen call failed (error details unreadable)';
    let errorCode: string | undefined;
    let errorLanded: LandedTransaction | undefined;
    try {
      error = String((err as { message?: string })?.message ?? err);
      errorCode = extractSdkErrorCode(err);
      // What a landed apply failure knows about its transaction, which only this reply can carry across (#1233).
      const landed = extractLanded(err);
      errorLanded = Object.keys(landed).length > 0 ? landed : undefined;
    } catch {
      /* unreadable error object — the reply below still carries the class */
    }
    const serviceAccountReadOutcome = msg?.method === 'getAccount' ? classifyServiceAccountReadError(err) : undefined;
    sendResponse({
      ok: false,
      op_id: msg?.op_id,
      error,
      errorCode,
      errorLanded,
      errorPurchaseBuildReason:
        msg?.method === 'buildPswapConsumeRequest' ? snapshotPurchaseBuild(err)?.purchaseBuildReason : undefined,
      errorProofFreshnessUnknown:
        msg?.method === 'guardianPipeline' && errorName === 'ProofFreshnessUnknownError'
          ? snapshotProofFreshnessUnknown(err)
          : undefined,
      errorStaleProof:
        msg?.method === 'guardianPipeline' && errorName === 'StaleProofError' ? snapshotStaleProof(err) : undefined,
      errorVaultShortfall:
        isVaultShortfallOffscreenMethod(msg?.method) && isVaultShortfallErrorValue(err)
          ? snapshotVaultShortfall(err)
          : undefined,
      errorPreflightSyncErrorClass: msg?.method === 'syncState' ? classifyPreflightSyncError(err) : undefined,
      errorServiceAccountReadOutcome:
        serviceAccountReadOutcome === 'read_rejected' ? undefined : serviceAccountReadOutcome,
      errorKernelProgram:
        isKernelProgramOffscreenMethod(msg?.method) && errorName === undefined
          ? classifyKernelProgramDiagnostics(err)
          : undefined,
      errorOffscreenGuardian:
        msg?.method === 'guardianPipeline' && (errorName === undefined || !isOffscreenReconstructedErrorName(errorName))
          ? (snapshotOffscreenGuardian(err) ??
            buildOffscreenGuardianDiagnostics(unwrapBeforeSubmitPrimitive(err), 'unobserved', 'unavailable'))
          : undefined,
      errorTransactionExecution: snapshotTransactionExecution(err),
      errorTimeoutOrigin:
        errorName === undefined || !isOffscreenReconstructedErrorName(errorName)
          ? classifyTimeoutOrigin(err)
          : undefined,
      // The error CLASS, for the classifications that key off it rather than off
      // a code — today `WasmClientPoisonedError` from this realm's own lock
      // recovery (issue #775). Without it the SW rebuilds a bare `Error` and
      // treats an abandoned-but-possibly-still-submitting op as an ordinary
      // failure.
      errorName,
      // Read off the ALREADY-GUARDED name rather than re-classifying `err`:
      // `isWasmClientPoisonedError` reads `.name` unguarded, and a foreign
      // object with a throwing accessor would escape this catch — leaving the
      // SW with no reply at all, waiting out its deadline instead of getting
      // the failure it is owed. `errorNameOf` exists for exactly that reason.
      errorReason: errorName === 'WasmClientPoisonedError' ? poisonReasonOf(err) : undefined,
      // The leaf's proof that the attempt ended before its submit call, which the service worker re-attaches (#1081).
      errorBeforeSubmit: hasErrorBeforeSubmit(err) ? true : undefined
    });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  // Only this extension's own pages and its service worker. A content script carries the page url and a tab, and
  // another extension carries a foreign id. Both predicates declining leaves the message unanswered.
  if (
    !isExtensionPageSender(sender, chrome.runtime.id, chrome.runtime.getURL('')) &&
    !isExtensionServiceWorkerSender(sender, chrome.runtime.id)
  ) {
    return false;
  }

  if (msg?.type === 'OFFSCREEN_PROVE') {
    (async () => {
      try {
        // The field predates the prove worker, which proves locally only (#945). A
        // string naming any other prover is refused here; null or absent has always
        // meant local, and the one sender passes null.
        const proverDescriptor: unknown = msg.proverDescriptor;
        if (typeof proverDescriptor === 'string' && proverDescriptor !== 'local') {
          sendResponse({ ok: false, error: 'unsupported prover descriptor' });
          return;
        }
        await ensureInit();
        // Bytes straight to the prove worker: no WASM call in this realm at all.
        const { proven, durationMs } = await proveWorker.prove({ txResult: b64ToBytes(String(msg.txResultB64)) });
        console.log(`${TAG} prove duration_ms=${durationMs.toFixed(1)}`);
        sendResponse({ ok: true, provenB64: bytesToB64(proven), durationMs });
      } catch (err) {
        console.error(`${TAG} prove failed:`, err);
        sendResponse({ ok: false, error: String((err as { message?: string })?.message ?? err) });
      }
    })();
    // Returning true tells Chrome we'll call sendResponse async.
    return true;
  }

  if (msg?.type === OFFSCREEN_CALL) {
    void handleCall(msg as OffscreenCallRequest, sendResponse);
    // Returning true tells Chrome we'll call sendResponse async.
    return true;
  }

  if (msg?.type === OFFSCREEN_CANCEL) {
    const request: OffscreenCancelRequest = msg;
    if (typeof request.op_id === 'string' && request.op_id.length > 0) {
      recordCancelledOpId(request.op_id);
    }
    return false;
  }

  if (msg?.type === OFFSCREEN_RELOAD_ENDPOINTS) {
    (async () => {
      try {
        // NOT gated on `ensureInit()`, unlike the two families above: adopting a state
        // and clearing a module slot need neither the WASM instance nor the rayon pool,
        // and waiting on a cold start would just delay the answer the SW is holding the
        // user's "Save" on.
        const request: OffscreenReloadEndpointsRequest = msg;
        if (!request.endpoints) {
          const refused: OffscreenReloadEndpointsResponse = {
            ok: false,
            error: 'endpoint reload carries no network state from the service worker'
          };
          sendResponse(refused);
          return;
        }
        adoptEndpoints(request.endpoints);
        const pinApplied = applyRecoveryStorePin(
          getEffectiveRpcUrl(),
          request.recoveryUsesCedarStore,
          request.recoveryPinEpoch,
          request.recoveryPinSource
        );
        if (!pinApplied) {
          sendResponse({ ok: false, error: 'stale recovery pin epoch' } satisfies OffscreenReloadEndpointsResponse);
          return;
        }
        // Dropped even when the state did not change: seed removal sends this only to discard the client.
        clientPromise = null;
        clientDiscardCount += 1;
        const response: OffscreenReloadEndpointsResponse = { ok: true };
        sendResponse(response);
      } catch (err) {
        // Adopting does no I/O, so reaching here means a malformed state. Answer ok:false
        // rather than dropping the response, which would leave the SW's await hanging.
        console.error(`${TAG} endpoint reload failed:`, err);
        const response: OffscreenReloadEndpointsResponse = {
          ok: false,
          error: String((err as { message?: string })?.message ?? err)
        };
        sendResponse(response);
      }
    })();
    // Returning true tells Chrome we'll call sendResponse async.
    return true;
  }

  return false;
});

console.log(`${TAG} loaded`);
