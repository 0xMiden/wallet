// Shared IPC codec for the offscreen-document bus (issue #260, slice 1).
//
// The offscreen prover already ships binary payloads across
// `chrome.runtime.sendMessage` as base64 because raw typed-array
// structured-clone proved unreliable ("unexpected end of file" on the
// receiver — see `offscreen-prover.ts`). Slice 1 generalizes that prove-only
// channel to a method-dispatch channel (`OFFSCREEN_CALL`) that can carry
// arbitrary WASM-client calls. This module is the single, shared definition
// of the wire format so the two ends — the SW-side `MidenClientProxy` and the
// offscreen dispatch table (`src/offscreen/main.ts`) — agree byte-for-byte.
//
// It has ZERO runtime dependencies (only `btoa`/`atob`, present in both the SW
// and offscreen-document globals) so it is safe to import from either realm. The
// imports below are TYPE-ONLY — erased at compile time, so they pull no module
// into either bundle and the zero-runtime-dependency rule still holds.

import type { ServiceAccountReadOutcome } from 'lib/telemetry/crash-diagnostics';
import type { KernelProgramDiagnostics } from 'lib/telemetry/kernel-program-diagnostics';
import type { TimeoutOrigin } from 'lib/telemetry/offscreen-deadline-diagnostics';
import type {
  OffscreenGuardianDiagnostics,
  OffscreenGuardianSubmitGateFailureReason
} from 'lib/telemetry/offscreen-guardian-diagnostics';
import type {
  ProofFreshnessUnknownDiagnostics,
  StaleProofDiagnostics
} from 'lib/telemetry/proof-freshness-diagnostics';
import type { PurchaseBuildReason } from 'lib/telemetry/purchase-build-diagnostics';
import type { PreflightSyncIpcErrorClass } from 'lib/telemetry/state-conflict-diagnostics';
import type { TransactionExecutionDiagnostics } from 'lib/telemetry/transaction-execution-diagnostics';
import type { VaultShortfallDiagnostics } from 'lib/telemetry/vault-shortfall-diagnostics';

import type { EndpointState } from '../../miden-chain/effective-endpoints';
import type { ConnectivityCategory } from '../activity/connectivity-state';
import type { ITransactionStage, SubmitEvidenceFields } from '../db/types';
import type { LandedTransaction } from '../sdk/sdk-error-code';
import type { NoteType } from '../types';

/** Discriminator kept on every offscreen-bound message; the offscreen listener
 * ignores anything whose `target` is not this. */
export const OFFSCREEN_TARGET = 'offscreen' as const;

/** The offscreen document's page, relative to the extension root. Here rather than in
 * `offscreen-prover`, which suites replace with partial factories, because the service
 * worker's sender check compares every `target: 'sw'` sender against it. */
export const OFFSCREEN_URL = 'offscreen.html';

/** Discriminator for the REVERSE direction (offscreen → SW). The offscreen
 * keystore's `sign` stub cannot reach the SW-resident vault directly, so a
 * mid-op sign reverses across the bus: the offscreen doc posts an
 * {@link OffscreenSignRequest} tagged for the SW, and the SW's reverse-IPC
 * handler (which gates on this target) signs and responds. Tagging it `'sw'`
 * keeps the offscreen doc's own `target === 'offscreen'` listener from ever
 * picking it up (issue #260, slice 5, design §2.3). */
export const SW_TARGET = 'sw' as const;

export const OFFSCREEN_TEST_AUTHORIZATION_STORAGE = 'OFFSCREEN_TEST_AUTHORIZATION_STORAGE';

/** Message family for a generalized WASM-client method call. Distinct from the
 * existing `OFFSCREEN_PROVE` family, which keeps working unchanged. */
export const OFFSCREEN_CALL = 'OFFSCREEN_CALL' as const;

/** Control message family (SW → offscreen) telling the offscreen realm that the
 * saved developer endpoint override changed: re-read it from storage and drop the
 * realm's Miden client singleton, so the NEXT client is built against the new
 * endpoints. Its own family rather than an {@link OFFSCREEN_CALL} method because
 * it must NOT go through the call dispatcher — that path creates the client (with
 * the stale endpoints) before dispatching, and serializes on the WASM mutex, both
 * of which are exactly what this message exists to avoid. */
export const OFFSCREEN_RELOAD_ENDPOINTS = 'OFFSCREEN_RELOAD_ENDPOINTS' as const;

/** Fire-and-forget control message (SW -> offscreen): the queued op named by
 * `op_id` was abandoned via `deadline-no-kill` before it started executing. The
 * offscreen realm records it in a bounded FIFO set and skips execution once it
 * wins the WASM mutex. */
export const OFFSCREEN_CANCEL = 'OFFSCREEN_CANCEL' as const;

/** Message family for a mid-op sign round-trip (offscreen → SW → offscreen).
 * The offscreen client is a singleton whose `keystore.sign` cannot be re-bound
 * per call and has no access to the SW's decrypted vault, so signing reverses
 * across the bus: only raw pubkey / signing-inputs / signature BYTES cross —
 * never an un-serializable SDK handle (issue #260, slice 5, design §2). */
export const OFFSCREEN_SIGN_REQUEST = 'OFFSCREEN_SIGN_REQUEST' as const;

/** Message family for the Guardian leaf's submit gate (offscreen → SW → offscreen, #1644). The leaf asks before its
 * submit call and submits only on `ok`; the service worker records the crossing before it answers, and refuses an op
 * it no longer runs. So an attempt whose gate the service worker never opened provably never called submit, which a
 * fire-and-forget {@link OFFSCREEN_STAGE_EVENT} cannot show: its absence proves nothing. */
export const OFFSCREEN_SUBMIT_GATE = 'OFFSCREEN_SUBMIT_GATE' as const;

/** Fire-and-forget control message (offscreen → SW): the op named by `op_id` has
 * just WON the offscreen WASM mutex and is about to execute. The SW arms that
 * write's deadline HERE — at execution start — rather than at dispatch, so the
 * time an op spends QUEUED behind other ops on the single offscreen mutex is
 * off-budget and cannot false-kill a healthy write (issue #260 flip-prep #3). No
 * response is expected. */
export const OFFSCREEN_OP_STARTED = 'OFFSCREEN_OP_STARTED' as const;

/** Fire-and-forget telemetry message (offscreen → SW): one operation the wallet
 * finished, to be egressed by the SW's single consent-gated sink.
 *
 * The offscreen document is where proving actually happens when the offscreen
 * client is on, which is the default for the extension. It is also the one realm
 * that is neither a page nor the worker: it HAS a `window`, so it looks like a
 * page to anything testing for one, and it never loads the React app, so nothing
 * installs a page transport in it. Left to itself it would silently drop every
 * prove and prover-outage event — the exact signals that motivated reporting
 * operations in the first place.
 *
 * Forwarded rather than sent directly so the wallet keeps ONE egress point. The
 * offscreen doc could reach the network itself, and the consent check in the
 * sink would still hold, but a second sender is a second thing to audit. No
 * response is expected. */
export const OFFSCREEN_TELEMETRY_EVENT = 'OFFSCREEN_TELEMETRY_EVENT' as const;

/** Fire-and-forget telemetry message (offscreen → SW): the write op named by
 * `op_id` has just entered `stage` inside the offscreen realm. It carries the
 * per-step send timings PR #524 introduced across the rehost boundary: the
 * staged send stamps `executing`/`proving`/`submitting` as it runs, and the
 * generating-transaction screen derives a duration per step from those stamps.
 * The stamps are keyed by the DB ROW id, which the write DTO deliberately does
 * not carry, so the stage rides the OP id instead and the SW maps it back to
 * the row via the op-scoped callback it registered at dispatch. No response is
 * expected — unlike {@link OFFSCREEN_SIGN_REQUEST} the offscreen side must never
 * block on this, and a dropped event costs a blank duration, never a
 * transaction. */
export const OFFSCREEN_STAGE_EVENT = 'OFFSCREEN_STAGE_EVENT' as const;

/** JSON-clean send row fields read by the SDK after crossing into the offscreen realm. */
export interface OffscreenSendDto {
  accountId: string;
  secondaryAccountId: string;
  faucetId: string;
  noteType: NoteType;
  amount: string;
  delegateTransaction?: boolean;
  extraInputs: {
    recallBlocks?: number;
    calendarRecallTarget?: string;
    oneClick?: {
      fundingDeadline?: string;
      request: { deadline: string };
      quote: { quote: { deadline?: string } };
    };
  };
}

/** Fire-and-forget connectivity report (offscreen → SW): the offscreen realm has
 * just observed `category` to be `active` (or not). It exists because the
 * connectivity snapshot is module-scoped — i.e. per realm — and mirrors to ONE
 * shared storage key, so two realms writing it would each blind-overwrite the
 * other's categories; the offscreen realm therefore REPORTS into the SW-owned
 * snapshot instead of writing that key itself
 * (`lib/miden/activity/connectivity-state`, `setConnectivityReporter`).
 *
 * Unlike {@link OFFSCREEN_STAGE_EVENT} it carries no `op_id`: the connectivity
 * state is realm-global, not op-scoped, so there is nothing to attribute it to.
 * Like the stage stamp, no response is expected and a dropped event must be
 * harmless — the reporting realm never de-duplicates, so it RE-SENDS the value it
 * observes, AND the SW writes each report through to the storage mirror rather than
 * de-duplicating it (see `applyConnectivityReport`). What that bounds a loss to is
 * the next report of the same kind: `proveWithFallback` sends `prover: false` after
 * every prove that succeeds on its first attempt and `prover: true` after every
 * delegated prove that fails with a transport-shaped error, so a dropped clear is
 * repaired by the next first-attempt success and a dropped mark by the next delegated
 * network failure. Either way the cost is a stale banner, never a latched wrong
 * state, and nothing downstream makes a correctness decision on it. */
export const OFFSCREEN_CONNECTIVITY_EVENT = 'OFFSCREEN_CONNECTIVITY_EVENT' as const;

/**
 * offscreen → SW: one E2E-only `[prove-timing]` breadcrumb (#718).
 *
 * Same reason connectivity is REPORTED rather than written here: this realm has no
 * `chrome.storage` of its own, and it also has no console the harness can attach to
 * — it is absent from `context.pages()` and Playwright exposes no handle to it. So a
 * write that never returns left no trace anywhere, and the artifacts could say only
 * that the row was stuck at `stage=sending`, not which call it was inside.
 *
 * The stage stamps already cross this channel and arrive reliably during exactly the
 * stall being diagnosed, which is why the markers use it too. Fire-and-forget, and
 * dispatched BEFORE the blocking call each marker announces, so the last one
 * delivered names where the realm stopped.
 */
export const OFFSCREEN_PROVE_MARKER = 'OFFSCREEN_PROVE_MARKER' as const;

/**
 * SW → offscreen request envelope (§1.1 of the design doc).
 *
 * `argsB64` carries the positional arguments, each encoded with
 * {@link encodeArg} (binary → base64 bytes, scalar → JSON). `deadline_ms` is
 * the per-op deadline the SW enforces; `null` means "no deadline". `endpoints`
 * is the SW's endpoint state when the call is sent: this realm has no extension
 * storage, so it runs every call on the network the call names (#1482).
 * `submitGated` says the SW registered a submit gate for the op, which a
 * single-key write then asks for its 'submitting' stamp (#1081).
 */
export interface OffscreenFeeConfig {
  scope: string;
  feeFaucetId: string | null;
  nativeAssetId: string | null;
  verificationBaseFee: number | null;
}

export interface OffscreenCallRequest {
  target: typeof OFFSCREEN_TARGET;
  type: typeof OFFSCREEN_CALL;
  op_id: string;
  method: string;
  argsB64: string[];
  deadline_ms: number | null;
  endpoints: EndpointState;
  recoveryUsesCedarStore?: boolean | null;
  recoveryPinEpoch?: number;
  recoveryPinSource?: string;
  feeConfig?: OffscreenFeeConfig;
  submitGated?: true;
}

/**
 * offscreen → SW response envelope (§1.1). Delivered via `sendResponse`.
 *
 * `resultB64` is the method's serialized result (base64) or `null` when the
 * method returned nothing (e.g. `getAccount` for an unknown id). A response of
 * `undefined` on the wire (doc closed/reaped) is treated by the SW as an
 * {@link OperationAbortedError}, and is therefore intentionally NOT part of this
 * type.
 *
 * `errorName` carries the offscreen error's `name` so the SW can rebuild an
 * error of the same TYPE rather than a bare `Error` (issue #775). Only a message
 * and an `errorCode` used to cross, which is enough for the code-driven
 * classifications but not for the ones that key off the error class: a
 * `WasmClientPoisonedError` raised by this realm's own lock recovery arrived SW
 * side as an ordinary failure, so `tryCompleteKilledConsume` skipped its node
 * adjudication and `cancelTransactionAfterPipelineStopped` cleared the
 * may-have-submitted crossing instead of recording it — letting Retry rebuild a
 * send whose abandoned offscreen op could still submit. Same reasoning as
 * {@link finishOpError}'s: the SW must not see a kill as a plain error.
 * `errorReason` carries that error's own discriminant alongside it, so the
 * rebuilt error names the mechanism that actually fired rather than guessing.
 * `errorLanded` carries what an `ApplyAfterSubmitError` could read about the executed
 * transaction, its id, private output note count and the swap order it opened (the
 * order id as decimal text), and whether its local apply completed, so a landed row
 * the service worker completes still records them (#1233). `errorBeforeSubmit` carries the leaf's tag that the error was raised
 * before its submit call (#1081).
 */
export type OffscreenCallResponse =
  | { ok: true; op_id: string; resultB64: string | null; durationMs: number }
  | {
      ok: false;
      op_id: string;
      error: string;
      errorCode?: string;
      errorLanded?: LandedTransaction;
      errorName?: string;
      errorReason?: string;
      errorBeforeSubmit?: true;
      errorPurchaseBuildReason?: PurchaseBuildReason;
      errorProofFreshnessUnknown?: ProofFreshnessUnknownDiagnostics;
      errorStaleProof?: StaleProofDiagnostics;
      errorVaultShortfall?: VaultShortfallDiagnostics;
      errorPreflightSyncErrorClass?: PreflightSyncIpcErrorClass;
      errorServiceAccountReadOutcome?: Exclude<ServiceAccountReadOutcome, 'missing_local' | 'read_rejected'>;
      errorKernelProgram?: KernelProgramDiagnostics;
      errorOffscreenGuardian?: OffscreenGuardianDiagnostics;
      errorTransactionExecution?: TransactionExecutionDiagnostics;
      errorTimeoutOrigin?: Exclude<TimeoutOrigin, 'unclassified'>;
    };

export const OFFSCREEN_RECONSTRUCTED_ERROR_NAMES = [
  'WasmClientPoisonedError',
  'StaleProofError',
  'ProofFreshnessUnknownError',
  'CalendarRecallReviewRequiredError',
  'GuardianHistoryFeeUnavailableError',
  'GuardianHistoryFeeLookupError',
  'GuardianHistoryDataError',
  'RecoveryContextReplacedError',
  'WalletStorageUnavailableError'
] as const;

export type OffscreenReconstructedErrorName = (typeof OFFSCREEN_RECONSTRUCTED_ERROR_NAMES)[number];

const OFFSCREEN_RECONSTRUCTED_ERROR_NAME_SET: ReadonlySet<string> = new Set(OFFSCREEN_RECONSTRUCTED_ERROR_NAMES);

export function isOffscreenReconstructedErrorName(name: unknown): name is OffscreenReconstructedErrorName {
  return typeof name === 'string' && OFFSCREEN_RECONSTRUCTED_ERROR_NAME_SET.has(name);
}

export const VAULT_SHORTFALL_OFFSCREEN_METHODS = [
  'consumeNoteId',
  'sendTransaction',
  'swapTransaction',
  'newTransaction',
  'guardianPipeline'
] as const;

export function isVaultShortfallOffscreenMethod(method: unknown): boolean {
  return typeof method === 'string' && (VAULT_SHORTFALL_OFFSCREEN_METHODS as readonly string[]).includes(method);
}

/**
 * SW → offscreen endpoint reload request. The offscreen realm cannot read
 * extension storage, so every reload carries the SW's endpoint state: the realm
 * adopts it and drops its client singleton, even when the state is unchanged
 * (seed removal sends one only to discard the client).
 */
export interface OffscreenReloadEndpointsRequest {
  target: typeof OFFSCREEN_TARGET;
  type: typeof OFFSCREEN_RELOAD_ENDPOINTS;
  endpoints: EndpointState;
  recoveryUsesCedarStore?: boolean | null;
  recoveryPinEpoch?: number;
  recoveryPinSource?: string;
}

/**
 * offscreen → SW acknowledgement of {@link OffscreenReloadEndpointsRequest},
 * delivered via `sendResponse`. `ok: true` means the realm adopted the state and
 * dropped its client singleton; `ok: false` means it adopted nothing and kept its
 * client (a reload with no state, or one it could not read). As with an
 * {@link OffscreenCallResponse}, a response of `undefined` on the wire (doc
 * closed/reaped) is not part of this type: the SW treats a missing/failed ack as
 * "not acknowledged" and moves on, since a reaped document's replacement gets the
 * state with its first call.
 */
export type OffscreenReloadEndpointsResponse = { ok: true } | { ok: false; error: string };

/** SW -> offscreen cancellation request for a queued op abandoned before execution start. */
export interface OffscreenCancelRequest {
  target: typeof OFFSCREEN_TARGET;
  type: typeof OFFSCREEN_CANCEL;
  op_id: string;
}

/**
 * offscreen → SW reverse-IPC sign request (issue #260, slice 5, design §2.3).
 *
 * Posted from the offscreen client's `keystore.sign` stub while a write op is
 * mid-execute. `op_id` names the write op this sign belongs to (so the SW can
 * PAUSE that op's deadline for the round-trip, §2.5); `sign_id` correlates this
 * one sign to its response. Only raw bytes cross — `publicKeyB64` /
 * `signingInputsB64` are base64 of the exact `(pubkey, signingInputs)` bytes the
 * SDK handed the stub, and the SW returns the raw signature bytes. No SDK handle
 * is ever involved (contrast the `TransactionResult` result of a call).
 */
export interface OffscreenSignRequest {
  target: typeof SW_TARGET;
  type: typeof OFFSCREEN_SIGN_REQUEST;
  op_id: string;
  sign_id: string;
  publicKeyB64: string;
  signingInputsB64: string;
}

/** offscreen → SW submit gate request. See {@link OFFSCREEN_SUBMIT_GATE}. `evidence` is the submit evidence the
 * 'submitting' stamp carries (#1081), untrusted on arrival like the stamp's. `action: 'retract'` rolls back a
 * pre-submit crossing when a proof expires before broadcast (#2325). */
export interface OffscreenSubmitGateRequest {
  target: typeof SW_TARGET;
  type: typeof OFFSCREEN_SUBMIT_GATE;
  op_id: string;
  /** A reviewed withdrawal rechecks its existing crossing without stamping another one. */
  action?: 'enter' | 'retract' | 'recheck';
  evidence?: SubmitEvidenceFields;
}

/** SW → offscreen submit gate answer: submit only on `ok: true`. */
export type OffscreenSubmitGateResponse =
  | { ok: true }
  | { ok: false; error: string; errorBeforeSubmit?: boolean; reason?: OffscreenGuardianSubmitGateFailureReason };

/**
 * offscreen → SW execution-start signal (issue #260 flip-prep #3). Posted from
 * inside the offscreen doc's WASM mutex, right before the op's dispatch fn runs,
 * so the SW can arm this op's write deadline at EXECUTION START rather than at
 * dispatch. Fire-and-forget — `op_id` names the op whose deadline to (re)arm; no
 * bytes, no response.
 */
export interface OffscreenOpStarted {
  target: typeof SW_TARGET;
  type: typeof OFFSCREEN_OP_STARTED;
  op_id: string;
}

/**
 * offscreen → SW telemetry forward. See {@link OFFSCREEN_TELEMETRY_EVENT}.
 *
 * `event` is typed `unknown` to keep this module's zero-runtime-dependency role:
 * importing the telemetry event union here would give every consumer of the
 * codec a dependency on the telemetry module. The SW narrows it on receipt, and
 * the sink's allowlisted serializer is what actually decides what may go out —
 * so a loose type here cannot widen the wire.
 */
export interface OffscreenTelemetryEvent {
  target: typeof SW_TARGET;
  type: typeof OFFSCREEN_TELEMETRY_EVENT;
  event: unknown;
}

/**
 * offscreen → SW per-step stage stamp (PR #524's send timings, preserved across
 * the issue #260 rehost). Posted from the offscreen `sendTransaction` dispatch's
 * `onStage` hook each time the staged execute → prove → submit pipeline advances.
 * `op_id` names the write op the stamp belongs to — the SW looks up that op's
 * registered stage callback and forwards the stamp to the transaction row.
 * Fire-and-forget: no correlation id, no response, no bytes.
 *
 * `stage` is the canonical {@link ITransactionStage} union, pulled in by a
 * TYPE-ONLY import that the compiler erases — so this module keeps its
 * zero-runtime-dependency role while staying pinned to the single source of
 * truth. (Contrast {@link OffscreenSignResponse}'s `reason`, whose four literals
 * were cheap enough to inline; duplicating the thirteen stage literals here
 * would just invite drift.)
 */
export interface OffscreenStageEvent {
  target: typeof SW_TARGET;
  type: typeof OFFSCREEN_STAGE_EVENT;
  op_id: string;
  stage: ITransactionStage;
  /** The 'submitting' stamp's evidence (#1081). Untrusted on arrival: the service worker parses it again. */
  evidence?: SubmitEvidenceFields;
}

/**
 * offscreen → SW connectivity report (issue #260 realm split). Posted whenever
 * the offscreen realm marks or clears a connectivity category — in practice
 * `prover`, from `proveWithFallback`'s success/failure paths around every write
 * that realm executes. The SW applies it to the single authoritative snapshot it
 * mirrors to `miden-connectivity-state`, so the two realms' observations
 * accumulate instead of overwriting each other.
 *
 * `active` is the CURRENT observed value, not a delta, and is re-sent on every
 * observation rather than only on transitions — that is what makes a dropped or
 * reordered event self-correcting, on the cadence spelled out at
 * {@link OFFSCREEN_CONNECTIVITY_EVENT}.
 *
 * `category` is the canonical `ConnectivityCategory` union via a TYPE-ONLY
 * import, for the same reason `stage` is — one source of truth, no drift.
 */
export interface OffscreenConnectivityEvent {
  target: typeof SW_TARGET;
  type: typeof OFFSCREEN_CONNECTIVITY_EVENT;
  category: ConnectivityCategory;
  active: boolean;
}

/**
 * One `[prove-timing]` breadcrumb on its way to the SW-owned storage key.
 *
 * `line` is the already-formatted marker, `ts` the epoch ms it was recorded at —
 * stamped in the recording realm rather than on arrival, since the point of the
 * trail is when the realm reached each call, not when the message was drained.
 */
export interface OffscreenProveMarkerEvent {
  target: typeof SW_TARGET;
  type: typeof OFFSCREEN_PROVE_MARKER;
  ts: number;
  line: string;
}

/**
 * SW → offscreen reverse-IPC sign response, delivered via `sendResponse`.
 *
 * On failure `reason` carries the SW-classified sign-callback reason (the same
 * union as `transaction/sign-callback.ts`'s `SignCallbackReason`; kept as a
 * string literal here to preserve this module's zero-runtime-dependency role).
 * The offscreen stub throws on `ok:false` (so the SDK's execute fails); the
 * classified reason is authoritative on the SW side, where it is recorded so a
 * locked-mid-sign consume DEFERS rather than Fails (issue #313, design §2.6).
 */
export type OffscreenSignResponse =
  | { ok: true; sign_id: string; signatureB64: string }
  | { ok: false; sign_id: string; error: string; reason?: 'locked' | 'rejected' | 'not_found' | 'internal' };

/**
 * Chunked base64 encoder for binary payloads. Chunked to stay under the
 * argument-count limit of `String.fromCharCode.apply` on large arrays; `0x8000`
 * keeps each call well under any sane limit. Mirrors the encoder the prove path
 * has shipped since the offscreen prover landed.
 */
export function bytesToB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  }
  return btoa(s);
}

/** Inverse of {@link bytesToB64}. */
export function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * Encode a single positional argument to a self-describing wire string (§1.4).
 *
 * The result is tagged so the decoder is unambiguous:
 *   - `b:<base64>` — a `Uint8Array`/`ArrayBuffer`, base64 of the raw bytes.
 *   - `s:<json>`   — any scalar / plain-JSON value (`getAccount`'s string id is
 *     the only shape slice 1 uses).
 *
 * Binary is kept as base64 (never structured-cloned) for the same reason the
 * prove path does — see the module header.
 */
export function encodeArg(value: unknown): string {
  if (value instanceof Uint8Array) return `b:${bytesToB64(value)}`;
  if (value instanceof ArrayBuffer) return `b:${bytesToB64(new Uint8Array(value))}`;
  // `?? null` so `undefined` (which `JSON.stringify` would drop) round-trips
  // deterministically as JSON `null`.
  return `s:${JSON.stringify(value ?? null)}`;
}

/**
 * The positional argument list of the `guardianPipeline` OFFSCREEN_CALL, named
 * once so the SW-side packer and the offscreen-side dispatch are checked
 * against the SAME declaration instead of two hand-written parameter lists in
 * different modules (#784).
 *
 * Worth naming for this op specifically: the dispatch table erases its entries
 * to `(client, ...args: any[])`, so a dropped or reordered slot compiles
 * cleanly. The last slot carries a proposal metadata's base64 anchor and stays
 * for wire compatibility only: nothing reads it, because the leaf executes at
 * the tip against the block the request's auth args bind.
 *
 * The optional slots are `| null`, not `| undefined`: the packer always sends
 * six elements and {@link encodeArg} maps an absent value to JSON
 * `null`, so a PACKED slot never arrives as `undefined`. A short envelope still
 * leaves the tail `undefined` (only hand-built test envelopes do that today),
 * which is why the leaf tests `delegateTransaction` for truthiness rather than
 * for `null`. The anchor slot has no receiver, and the deadline is only read
 * for a 1Click send. The seventh slot routes an explicitly armed E2E native byte authority.
 *
 * `trBytes` MUST stay a top-level element — {@link encodeArg} only recognizes a
 * `Uint8Array` at the top level, and a nested one would be JSON-mangled,
 * destroying the advice map that carries the co-signatures.
 */
export type GuardianPipelineArgs = [
  accountId: string,
  trBytes: Uint8Array,
  delegateTransaction: boolean | null,
  chainAnchorB64: string | null,
  oneClickDeadline: string | null,
  oneClickRequired: boolean | null,
  testAuthorizationKind?: 'send' | 'consume' | null,
  sepoliaExpiresAt?: number
];

/** Inverse of {@link encodeArg}. */
export function decodeArg(encoded: string): unknown {
  const tag = encoded.slice(0, 2);
  const body = encoded.slice(2);
  if (tag === 'b:') return b64ToBytes(body);
  if (tag === 's:') return JSON.parse(body);
  throw new Error(`decodeArg: unrecognized argument tag in "${encoded.slice(0, 8)}…"`);
}

/**
 * The DISTINGUISHING `name` of a thrown value, for
 * `OffscreenCallResponse.errorName` — see that field for why the class has to
 * cross at all.
 *
 * A plain `'Error'` reports `undefined`: it says nothing the SW can act on, and
 * omitting it keeps the reply envelope byte-identical to what an ordinary
 * failure produced before this field existed. Only a named subclass is worth
 * putting on the wire.
 */
export function errorNameOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  // The read is guarded because this runs inside the offscreen catch that builds
  // the reply: `name` can be an accessor on a foreign object, and a throw here
  // would escape before `sendResponse`, leaving the SW waiting on its deadline
  // instead of getting the failure it is owed.
  let name: unknown;
  try {
    name = Reflect.get(error, 'name');
  } catch {
    return undefined;
  }
  if (typeof name !== 'string' || name.length === 0 || name === 'Error') return undefined;
  return name;
}

/**
 * Rejection raised on the SW side when an offscreen op is torn down by the
 * per-op deadline kill (§3): the SW `closeDocument()`s the offscreen realm —
 * taking the wedged WASM call down with it — and rejects the in-flight op(s)
 * with this error. It is a *retryable* classification (§3.5): the op never
 * observably completed, so the caller may re-queue it.
 */
export class OperationAbortedError extends Error {
  readonly op_id: string;
  readonly reason: string;
  /** Closed facts about the abort for crash reports; never an id or a duration. */
  readonly facts?: OffscreenAbortFacts;

  constructor(op_id: string, reason: string, facts?: OffscreenAbortFacts) {
    super(`Offscreen operation ${op_id} aborted (${reason})`);
    this.name = 'OperationAbortedError';
    this.op_id = op_id;
    this.reason = reason;
    if (facts !== undefined) this.facts = facts;
  }
}

/** Which timer of the deadline-holding op fired: armed at dispatch, the write backstop, at start, or after a sign. */
export type OffscreenDeadlineTimer = 'dispatch' | 'backstop' | 'started' | 'resumed';

export const OFFSCREEN_TRANSPORT_REASONS = [
  'response_channel_closed',
  'context_invalidated',
  'no_receiver',
  'unknown'
] as const;
export type OffscreenTransportReason = (typeof OFFSCREEN_TRANSPORT_REASONS)[number];

export interface OffscreenAbortFacts {
  /** Whether the offscreen doc's signal that this op won its mutex had arrived; the signal can be dropped. */
  started: boolean;
  transportReason?: OffscreenTransportReason;
  /** For a deadline abort: whose deadline fired, which of its timers, and whether that op was a write. */
  deadline?: { owner: 'own' | 'collateral'; timer: OffscreenDeadlineTimer; killer: 'write' | 'read' };
}

/**
 * Narrow an unknown thrown value to an {@link OperationAbortedError} (a
 * deadline/close offscreen kill). Matches by prototype first and falls back to
 * the `name` tag so a value that lost its prototype (e.g. re-thrown across a
 * boundary) is still recognized. Used by the transaction-kill classifier to tell
 * a wedge-kill apart from other failures.
 */
export function isOperationAbortedError(error: unknown): error is OperationAbortedError {
  return (
    error instanceof OperationAbortedError ||
    (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'OperationAbortedError')
  );
}

export const OFFSCREEN_NATIVE_ASSET_EVENT = 'OFFSCREEN_NATIVE_ASSET_EVENT';
export type OffscreenNativeAssetEvent = {
  target: typeof SW_TARGET;
  type: typeof OFFSCREEN_NATIVE_ASSET_EVENT;
  id: string;
  scope: string;
};
