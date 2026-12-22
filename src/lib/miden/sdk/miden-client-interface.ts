import {
  Account,
  AccountFile,
  type AccountId,
  Address,
  type AssetVault,
  type AuthSecretKey,
  Endpoint,
  type ConsumableNoteRecord,
  exportStore,
  getWasmOrThrow,
  importStore,
  InputNote,
  InputNoteRecord,
  InputNoteState,
  MidenClient,
  Note,
  NoteDetails,
  NoteExportFormat,
  NoteFile,
  NoteQuery,
  NoteScript,
  type NoteInclusionProof,
  RpcClient,
  NoteType,
  type ProvenTransaction,
  type TransactionExecution,
  TransactionProver,
  TransactionRequest,
  TransactionResult,
  TransactionSummary,
  type GetKeyCallback,
  type InsertKeyCallback,
  type SignCallback,
  WasmWebClient
} from '@miden-sdk/miden-sdk/lazy';
import { Buffer } from 'buffer';
import Dexie from 'dexie';

import { isLikelyNetworkError } from 'lib/miden/activity/connectivity-classify';
import { clearConnectivityIssue, markConnectivityIssue } from 'lib/miden/activity/connectivity-state';
import { splitExecutedOutputNotes } from 'lib/miden/activity/fee-notes';
import { PublicError } from 'lib/miden/back/defaults';
import { isOffscreenAvailable, proveViaOffscreen } from 'lib/miden/back/offscreen-prover';
import {
  buildConsumeClaimRequestFromLink,
  buildCreateRedPacketRequest,
  type BuiltCreateRedPacketResult
} from 'lib/miden/claim-links/lifecycle';
import { importReconstructedPacketNote, reconstructPacketSlotForReclaim } from 'lib/miden/claim-links/transport';
import type { BuildClaimPacketCreateInput, IConsumeClaimPacketLink } from 'lib/miden/claim-links/types';
import { readGuardianDriftCommitment } from 'lib/miden/guardian/sync-account-read';
import { assertIgnoredInputNotesConsumed, EmptyIgnoredInputNotesError } from 'lib/miden/guardian/tip-execution';
import { assertSwapAccountBalance, getSwapFeeContextSync, type SwapFeeContext } from 'lib/miden/swap/balance';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import { UnpostablePrivateOrderError, unpostablePrivateOrderError } from 'lib/miden/swap/order-note-type';
import { computeSyncBackoffMs, monotonicNowMs } from 'lib/miden/sync-backoff';
import { ensureSdkWasmReady, isOtherNetworkGuardian } from 'lib/miden-chain/constants';
import {
  getEffectiveFeeFaucetId,
  getEffectiveNetworkName,
  getEffectiveNoteTransportUrl,
  getEffectiveProverUrl,
  getEffectiveRpcUrl
} from 'lib/miden-chain/effective-endpoints';
import { cacheScope } from 'lib/miden-chain/native-asset';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';
import { frozenMs, setRunningTimeout } from 'lib/mobile/background-time';
import {
  assertOneClickDeadline,
  assertOneClickFundingDeadlineMatches,
  isOneClickDeadlineError
} from 'lib/one-click/deadline';
import { isMobile } from 'lib/platform';
import { u8ToB64 } from 'lib/shared/helpers';
import type { AuthScheme, BalanceVaultSnapshotDto } from 'lib/shared/types';
import { annotateCrash, type CrashDiagnostics } from 'lib/telemetry/crash-diagnostics';
import { reportProve } from 'lib/telemetry/report-operation';
// Deep path, not the `lib/telemetry` barrel: the barrel re-exports
// `report-flow`, which imports `lib/miden/front` and drags React into the
// service-worker bundle. `guarantees.test.ts` asserts this.
import { createWalletSdkObserver } from 'lib/telemetry/sdk-observer';
import {
  annotateTransactionExecution,
  unobservedTransactionExecution
} from 'lib/telemetry/transaction-execution-diagnostics';
import { wasmStartupEvidence } from 'lib/telemetry/wasm-startup';
import { WalletType } from 'screens/onboarding/types';

import { applyAfterSubmit, orderNoteBytesOf, requestOrderOf, type RequestOrder } from './apply-after-submit';
import { COMMIT_WAIT_POLL_INTERVAL_MS, NoteExportType } from './constants';
import {
  attachmentOrderAndDepth,
  type ConsumableNoteDto,
  isStandardPayment,
  reduceConsumableNoteRecords
} from './consumable-notes';
import { DELEGATED_PROVE_TIMEOUT_MS } from './delegated-prove-timeout';
import { deriveGuardianColdKey, type DeriveGuardianColdSeed } from './derive-seed';
import { assertE2eTransactionsAllowed } from './e2e-write-policy';
import { buildGcSaleRequest } from './gc-sale-request';
import { decodeGuardianSummary, guardianResultCommitment } from './guardian-history';
import { NoGuardianAccountsFoundError } from './guardian-recovery-errors';
import {
  accountRefToSdk,
  buildConsumeTransactionRequest,
  buildPswapCreateRequest,
  buildSendTransactionRequest,
  canonicalWalletAccountId,
  getBech32AddressFromAccountId,
  walletAccountIdToSdk
} from './helpers';
import { getLocalProveTransport, proveInWorker, recordProveTiming } from './local-prove-transport';
import {
  assertWasmHoldCurrent,
  getCurrentWasmLockHold,
  retireWasmClientForCaughtTrap,
  withWasmLockWatchdogPaused,
  yieldWasmClientLock,
  type WasmLockHold
} from './miden-client';
import { buildNativeProverCallback } from './native-prover-mobile';
import { toNft, type NftAsset } from './nft-asset';
import { normalizedCommitment, noteDetailsCommitment } from './note-details-commitment';
import { beginProveAttempt } from './prove-telemetry';
import { readPswapOrderNote } from './pswap-order-note';
import {
  errorMessageParts,
  isAccountNotFoundOnChainError,
  isAlreadyConsumedError,
  isApplyAfterSubmitError,
  isKilledPipeline,
  isPipelineKillLink,
  isSubmitCrossingUnrecorded,
  isWasmTrap,
  markErrorBeforeSubmit,
  markLockEvictedError,
  readWasmHandle,
  rethrowTrapOrKill
} from './sdk-error-code';
import { clearSdkRecoveryStorePin as clearMainnetStorePin, pinSdkRecoveryStore, sdkStoreNameFor } from './store-name';
import { readSubmitEvidence } from './submit-evidence';
import { bindFeeFaucetClientScope, syncAndRecordFeeFaucet } from './sync-and-record-fee-faucet';
import { awaitTestConsumeAuthorization } from './test-consume-authorization';
import { awaitTestSendAuthorization } from './test-send-authorization';
import { observeTransactionExecutionRequest } from './transaction-execution-diagnostics';
import { isWasmClientPoisonedError, WasmClientPoisonedError, wasmClientGeneration } from './wasm-client-poison';
import { ConsumeTransaction, ITransactionStage, SendTransaction, StageDetail, SwapTransaction } from '../db/types';
// guardian/index is dynamic-imported inside the methods that use it and is never imported
// statically: miden-client-interface → guardian/index → sdk/miden-client → miden-client-interface
// is a module init cycle, and a static import deadlocks init_guardian_manager in the SW bundle
// (both sides' __esmMin wrappers await each other). guardian/account and guardian/native-http
// are statically imported and cycle-safe.
import {
  createGuardianAccount,
  hasSignerCommitment,
  insertGuardianAccountMonotonically,
  type CreatedGuardianKeys,
  type GuardianCreateKey,
  type PendingGuardianRegistration
} from '../guardian/account';
import { GuardianHistoryDataError } from '../guardian/history-errors';
import { withGuardianProbe } from '../guardian/native-http';
import { normalizeFalconHotSecretKeyHex } from '../guardian/private-key-pair';
import {
  assertRecoverySignerMatches,
  assertUndeployedStateFromSeed,
  judgeServedState,
  readAccountChainStates,
  readServedStateFacts,
  selectAdoptable,
  type ServedGuardianState,
  type ServedStateVerdict
} from '../guardian/recovery-verification';
import {
  type ConsumeRestriction,
  EXPIRATION_DELTA_BLOCKS,
  isPrivateNoteType,
  mayConsume,
  noteConsumeRestriction,
  reclaimDisabledP2ideTarget,
  resolveSendReclaimHeight
} from '../helpers';
import { WalletStorageUnavailableError } from '../storage-health';

/** Construct a lock/client-replacement poison error tagged as lock-evicted for pre-submit tracking. */
const evictedPoisonError = (message: string): WasmClientPoisonedError => {
  const error = new WasmClientPoisonedError('watchdog', new Error(message));
  markLockEvictedError(error);
  return error;
};

export interface GuardianAccountCreationResult {
  accountId: string;
  keys: CreatedGuardianKeys;
  // Guardian operator endpoint the account was registered with — persisted onto
  // the WalletAccount so runtime endpoint resolution is per-account.
  guardianEndpoint: string;
  // The pending registration phase 3 consumes.
  registration: PendingGuardianRegistration;
}

/**
 * One Guardian account discovered + adopted via lookup-based recovery. The
 * orchestrator does NOT rotate the hot signer at recovery time — the on-chain
 * hot pubkey's secret is unrecoverable, but the wallet defers replacement
 * until the user explicitly opts in (via the post-recovery banner on the
 * home view). Vault.spawn persists `coldSecretKeyHex` under
 * `accColdSecretKeyStrgKey(coldPublicKey)` and writes the WalletAccount
 * with `requiresHotKeyRotation: true` and no `hotPublicKey` — the rotation
 * flow (initiateReplaceHotKeyTransaction) generates the fresh hot key when
 * the user clicks the banner.
 */
export interface RecoveredGuardianAccount {
  accountId: string;
  hdIndex: number;
  coldPublicKey: string;
  coldSecretKeyHex: string;
  guardianWalletAuthScheme?: AuthScheme;
}

export type PreparedServedGuardianState = ServedGuardianState & {
  accountId?: string;
};

export interface PreparedGuardianSeedEntry {
  hdIndex: number;
  coldPublicKey: string;
  coldSecretKeyHex: string;
  coldSecretKey: AuthSecretKey;
  guardianWalletAuthScheme?: AuthScheme;
  state: PreparedServedGuardianState;
}

export interface PreparedGuardianSeedRecovery {
  guardianEndpoint: string;
  accountIds: string[];
  entries: PreparedGuardianSeedEntry[];
  dispose: () => void;
}

export interface PreparedGuardianHotKeyRecovery {
  guardianEndpoint: string;
  accountIds: string[];
  hotPublicKey: string;
  guardianWalletAuthScheme?: AuthScheme;
  states: PreparedServedGuardianState[];
  secretKey: AuthSecretKey;
  dispose: () => void;
}

export interface PreparedWalletSeedRecovery {
  walletType: WalletType;
  accountId: string;
  foundOnChain: boolean;
}

const MAX_RECOVERY_HD_INDEX = 20;
// Tolerate a few consecutive empty HD indices before concluding there are no
// more accounts — handles a non-contiguous index set or a transient empty
// guardian response, matching BIP-44 wallet gap-limit conventions.
const RECOVERY_GAP_LIMIT = 3;

/**
 * Feature flag: when true, local proving is dispatched to a
 * `chrome.offscreen` document with a wasm-bindgen-rayon thread pool
 * (~3.5× faster than the SW's single-threaded prove on a 10-core machine).
 *
 * **Default ON for desktop chrome builds** (vite.background.config.ts and
 * vite.extension.config.ts default the env to `'true'`). Mobile builds
 * (vite.mobile.config.ts) hardcode this to `'false'` because Capacitor /
 * WKWebView / Android WebView don't expose `chrome.offscreen` — the
 * runtime guard `isOffscreenAvailable()` would also fall through, but
 * fixing the build-time constant lets dead-code elimination drop the
 * offscreen import entirely from the mobile bundle.
 *
 * Opt out per-build (e.g. to bisect a regression suspected to live in
 * the offscreen path) with `MIDEN_USE_OFFSCREEN_PROVING=false`.
 */
const USE_OFFSCREEN_PROVING = process.env.MIDEN_USE_OFFSCREEN_PROVING === 'true';

/**
 * In-call retries of a private note send, for every client the wallet builds: none. The SDK
 * retries inside the client's serialized call, and a `retry-after` from the transport replaces
 * its backoff with no upper bound, so any retry leaves the WASM lock hold around a send
 * unbounded. At 0 a send is one attempt, bounded by the 10 s gRPC timeout, and the delivery
 * sweep (`transaction/note-delivery-sweep.ts`) owns every retry. A client without a transport
 * never sends, so it takes the same value.
 */
export const NOTE_TRANSPORT_MAX_RETRIES = 0;

export type MidenClientCreateOptions = {
  seed?: Uint8Array;
  /**
   * The SDK keystore callbacks, fixed at creation. Supplying any one of them
   * builds the client on the SDK's external keystore (the SDK's own IndexedDB
   * keystore is not used; a member left out is refused by name). The realm
   * singleton always does, passing trampolines that route to
   * `installRealmKeystore`'s callbacks. Its `getKey` slot is empty during normal
   * operation and installed only for an authenticated, mutex-held account-file
   * export; the offscreen document passes its reverse-IPC signer directly.
   */
  insertKeyCallback?: InsertKeyCallback;
  getKeyCallback?: GetKeyCallback;
  signCallback?: SignCallback;
  onConnectivityIssue?: () => void;
  /**
   * Override the SDK's Web-Worker shim (issue #260, slice 5, design §5.2).
   * Defaults to `!isMobile()` (the historical behavior). The offscreen document
   * passes `false` so its client runs on the doc's own multi-threaded main-thread
   * WASM instance (rayon pool) instead of a method-worker with an un-pooled
   * single-threaded instance — required for MT proving in-realm AND for the
   * keystore sign callback / `lastAuthError` to be reachable (both are
   * "meaningful only with `useWorker:false`" per the SDK).
   */
  useWorker?: boolean;
};

// Re-export the slice-4 consumable-note DTO from the interface too, so callers
// that already import note types from here get it in one place.
export type { ConsumableNoteAsset, ConsumableNoteDto } from './consumable-notes';

export type InputNoteDetails = {
  noteId: string;
  senderAccountId: string | undefined;
  assets: FungibleAssetDetails[];
  /** The note's NFTs, read by the dApp consume preview, never sent to a dApp (like `restriction`). */
  nonFungibleAssets: NftAsset[];
  noteType: NoteType | undefined;
  nullifier: string;
  state: InputNoteState;
  /** Who alone can consume the note, when its script settles that; read by the dApp consume guard, never sent to a dApp. */
  restriction?: ConsumeRestriction;
  /** True only for a standard P2ID or P2IDE script. Used by the wallet consume guard. */
  standardPayment?: boolean;
};

export type FungibleAssetDetails = {
  amount: string;
  faucetId: string;
};

/** What {@link MidenClientInterface.getDetailsCommitmentMatches} finds among the candidates for each commitment. */
export type DetailsCommitmentMatches = {
  /** The matching candidate records that reduce to note details. */
  notes: InputNoteDetails[];
  /** The matching candidates that cannot yet be reduced: imported from details alone, not committed by a sync. */
  uncommitted: number;
};

function reduceInputNoteDetails(note: InputNoteRecord): InputNoteDetails[] {
  // A partial (metadata-less) record has no note ID, and, since 0.15
  // nullifiers fold in metadata, no nullifier either. It cannot be
  // displayed or consumed, so skip it until sync completes it.
  const noteId = note.id();
  const nullifier = note.nullifier();
  if (!noteId || !nullifier) {
    return [];
  }
  const assets = note
    .details()
    .assets()
    .fungibleAssets()
    .map(asset => ({
      amount: asset.amount().toString(),
      faucetId: getBech32AddressFromAccountId(asset.faucetId())
    }));
  const noteMet = note.metadata();
  const restriction = noteConsumeRestriction(note);
  return [
    {
      noteId: noteId.toString(),
      noteType: noteMet?.noteType(),
      senderAccountId: noteMet ? getBech32AddressFromAccountId(noteMet.sender()) : undefined,
      nullifier,
      state: note.state(),
      assets,
      nonFungibleAssets: note.details().assets().nonFungibleAssets().map(toNft),
      standardPayment: isStandardPayment(note.details()),
      ...(restriction !== undefined && { restriction })
    }
  ];
}

/**
 * What the local store knows about a submitted transaction's fate. Only
 * `'committed'` and `'discarded'` are verdicts; see
 * {@link MidenClient.getTransactionCommitState} for what each one licenses a
 * caller to do.
 */
export type TransactionCommitState = 'committed' | 'discarded' | 'pending' | 'not-found';

/**
 * One public-backfill op's outcome. The two "come back for more" signals are
 * mutually exclusive:
 *
 * `saturated` — the BLOCK RANGE was too big for one op; retry it as halves.
 * `nextNoteOffset` — the range was fine but held more notes than one op imports;
 * re-offer the SAME range starting at this note index. Absent means finished.
 */
export type RecoveryRangeResult = {
  imported: number;
  failures: number;
  saturated: boolean;
  nextNoteOffset?: number;
};

/**
 * Whether the client this callback belongs to is still live. Shared by
 * reference between `MidenClientInterface` and the keystore callbacks it hands
 * the SDK, because those callbacks are built inside `create()` before the
 * instance exists.
 */
export interface ClientLiveness {
  disposed: boolean;
}

/**
 * A caller-supplied post-await liveness re-check (#788), for the reads whose
 * reach-through happens INSIDE this class rather than at the call site.
 *
 * The rule is "re-check ownership before every WASM call that follows a parking
 * await", and the call site can only apply it either side of the whole method —
 * useless when the second borrow is a `.serialize()` or a `.metadata()` this
 * class makes between two of its own awaits. Passing the check in lets the
 * offscreen dispatch guard those the same way it guards the reductions it does
 * itself, without this module having to know what a WASM lock hold is.
 *
 * Defaults to a no-op ONLY for the callers that genuinely have no hold to check
 * against — a test double, or a read taken outside a lock. It is deliberately
 * NOT the shape of the shipping paths: `midenClientProxy` forwards the check on
 * its inline branch, which is the mobile, desktop, Firefox and flag-off route,
 * so leaving the parameter off there would have made this guard reachable only
 * from the offscreen document.
 *
 * A callee with more than one re-check passes each one's `step` (named after the
 * await it follows), and the caller forwards it into its own label, so an
 * eviction message says which await parked.
 */
export type AssertLive = (step?: string) => void;

/** What `buildPswapConsumeRequest` fills: a public PSWAP note the node holds, with this account's own vault. */
export interface PswapConsumeRequestInputs {
  /** The note to fill, read on the node: this client never tracked it. */
  noteId: string;
  /** The requested-asset amount this account pays into the note, in base units. */
  fillAmount: bigint;
  /** The account the note's storage must name as creator; any other note is refused. */
  creatorAccountId: string;
}

/** The result of one import of an Unverified swap note (`verifyUnverifiedSwapNotes`). */
export interface SwapNoteVerification {
  noteId: string;
  /** The order id that the note's PSWAP attachment names. */
  orderId: string;
  /** True when the note is now Committed (it can be consumed) or consumed. */
  verified: boolean;
  /** The message of an import that failed. */
  error?: string;
}

/** The result of one single-note verification step (`verifyUnverifiedSwapNotes`). */
export interface SwapNoteVerificationStep {
  result: SwapNoteVerification | null;
  /** True when at least one more matching unskipped payback note remains in the unverified listing. */
  hasMore: boolean;
}

export interface PswapCancelRequestOptions {
  /**
   * Read the order note from the node when this client's output-note store has no record of it: the order was placed
   * on another device and reached this one through Guardian history recovery (#1487).
   */
  allowNodeNote?: boolean;
  /**
   * The order note as the swap row keeps it (`extraInputs.orderNoteBytes`), used when this client's output-note store
   * has no record of the note. For a private order the node holds no body, so these bytes are the only other source.
   */
  orderNoteBytes?: Uint8Array;
}

/**
 * The row's saved order note, or undefined when there are no bytes or they do not decode. The decode builds a
 * standalone object and does not call the client. A trap or a kill leaves as itself; any other failure means the
 * bytes cannot serve the cancel, so the caller goes on to its other sources.
 */
function decodeOwnOrderNote(orderNoteBytes: Uint8Array | undefined, noteId: string): Note | undefined {
  if (orderNoteBytes === undefined) return undefined;
  try {
    return Note.deserialize(orderNoteBytes);
  } catch (error) {
    rethrowTrapOrKill(error);
    console.warn('[buildPswapCancelRequest] the saved order note does not decode', noteId, error);
    return undefined;
  }
}

const noAssertLive: AssertLive = () => {};

/** A leaf's stage stamp; the 'submitting' call carries the evidence read just before the submit (#1081). */
type LeafStage = (stage: ITransactionStage, detail?: StageDetail) => Promise<void> | void;

/** What a staged submit carries besides its execution. */
interface StagedSubmit {
  /** Runs just before the submit; a throw stops the write before it. */
  beforeSubmit?: () => void;
  /**
   * A swap's order, read off its request before the execute, for the 'submitting' stamp's evidence and the landed facts
   * (`applyAfterSubmit`).
   */
  requestOrder?: RequestOrder;
  /** A swap's order note in base64, read off its request before the execute, for the 'submitting' stamp's crossing. */
  orderNoteB64?: string;
}

/** The SDK's `_withInnerWebClient` escape hatch, which its types do not declare. */
interface InnerClientAccess {
  _withInnerWebClient<T>(fn: (inner: WasmWebClient) => Promise<T>): Promise<T>;
}

function hasInnerClientAccess(client: object): client is InnerClientAccess {
  return '_withInnerWebClient' in client && typeof client._withInnerWebClient === 'function';
}

/**
 * A keystore member the creator left out (#878): the SDK's type makes all three
 * mandatory, so the slot is filled with a refusal that names the member rather
 * than left `undefined` to fail as a TypeError on its first use.
 */
function refuseKeystoreMember(name: 'getKey' | 'insertKey' | 'sign') {
  return async (): Promise<never> => {
    throw new Error(`${name} requested on a client created with no ${name} callback`);
  };
}

/**
 * Bracket a keystore sign callback with a WASM-lock-watchdog pause (issue
 * #775): the sign fires from inside the SDK mid-execute, while the caller's
 * `withWasmClientLock` hold is live, and can wait as long as the user takes to
 * authenticate. Wall-clock spent signing must not count against the watchdog
 * ceiling.
 *
 * Skipped once this client is disposed, which is the corpse case. Recovery
 * disposes or marks the client before releasing the mutex, so a sign firing from a
 * disposed client belongs to an evicted flow whose lock now belongs to somebody
 * else — and since the pause cannot be attributed to a hold (the callback is
 * built per client, not per hold, so it can only ever pause "whoever holds the
 * mutex"), pausing here would silence the innocent new holder's watchdog for as
 * long as the corpse's prompt sits unanswered, re-wedging the lock with the
 * backstop switched off.
 */
function wrapSignWithWatchdogPause(sign: SignCallback, liveness: ClientLiveness): SignCallback {
  return async (publicKey, signingInputs) =>
    liveness.disposed
      ? sign(publicKey, signingInputs)
      : withWasmLockWatchdogPaused(async () => sign(publicKey, signingInputs));
}

/**
 * Resolves note bytes to a {@link NoteFile} for import.
 *
 * The import path consumes a serialized `NoteFile`, but callers (notably a dApp's
 * `ConsumeTransaction` `noteBytes`, whose type is just `Uint8Array` with no
 * documented format) commonly pass a serialized `Note` — the natural output of
 * `note.serialize()`. Both are accepted: a `NoteFile` is used directly, and a
 * bare `Note` is wrapped into a `NoteFile` (the `NoteDetails` variant, matching
 * what `NoteFile.fromInputNote` produces when no inclusion proof is available).
 * Bytes that are neither raise a clear, actionable error instead of the opaque
 * `notefile deserialization failed: invalid utf-8 sequence...` that surfaces when
 * `Note` bytes are fed straight into `NoteFile.deserialize`.
 *
 * The wrapped variant is the `NoteDetails` one, so the note is stored as
 * `Expected` until a sync commits it — and it is wrapped with the note's REAL
 * tag (`metadata().tag()`), because that tag is the only thing that can commit
 * it. `client.notes.import` resolves an expected note by asking the node for the
 * notes carrying the file's tag between its after-block hint and the chain tip,
 * and it subscribes the client to that tag for later syncs. On 0.16
 * `NoteFile.fromNoteDetails` — what this used to call — is documented as using
 * "a zero-valued sync hint": it asks for tag 0 instead of the note's own tag, so
 * the node returns nothing for it and an already-committed private note stayed
 * `Expected` forever (absent from the claimable list, never consumable), leaving
 * a dead tag-0 subscription riding every later sync request. Block 0 is the after-block hint because a bare
 * `Note` carries no block information; scanning from genesis is slower than a
 * real hint but correct.
 */
function deserializeNoteFileOrNote(noteBytes: Uint8Array): NoteFile {
  try {
    return NoteFile.deserialize(noteBytes);
  } catch (noteFileError) {
    // A trap or a kill (an eviction, a terminated client) is the client's, not the bytes': no fallback call on it, and
    // importNoteBytes retires a trap.
    if (isClientFault(noteFileError)) throw noteFileError;
    let note: Note;
    try {
      note = Note.deserialize(noteBytes);
    } catch (noteError) {
      if (isClientFault(noteError)) throw noteError;
      const noteFileDetail = noteFileError instanceof Error ? noteFileError.message : String(noteFileError);
      const noteDetail = noteError instanceof Error ? noteError.message : String(noteError);
      throw new Error(
        'importNoteBytes: bytes are neither a serialized NoteFile nor a serialized Note ' +
          `(NoteFile parse error: ${noteFileDetail}; Note parse error: ${noteDetail}). ` +
          'Pass noteFile.serialize() or note.serialize().'
      );
    }
    return NoteFile.fromExpectedNote(new NoteDetails(note.assets(), note.recipient()), note.metadata().tag(), 0);
  }
}

function isClientFault(error: unknown): boolean {
  return error instanceof WebAssembly.RuntimeError || isPipelineKillLink(error);
}

/**
 * For a catch that counts a failure and moves on: a trap retires the client through the hold and ends the batch, and
 * a kill (an eviction, a terminated client) ends it too, so nothing runs on that client afterwards and every remaining
 * item is not failed against it. Anything else is left to the catch.
 */
function rethrowClientFault(error: unknown, hold: WasmLockHold): void {
  if (error instanceof WebAssembly.RuntimeError) {
    retireWasmClientForCaughtTrap(hold, error);
    throw error;
  }
  if (isPipelineKillLink(error)) throw error;
}

/** The host of an endpoint, for a log line: an RPC URL may carry a key in its path or query. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '<unparsable endpoint>';
  }
}

/** The realm reader slot: see {@link getRealmReaderClient}. */
type RealmReader = {
  generation: number;
  rpcUrl: string;
  feeFaucetId: string | undefined;
  client: Promise<WasmWebClient>;
  /** Consecutive failed builds for this generation, URL and fee faucet. */
  failures: number;
  /** When a failed entry's window ends and the next build may start; unset while pending or built. */
  retryAtMs?: number;
  /** Set once this build has produced a reader, which replacing it strands. */
  built?: true;
};
let realmReader: RealmReader | undefined;

export function useSdkRecoveryStore(rpcUrl: string, usesCedarStore: boolean): void {
  pinSdkRecoveryStore(rpcUrl, usesCedarStore);
  // An in-flight operation can still own the displaced reader.
  realmReader = undefined;
}

export function clearSdkRecoveryStorePin(): void {
  clearMainnetStorePin();
  realmReader = undefined;
}

/**
 * The ONE raw reader client each realm uses (issue #868): the consumability
 * read and the guardian PSWAP request build both go through it.
 *
 * It used to be a throwaway per call: `WasmWebClient.createClient` per read and
 * `terminate()` in a `finally`. Before web-sdk 0.17.3 `terminate()` released
 * nothing for a client built without a worker, so every read stranded a
 * wasm-bindgen client and an IndexedDB connection - on each sync alarm on the
 * extension, on each 5 s claimable-notes poll on mobile and desktop - and the
 * extension renderer died of OOM after 55 hours. Since 0.17.3 `terminate()`
 * releases such a client and its hold on the IndexedDB store once the calls
 * queued on it settle; a read that never settles still holds its client, so
 * the bound stays one reader per realm rather than one per read.
 *
 * It is keyed on what makes it stale, not on the MidenClientInterface:
 * - the client generation, bumped by every lock-recovery replacement in this
 *   realm and by the extension SW's pre-wallet endpoint reset;
 * - the effective RPC URL, the ONLY rebuild trigger after an endpoint change in
 *   the offscreen document and on mobile and desktop, none of which bump the
 *   generation (the SW sees a new URL only at start-up or through a reset
 *   that bumps it). It is not redundant;
 * - the fee faucet it is built with, which an E2E injection or a developer
 *   override can change while the URL stays (#1482).
 * Each successful rebuild strands the previous reader: one per client
 * replacement or endpoint change, not one per read. A build that fails is
 * terminated by the SDK's `createClient` (since 0.17.3), so it strands
 * nothing, but a failed entry still stays in the slot and answers with its
 * error until its window ends, so the node is not asked again on every read:
 * the sync breaker's backoff for an ordinary failure (30 s doubling to a 5 min
 * cap) for that generation and URL, never the 30 min fuse, which is for a call
 * that never answered. Such failures are rare: a store that already holds
 * genesis builds with no network call, so only a fresh store with the node
 * unreachable, or an IndexedDB error, fails a build. A replacement or a
 * repoint builds at once.
 *
 * It stays a separate client on purpose. Reading through the main client's
 * `_withInnerWebClient` would leave an evicted read's window open on the client
 * a yielded write resumes into, and that write's submit would run inline beside
 * it - a double borrow.
 *
 * Callers hold the realm's WASM lock, as every WASM hold does, and re-check that
 * hold on BOTH sides of this call: immediately before it (after any earlier
 * await), because an eviction has already released the lock and bumped the
 * generation, so a dead flow would otherwise build its successor's reader; and
 * after it resolves, because the first build can park on a genesis fetch and a
 * dead flow must not make a WASM call on the reader it acquired. The
 * guardian PSWAP build does both; getConsumableNotes does both through the
 * assertLive its caller supplies.
 */
export function getRealmReaderClient(): Promise<WasmWebClient> {
  const generation = wasmClientGeneration();
  const rpcUrl = getEffectiveRpcUrl();
  const feeFaucetId = getEffectiveFeeFaucetId();
  const cached = realmReader;
  const sameKey =
    cached !== undefined &&
    cached.generation === generation &&
    cached.rpcUrl === rpcUrl &&
    cached.feeFaucetId === feeFaucetId;
  // A pending or built reader is shared; a failed one answers with its own error until its window ends.
  if (cached && sameKey && (cached.retryAtMs === undefined || monotonicNowMs() < cached.retryAtMs)) {
    return cached.client;
  }
  // `useWorker` is pinned to `false` (the SDK's 6th positional parameter, default
  // `true`). Only the MV3 service worker lacks `Worker`: in the offscreen document,
  // mobile WebViews and the desktop webview the default would spawn a Web Worker
  // and a SECOND WASM instance. `false` still yields a distinct wasm-bindgen
  // client object, which is what keeps this read off the main client.
  const reason = !cached
    ? 'first build'
    : sameKey
      ? 'backoff window ended'
      : [
          cached.generation !== generation ? 'client replaced' : '',
          cached.rpcUrl !== rpcUrl ? 'endpoint changed' : '',
          cached.feeFaucetId !== feeFaucetId ? 'fee faucet changed' : ''
        ]
          .filter(part => part !== '')
          .join(' and ');
  console.log(
    `[realm-reader] building the reader (${reason}) for generation ${generation} at ${hostOf(rpcUrl)}` +
      (cached
        ? `${cached.built ? ' - it strands the previous reader' : ' - replacing the previous build'} ` +
          `(generation ${cached.generation} at ${hostOf(cached.rpcUrl)})`
        : '')
  );
  const entry: RealmReader = {
    generation,
    rpcUrl,
    feeFaucetId,
    // The 4th parameter is the store: the reader reads the same store as the realm's client.
    client: sdkStoreNameFor(rpcUrl).then(storeName =>
      WasmWebClient.createClient(rpcUrl, undefined, undefined, storeName, undefined, false, undefined, feeFaucetId)
    ),
    failures: cached && sameKey ? cached.failures : 0
  };
  realmReader = entry;
  // Registered before any caller awaits, so the window is set by the time one sees the rejection. It stamps only
  // this entry: a stale build can never touch the reader that replaced it.
  const where = `for generation ${generation} at ${hostOf(rpcUrl)}`;
  entry.client.then(
    () => {
      entry.built = true;
      if (entry.failures > 0) {
        console.log(`[realm-reader] build ${where} succeeded (failed builds before it: ${entry.failures})`);
      }
    },
    (error: unknown) => {
      annotateCrash(error, {
        operation: 'sdk_initialize',
        stage: 'client_create',
        workerMode: 'disabled',
        clientRole: 'realm_reader'
      });
      entry.failures += 1;
      const windowMs = computeSyncBackoffMs(entry.failures);
      entry.retryAtMs = monotonicNowMs() + windowMs;
      // The stamp is unconditional on purpose: the lookup reads an unstamped entry as pending or built, and a build
      // whose URL moved away and back before any read is its key's entry again. The window is named only while the
      // build still governs its key; a replaced build, or one whose generation moved, is rebuilt on the next read.
      const governs =
        realmReader === entry &&
        wasmClientGeneration() === generation &&
        getEffectiveRpcUrl() === rpcUrl &&
        getEffectiveFeeFaucetId() === feeFaucetId;
      const outcome = governs
        ? `failed (${entry.failures} in a row) - next build in ${Math.round(windowMs / 1000)}s`
        : 'failed after the reader moved on to another client or endpoint';
      console.warn(`[realm-reader] build ${where} ${outcome}`, error);
    }
  );
  return entry.client;
}

/**
 * Single AST call site for `sdk.MidenClient.createMock(` in wallet source so
 * `store-clients.test.ts` continues to observe exactly one mock-client opener.
 */
async function createMockSdkClient(
  options?: Parameters<typeof MidenClient.createMock>[0],
  onBeforeCreate?: () => void
): Promise<MidenClient> {
  const sdk = await import('@miden-sdk/miden-sdk/lazy');
  onBeforeCreate?.();
  return await sdk.MidenClient.createMock(options);
}

function connectivityLookupError(cause: unknown): never {
  rethrowTrapOrKill(cause);
  if (cause instanceof PublicError) throw cause;
  const reason = cause instanceof Error ? cause.message : String(cause);
  throw new PublicError(
    'Could not reach the Miden network to look up your account. Your recovery phrase is fine. ' +
      `Please check your connection and try restoring again. Details: ${reason}`
  );
}

export class MidenClientInterface {
  client: MidenClient;
  network: string;

  private constructor(
    client: MidenClient,
    network: string,
    liveness: ClientLiveness = { disposed: false },
    private readonly scope = cacheScope()
  ) {
    this.client = client;
    this.network = network;
    this.liveness = liveness;
    bindFeeFaucetClientScope(client, scope);
  }

  static async create(options: MidenClientCreateOptions = {}) {
    const network = getEffectiveNetworkName();
    const scope = cacheScope();

    const mock = process.env.MIDEN_USE_MOCK_CLIENT === 'true';
    const useWorker = mock ? false : (options.useWorker ?? !isMobile());
    let stage: CrashDiagnostics['stage'] = mock ? 'mock_import' : 'client_create';
    try {
      if (mock) {
        const mockClient = await createMockSdkClient({ seed: options.seed }, () => {
          stage = 'mock_create';
        });
        return new MidenClientInterface(mockClient, 'mock', { disposed: false }, scope);
      }

      const hasKeystore = !!(options.getKeyCallback || options.insertKeyCallback || options.signCallback);
      // Shared with the instance below so `free()` can switch the sign wrapper's
      // watchdog pause off - see wrapSignWithWatchdogPause.
      const liveness: ClientLiveness = { disposed: false };

      // Every endpoint is read before the store check awaits, so one build never mixes two networks' endpoints.
      const rpcUrl = getEffectiveRpcUrl();
      const noteTransportUrl = getEffectiveNoteTransportUrl();
      const feeFaucetId = getEffectiveFeeFaucetId();
      const proverUrl = getEffectiveProverUrl();
      const storeName = await sdkStoreNameFor(rpcUrl);
      const { reportSdkStorageFailure } = await import('./storage-recovery-bridge');
      const storageRecovery = {
        indexedDb: {
          durability: 'strict' as const,
          onFailure: (failure: unknown) => {
            if (!liveness.disposed) void reportSdkStorageFailure(failure);
          }
        }
      };
      const midenClient = await MidenClient.create({
        ...storageRecovery,
        rpcUrl,
        ...(storeName ? { storeName } : {}),
        noteTransportUrl,
        noteTransportMaxRetries: NOTE_TRANSPORT_MAX_RETRIES,
        seed: options.seed,
        keystore: hasKeystore
          ? {
              getKey: options.getKeyCallback ?? refuseKeystoreMember('getKey'),
              insertKey: options.insertKeyCallback ?? refuseKeystoreMember('insertKey'),
              // A sign round-trip can block indefinitely on the user (Face ID,
              // an unlock prompt) while the WASM lock is held - pause the lock
              // watchdog for its duration so a slow sign is never mistaken for
              // a wedge (issue #775; mirrors the offscreen write deadline's
              // sign pause in miden-client-proxy.ts).
              sign: options.signCallback
                ? wrapSignWithWatchdogPause(options.signCallback, liveness)
                : refuseKeystoreMember('sign')
            }
          : undefined,
        feeFaucetId,
        proverUrl,
        // On mobile (Capacitor / WKWebView / Android WebView) we MUST opt out
        // of the SDK's Web-Worker shim. Two independent reasons:
        //
        // 1. The shim spawns a worker that owns its own WASM instance and
        //    runs every client method (including `syncState()`) inside the
        //    worker - and WKWebView Workers cannot do gRPC-web fetch
        //    (documented in `mobile-wasm-main-thread.md` memory). The shim
        //    hangs sync, `lastSyncedAt` freezes, no consumable notes ever
        //    surface. Empirically: run 25779923813 saw `isSyncing: true`
        //    with `msSinceLastSync: 184s` at failure time. See PR #240.
        //
        // 2. We hand the SDK a `CallbackProver` that routes prove calls
        //    through the native Rust prover via a Capacitor plugin. The
        //    shim serializes the prover via `.serialize()` - a format with
        //    no encoding for the callback variant - and silently downgrades
        //    it to `"local"`, running an in-worker WASM ST prover and
        //    bypassing the native bridge. Opt out so the callback survives.
        //
        // The `useWorker` option lands in `@miden-sdk/miden-sdk@0.14.9`
        // (web-sdk PR #149). Default `!isMobile()`; the offscreen document
        // overrides to `false` (issue #260, slice 5, design §5.2 - see
        // MidenClientCreateOptions.useWorker).
        useWorker,
        // One observation per client operation, naming the method and its
        // duration. Registration is process-wide inside the SDK, so a second
        // client replaces the first one's sink - harmless here, since the
        // observer is stateless and every client registers the same behavior.
        // The high-fidelity channel is opt-in at construction and is not asked
        // for; see the module comment on `lib/telemetry/sdk-observer`.
        observer: createWalletSdkObserver()
      });

      return new MidenClientInterface(midenClient, network, liveness, scope);
    } catch (error) {
      annotateCrash(error, {
        operation: 'sdk_initialize',
        stage,
        workerMode: useWorker ? 'enabled' : 'disabled',
        ...(stage === 'client_create' ? { clientRole: 'primary' } : {}),
        ...wasmStartupEvidence(error, { fromWorker: useWorker && stage === 'client_create' })
      });
      throw error;
    }
  }

  static fromClient(client: MidenClient, network: string) {
    return new MidenClientInterface(client, network);
  }

  free() {
    this.liveness.disposed = true;
    this.client.terminate();
  }

  /**
   * Mark this client as no longer trustworthy WITHOUT terminating it (issue
   * #775). For a realm that keeps its own client and deliberately does not
   * `free()` a displaced one — the offscreen document, where a dispatch that
   * yielded the mutex resumes on its captured reference — so that the
   * corpse-detecting guards (`yieldLockUnlessDisposed`,
   * `wrapSignWithWatchdogPause`) still fire on the client recovery just
   * declared poisoned. Without this, dropping the module-local reference hides
   * the client from future callers but leaves every flow already holding it
   * looking like a healthy owner.
   */
  markPoisoned() {
    this.liveness.disposed = true;
  }

  /**
   * Flipped by `free()` — see `yieldLockUnlessDisposed` and
   * `wrapSignWithWatchdogPause`. An object rather than a boolean field because
   * the keystore callbacks handed to the SDK are built before the instance
   * exists and need to observe the same flag.
   */
  private readonly liveness: ClientLiveness;

  /**
   * Disposed by `free()`, or marked poisoned by recovery (issue #775). Public
   * for callers that resolved a client BEFORE taking the WASM lock: recovery
   * runs from a timer and an error listener, so a reference captured outside the
   * lock can be dead by the time the lock is held. Re-resolve when this is true
   * rather than calling into a corpse.
   */
  get isDisposed(): boolean {
    return this.liveness.disposed;
  }

  /**
   * `yieldWasmClientLock`, unless this client has been disposed (issue #775).
   * Lock recovery always disposes it — or, when the evicted holder still has a
   * live reference, marks it poisoned, which flips the same flag without freeing
   * WASM memory out from under a running call — BEFORE releasing the mutex, so a
   * disposed `this` marks the running flow as an evicted corpse — the lock it
   * thinks it holds now belongs to someone else, and yielding would release
   * that innocent holder's lock into a concurrent WASM call. Run the operation
   * without touching the mutex instead; the flow fails loudly at its next call
   * against the terminated client.
   */
  private yieldLockUnlessDisposed<T>(operation: () => Promise<T>): Promise<T> {
    if (this.isDisposed) return operation();
    return yieldWasmClientLock(operation);
  }

  async createMidenWallet(walletType: WalletType, seed?: Uint8Array, auth?: AuthScheme): Promise<string> {
    if (walletType === WalletType.Guardian) {
      // Every caller runs this inside a vault hold, and a Guardian creation's guardian calls
      // run outside one (#1207): a Guardian account is created with createGuardianMidenWallet,
      // whose callers fetch the key before their hold and register after it.
      throw new Error('A Guardian account is created with createGuardianMidenWallet, not createMidenWallet');
    }

    const isPublic = walletType === WalletType.OnChain;
    const wallet: Account = await this.client.accounts.create({
      storage: isPublic ? 'public' : 'private',
      seed,
      // Forward `auth` only when explicitly set so the SDK default (still
      // Falcon, matching the historical wallet default) governs any
      // path that hasn't been migrated to choose a scheme.
      ...(auth ? { auth } : {})
    });
    return getBech32AddressFromAccountId(wallet.id());
  }

  /**
   * Create a 3-key Guardian account. Returns the account ID alongside the hot
   * ciphertext + cold secret-key bytes the wallet must persist (vault wraps
   * both before writing them to storage), plus the pending `registration` to
   * run after this hold ends. The caller fetched `createKey` (via
   * `fetchGuardianCreateKey`) before taking its hold, so its guardian 429 wait
   * does not park inside it (#1207); the caller registers `registration`
   * afterwards, via `registerGuardianAccount`, outside the hold too.
   * `assertLive` is the caller's hold re-check, forwarded to
   * createGuardianAccount, whose account build runs inside that hold.
   */
  async createGuardianMidenWallet(
    coldSeed: Uint8Array | undefined,
    createKey: GuardianCreateKey,
    assertLive: AssertLive = noAssertLive
  ): Promise<GuardianAccountCreationResult> {
    const {
      account,
      keys,
      guardianEndpoint: usedEndpoint,
      registration
    } = await createGuardianAccount(this.client, createKey, coldSeed, assertLive);
    return {
      accountId: getBech32AddressFromAccountId(account.id()),
      keys,
      guardianEndpoint: usedEndpoint,
      registration
    };
  }

  async importMidenWallet(accountBytes: Uint8Array): Promise<string> {
    const accountFile = AccountFile.deserialize(accountBytes);
    const wallet: Account = await this.client.accounts.import({ file: accountFile });
    return getBech32AddressFromAccountId(wallet.id());
  }

  async exportAccountFile(accountPublicKey: string, assertLive: AssertLive = noAssertLive): Promise<Uint8Array> {
    const accountId = canonicalWalletAccountId(accountPublicKey);
    const accountFile = await this.client.accounts.export(accountId);
    try {
      assertLive('after account export');
      // Bounded on BOTH sides. Zero means the export produced a file that cannot restore the
      // account. More than one means it folded in a key the user never acknowledged exporting -
      // the vault reader refuses the commitments it can name, and this is the backstop for the
      // ones it cannot.
      const keyCount = accountFile.authSecretKeyCount();
      if (keyCount !== 1) {
        // PublicError, not Error: Vault.withError replaces any other error with its generic
        // 'Failed to export account file', and these two are the security-relevant reasons an
        // export was refused. A bare Error loses them at that boundary.
        throw new PublicError(
          keyCount === 0
            ? 'Account file does not contain an authentication secret key'
            : `Account file contains ${keyCount} authentication secret keys, expected exactly one`
        );
      }
      return accountFile.serialize();
    } finally {
      // Never unguarded: this runs on the path assertLive may just have proved abandoned, where the
      // handle is borrowed from a client somebody else now owns. A throw here would replace the
      // error that is unwinding - including a WasmClientPoisonedError, whose identity the lock's
      // kill classifiers depend on - with a cleanup failure.
      try {
        accountFile.free();
      } catch (freeError) {
        console.error('[exportAccountFile] could not free the account file:', freeError);
      }
    }
  }

  async importPublicMidenWalletFromSeed(seed: Uint8Array, auth?: AuthScheme) {
    // The SDK reconstructs the account from `seed` + `auth` (default Falcon
    // when omitted). For the wallet's mnemonic-restore path the caller
    // imports under the one current auth scheme to find whether the account
    // exists on chain - see `Vault.spawn`. Forwarding `auth` only when
    // explicitly provided keeps any other call site behaving exactly as
    // before.
    const account = await this.client.accounts.import({
      seed,
      ...(auth ? { auth } : {})
    });
    return getBech32AddressFromAccountId(account.id());
  }

  async importAccountBySeed(seed: Uint8Array): Promise<string> {
    return await this.importPublicMidenWalletFromSeed(seed);
  }

  /**
   * Discover and adopt all Guardian accounts authorized by the cold keys
   * derived from `mnemonic` against `guardianEndpoint`. Iterates HD indices
   * 0..MAX-1 and stops after RECOVERY_GAP_LIMIT consecutive empty indices (so a
   * small gap doesn't silently drop later accounts).
   *
   * Every served account is checked before anything is restored: its recovery
   * (cold) signer slot must be the key the phrase derives at the index it was
   * found under. The whole scan completes first, and only then is each match
   * adopted locally (decoded into the WASM client, its cold key registered in the
   * keystore), so a single refusal restores nothing. The hot signer is NOT
   * rotated here, because the on-chain hot pubkey's secret is unrecoverable.
   * Rotation is mandatory before the account can sign: the persisted
   * WalletAccount is flagged `requiresHotKeyRotation: true` and carries no
   * `hotPublicKey` until initiateReplaceHotKey completes.
   *
   * The orchestrator acquires the WASM client mutex granularly per op, so
   * callers must NOT hold the outer lock.
   *
   * @param deriveColdSeed - Sync closure returning the HD-derived cold seed
   *   for a given index. Supplied by Vault.spawn so the BIP-39 / HD-path
   *   logic stays out of this module (avoids a vault → miden-client-interface
   *   import cycle).
   * @param guardianEndpoint - Operator the lookup is scoped to. Must match
   *   the endpoint the account was originally registered with — account IDs
   *   are content-hash bound to the guardian pubkey baked into storage.
   */
  private freeWasmKeySafely(key: AuthSecretKey): void {
    if (this.isDisposed) return;
    try {
      (key as { free?: () => void }).free?.();
    } catch {
      // Best-effort cleanup when abandoning prepared WASM keys.
    }
  }

  /**
   * Read-only Genesis commitment lookup verifying the Miden node is reachable
   * before destructive restore wipes existing wallet state.
   */
  async checkNodeReachable(): Promise<void> {
    const { createNodeReads } = await import('../transaction/reconcile-reads');
    const reads = await createNodeReads();
    const commitment = await reads.blockCommitment(0);
    if (!commitment) {
      throw new Error('Could not reach the Miden network');
    }
  }

  /**
   * Pre-commit seed recovery preparation for OnChain and OffChain wallets:
   * derives the deterministic account ID in memory via an ephemeral mock client
   * without mutating MidenClientDB, then performs read-only node reachability /
   * chain discovery outside the WASM client lock.
   */
  async prepareWalletSeedRecovery(
    walletType: WalletType,
    seed: Uint8Array,
    auth?: AuthScheme
  ): Promise<PreparedWalletSeedRecovery> {
    if (walletType === WalletType.Guardian) {
      throw new Error(
        'A Guardian account is recovered with prepareGuardianRecoveryBySeed, not prepareWalletSeedRecovery'
      );
    }

    const isPublic = walletType === WalletType.OnChain;
    const mockClient = await createMockSdkClient();
    let accountId: string;
    let skipTerminate = false;
    try {
      const wallet: Account = await mockClient.accounts.create({
        storage: isPublic ? 'public' : 'private',
        seed,
        ...(auth ? { auth } : {})
      });
      accountId = getBech32AddressFromAccountId(wallet.id());
    } catch (error) {
      try {
        rethrowTrapOrKill(error);
      } catch (trapOrKill) {
        skipTerminate = true;
        throw trapOrKill;
      }
      throw error;
    } finally {
      if (!skipTerminate) {
        try {
          mockClient.terminate();
        } catch (terminateError) {
          console.error('[prepareWalletSeedRecovery] could not terminate mock client:', terminateError);
        }
      }
    }

    if (!isPublic) {
      try {
        await this.checkNodeReachable();
      } catch (error) {
        connectivityLookupError(error);
      }
      return { walletType, accountId, foundOnChain: false };
    }

    let rpc: RpcClient | undefined;
    let proof: Awaited<ReturnType<RpcClient['getAccountProof']>> | undefined;
    let trapOrKill = false;
    try {
      await ensureSdkWasmReady();
      rpc = new RpcClient(new Endpoint(getEffectiveRpcUrl()));
      proof = await withRpcTimeout(
        () => rpc!.getAccountProof(accountRefToSdk(accountId), null, null),
        'restoreAccountProof',
        { retries: 0 }
      );
      const commitmentHandle = proof.accountCommitment();
      let commitmentHex: string;
      try {
        commitmentHex = commitmentHandle.toHex();
      } catch (err) {
        try {
          rethrowTrapOrKill(err);
        } catch (handledTrapOrKill) {
          trapOrKill = true;
          throw handledTrapOrKill;
        }
        try {
          (commitmentHandle as { free?: () => void }).free?.();
        } catch {
          // Best-effort cleanup of commitment handle.
        }
        throw err;
      }
      try {
        (commitmentHandle as { free?: () => void }).free?.();
      } catch {
        // Best-effort cleanup of commitment handle.
      }
      return {
        walletType,
        accountId,
        foundOnChain: !/^(0x)?0+$/i.test(commitmentHex.trim())
      };
    } catch (error) {
      try {
        rethrowTrapOrKill(error);
      } catch (handledTrapOrKill) {
        trapOrKill = true;
        throw handledTrapOrKill;
      }
      if (
        isAccountNotFoundOnChainError(error) ||
        errorMessageParts(error).some(part => /\baccount \S+ not found at block \d+\b/i.test(part))
      ) {
        return { walletType, accountId, foundOnChain: false };
      }
      if (isLikelyNetworkError(error)) {
        connectivityLookupError(error);
      }
      const { getMessage } = await import('lib/i18n');
      const reason = error instanceof Error ? error.message : String(error);
      throw new PublicError(getMessage('restoreAccountLookupFailed', { reason }));
    } finally {
      if (!trapOrKill) {
        try {
          (proof as { free?: () => void } | undefined)?.free?.();
        } catch (freeError) {
          console.error('[prepareWalletSeedRecovery] could not free account proof:', freeError);
        }
        try {
          (rpc as { free?: () => void } | undefined)?.free?.();
        } catch (freeError) {
          console.error('[prepareWalletSeedRecovery] could not free RPC client:', freeError);
        }
      }
    }
  }

  /**
   * Phase 1 of seed-based Guardian recovery: walks HD cold keys, verifies served
   * states on-chain, selects adoptable accounts, and checks for empty results,
   * with ZERO local MidenClientDB or keystore writes.
   */
  async prepareGuardianRecoveryBySeed(
    deriveColdSeed: DeriveGuardianColdSeed,
    guardianEndpoint: string
  ): Promise<PreparedGuardianSeedRecovery> {
    type Match = {
      hdIndex: number;
      authScheme: AuthScheme;
      sk: AuthSecretKey;
      coldCommitment: string;
      coldPublicKey: string;
      coldSecretKeyHex: string;
      states: PreparedServedGuardianState[];
    };
    const found: Match[] = [];
    const liveKeys = new Set<AuthSecretKey>();
    const releaseKey = (key: AuthSecretKey) => {
      if (!liveKeys.delete(key)) return;
      this.freeWasmKeySafely(key);
    };
    let disposed = false;
    const releaseRemainingKeys = () => {
      if (disposed) return;
      disposed = true;
      for (const key of Array.from(liveKeys)) {
        releaseKey(key);
      }
    };
    let consecutiveMisses = 0;

    // The scan holds `this` across many independently-locked ops; a recovery
    // mid-scan replaces the singleton and leaves later iterations driving a
    // poisoned client (issue #775). Fail loudly instead of producing a confusing
    // partial result on a dead client: at every index, and again after the
    // lookup, which parks outside the lock and must not adopt on the old client.
    const refuseIfReplaced = () => {
      if (this.isDisposed) {
        throw new Error('The Miden client was replaced while scanning for Guardian accounts — please try again.');
      }
    };

    try {
      const selectedEntries = await withGuardianProbe(
        guardianEndpoint,
        async () => {
          for (let hdIndex = 0; hdIndex < MAX_RECOVERY_HD_INDEX; hdIndex++) {
            let matched = false;
            for (const authScheme of ['ecdsa', 'falcon'] as const) {
              refuseIfReplaced();
              const coldSk = deriveGuardianColdKey(deriveColdSeed, hdIndex, authScheme);
              liveKeys.add(coldSk);
              const coldPublicKeyHandle = coldSk.publicKey();
              const coldPublicKey = Buffer.from(coldPublicKeyHandle.serialize().slice(1)).toString('hex');
              const commitmentHandle = coldPublicKeyHandle.toCommitment();
              const coldCommitment = commitmentHandle.toHex();
              commitmentHandle.free();
              coldPublicKeyHandle.free();
              const coldSecretKeyHex = Buffer.from(coldSk.serialize()).toString('hex');

              const states = await this.lookupServedStatesByKey(
                coldSk,
                guardianEndpoint,
                acc => assertRecoverySignerMatches(acc, coldCommitment, authScheme),
                authScheme
              );

              if (states.length === 0) {
                releaseKey(coldSk);
                continue;
              }
              matched = true;
              found.push({
                hdIndex,
                authScheme,
                sk: coldSk,
                coldCommitment,
                coldPublicKey,
                coldSecretKeyHex,
                states
              });
            }
            // Count gaps by index so a miss in one scheme cannot hide a hit in the other.
            consecutiveMisses = matched ? 0 : consecutiveMisses + 1;
            if (consecutiveMisses >= RECOVERY_GAP_LIMIT) break;
          }
          // One client for every account, outside every WASM hold: a network read must not pin the client.
          const chain = await readAccountChainStates(
            found.flatMap(({ states }) => states.map(({ accountIdHex }) => accountIdHex))
          );
          refuseIfReplaced();
          const judged: Array<
            Match & { state: PreparedServedGuardianState; verdict: Exclude<ServedStateVerdict, 'undeployed'> }
          > = [];
          for (const match of found) {
            for (const state of match.states) {
              const verdict = judgeServedState(state, chain.get(state.accountIdHex) ?? { kind: 'unknown' });
              // A never-deployed account has nothing on the chain to match yet, so it must be the one this phrase builds.
              if (verdict === 'undeployed') {
                const coldSeed = deriveColdSeed(match.hdIndex, match.authScheme);
                try {
                  await assertUndeployedStateFromSeed(state, coldSeed, match.coldCommitment, match.authScheme);
                } finally {
                  coldSeed.fill(0);
                }
              }
              judged.push({ ...match, state, verdict: verdict === 'undeployed' ? 'verified' : verdict });
            }
          }
          const adoptable = await selectAdoptable(judged);
          const neededKeys = new Set(adoptable.map(({ sk }) => sk));
          for (const match of found) {
            if (!neededKeys.has(match.sk)) {
              releaseKey(match.sk);
            }
          }
          return adoptable.map(({ hdIndex, authScheme, sk, coldPublicKey, coldSecretKeyHex, state }) => ({
            hdIndex,
            coldPublicKey,
            coldSecretKeyHex,
            coldSecretKey: sk,
            ...(authScheme === 'falcon' && { guardianWalletAuthScheme: authScheme }),
            state
          }));
        },
        entries => entries.length > 0
      );

      if (selectedEntries.length === 0) {
        throw new NoGuardianAccountsFoundError();
      }

      return {
        guardianEndpoint,
        accountIds: selectedEntries.map(({ state }) => state.accountId ?? state.accountIdHex),
        entries: selectedEntries,
        dispose: releaseRemainingKeys
      };
    } catch (error) {
      if (!(error instanceof WebAssembly.RuntimeError) && !isWasmClientPoisonedError(error)) {
        releaseRemainingKeys();
      }
      throw error;
    }
  }

  /**
   * Phase 2 of seed-based Guardian recovery: writes verified accounts to
   * IndexedDB and keystore after commit.
   */
  async adoptPreparedGuardianSeedRecovery(prepared: PreparedGuardianSeedRecovery): Promise<RecoveredGuardianAccount[]> {
    const recovered: RecoveredGuardianAccount[] = [];
    let abortedByPoisonOrTrap = false;
    try {
      for (const {
        hdIndex,
        coldPublicKey,
        coldSecretKeyHex,
        coldSecretKey,
        guardianWalletAuthScheme,
        state
      } of prepared.entries) {
        for (const accountId of await this.adoptServedStates([state], coldSecretKey)) {
          recovered.push({
            accountId,
            hdIndex,
            coldPublicKey,
            coldSecretKeyHex,
            ...(guardianWalletAuthScheme && { guardianWalletAuthScheme })
          });
        }
      }
      return recovered;
    } catch (error) {
      abortedByPoisonOrTrap = error instanceof WebAssembly.RuntimeError || isWasmClientPoisonedError(error);
      throw error;
    } finally {
      if (!abortedByPoisonOrTrap) {
        prepared.dispose();
      }
    }
  }

  /**
   * Look up the accounts one key is registered on and decode each, adopting none.
   * `verifyAccount` (when given) runs inside the WASM lock on each decoded
   * account; throwing from it aborts the lookup and propagates.
   */
  private async lookupServedStatesByKey(
    sk: AuthSecretKey,
    guardianEndpoint: string,
    verifyAccount?: (acc: Account) => Promise<void>,
    authScheme: AuthScheme = 'ecdsa'
  ): Promise<PreparedServedGuardianState[]> {
    // Refused before the lookup, which would show that operator the recovery's key.
    if (isOtherNetworkGuardian(guardianEndpoint, this.network)) {
      const { getMessage } = await import('lib/i18n');
      throw new Error(getMessage('guardianOtherNetwork'));
    }
    const [{ assertWasmHoldCurrent, withWasmClientLock }, { MultisigClient, EcdsaSigner, FalconSigner }] =
      await Promise.all([import('../sdk/miden-client'), import('@openzeppelin/miden-multisig-client')]);

    const lookupClient = new MultisigClient(this.client, {
      guardianEndpoint,
      midenRpcEndpoint: getEffectiveRpcUrl()
    });
    const lookupSigner = authScheme === 'falcon' ? new FalconSigner(sk) : new EcdsaSigner(sk);
    const matches = await withRpcTimeout(() => lookupClient.recoverByKey(lookupSigner), 'recoverGuardianByKey', {
      timeoutMs: 30_000,
      retries: 0
    });
    if (this.isDisposed) {
      throw new Error('The Miden client was replaced while scanning for Guardian accounts — please try again.');
    }

    const states: PreparedServedGuardianState[] = [];
    for (const { state } of matches) {
      const accountBytes = new Uint8Array(Buffer.from(state.stateJson.data, 'base64'));
      states.push(
        await withWasmClientLock(
          async hold => {
            const acc = Account.deserialize(accountBytes);
            await verifyAccount?.(acc);
            assertWasmHoldCurrent(hold, 'recover-guardian-decode after verification');
            const facts = await readServedStateFacts(acc, accountBytes);
            assertWasmHoldCurrent(hold, 'recover-guardian-decode after reading the facts');
            return { ...facts, accountId: getBech32AddressFromAccountId(acc.id()) };
          },
          { label: 'recover-guardian-decode' }
        )
      );
    }
    return states;
  }

  /** Adopt already verified states locally and register `sk` as their key; returns the bech32 ids. */
  private async adoptServedStates(states: readonly ServedGuardianState[], sk: AuthSecretKey): Promise<string[]> {
    if (this.isDisposed) {
      throw new Error('The Miden client was replaced while scanning for Guardian accounts — please try again.');
    }
    const { assertWasmHoldCurrent, withWasmClientLock } = await import('../sdk/miden-client');
    const adopted: string[] = [];
    for (const state of states) {
      // Decode the on-chain account state and adopt it locally so subsequent
      // SDK calls (.load, executeForSummary) can resolve the account.
      const bech32 = await withWasmClientLock(
        async hold => {
          const acc = Account.deserialize(state.bytes);
          // The same account matches at more than one HD index, so this runs
          // twice per recovery; a plain overwrite lets whichever snapshot
          // arrives last win, including a creation-time one.
          await insertGuardianAccountMonotonically(this.client, acc);
          assertWasmHoldCurrent(hold, 'recover-guardian-adopt after the adoption');
          await this.client.keystore.insert(acc.id(), sk);
          return getBech32AddressFromAccountId(acc.id());
        },
        { label: 'recover-guardian-adopt' }
      );
      adopted.push(bech32);
    }
    return adopted;
  }

  private async prepareHotKeyVerification(hotSecretKeyHex: string): Promise<{
    sk: AuthSecretKey;
    hotPublicKey: string;
    authScheme: AuthScheme;
    verifyAccount: (acc: Account) => Promise<void>;
    noAccountMessage: string;
  }> {
    const [{ deserializeHotSecretKey, hasActiveFalconWalletSigner }, { getMessage }] = await Promise.all([
      import('../guardian/hot-key-import'),
      import('lib/i18n')
    ]);

    // Outside any hold: a trap leaves as itself, for the caller to retire, and frees nothing.
    const sk = deserializeHotSecretKey(hotSecretKeyHex);
    const authScheme = normalizeFalconHotSecretKeyHex(hotSecretKeyHex) ? 'falcon' : 'ecdsa';
    const normalizeCommitment = (hex: string) => hex.replace(/^0x/i, '').toLowerCase();
    const { hotPublicKey, pastedCommitment } = readWasmHandle(sk.publicKey(), publicKey => ({
      hotPublicKey: Buffer.from(publicKey.serialize().slice(1)).toString('hex'),
      pastedCommitment: readWasmHandle(publicKey.toCommitment(), commitment => normalizeCommitment(commitment.toHex()))
    }));

    const verifyAccount = async (acc: Account) => {
      // Membership, not position: the signer set can hold more than one hot key, and a
      // membership change moves the slots. A key in no slot is rotated out.
      const active =
        authScheme === 'falcon'
          ? hasActiveFalconWalletSigner(acc, pastedCommitment)
          : hasSignerCommitment(acc, pastedCommitment);
      if (active) return;
      throw new Error(getMessage('importHotKeyNotActive'));
    };

    return {
      sk,
      hotPublicKey,
      authScheme,
      verifyAccount,
      noAccountMessage: getMessage('importHotKeyNoAccount')
    };
  }

  /**
   * Phase 1 of hot-key Guardian recovery: verifies the pasted key is an active
   * signer on the served Guardian account(s) without adopting or writing keys.
   */
  async prepareGuardianRecoveryByHotKey(
    hotSecretKeyHex: string,
    guardianEndpoint: string
  ): Promise<PreparedGuardianHotKeyRecovery> {
    const { sk, hotPublicKey, authScheme, verifyAccount, noAccountMessage } =
      await this.prepareHotKeyVerification(hotSecretKeyHex);
    let disposed = false;
    let handedOff = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.freeWasmKeySafely(sk);
    };

    try {
      const states = await withGuardianProbe(
        guardianEndpoint,
        async () => {
          const served = await this.lookupServedStatesByKey(sk, guardianEndpoint, verifyAccount, authScheme);
          if (authScheme !== 'falcon' || served.length === 0) return served;
          const chain = await readAccountChainStates(served.map(state => state.accountIdHex));
          const judged = served.map(state => {
            const verdict = judgeServedState(state, chain.get(state.accountIdHex) ?? { kind: 'unknown' });
            return { state, verdict: verdict === 'undeployed' ? ('unverified' as const) : verdict };
          });
          return (await selectAdoptable(judged)).map(entry => entry.state);
        },
        found => found.length > 0
      );

      if (states.length === 0) {
        throw new NoGuardianAccountsFoundError(noAccountMessage);
      }

      handedOff = true;
      return {
        guardianEndpoint,
        accountIds: states.map(s => s.accountId ?? s.accountIdHex),
        hotPublicKey,
        ...(authScheme === 'falcon' && { guardianWalletAuthScheme: authScheme }),
        states,
        secretKey: sk,
        dispose
      };
    } catch (error) {
      if (!handedOff && !(error instanceof WebAssembly.RuntimeError) && !isWasmClientPoisonedError(error)) {
        dispose();
      }
      throw error;
    }
  }

  /**
   * Phase 2 of hot-key Guardian recovery: adopts verified states into IndexedDB
   * and keystore after commit, then frees the prepared WASM secret key handle.
   */
  async adoptPreparedGuardianHotKeyRecovery(
    prepared: PreparedGuardianHotKeyRecovery
  ): Promise<{ accountId: string; hotPublicKey: string; guardianWalletAuthScheme?: AuthScheme }[]> {
    let abortedByPoisonOrTrap = false;
    try {
      const adopted = await this.adoptServedStates(prepared.states, prepared.secretKey);
      return adopted.map(accountId => ({
        accountId,
        hotPublicKey: prepared.hotPublicKey,
        ...(prepared.guardianWalletAuthScheme && { guardianWalletAuthScheme: prepared.guardianWalletAuthScheme })
      }));
    } catch (error) {
      abortedByPoisonOrTrap = error instanceof WebAssembly.RuntimeError || isWasmClientPoisonedError(error);
      throw error;
    } finally {
      if (!abortedByPoisonOrTrap) {
        prepared.dispose();
      }
    }
  }

  /**
   * Imports a serialized note (NoteFile or raw Note bytes) into the client.
   *
   * Resolves to a hex string: the note ID for a metadata-bearing file, or
   * the details commitment for a details-only file. The wallet's
   * `deserializeNoteFileOrNote` wraps raw `Note` bytes into the details variant
   * (`NoteFile.fromExpectedNote`), so for that path the returned hex is a
   * details commitment, not a note ID. A dApp's `requestConsume` accepts it
   * once a sync has committed the note ({@link getDetailsCommitmentMatches}, #1389).
   */
  private assertNoteImportCurrent(hold: WasmLockHold): void {
    assertWasmHoldCurrent(hold, 'during note import');
    if (this.isDisposed) throw new WasmClientPoisonedError('watchdog', new Error('note import client was replaced'));
    if (cacheScope() !== this.scope) throw new WalletStorageUnavailableError();
  }

  private freeBorrowedNoteFile(noteFile: NoteFile, hold: WasmLockHold, rethrowTrap = false): void {
    try {
      noteFile.free();
    } catch (cleanupError) {
      if (cleanupError instanceof WebAssembly.RuntimeError) {
        retireWasmClientForCaughtTrap(hold, cleanupError);
        if (rethrowTrap) throw cleanupError;
      }
    }
  }

  private async retainNoteFileBeforeImport(
    noteFile: NoteFile,
    rpcUrl: string,
    opId: string | undefined,
    hold: WasmLockHold
  ): Promise<void> {
    if (noteFile.noteType() === 'NoteId') return;
    const bytes = noteFile.serialize();
    const { retainIncomingNotes } = await import('./storage-recovery-bridge');
    this.assertNoteImportCurrent(hold);
    try {
      await retainIncomingNotes({ notes: [bytes] }, rpcUrl, opId);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) retireWasmClientForCaughtTrap(hold, error);
      rethrowTrapOrKill(error);
      if (error instanceof WalletStorageUnavailableError) throw error;
      throw new WalletStorageUnavailableError({ cause: error });
    }
    this.assertNoteImportCurrent(hold);
  }

  async importNoteBytes(
    noteBytes: Uint8Array,
    hold: WasmLockHold,
    { quarantinedSimulation = false, opId }: { quarantinedSimulation?: boolean; opId?: string } = {}
  ): Promise<string> {
    let noteFile: NoteFile | undefined;
    let primaryError = false;
    try {
      this.assertNoteImportCurrent(hold);
      const rpcUrl = getEffectiveRpcUrl();
      noteFile = deserializeNoteFileOrNote(noteBytes);
      if (quarantinedSimulation) {
        const commitment = typeof noteFile.detailsCommitment === 'function' ? noteFile.detailsCommitment() : undefined;
        const noteIdHandle = typeof noteFile.noteId === 'function' ? noteFile.noteId() : undefined;
        const noteId =
          noteIdHandle == null
            ? undefined
            : typeof noteIdHandle === 'string'
              ? noteIdHandle
              : readWasmHandle(noteIdHandle, id => id.toString());
        if (commitment) {
          const { quarantineNoteDetailsCommitments } = await import('../note-quarantine');
          this.assertNoteImportCurrent(hold);
          await quarantineNoteDetailsCommitments([{ commitment, noteId }]);
          this.assertNoteImportCurrent(hold);
        }
      } else {
        await this.retainNoteFileBeforeImport(noteFile, rpcUrl, opId, hold);
      }

      // String(...) tolerates both return shapes across the 0.15 alpha line:
      // alpha.4 resolves a NoteId object, current `next` resolves the hex
      // string directly.
      return String(await this.client.notes.import(noteFile));
    } catch (error) {
      primaryError = true;
      // A trap from either deserialize, the fallback's conversion or the import: this hold's callers catch a
      // note's failure and go on, so the lock may never see it.
      if (error instanceof WebAssembly.RuntimeError) retireWasmClientForCaughtTrap(hold, error);
      throw error;
    } finally {
      if (noteFile) this.freeBorrowedNoteFile(noteFile, hold, !primaryError);
    }
  }

  /**
   * Pending-note recovery source 1 of 3: drain the private-note transport
   * backlog into the store. Kept a standalone short op (the SW orchestrates
   * the sources as separate offscreen calls) so nothing holds the WASM mutex
   * long enough for queued reads to deadline-kill the realm.
   */
  async drainPrivateNoteTransport(): Promise<void> {
    // Cursor-based, NOT a from-zero drain: SDK 0.16 removed the `{ mode: 'all' }`
    // full-fetch this originally used, so a note the recipient's stored cursor has
    // already advanced past is not recoverable through this path — and nothing else
    // recovers it either. The sender-side re-push (`note-delivery-sweep.ts`) covers
    // only a note the transport never STORED; one it holds is acknowledged as a
    // duplicate and keeps its original position below the cursor.
    await this.client.notes.fetchPrivate();
  }

  /**
   * Verify the swap payback notes that the SDK stored as Unverified. The SDK rebuilds a private PSWAP payback
   * from the order note and the attachment on chain (`discover_pswap_rounds`), and stores it as Unverified when the
   * sync window holds no header of its block. Nothing promotes an Unverified note later, and `getConsumableNotes`
   * reads only Committed notes, so settlement never claims it. An import of the note with its inclusion proof fetches
   * and authenticates that header and stores the note as Committed, or as consumed when the node has its nullifier.
   *
   * Only a P2ID payback note (`depth >= 1`, `isStandardPayment`, and matching requested faucet when supplied) whose
   * PSWAP attachment names one of `orderIds` and is not in `skipNoteIds` is imported, at most one note per call
   * (preferring `priorityOrderIds` when supplied). Returns `{ result, hasMore }` so callers never need a trailing
   * empty scan. Traps retire the client through this hold; kills and `WalletStorageUnavailableError` always propagate.
   */
  async verifyUnverifiedSwapNotes(
    orderIds: readonly string[],
    hold: WasmLockHold,
    skipNoteIds: readonly string[] = [],
    orderRequestedFaucets?: Readonly<Record<string, readonly string[]>>,
    priorityOrderIds?: readonly string[]
  ): Promise<SwapNoteVerificationStep> {
    try {
      this.assertNoteImportCurrent(hold);
      const records = await this.client.notes.list({ status: 'unverified' });
      this.assertNoteImportCurrent(hold);
      if (records.length === 0) return { result: null, hasMore: false };
      const wanted = new Set(orderIds);
      const priority = priorityOrderIds && priorityOrderIds.length > 0 ? new Set(priorityOrderIds) : undefined;
      const skipped = new Set(skipNoteIds);
      const allowedFaucets = new Map<string, Set<string>>();
      if (orderRequestedFaucets) {
        for (const [orderId, faucets] of Object.entries(orderRequestedFaucets)) {
          allowedFaucets.set(orderId, new Set(faucets.map(normalizedFaucetId)));
        }
      }
      let chosen: { record: InputNoteRecord; noteId: string; orderId: string; isPriority: boolean } | undefined;
      let matchingCount = 0;
      for (const record of records) {
        const noteId = record.id()?.toString();
        if (!noteId || skipped.has(noteId)) continue;
        const attached = attachmentOrderAndDepth(record);
        if (!attached || attached.depth < 1 || !wanted.has(attached.orderId)) continue;
        let isPayback = false;
        try {
          const details = record.details();
          if (isStandardPayment(details)) {
            const expectedFaucets = allowedFaucets.get(attached.orderId);
            if (!expectedFaucets || expectedFaucets.size === 0) {
              isPayback = true;
            } else {
              const [asset, ...otherAssets] = details.assets().fungibleAssets();
              isPayback =
                asset !== undefined &&
                otherAssets.length === 0 &&
                expectedFaucets.has(getBech32AddressFromAccountId(asset.faucetId()));
            }
          }
        } catch (detailError) {
          rethrowTrapOrKill(detailError);
          if (detailError instanceof WalletStorageUnavailableError) throw detailError;
          isPayback = false;
        }
        if (!isPayback) continue;
        matchingCount += 1;
        const isPriority = priority?.has(attached.orderId) === true;
        if (!chosen) {
          chosen = { record, noteId, orderId: attached.orderId, isPriority };
          if (!priority || isPriority) {
            if (matchingCount >= 2) break;
          }
        } else if (isPriority && !chosen.isPriority) {
          chosen = { record, noteId, orderId: attached.orderId, isPriority: true };
          break;
        } else if (chosen.isPriority && matchingCount >= 2) {
          break;
        }
      }
      if (!chosen) return { result: null, hasMore: false };
      const hasMore = matchingCount >= 2;
      let noteFile: NoteFile | undefined;
      let primaryError = false;
      try {
        this.assertNoteImportCurrent(hold);
        noteFile = readWasmHandle(chosen.record.toInputNote(), inputNote => NoteFile.fromInputNote(inputNote));
        await this.client.notes.import(noteFile);
        this.assertNoteImportCurrent(hold);
        const [after] = await this.client.notes.list({ ids: [chosen.noteId] });
        this.assertNoteImportCurrent(hold);
        const verified =
          after !== undefined && !after.isInclusionPending() && (after.isAuthenticated() || after.isConsumed());
        return { result: { noteId: chosen.noteId, orderId: chosen.orderId, verified }, hasMore };
      } catch (error) {
        primaryError = true;
        rethrowTrapOrKill(error);
        if (error instanceof WalletStorageUnavailableError) throw error;
        if (isAlreadyConsumedError(error)) {
          return { result: { noteId: chosen.noteId, orderId: chosen.orderId, verified: true }, hasMore };
        }
        return {
          result: {
            noteId: chosen.noteId,
            orderId: chosen.orderId,
            verified: false,
            error: error instanceof Error ? error.message : String(error)
          },
          hasMore
        };
      } finally {
        if (noteFile) this.freeBorrowedNoteFile(noteFile, hold, !primaryError);
      }
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) retireWasmClientForCaughtTrap(hold, error);
      throw error;
    }
  }

  /**
   * Pending-note recovery source 2 of 3: import serialized notes recovered
   * from pending Guardian `consume_notes` proposals, attaching a node-fetched
   * inclusion proof when one exists.
   */
  async decodeGuardianHistory(encoded: string, hold: WasmLockHold) {
    return decodeGuardianSummary(encoded, hold);
  }

  async importGuardianHistoryP2ideNotes(
    encoded: string,
    accountId: string,
    noteId: string,
    hold: WasmLockHold,
    opId?: string
  ): Promise<void> {
    const summary = TransactionSummary.deserialize(new Uint8Array(Buffer.from(encoded, 'base64')));
    try {
      const owner = walletAccountIdToSdk(accountId).toString();
      if (summary.accountDelta().id().toString() !== owner) {
        throw new GuardianHistoryDataError('Guardian summary account does not match');
      }
      const rpc = new RpcClient(new Endpoint(getEffectiveRpcUrl()));
      const p2ideRoot = NoteScript.p2ide().root().toHex();
      // A past summary has no fee rate of its own.
      for (const output of splitExecutedOutputNotes(summary, 'recorded').userNotes) {
        if (output.id().toString() !== noteId) continue;
        let note = output.intoFull();
        if (!note && output.metadata().noteType() === NoteType.Public) {
          const id = output.id();
          const expectedId = id.toString();
          const fetched = await withRpcTimeout(() => rpc.getNotesById([id]), 'recoverySentNote', { retries: 0 });
          note = fetched
            .find(entry => String(entry.noteId) === expectedId)
            ?.asInputNote()
            ?.note();
          if (!note) throw new Error('Public output note is missing from the node');
        }
        if (!note || note.recipient().script().root().toHex() !== p2ideRoot) continue;
        if (note.metadata().sender().toString() !== owner) continue;
        const result = await this.importRecoveryNoteBytes([note.serialize()], hold, opId);
        if (result.failures > 0) throw new Error('Could not import a recovered P2IDE note');
      }
    } catch (error) {
      rethrowClientFault(error, hold);
      throw error;
    } finally {
      // A trap can invalidate this handle before cleanup.
      try {
        summary.free();
      } catch (error) {
        console.warn('[GuardianRecovery] Could not free the sent-note summary:', error);
      }
    }
  }

  async getGuardianResultCommitment(bytes: Uint8Array, hold: WasmLockHold) {
    return guardianResultCommitment(bytes, hold);
  }

  async importRecoveryNoteBytes(
    proposalNoteBytes: Uint8Array[],
    hold: WasmLockHold,
    opId?: string
  ): Promise<{ imported: number; failures: number }> {
    const rpcUrl = getEffectiveRpcUrl();
    const rpc = new RpcClient(new Endpoint(rpcUrl));
    let imported = 0;
    let failures = 0;

    const notes: Note[] = [];
    for (const noteBytes of proposalNoteBytes) {
      try {
        notes.push(Note.deserialize(noteBytes));
      } catch (error) {
        rethrowClientFault(error, hold);
        failures++;
        console.warn('[GuardianRecovery] Failed to deserialize one proposal note:', error);
      }
    }

    // ONE proof lookup for the whole batch, not one per note. Per-note lookups
    // with the default one-retry budget meant a wedged node cost up to 30s ×
    // batch size inside a single WASM-mutex hold — and on mobile and desktop
    // that hold has no op deadline to cut it short, so every other wallet
    // operation, including a transaction the user is waiting on, stalls for all
    // of it. `retries: 0` for the same reason the other recovery reads use it.
    // A failed lookup is not fatal: the notes import as Expected instead.
    const proofs = new Map<string, NoteInclusionProof>();
    if (notes.length > 0) {
      try {
        const fetched = await withRpcTimeout(
          () => rpc.getNotesById(notes.map(note => note.id())),
          'recoveryProposalNoteProofs',
          { retries: 0 }
        );
        // Keyed by id rather than trusting position: `getNotesById` may answer
        // short or reordered (the public backfill counts on that too).
        for (const entry of fetched) {
          const proof = entry?.inclusionProof;
          if (proof) proofs.set(String(entry.noteId), proof);
        }
      } catch (error) {
        rethrowClientFault(error, hold);
        console.warn('[GuardianRecovery] Proposal note proof lookup failed; importing as Expected:', error);
      }
    }

    // One import per distinct id. A batch holding the same note twice — which
    // the Guardian, not this wallet, decides — would otherwise hand the same
    // proof to `authenticated` twice, and the second call gets a handle the
    // first one already moved into Rust. Re-importing is a no-op anyway.
    const imports = new Set<string>();
    for (const note of notes) {
      try {
        const noteId = String(note.id());
        if (imports.has(noteId)) continue;
        imports.add(noteId);
        const inclusionProof = proofs.get(noteId);
        const inputNote = inclusionProof
          ? InputNote.authenticated(note, inclusionProof)
          : InputNote.unauthenticated(note);
        const noteFile = NoteFile.fromInputNote(inputNote);
        let primaryError = false;
        try {
          await this.retainNoteFileBeforeImport(noteFile, rpcUrl, opId, hold);
          await this.client.notes.import(noteFile);
        } catch (error) {
          primaryError = true;
          throw error;
        } finally {
          this.freeBorrowedNoteFile(noteFile, hold, !primaryError);
        }
        imported++;
      } catch (error) {
        rethrowClientFault(error, hold);
        if (error instanceof WalletStorageUnavailableError) throw error;
        failures++;
        console.warn('[GuardianRecovery] Failed to import one proposal note:', error);
      }
    }
    return { imported, failures };
  }

  /**
   * Resolve the public-backfill scan range for a recovered account: binary
   * search block headers for the first block minted after the account was
   * created (Guardian `createdAt`, seconds), with a margin for clock skew.
   * Scanning from the creation block instead of genesis keeps the backfill
   * proportional to the account's age.
   */
  async resolveRecoveryScanRange(createdAtSeconds: number): Promise<{ startBlock: number; latestBlock: number }> {
    const rpc = new RpcClient(new Endpoint(getEffectiveRpcUrl()));
    // ~log2(tip) sequential header reads, so each one gets a short bound and no
    // retry: a slow node must not spend the caller's whole op deadline here,
    // and the recovery retries the whole range on the next backend start.
    const header = (blockNum?: number) =>
      withRpcTimeout(() => rpc.getBlockHeaderByNumber(blockNum), 'recoveryScanRangeHeader', {
        timeoutMs: 8_000,
        retries: 0
      });

    const latestHeader = await header();
    const latestBlock = latestHeader.blockNum();
    const clockSkewMarginSeconds = 600;
    const target = createdAtSeconds - clockSkewMarginSeconds;
    if (target <= 0) return { startBlock: 0, latestBlock };
    // Timestamps only ever NARROW the scan, and this scan runs once: whatever
    // it skips is skipped forever, because a clean pass clears the one-shot
    // pending flag. `createdAt` comes from the Guardian operator's clock and the
    // headers come from the node, so every way those two can disagree is
    // resolved by scanning MORE, never less.
    if (latestHeader.timestamp() <= target) {
      // The account claims to be newer than the chain tip, yet it demonstrably
      // exists on that chain. One of the two clocks is wrong; starting at the
      // tip would scan a single block, find nothing, and report success. A node
      // that reports no tip timestamp at all lands here too, since `target` is
      // positive by this point.
      console.warn(
        `[GuardianRecovery] Reported creation time is at or beyond the chain tip (tip ` +
          `${latestHeader.timestamp()}, target ${target}); scanning from genesis instead`
      );
      return { startBlock: 0, latestBlock };
    }
    const genesis = await header(0);
    if (genesis.timestamp() >= target) return { startBlock: 0, latestBlock };
    // Invariant: timestamp(lo) < target <= timestamp(hi).
    let lo = 0;
    let hi = latestBlock;
    // Deadline as well as a bisection bound: this whole method runs inside one
    // mutex-held op, and ~log2(tip) reads at 8s each would blow well past the
    // 60s the chunking design budgets for an op. Stopping early only widens the
    // scan — `lo` is always a block older than the account, which is exactly
    // what the backfill needs — so a slow node costs extra scanned blocks
    // rather than a wedged wallet.
    const searchDeadline = Date.now() + 20_000;
    while (lo + 1 < hi) {
      if (Date.now() > searchDeadline) {
        console.warn(
          `[GuardianRecovery] Creation-block search ran out of budget; scanning from block ${lo} (widened range)`
        );
        break;
      }
      const mid = lo + Math.floor((hi - lo) / 2);
      const midHeader = await header(mid);
      const midTimestamp = midHeader.timestamp();
      // The bisection is only valid over monotonically increasing timestamps.
      // A zero or absent one breaks that invariant and would push `lo` past the
      // account's real creation block, silently skipping its history.
      if (midTimestamp <= 0) {
        console.warn(`[GuardianRecovery] Block ${mid} reported no timestamp; scanning from genesis instead`);
        return { startBlock: 0, latestBlock };
      }
      if (midTimestamp < target) lo = mid;
      else hi = mid;
    }
    return { startBlock: lo, latestBlock };
  }

  /**
   * Pending-note recovery source 3 of 3: import committed public notes whose
   * tag matches the account, over ONE bounded block range. The SW walks the
   * full creation-to-tip span in chunks through this method so progress is
   * reportable and the WASM mutex is released between chunks.
   *
   * `saturated` means "this range is too big to do in one op, hand me halves":
   * either the node refused the span, or the range holds more tag matches than
   * one op should import. Narrowing is the CALLER's job, not this method's —
   * every dispatch of it runs under the WASM mutex with the SW's write deadline
   * already armed (`offscreen/main.ts` `handleCall`), so work it does not
   * finish inside that one op has to come back as another op, not as recursion
   * inside this one.
   */
  async recoverPublicNotesRange(
    accountId: string,
    blockFrom: number,
    blockTo: number,
    noteOffset = 0,
    hold: WasmLockHold,
    opId?: string
  ): Promise<RecoveryRangeResult> {
    const rpcUrl = getEffectiveRpcUrl();
    const rpc = new RpcClient(new Endpoint(rpcUrl));
    const accountSdkId = walletAccountIdToSdk(accountId);
    const noteTag = Address.fromAccountId(accountSdkId).toNoteTag();
    return this.recoverPublicNotesInRange(rpc, rpcUrl, noteTag, blockFrom, blockTo, noteOffset, hold, opId);
  }

  /**
   * Span at or below which a range is no longer narrowed. A dense range still
   * has to be imported eventually, and past this point narrowing has stopped
   * helping (a single block cannot be split); such a range is paged by note
   * count instead, via `nextNoteOffset`.
   */
  private static readonly MIN_SPLIT_SPAN_BLOCKS = 1_000;

  /**
   * Tag matches one op will import. Past this it reports `saturated` and
   * imports nothing, so the caller can come back with halves: on mobile and
   * desktop the op runs inline with no deadline, so an unbounded note count is
   * an unbounded WASM-mutex hold — every wallet operation behind it, including
   * a transaction the user is waiting on, stalls for its duration.
   */
  private static readonly MAX_NOTES_PER_CHUNK = 200;

  /**
   * A node that refuses the requested span because it is too wide is reported
   * as saturated so the caller can retry halves; anything else propagates.
   * Rate limiting must NOT land here:
   * "429 Too Many Requests" would otherwise be read as a span complaint and
   * answered by doubling the number of requests.
   */
  private static isBlockSpanTooWide(error: unknown): boolean {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    const rateLimited =
      message.includes('too many requests') ||
      message.includes('rate limit') ||
      message.includes('resource exhausted') ||
      message.includes('resourceexhausted') ||
      message.includes('429');
    if (rateLimited) return false;
    return (
      message.includes('paginationerror') ||
      message.includes('blockpagination') ||
      message.includes('safety cap') ||
      (message.includes('block') && (message.includes('too many') || message.includes('maximum number')))
    );
  }

  private async recoverPublicNotesInRange(
    rpc: RpcClient,
    rpcUrl: string,
    noteTag: ReturnType<Address['toNoteTag']>,
    blockFrom: number,
    blockTo: number,
    noteOffset: number,
    hold: WasmLockHold,
    opId?: string
  ): Promise<RecoveryRangeResult> {
    const span = blockTo - blockFrom + 1;
    const splittable = span > MidenClientInterface.MIN_SPLIT_SPAN_BLOCKS;

    let syncInfo;
    try {
      // Bounded, no retry: an unbounded await here hangs the WASM mutex on the
      // inline (mobile/desktop) path, where no op deadline exists to kill it.
      // The no-retry part is also load-bearing for correctness: this call MOVES
      // `noteTag` into Rust, so a second attempt would hand it a dead handle.
      syncInfo = await withRpcTimeout(() => rpc.syncNotes(blockFrom, blockTo, [noteTag]), 'recoverySyncNotes', {
        timeoutMs: 30_000,
        retries: 0
      });
    } catch (error) {
      if (splittable && MidenClientInterface.isBlockSpanTooWide(error)) {
        return { imported: 0, failures: 0, saturated: true };
      }
      throw error;
    }

    const allCommittedNotes = syncInfo.notes();
    if (splittable && allCommittedNotes.length > MidenClientInterface.MAX_NOTES_PER_CHUNK) {
      // Nothing imported on purpose: the halves re-scan their own sub-ranges,
      // and importing a prefix here would only be repeated work (imports are
      // idempotent) while still holding the mutex for the whole prefix.
      console.log(
        `[GuardianRecovery] Public backfill blocks ${blockFrom}-${blockTo}: ${allCommittedNotes.length} tag matches ` +
          `exceeds ${MidenClientInterface.MAX_NOTES_PER_CHUNK} per op; asking the caller for a narrower range`
      );
      return { imported: 0, failures: 0, saturated: true };
    }

    // Below the split floor a dense range cannot be narrowed further, so it is
    // paged by NOTE instead: the op imports at most `MAX_NOTES_PER_CHUNK` and
    // hands back where to continue. Without this, an unsplittable window holding
    // thousands of matches — which anyone can arrange, since a note tag is a
    // truncated commitment and volume can be aimed at a victim's — is one
    // unbounded op: on the extension it outlives its deadline, the realm is
    // killed, the orchestrator reads that as a deferral and retries the SAME
    // window forever; on mobile and desktop it holds the only WASM mutex for as
    // long as it takes.
    const committedNotes = allCommittedNotes.slice(noteOffset, noteOffset + MidenClientInterface.MAX_NOTES_PER_CHUNK);
    const consumedTo = noteOffset + committedNotes.length;
    const nextNoteOffset = consumedTo < allCommittedNotes.length ? consumedTo : undefined;

    let imported = 0;
    let failures = 0;
    // A PRIVATE tag match carries no body over RPC by design (the SDK documents
    // `note` as undefined for private notes). It belongs to the transport drain
    // (source 1), so it is not a failure of this source.
    let skippedPrivate = 0;
    let unexpected = 0;
    const fetchBatchSize = 100;
    for (let start = 0; start < committedNotes.length; start += fetchBatchSize) {
      const noteIds = committedNotes.slice(start, start + fetchBatchSize).map(note => note.noteId());
      // Read BEFORE the call: passing these into `getNotesById` MOVES them into
      // Rust (wasm-bindgen unwraps every element and zeroes the JS wrapper's
      // pointer), so afterwards each one is a dead handle and stringifying it
      // traps. Only the array's length survives the call.
      //
      // Resolved BY ID, not by count. A response of the right length can still
      // be the wrong notes — duplicates of one id, or ids never asked for —
      // and counting length alone would read that as a clean chunk, letting
      // the orchestrator clear the one-shot flag over notes never imported.
      const requestedIds = new Set(noteIds.map(String));
      const fetchedNotes = await withRpcTimeout(() => rpc.getNotesById(noteIds), 'recoveryGetNotesById', {
        retries: 0
      });
      const answeredIds = new Set<string>();
      for (const fetched of fetchedNotes) {
        const noteId = String(fetched.noteId);
        if (!requestedIds.has(noteId) || answeredIds.has(noteId)) {
          unexpected++;
          continue;
        }
        answeredIds.add(noteId);
        const inputNote = fetched.asInputNote();
        if (!inputNote) {
          // A body-less PUBLIC note is the node failing to serve what it said
          // it had, not an expected private note.
          if (fetched.noteType === NoteType.Public) {
            failures++;
            console.warn(`[GuardianRecovery] Node returned public note ${noteId} without a body`);
          } else {
            skippedPrivate++;
          }
          continue;
        }
        try {
          const noteFile = NoteFile.fromInputNote(inputNote);
          let primaryError = false;
          try {
            await this.retainNoteFileBeforeImport(noteFile, rpcUrl, opId, hold);
            await this.client.notes.import(noteFile);
          } catch (error) {
            primaryError = true;
            throw error;
          } finally {
            this.freeBorrowedNoteFile(noteFile, hold, !primaryError);
          }
          imported++;
        } catch (error) {
          // A trap or a kill (an eviction, a terminated client) ends the range; the lock this runs under retires a trap.
          if (isClientFault(error) || error instanceof WalletStorageUnavailableError) throw error;
          failures++;
          console.warn('[GuardianRecovery] Failed to import one public note:', error);
        }
      }
      failures += noteIds.length - answeredIds.size;
    }
    console.log(
      `[GuardianRecovery] Public backfill blocks ${blockFrom}-${blockTo} notes ${noteOffset}-${consumedTo} of ` +
        `${allCommittedNotes.length} tag matches: ${imported} imported, ${skippedPrivate} private, ` +
        `${unexpected} unrequested/duplicate, ${failures} failed`
    );
    return { imported, failures, saturated: false, nextNoteOffset };
  }

  async getAccount(accountId: string) {
    return await this.client.accounts.get(accountId);
  }

  async getGuardianDriftCommitment(accountId: string, assertLive: AssertLive): Promise<string | null> {
    return readGuardianDriftCommitment(this.client.accounts, accountId, assertLive);
  }

  async getBalanceVaultSnapshot(
    accountId: string,
    assertLive: AssertLive = noAssertLive
  ): Promise<BalanceVaultSnapshotDto | null> {
    const scope = cacheScope();
    const checkRead = (step: string) => {
      assertLive(step);
      if (cacheScope() !== scope) throw new Error('Balance vault snapshot endpoint changed during the read');
    };
    const owned: { free?: () => void }[] = [];
    const own = <T extends { free?: () => void }>(handle: T): T => {
      owned.push(handle);
      return handle;
    };
    const serialize = (vault: AssetVault) => {
      const assets = vault.fungibleAssets();
      assets.forEach(own);
      return assets.map(asset => ({
        faucetId: getBech32AddressFromAccountId(own(asset.faucetId())),
        amountBaseUnits: asset.amount().toString()
      }));
    };

    let trapped = false;
    try {
      checkRead('before the balance vault read');
      if (this.network === 'mock') {
        const account = await this.getAccount(accountId);
        if (account) own(account);
        checkRead('after the mock account read');
        if (!account) return null;
        return {
          accountNonce: own(account.nonce()).asInt().toString(),
          vaultAssets: serialize(own(account.vault()))
        };
      }

      const wasm = await getWasmOrThrow();
      checkRead('after WASM initialization');
      const reader = await getRealmReaderClient();
      checkRead('after the reader build');
      const id: AccountId = own(resolveAccountId(wasm, accountId));
      const accountHex = id.toString();

      // Listing latest headers distinguishes an absent account from a failed SDK read.
      const headers = await reader.getAccounts();
      headers.forEach(own);
      checkRead('after the account headers read');
      const header = headers.find(candidate => own(candidate.id()).toString() === accountHex);
      if (!header) return null;
      const accountNonce = own(header.nonce()).asInt().toString();
      const expectedRoot = own(header.vaultCommitment()).toHex();

      const vault = own(await reader.getAccountVault(id));
      checkRead('after the vault read');
      // The reads can observe different versions of the account. The root binds these assets to the nonce's header.
      if (own(vault.root()).toHex() !== expectedRoot) throw new Error('Balance vault root changed during the read');
      return { accountNonce, vaultAssets: serialize(vault) };
    } catch (error) {
      trapped = error instanceof WebAssembly.RuntimeError;
      throw error;
    } finally {
      if (!trapped) {
        for (const handle of owned.reverse()) handle.free?.();
      }
    }
  }

  async importAccountById(accountId: string) {
    return await this.client.accounts.import(accountId);
  }

  async getAccounts() {
    return await this.client.accounts.list();
  }

  async getInputNote(noteId: string): Promise<InputNoteRecord | null> {
    return await this.client.notes.get(noteId);
  }

  async getInputNotes(query?: NoteQuery): Promise<InputNoteRecord[]> {
    return await this.client.notes.list(query);
  }

  async getInputNoteDetails(query?: NoteQuery, assertLive: AssertLive = noAssertLive): Promise<InputNoteDetails[]> {
    const allInputNotes = await this.client.notes.list(query);
    assertLive();
    return allInputNotes.flatMap(reduceInputNoteDetails);
  }

  /**
   * The records for each commitment, the id {@link importNoteBytes} returns for a details-only file (#1389).
   * Results follow the requested order. Only candidate note ids are listed and hashed, once per record.
   * No records are listed when the candidate ids are empty.
   */
  async getDetailsCommitmentMatches(
    commitments: string[],
    candidateIds: string[],
    assertLive: AssertLive = noAssertLive
  ): Promise<DetailsCommitmentMatches[]> {
    const records = candidateIds.length === 0 ? [] : await this.client.notes.list({ ids: candidateIds });
    assertLive();
    const byCommitment = new Map<string, InputNoteRecord[]>();
    for (const record of records) {
      const commitment = noteDetailsCommitment(record.details());
      byCommitment.set(commitment, [...(byCommitment.get(commitment) ?? []), record]);
    }
    return commitments.map(commitment => {
      const matching = byCommitment.get(normalizedCommitment(commitment)) ?? [];
      const notes = matching.flatMap(reduceInputNoteDetails);
      return { notes, uncommitted: matching.length - notes.length };
    });
  }

  async syncState(assertLive: AssertLive = noAssertLive) {
    return syncAndRecordFeeFaucet(
      this.client,
      () => this.client.sync(),
      () => {
        if (this.isDisposed) throw evictedPoisonError('sync client was replaced');
        assertLive();
      }
    );
  }

  async exportNote(
    noteId: string,
    exportType: NoteExportType,
    assertLive: AssertLive = noAssertLive
  ): Promise<Uint8Array> {
    const formatMap: Record<string, NoteExportFormat> = {
      [NoteExportType.ID]: NoteExportFormat.Id,
      [NoteExportType.FULL]: NoteExportFormat.Full,
      [NoteExportType.DETAILS]: NoteExportFormat.Details
    };
    if (exportType === NoteExportType.FULL) {
      const input = await this.client.notes.get(noteId);
      assertLive();
      if (input) {
        if (!input.isAuthenticated()) throw new Error('Input note is not authenticated');
        return NoteFile.fromInputNote(input.toInputNote()).serialize();
      }
    }
    const result = await this.client.notes.export(noteId, { format: formatMap[exportType] ?? NoteExportFormat.Full });
    assertLive();
    return result.serialize();
  }

  async sendPrivateNote(note: Note, to: string): Promise<void> {
    // rc.5 verifies an inclusion proof and drops the scan-after hint.
    // `sendPrivateOutput` reads the proof sync stored on this client's output
    // note, which exists once `transactions.waitFor` has synced past the
    // commitment. Callers wait for that commit before relaying. The call runs
    // on the client that created the note, the same store the id lookup uses.
    await this.client.notes.sendPrivateOutput({
      noteId: note.id().toString(),
      to: accountRefToSdk(to)
    });
  }

  /**
   * Relay a private output note identified only by its id.
   *
   * Same call as {@link sendPrivateNote}, minus the live `Note`. The re-push sweep
   * runs long after the sending session ended and has nothing but the persisted
   * transaction row, so requiring a `Note` would mean re-hydrating one purely to
   * read back the id that `sendPrivateOutput` wants anyway.
   *
   * Safe to call repeatedly. `sendPrivateOutput` reads the inclusion proof sync
   * stored on the output note, so a later call is as correct as the first once
   * that proof is in this client's store.
   */
  async relayPrivateNoteById(noteId: string, to: string): Promise<void> {
    await this.client.notes.sendPrivateOutput({ noteId, to: accountRefToSdk(to) });
  }

  /**
   * Relay an authenticated private note from serialized `NoteFile` bytes.
   *
   * Used after Guardian-delegated execution, where the transaction was proven
   * and submitted remotely so the note is absent from this client's local
   * `output_notes` store. `notes.sendPrivate` borrows all three handles, so
   * they are freed in `finally` unless the call trapped or was killed.
   */
  async relayPrivateNoteFileBytes(noteFileBytes: Uint8Array, to: string, assertLive?: () => void): Promise<void> {
    assertLive?.();
    const noteFile = NoteFile.deserialize(noteFileBytes);
    let note: Note | undefined;
    let inclusionProof: NoteInclusionProof | undefined;
    let skipFree = false;
    try {
      note = noteFile.note();
      if (!note) {
        throw new Error('Cannot relay private note: NoteFile is missing full note data');
      }
      inclusionProof = noteFile.inclusionProof();
      if (!inclusionProof) {
        throw new Error('Cannot relay private note: NoteFile is missing an inclusion proof');
      }
      assertLive?.();
      await this.client.notes.sendPrivate({
        note,
        to: accountRefToSdk(to),
        inclusionProof
      });
    } catch (error) {
      skipFree = isWasmTrap(error) || isKilledPipeline(error);
      throw error;
    } finally {
      if (!skipFree) {
        inclusionProof?.free?.();
        note?.free?.();
        noteFile.free?.();
      }
    }
  }

  /**
   * Fetch an inclusion proof by note id for a persisted Guardian-delegated P2ID
   * `Note`, relay it privately, and return the authenticated `NoteFile` bytes
   * so subsequent verification pushes skip the RPC lookup.
   */
  async relayPrivateNoteB64(noteB64: string, to: string, assertLive?: () => void): Promise<Uint8Array> {
    assertLive?.();
    let note: Note | undefined;
    let inputNote: InputNote | undefined;
    let noteFile: NoteFile | undefined;
    let inclusionProof: NoteInclusionProof | undefined;
    let skipFree = false;
    try {
      note = Note.deserialize(new Uint8Array(Buffer.from(noteB64, 'base64')));
      const noteId = note.id();
      const expectedId = noteId.toString();
      const rpc = new RpcClient(new Endpoint(getEffectiveRpcUrl()));
      let fetched;
      try {
        fetched = await withRpcTimeout(() => rpc.getNotesById([noteId]), 'relayDelegatedPrivateNote', {
          retries: 0
        });
      } catch (rpcError) {
        if (isWasmTrap(rpcError) || isKilledPipeline(rpcError)) throw rpcError;
        const msg = rpcError instanceof Error ? rpcError.message : String(rpcError);
        throw new Error(`Delegated note proof lookup failed: ${msg}`, { cause: rpcError });
      }
      assertLive?.();
      const entry = fetched.find(item => String(item.noteId) === expectedId);
      inclusionProof = entry?.inclusionProof;
      if (!inclusionProof) {
        throw new Error('Cannot relay private note: NoteFile is missing an inclusion proof');
      }
      await this.client.notes.sendPrivate({
        note,
        to: accountRefToSdk(to),
        inclusionProof
      });
      inputNote = InputNote.authenticated(note, inclusionProof);
      noteFile = NoteFile.fromInputNote(inputNote);
      return noteFile.serialize();
    } catch (error) {
      skipFree = isWasmTrap(error) || isKilledPipeline(error);
      throw error;
    } finally {
      if (!skipFree) {
        noteFile?.free?.();
        inputNote?.free?.();
        inclusionProof?.free?.();
        note?.free?.();
      }
    }
  }

  /**
   * Whether one of this client's own output notes has been consumed on chain.
   *
   * This is the wallet's only positive proof that a PRIVATE note was delivered.
   * The chain shows a commitment, never the note body, so the recipient cannot
   * consume a private note without having received that body through the
   * transport — which makes the nullifier a delivery receipt. Everything else
   * available to the sender (a transport ACK, a landed transaction) is consistent
   * with the recipient never seeing the note at all.
   *
   * Unknown ids answer `false` rather than throwing: the sweep treats "not proven
   * delivered" as the safe reading, and a row whose note this client no longer
   * tracks should not wedge it.
   */
  async isOutputNoteConsumed(noteId: string): Promise<boolean> {
    const [record] = await this.client.notes.listSent({ ids: [noteId] });
    return record !== undefined && record.isConsumed();
  }

  /**
   * Consumable notes reduced to plain, JSON-safe {@link ConsumableNoteDto}s
   * (issue #260, slice 4).
   *
   * This is the DTO-returning form the offscreen proxy routes through. Its whole
   * point is that the reclaim gate inside {@link getConsumableNotes}
   * (`consumableAfterBlock() <= getSyncHeight()`) AND the per-note reduction run
   * in the SAME realm — so when the flag is on and `syncState` ran offscreen, the
   * gate uses the offscreen (sync-running) realm's height rather than a stale
   * SW-inline height. The reduction is behavior-preserving: it relocates the exact
   * reach-through the callers used into one shared reducer.
   */
  async getConsumableNoteDtos(accountId: string, assertLive: AssertLive = noAssertLive): Promise<ConsumableNoteDto[]> {
    const records = await this.getConsumableNotes(accountId, assertLive);
    // `getSyncHeight` is a second WASM call on the SHARED client following a
    // parking await, so the caller's hold has to still be live before it runs.
    // The reduction below needs no such check: those records were read through
    // the realm's separate reader client, not this client's RefCell.
    assertLive('after the listing');
    const syncHeight = await this.client.getSyncHeight();
    return reduceConsumableNoteRecords(records, syncHeight);
  }

  async getConsumableNotes(accountId: string, assertLive: AssertLive = noAssertLive): Promise<InputNoteRecord[]> {
    // Use the consumability-annotated listing (raw WebClient) instead of the
    // bare `notes.listAvailable`: a sender-side P2IDE note is "available" but
    // only consumable-as-reclaimer AFTER its reclaim height. The bare listing
    // surfaced those as claimable-now, so consume attempts before the height
    // fail on the kernel's reclaim assertion (#308's 126 failed attempts).
    // Drop every note whose consumability for this account starts at a future
    // block; once the height is reached it reappears and becomes recallable.
    // NOTE: a note whose reclaim height is ALREADY reached is consumable-now
    // by design and passes this filter — self-sends (where auto-consume would
    // claim the note right back) are blocked at the send-flow entry instead.
    //
    // Reads through the realm's reader client: a separate raw client on the
    // same IndexedDB store, since the SDK wrapper exposes no
    // consumability-annotated listing. See `getRealmReaderClient` for why it is
    // separate, what it is keyed on, and the leak the per-call client caused.
    if (this.network === 'mock') {
      return await this.client.notes.listAvailable({ account: accountId });
    }
    const wasm = await getWasmOrThrow();
    const syncHeight = await this.client.getSyncHeight();
    // Re-checked on both sides of the reader lookup. Eviction bumps the client
    // generation before it releases the mutex, so a dead flow past this point would
    // reach - or build - its successor's reader; and the first build parks on a
    // genesis fetch, after which a dead flow must not list through it.
    assertLive('after the sync-height read');
    const inner = await getRealmReaderClient();
    assertLive('after the reader build');
    const records: ConsumableNoteRecord[] = await inner.getConsumableNotes(resolveAccountId(wasm, accountId));
    // The call above took its id by value, which frees the handle, so a P2IDE rule that needs the account parses it
    // again.
    let queried: AccountId | undefined;
    return records.flatMap(record => {
      // One consumability entry per relevant account; we queried a single
      // account, so any entry gated on a future block hides the note.
      // `consumableAfterBlock()` is undefined for consumable-now (and for
      // never-consumable - those keep the pre-existing behavior).
      const gatedUntil = record
        .noteConsumability()
        .map(entry => entry.consumptionStatus().consumableAfterBlock())
        .find(after => after !== undefined);
      if (gatedUntil !== undefined && gatedUntil > syncHeight) return [];
      // The SDK lists a reclaim-disabled P2IDE as consumable now to its reclaimer, which can never consume it, so
      // auto-consume, the Accept cards, swap settlement and the dApp listing would each queue a claim that fails.
      const note = record.inputNoteRecord();
      const target = reclaimDisabledP2ideTarget(note);
      return mayConsume(target, () => (queried ??= resolveAccountId(wasm, accountId))) ? [note] : [];
    });
  }

  /**
   * Build, but do not execute, the fee-aware cancel request for a depth-0 PSWAP
   * tip: from this client's output-note store, else, when the caller allows it,
   * from the public note the node holds.
   *
   * The SDK's `pswap.cancelByOrder` convenience path deliberately uses a bare
   * request builder and cannot declare the fee-conversion salt a Guardian
   * account requires. `newPswapCancelTransactionRequest` is the note-based,
   * fee-aware builder. Output-note records do not expose `toNote()`, so rebuild
   * the public note from the full record kept by the creator.
   */
  async buildPswapCancelRequest(
    accountId: string,
    noteId: string,
    assertLive: AssertLive = noAssertLive,
    { allowNodeNote = false, orderNoteBytes }: PswapCancelRequestOptions = {}
  ): Promise<Uint8Array> {
    const [record] = await this.client.notes.listSent({ ids: [noteId] });
    assertLive('after the output-note listing');
    // The row's own copy of the order note, used only when the store has no record and only when it is this note: a
    // remainder after a partial fill is another note. Decoded only in that branch, so bytes that do not decode never
    // break a cancel that the record or the node can serve.
    const ownOrderNote = record ? undefined : decodeOwnOrderNote(orderNoteBytes, noteId);
    let note: Note;
    if (record) {
      if (record.isConsumed()) throw new Error(`PSWAP cancel output note ${noteId} is already consumed`);
      if (!record.isCommitted()) throw new Error(`PSWAP cancel output note ${noteId} is not committed yet`);

      const recipient = record.recipient();
      if (!recipient) throw new Error(`PSWAP cancel output note ${noteId} has no recipient details`);
      if (record.metadata().sender().toString() !== walletAccountIdToSdk(accountId).toString()) {
        throw new Error(`PSWAP cancel output note ${noteId} was not created by account ${accountId}`);
      }
      note = new Note(record.assets(), record.metadata(), recipient);
    } else if (ownOrderNote !== undefined && ownOrderNote.id().toString() === noteId) {
      // No state of this note is known here, so the cancel execution fails if the note is spent on chain.
      note = ownOrderNote;
      if (note.metadata().sender().toString() !== walletAccountIdToSdk(accountId).toString()) {
        throw new Error(`PSWAP cancel order note ${noteId} was not created by account ${accountId}`);
      }
    } else if (allowNodeNote) {
      // Checked to be this creator's PSWAP note, on RPC clients of the read's own: this client is not called.
      const read = await readPswapOrderNote(noteId, accountId);
      assertLive('after the node note read');
      if (read.kind === 'spent') throw new Error(`PSWAP cancel order note ${noteId} is already consumed on chain`);
      if (read.kind === 'absent') {
        throw new Error(`PSWAP cancel order note ${noteId} is not a public order note of account ${accountId}`);
      }
      note = read.note;
    } else {
      throw new Error(`PSWAP cancel output note ${noteId} is not tracked`);
    }
    if (note.id().toString() !== noteId) {
      throw new Error(`PSWAP cancel output note ${noteId} did not reconstruct to the tracked note id`);
    }

    const creator = walletAccountIdToSdk(accountId);
    const request = await this.innerClientAccess()._withInnerWebClient(inner =>
      inner.newPswapCancelTransactionRequest(note, creator)
    );
    assertLive('after the cancel-request build');
    return request.serialize();
  }

  /** Build a GameCoin sale purchase in the caller's WASM lock and Guardian proposal hold. */
  async buildPswapConsumeRequest(
    accountId: string,
    { noteId, fillAmount, creatorAccountId }: PswapConsumeRequestInputs,
    assertLive: AssertLive = noAssertLive
  ): Promise<Uint8Array> {
    return buildGcSaleRequest(this.client, accountId, { noteId, fillAmount, creatorAccountId }, assertLive);
  }

  /**
   * Build the fee-aware request to consume or reclaim one or more Red Packet notes in memory,
   * importing any missing private note with its chain inclusion proof into this client first.
   */
  async buildClaimPacketConsumeRequest(
    accountId: string,
    slots: readonly IConsumeClaimPacketLink[],
    secretWordBytes32?: Uint8Array,
    assertLive: AssertLive = noAssertLive,
    opId?: string
  ): Promise<Uint8Array> {
    const rpcClient = this.network !== 'mock' ? new RpcClient(new Endpoint(getEffectiveRpcUrl())) : undefined;
    try {
      let importedAny = false;
      for (const link of slots) {
        const existing = await this.client.notes.get(link.noteId).catch(err => {
          rethrowTrapOrKill(err);
          return null;
        });
        assertLive('after claim packet note lookup');
        if (existing) continue;
        const reconstructed = await reconstructPacketSlotForReclaim({
          slot: {
            index: link.slotIndex,
            serialHex: link.serialHex,
            digestHex: link.digestHex,
            tag: link.tag,
            amount: link.amount,
            feeDustAmount: link.feeDustAmount
          },
          senderAccountId: link.senderAccountId,
          faucetId: link.faucetId,
          feeDustFaucetId: link.feeDustFaucetId,
          reclaimHeight: link.reclaimHeight,
          assertLive
        });
        assertLive('after reconstructing claim packet note');
        await importReconstructedPacketNote({
          client: this.client,
          reconstructed,
          createdAtBlock: link.createdAtBlock,
          rpcClient,
          assertLive,
          opId
        });
        assertLive('after importing reconstructed claim packet note');
        importedAny = true;
      }
      if (importedAny && this.network === 'mock') {
        await this.client.sync();
        assertLive('after mock sync for claim packet consume');
      }
      return await buildConsumeClaimRequestFromLink({
        client: this.client,
        accountId,
        slots,
        secretWordBytes32,
        assertLive
      });
    } finally {
      try {
        (rpcClient as { free?: () => void } | undefined)?.free?.();
      } catch {
        // Never let teardown mask an active WASM trap or pipeline failure.
      }
    }
  }

  /**
   * Build the fee-aware create request + encrypted secret bundle against this realm's
   * canonical synced `MidenClient` so UI Extension views never open a parallel client.
   */
  async buildClaimPacketCreateRequest(
    input: BuildClaimPacketCreateInput,
    assertLive: AssertLive = noAssertLive
  ): Promise<BuiltCreateRedPacketResult> {
    const createdAtBlock = await this.client.getSyncHeight();
    assertLive('after reading sync height for claim packet create');
    const reclaimHeight = input.blocksUntilExpiry > 0 ? createdAtBlock + input.blocksUntilExpiry : 0;
    return buildCreateRedPacketRequest({
      client: this.client,
      senderAccountId: input.accountId,
      faucetId: input.faucetId,
      totalAmount: BigInt(input.totalAmount),
      slotCount: input.slotCount,
      distribution: input.distribution,
      mode: input.mode,
      network: input.network,
      createdAtBlock,
      reclaimHeight,
      feeDustFaucetId: input.feeDustFaucetId,
      feeDustPerSlot: input.feeDustPerSlot ? BigInt(input.feeDustPerSlot) : undefined,
      memo: input.memo,
      displaySymbol: input.displaySymbol,
      displayDecimals: input.displayDecimals,
      assertLive
    });
  }

  async sendTransaction(dbTransaction: SendTransaction, onStage?: LeafStage): Promise<TransactionResult> {
    const { accountId, secondaryAccountId, faucetId, noteType, amount, extraInputs } = dbTransaction;
    const oneClick = extraInputs?.oneClick;
    const fundingDeadline = oneClick
      ? assertOneClickFundingDeadlineMatches(
          oneClick.fundingDeadline,
          oneClick.request.deadline,
          oneClick.quote.quote.deadline
        )
      : undefined;
    const assertQuotedDeadline = fundingDeadline ? () => assertOneClickDeadline(fundingDeadline) : undefined;

    const { recallBlocks, calendarRecallTarget } = extraInputs ?? {};
    let recallSyncHeight = 0;
    if (recallBlocks || calendarRecallTarget !== undefined) {
      try {
        recallSyncHeight = (await this.syncState()).blockNum();
      } catch (error) {
        // Before any request exists, so the attempt provably never crossed (#1081).
        throw markErrorBeforeSubmit(error);
      }
    }
    const resolveReclaimAfter = () => resolveSendReclaimHeight(recallSyncHeight, recallBlocks, calendarRecallTarget);
    // Local fallback must keep the original note, not build a new one using an expired approval.
    let calendarRequestBytes: Uint8Array | undefined;

    return proveWithFallback(
      async (prover, attempt) => {
        if (this.shouldUseOffscreenProver(prover)) {
          return await this.proveLocallyViaOffscreen(
            async (wasm, inner) => {
              const args = calendarRequestBytes
                ? {
                    accountId: resolveAccountId(wasm, accountId),
                    request: TransactionRequest.deserialize(calendarRequestBytes)
                  }
                : await buildSendExecuteArgs(
                    wasm,
                    inner,
                    accountId,
                    secondaryAccountId,
                    faucetId,
                    noteType,
                    amount,
                    resolveReclaimAfter
                  );
              await awaitTestSendAuthorization(walletAccountIdToSdk(accountId).toString(), args.request);
              return args;
            },
            attempt,
            onStage,
            assertQuotedDeadline
          );
        }
        // Non-offscreen path (mobile native prover, desktop WASM, delegated
        // remote): the SDK's all-in-one `transactions.send` runs execute+prove+
        // submit inside one opaque call, leaving no seam to stamp `proving`/
        // `submitting`. Drive the staged execute → prove → submit → apply pipeline
        // instead so the per-step timing UI gets real stage boundaries on every
        // platform. Build the SAME request the atomic path builds
        // (`buildSendExecuteArgs`), serialized across the SDK lock boundary and
        // re-hydrated for execution (a wasm-bindgen request can't be shared across
        // lock re-acquisitions; the bytes can).
        const wasm = await getWasmOrThrow();
        const access = this.innerClientAccess();
        // The callback returns the serialized request bytes, which cross the lock
        // boundary safely (a live wasm-bindgen request can't).
        const requestBytes =
          calendarRequestBytes ??
          (await access._withInnerWebClient(async inner => {
            const { request } = await buildSendExecuteArgs(
              wasm,
              inner,
              accountId,
              secondaryAccountId,
              faucetId,
              noteType,
              amount,
              resolveReclaimAfter
            );
            return request.serialize();
          }));
        if (calendarRecallTarget !== undefined) calendarRequestBytes = requestBytes;
        await onStage?.('executing');
        await awaitTestSendAuthorization(walletAccountIdToSdk(accountId).toString(), { serialize: () => requestBytes });
        // The canonical id, which is what `buildSendExecuteArgs` read the vault
        // under. Executing against the raw `accountId` would let the account the
        // request runs on diverge from the one its asset's vault key came from —
        // the mismatch that silently reinstates the callback-flag bug — and would
        // reject the composite `<address>_<suffix>` form the read accepts.
        const executed = await this.client.transactions.executeRequest(
          walletAccountIdToSdk(accountId).toString(),
          TransactionRequest.deserialize(requestBytes)
        );
        await onStage?.('proving');
        if (attempt.provesInWorker())
          return await this.submitWorkerProof(executed, attempt, onStage, { beforeSubmit: assertQuotedDeadline });
        return await this.proveInRealmAndSubmit(executed, prover, attempt, 'send', onStage, {
          beforeSubmit: assertQuotedDeadline
        });
      },
      dbTransaction.delegateTransaction,
      this.liveness
    );
  }

  async consumeNoteId(transaction: ConsumeTransaction, onStage?: LeafStage): Promise<TransactionResult> {
    const { accountId, noteId, noteIds } = transaction;

    // Batch claims consume every note in one transaction (one proof/submit).
    const targetNoteIds = noteIds && noteIds.length > 0 ? noteIds : [noteId];

    recordProveTiming(`consumeNoteId entered noteId=${noteId} delegateTransaction=${transaction.delegateTransaction}`);
    return proveWithFallback(
      async (prover, attempt) => {
        recordProveTiming(`consumeNoteId closure entered, prover=${prover ? 'set' : 'undefined'}`);
        if (this.shouldUseOffscreenProver(prover)) {
          return await this.proveLocallyViaOffscreen(
            async (wasm, inner) => {
              // The request is the consume builder's, as on the staged path: each note read from the
              // store and the expiration delta, equal to the SDK's own consume request apart from the
              // delta (scripts/consume-request-equivalence.mjs).
              const notes: Note[] = [];
              for (const id of targetNoteIds) {
                recordProveTiming('consumeNoteId buildExecuteArgs: calling getInputNote');
                const inputNoteRecord = await inner.getInputNote(id);
                recordProveTiming(`consumeNoteId buildExecuteArgs: getInputNote returned, found=${!!inputNoteRecord}`);
                if (!inputNoteRecord) {
                  throw new Error(`Note ${id} not found in store`);
                }
                notes.push(inputNoteRecord.toNote());
              }
              const request: TransactionRequest = buildConsumeTransactionRequest(notes, EXPIRATION_DELTA_BLOCKS);
              const acctId = resolveAccountId(wasm, accountId);
              recordProveTiming('consumeNoteId buildExecuteArgs: resolveAccountId returned');
              await awaitTestConsumeAuthorization(walletAccountIdToSdk(accountId).toString(), targetNoteIds, request);
              return { accountId: acctId, request };
            },
            attempt,
            onStage
          );
        }
        // Staged for every attempt the offscreen prover does not take, so the apply after the
        // submit is reachable and a failure there classifies as landed (#1233): a worker leg proves
        // in the prove worker (#945), every other leg proves here. The request is the consume
        // builder's: each note read from the store and the expiration delta, equal to the SDK's own
        // consume request apart from the delta (scripts/consume-request-equivalence.mjs). It crosses
        // the SDK lock as bytes, like the send's.
        const requestBytes = await this.withInnerClient(async inner => {
          const notes: Note[] = [];
          for (const id of targetNoteIds) {
            const record = await inner.getInputNote(id);
            if (!record) throw new Error(`Note not found: ${id}`);
            notes.push(record.toNote());
          }
          const request = buildConsumeTransactionRequest(notes, EXPIRATION_DELTA_BLOCKS);
          return request.serialize();
        });
        await awaitTestConsumeAuthorization(walletAccountIdToSdk(accountId).toString(), targetNoteIds, {
          serialize: () => requestBytes
        });
        try {
          const executed = await this.client.transactions.executeRequest(
            walletAccountIdToSdk(accountId).toString(),
            TransactionRequest.deserialize(requestBytes)
          );
          if (attempt.provesInWorker()) return await this.submitWorkerProof(executed, attempt, onStage);
          // A prove failure is pre-submit, so `proveWithFallback` may re-run this attempt locally on
          // the same notes; a submit failure is never re-run.
          const result = await this.proveInRealmAndSubmit(executed, prover, attempt, 'consume', onStage);
          recordProveTiming('consumeNoteId staged consume returned');
          return result;
        } catch (error) {
          const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
          recordProveTiming(`consumeNoteId staged consume THREW ${detail}`);
          throw error;
        }
      },
      transaction.delegateTransaction,
      this.liveness
    );
  }

  /**
   * Create a partial-swap (PSWAP) note offering one fungible asset in
   * exchange for another. The creator locks `offeredAmount` of
   * `offeredFaucetId`; a filler later consumes the note and pays back
   * `requestedAmount` of `requestedFaucetId` (partial fills emit a
   * remainder PSWAP note for the unfilled amount).
   *
   * A delegated attempt proves remotely. A local attempt proves in the prove
   * worker where the realm has a local prove transport (the offscreen document,
   * #945), and otherwise in this realm with its local prover (native on mobile);
   * the service worker's `proveLocallyViaOffscreen` path has no PSWAP builder.
   * Every attempt is staged, so the apply after the submit is reachable (#1233).
   * A delegated attempt that fails before `markSubmitting()` falls back to a
   * local one through `proveWithFallback`; nothing falls back once it has run.
   */
  async swapTransaction(
    transaction: SwapTransaction,
    onStage?: LeafStage,
    feeContext?: SwapFeeContext
  ): Promise<TransactionResult> {
    const { accountId, faucetId, amount, extraInputs } = transaction;
    const fee = feeContext ?? getSwapFeeContextSync(extraInputs.balanceScope);
    let privateOrder: boolean;
    try {
      privateOrder = isPrivateNoteType(transaction.noteType);
    } catch (error) {
      // Before any request exists, so the attempt provably never crossed (#1081).
      throw markErrorBeforeSubmit(error);
    }

    const access = this.innerClientAccess();

    return proveWithFallback(
      async (prover, attempt) => {
        // `transactions.pswapCreate` would build, prove and submit in one call, but
        // it builds the offered asset from faucet id + amount and so always offers
        // the Disabled callback variant — see `buildPswapCreateRequest`. Split the
        // build out so the note can be re-emitted against the vault key the
        // creator actually holds, then submit that instead.
        //
        // The canonical id for both the vault read and the submit, for the reason
        // spelled out on the send path above: the account a request is EXECUTED
        // against must be the one its asset's vault key came from.
        const canonicalId = walletAccountIdToSdk(accountId).toString();
        const hold = getCurrentWasmLockHold();
        const creatorAccount = await this.client.accounts.get(canonicalId);
        if (hold) assertWasmHoldCurrent(hold, 'swap execution: after creator account read');
        assertSwapAccountBalance(
          creatorAccount,
          accountId,
          faucetId,
          BigInt(amount),
          fee,
          extraInputs.balanceScope ?? fee.scope
        );
        const reference = await access._withInnerWebClient(async inner =>
          inner.newPswapCreateTransactionRequest(
            walletAccountIdToSdk(accountId),
            accountRefToSdk(faucetId),
            BigInt(amount),
            accountRefToSdk(extraInputs.requestedFaucetId),
            BigInt(extraInputs.requestedAmount),
            // The order note and its payback take the row's type. The solver delivers no payback body, and it needs
            // none: the SDK rebuilds a private payback from the stored order note and the attachment on chain.
            privateOrder ? NoteType.Private : NoteType.Public,
            privateOrder ? NoteType.Private : NoteType.Public
          )
        );
        const request = buildPswapCreateRequest(
          creatorAccount ?? undefined,
          reference,
          faucetId,
          BigInt(amount),
          EXPIRATION_DELTA_BLOCKS
        );
        // This attempt's order, fixed by the serial its build drew, read before the execute so a landed failure that
        // reads nothing off the result still carries it. A trap leaves as itself, for the lock to retire.
        // One read of the request's own notes serves both readers; each reader still makes it inside its own catch.
        let ownNotes: Note[] | undefined;
        const readOwnNotes = (): Note[] => (ownNotes ??= request.expectedOutputOwnNotes());
        const requestOrder = requestOrderOf(readOwnNotes, { includePrivate: privateOrder });
        // The order note itself rides the crossing, which writes it onto the row before the submit: for a private
        // order the solver can get the order only from these bytes.
        const orderNoteBytes = orderNoteBytesOf(readOwnNotes);
        // A private order with no bytes, or with more than the solver takes, can never be posted. The attempt has not
        // crossed, so it stops here and no execute or submit follows.
        const unpostable = unpostablePrivateOrderError(privateOrder, orderNoteBytes);
        if (unpostable !== undefined) throw markErrorBeforeSubmit(unpostable);
        const swapEvidence: StagedSubmit = {
          requestOrder,
          ...(orderNoteBytes === undefined ? {} : { orderNoteB64: u8ToB64(orderNoteBytes) })
        };
        // Staged for every attempt (#1233): a worker leg proves in the prove worker (#945), every
        // other leg proves here, and both submit and apply themselves, so the apply after the submit
        // is reachable and a failure there classifies as landed. The prove is pre-submit, so a
        // delegated prove that fails falls back to a local attempt with a freshly built request.
        await onStage?.('executing');
        await awaitTestSendAuthorization(canonicalId, request, 'swap');
        const executed = await this.client.transactions.executeRequest(canonicalId, request);
        if (attempt.provesInWorker()) return await this.submitWorkerProof(executed, attempt, onStage, swapEvidence);
        return await this.proveInRealmAndSubmit(executed, prover, attempt, 'swap', onStage, swapEvidence);
      },
      transaction.delegateTransaction,
      this.liveness
    );
  }

  async newTransaction(
    accountId: string,
    requestBytes: Uint8Array,
    delegateTransaction?: boolean,
    onStage?: LeafStage
  ): Promise<TransactionResult> {
    return proveWithFallback(
      async (prover, attempt) => {
        let execution = unobservedTransactionExecution('ordinary_new_transaction');
        try {
          if (this.shouldUseOffscreenProver(prover)) {
            return await this.proveLocallyViaOffscreen(
              async wasm => {
                // Defensive, not required: every attempt still hydrates its OWN request
                // from the bytes. The pinned SDK borrows both args in `executeTransaction`
                // (see the doc above buildSendExecuteArgs), so this stays correct however
                // a later SDK passes them.
                const request = TransactionRequest.deserialize(requestBytes);
                execution = observeTransactionExecutionRequest(request, 'ordinary_new_transaction');
                const acctId = resolveAccountId(wasm, accountId);
                return { accountId: acctId, request };
              },
              attempt,
              onStage
            );
          }
          // Staged execute → prove → submit → apply rather than the all-in-one
          // `transactions.submit`, for the same reason the send path is staged: it
          // gives the prove-fallback a seam to stop at, so a failure at or after
          // submit can never be retried into a second broadcast of this request
          // (dApp custom transactions and the Agglayer bridged-send both land here).
          // Each attempt deserializes its own request as a defensive measure: the pinned
          // SDK borrows the request in `executeRequest` too (its own `executeTransaction`
          // call - see the doc above buildSendExecuteArgs), so this stays correct however
          // a later SDK passes it.
          recordProveTiming(`newTransaction staged: calling executeRequest, prover=${prover ? 'set' : 'undefined'}`);
          const request = TransactionRequest.deserialize(requestBytes);
          execution = observeTransactionExecutionRequest(request, 'ordinary_new_transaction');
          const executed = await this.client.transactions.executeRequest(accountId, request);
          if (attempt.evicted()) throw evictedPoisonError('operation abandoned after newTransaction executeRequest');
          assertIgnoredInputNotesConsumed(request, () => executed.result.executedTransaction());
          recordProveTiming('newTransaction staged: executeRequest returned; proving');
          if (attempt.provesInWorker()) return await this.submitWorkerProof(executed, attempt, onStage);
          // A dApp transaction or an Agglayer bridge the node accepted must not end Failed, which
          // hides the L1 claim (#1233). With no result to return, the dApp's `waitForTransaction`
          // still answers with an error, one saying the network accepted it and naming its id.
          const result = await this.proveInRealmAndSubmit(executed, prover, attempt, 'newTransaction', onStage);
          recordProveTiming('newTransaction staged: apply returned');
          return result;
        } catch (error) {
          annotateTransactionExecution(error, execution);
          throw error;
        }
      },
      delegateTransaction,
      this.liveness
    );
  }

  private innerClientAccess(): InnerClientAccess {
    const { client } = this;
    if (!hasInnerClientAccess(client)) {
      throw new Error('_withInnerWebClient missing from @miden-sdk/miden-sdk; expected version 0.15.5 or newer.');
    }
    return client;
  }

  private withInnerClient<T>(fn: (inner: WasmWebClient) => Promise<T>): Promise<T> {
    return this.innerClientAccess()._withInnerWebClient(fn);
  }

  /**
   * The worker leg of a staged local attempt (#945): prove `executed` in the realm's
   * prove worker, then submit that proof and apply it. Everything before
   * `markSubmitting()` is pre-submit, including every worker failure.
   */
  private async submitWorkerProof(
    executed: TransactionExecution,
    attempt: ProveAttempt,
    onStage?: LeafStage,
    { beforeSubmit, requestOrder, orderNoteB64 }: StagedSubmit = {}
  ): Promise<TransactionResult> {
    const proof = await attempt.proveInWorker(executed.result);
    // Read under the hold that executed and proved it, before the stamp, so the evidence rides the stamp (#1081).
    // The submitting callback now waits on the submit gate, so the hold is checked again after it returns and
    // immediately before the proof is submitted.
    if (onStage) {
      await onStage('submitting', {
        evidence: {
          ...readSubmitEvidence(executed.result, proof, () => attempt.holdIsCurrent()),
          ...requestOrder,
          ...(orderNoteB64 === undefined ? {} : { orderNoteB64 })
        }
      });
    }
    // A gated write's stamp waits for the service worker to record the crossing, a real parking point, so ownership is
    // asked again whether or not the write has a check of its own before its submit (#1081).
    if (attempt.evicted()) {
      throw evictedPoisonError('operation abandoned after worker prove or submit gate');
    }
    beforeSubmit?.();
    attempt.markSubmitting();
    const submitted = await this.client.transactions.submitProven(proof, executed.result);
    // The node already has the transaction: a failed apply is retried while that is safe, and one
    // that outlasts the retries classifies as submitted (#1233).
    await applyAfterSubmit({
      apply: () => submitted.apply(),
      result: executed.result,
      readLocalAccount: accountId => this.client.accounts.get(accountId),
      holdIsCurrent: () => attempt.holdIsCurrent(),
      retireTrap: cause => attempt.retireCaughtTrap(cause),
      requestOrder
    });
    return executed.result;
  }

  /**
   * The in-realm leg of a staged attempt, shared by the four plain writes so their point of no
   * return sits in one place (#1233): prove `executed` in this realm, then submit it and apply it.
   * Everything before `markSubmitting()` is pre-submit, so `proveWithFallback` may re-run a
   * delegated attempt locally; nothing after it is ever re-run.
   */
  private async proveInRealmAndSubmit(
    executed: TransactionExecution,
    prover: TransactionProver | undefined,
    attempt: ProveAttempt,
    write: 'send' | 'newTransaction' | 'consume' | 'swap',
    onStage?: LeafStage,
    { beforeSubmit, requestOrder, orderNoteB64 }: StagedSubmit = {}
  ): Promise<TransactionResult> {
    // An explicit prover on the delegated path, see `remoteProver`: `prove({})` selects the SDK's
    // default-prover fallback, which needs an initialized client and so never dispatched in the
    // offscreen realm, where an earn deposit sat forever with the WASM mutex held while the remote
    // prover logged no request at all (#718).
    // Only the delegated prove is bounded: it has no deadline of its own, so a remote prover that
    // never answers parks the write with the mutex held and starves sync (#718). Bounding it is safe
    // because it precedes `markSubmitting()`: the fallback re-proves locally rather than submitting
    // twice, and a remote re-prove after a freeze is just as pre-submit (#473). The #775 watchdog
    // pause covers the local attempt (a passthrough when delegated).
    const proven = await attempt.pauseWatchdogForLocalProve(() =>
      prover === undefined
        ? proveDelegated(
            remote => executed.prove(remote ? { prover: remote } : {}),
            `Delegated ${write} prove`,
            () => {
              if (attempt.evicted()) {
                throw evictedPoisonError(`operation abandoned before the ${write} remote re-prove`);
              }
            }
          )
        : executed.prove({ prover })
    );
    recordProveTiming(`${write} staged: prove returned; submitting`);
    // A swap's order rides the stamp too, a plain value read before the execute: the only record of it a landing that
    // cannot read the result has, since a single-key swap saves no request.
    if (onStage) {
      await onStage('submitting', {
        evidence: {
          ...readSubmitEvidence(executed.result, proven.proof, () => attempt.holdIsCurrent()),
          ...requestOrder,
          ...(orderNoteB64 === undefined ? {} : { orderNoteB64 })
        }
      });
    }
    // The prove and the stage stamp both park, and an eviction during either hands the client to a
    // successor: submitting on it would be a second borrow of a client this write no longer owns.
    if (attempt.evicted()) {
      throw evictedPoisonError(`operation abandoned after the ${write} prove`);
    }
    beforeSubmit?.();
    // Point of no return: a retry past here would build a fresh request (a new note serial; for a
    // swap, a second PSWAP note locking the offered asset twice) and submit a second write.
    attempt.markSubmitting();
    const submitted = await proven.submit();
    recordProveTiming(`${write} staged: submit returned; applying`);
    // The node has the write now: a failed apply is retried while that is safe, and one that
    // outlasts the retries classifies as submitted, so a Retry cannot pay twice.
    await applyAfterSubmit({
      apply: () => submitted.apply(),
      result: executed.result,
      readLocalAccount: accountId => this.client.accounts.get(accountId),
      holdIsCurrent: () => attempt.holdIsCurrent(),
      retireTrap: cause => attempt.retireCaughtTrap(cause),
      requestOrder
    });
    return executed.result;
  }

  /**
   * Decide whether this prove call should be dispatched to the offscreen
   * document or stay on the SDK's bundled path inside the SW. Returns true
   * iff: the build opted into offscreen proving (MIDEN_USE_OFFSCREEN_PROVING),
   * the host environment exposes chrome.offscreen (Chrome MV3 only — Firefox
   * + Safari don't), AND the prover is local (delegated/remote stays on
   * the SDK's bundled path since it's just an RPC).
   *
   * Any false → prove runs on the SW's WASM instance (single-threaded but
   * still produces correct proofs). Lets us ship the offscreen path off by
   * default and turn it on per-build, with a clean fallback for browsers
   * that don't support the offscreen API at all.
   */
  private shouldUseOffscreenProver(prover: TransactionProver | undefined): boolean {
    if (!USE_OFFSCREEN_PROVING) return false;
    if (!isOffscreenAvailable()) return false;
    if (!prover) return false;
    return isLocalProver(prover);
  }

  /**
   * Run execute → offscreen prove → submit → apply for a transaction whose
   * `(accountId, request)` is built by the caller. Splits the SDK's bundled
   * pipeline so the prove step can execute in a chrome.offscreen document
   * where the rayon thread pool actually has threads to run on.
   *
   * Around the offscreen call we use `yieldWasmClientLock` to release the
   * SW's WASM client mutex — the prove happens on a separate WASM instance
   * in the offscreen doc, so background sync can run during the ~10s wait
   * without contending. Without this, sync's 10s timeout fires roughly
   * once per prove and surfaces a "can't reach node" toast.
   */
  private async proveLocallyViaOffscreen(
    buildExecuteArgs: (wasm: any, inner: WasmWebClient) => Promise<{ accountId: any; request: TransactionRequest }>,
    attempt: ProveAttempt,
    onStage?: LeafStage,
    beforeSubmit?: () => void
  ): Promise<TransactionResult> {
    try {
      recordProveTiming('proveLocallyViaOffscreen entered');
      const wasm = await getWasmOrThrow();
      recordProveTiming('proveLocallyViaOffscreen got wasm');
      const access = this.innerClientAccess();
      recordProveTiming('proveLocallyViaOffscreen got withInner');

      // Build args + execute under the SDK lock. We hold the lock here, drop
      // it for the offscreen prove (~10s wait, separate WASM instance — no
      // shared state), then re-acquire it for submit + apply. Returning the
      // TransactionResult handle out of the first block is safe: it's a
      // wasm-bindgen reference, alive as long as the JS reference exists,
      // and the next block re-uses it without a fresh WASM call.
      await onStage?.('executing');
      recordProveTiming('proveLocallyViaOffscreen entering execute under SDK lock');
      const tExec = performance.now();
      const txResult = await access._withInnerWebClient(async inner => {
        recordProveTiming('proveLocallyViaOffscreen inside SDK lock; building exec args');
        const { accountId, request } = await buildExecuteArgs(wasm, inner);
        recordProveTiming('proveLocallyViaOffscreen built exec args; calling executeTransaction');
        const r = await inner.executeTransaction(accountId, request);
        recordProveTiming(
          `proveLocallyViaOffscreen executeTransaction returned in ${(performance.now() - tExec).toFixed(0)}ms`
        );
        if (attempt.evicted()) throw evictedPoisonError('operation abandoned after offscreen executeTransaction');
        assertIgnoredInputNotesConsumed(request, () => r.executedTransaction());
        return r;
      });
      recordProveTiming('proveLocallyViaOffscreen exited SDK-lock execute block; serializing');
      const txResultBytes = txResult.serialize();
      recordProveTiming(
        `proveLocallyViaOffscreen serialized txResult (${txResultBytes.length} bytes); yielding lock + proveViaOffscreen`
      );
      // Yield the SW's WASM lock during the offscreen prove. The SDK's
      // _withInnerWebClient lock is already released here (we left the
      // first block), so background sync can run.
      await onStage?.('proving');
      const { provenBytes, durationMs } = await this.yieldLockUnlessDisposed(() =>
        proveViaOffscreen(txResultBytes, null)
      );
      recordProveTiming(
        `proveLocallyViaOffscreen proveViaOffscreen returned in ${durationMs.toFixed(0)}ms (lock reacquired); submitting + applying`
      );
      // Deserialized before the stamp, not inside the submit block, so the stamp can carry the proof's evidence
      // (#1081). Still pre-submit: a failure here never reaches the node.
      const proven = wasm.ProvenTransaction.deserialize(new Uint8Array(provenBytes));
      if (onStage) {
        await onStage('submitting', { evidence: readSubmitEvidence(txResult, proven, () => attempt.holdIsCurrent()) });
      }
      if (attempt.evicted()) {
        throw evictedPoisonError('operation abandoned after offscreen prove or submit gate');
      }
      await access._withInnerWebClient(async inner => {
        if (attempt.evicted()) {
          throw evictedPoisonError('operation abandoned while acquiring offscreen submit client');
        }
        beforeSubmit?.();
        // Point of no return — see the identical mark on the inline send path.
        attempt.markSubmitting();
        recordProveTiming('proveLocallyViaOffscreen inside SDK lock; submit');
        const height = await inner.submitProvenTransaction(proven, txResult);
        recordProveTiming(`proveLocallyViaOffscreen submit returned height=${height}; applying`);
        // Same rule as the staged applies (#1233). This block holds the SDK lock and the wallet's,
        // re-taken after the prove's yield, so the retry reads the account on this inner client.
        await applyAfterSubmit({
          apply: () => inner.applyTransaction(txResult, height),
          result: txResult,
          readLocalAccount: accountId => inner.getAccount(accountId),
          holdIsCurrent: () => attempt.holdIsCurrent(),
          retireTrap: cause => attempt.retireCaughtTrap(cause)
        });
        recordProveTiming('proveLocallyViaOffscreen apply returned');
      });
      console.log(`[mt-offscreen-prove] tx_completed prove_ms=${durationMs.toFixed(0)}`);
      return txResult;
    } catch (err) {
      console.error('[mt-offscreen-prove] FAILED', err);
      throw err;
    }
  }

  async exportDb() {
    const storeName = await this.client.storeIdentifier();
    return await exportStore(storeName);
  }

  async importDb(dump: string) {
    const storeName = await this.client.storeIdentifier();
    await importStore(storeName, dump);
  }

  /**
   * The genesis block header this client's store holds, as the bytes a store
   * dump carries. Building the client writes genesis into an empty store, so
   * after a build this is the genesis of the chain the client talks to. The SDK
   * gives JS no read of a stored header, and exporting the whole store to find
   * one row costs as much as the store is large, so the row is read directly.
   */
  async genesisHeader(): Promise<Uint8Array> {
    // No schema is declared, so this joins the SDK's store at its own version
    // and can neither upgrade it nor create one that does not exist.
    const store = new Dexie(await this.client.storeIdentifier());
    try {
      await store.open();
      const row: unknown = await store.table('blockHeaders').get(0);
      if (typeof row === 'object' && row !== null && 'header' in row && row.header instanceof Uint8Array) {
        return row.header;
      }
      throw new Error('The client store holds no genesis block header');
    } finally {
      store.close();
    }
  }

  async getTransactionsForAccount(accountId: string) {
    const transactions = await this.client.transactions.list();
    return transactions.filter(tx => getBech32AddressFromAccountId(tx.accountId()) === accountId);
  }

  /**
   * Node-authoritative commit state of a specific transaction (by hex id).
   *
   *   - `'committed'` the tx is on chain (TransactionStatus has a block number).
   *   - `'discarded'` the node REJECTED it. Unlike the two below, this is a
   *                   verdict: the tx provably did not and will not land.
   *   - `'pending'`   the tx is locally known but not yet committed (still in
   *                   the mempool / awaiting a block) — it was submitted.
   *   - `'not-found'` no local record — INDETERMINATE. The tx may have landed on
   *                   chain without this client recording it (e.g. an offscreen
   *                   write killed after submit but before apply), so a caller
   *                   MUST NOT treat this as "definitely didn't land".
   *
   * Used by the send/swap idempotent-retry guard (transaction/cancel.ts
   * `verifySendLanded`) so a Failed row whose original submit actually landed is
   * never blindly resubmitted (double-send), and by the direct guardian switch's
   * `didDirectSwitchLand` to decide whether a rotation whose commit wait expired
   * may be finalized. Mirrors the note-state authority of `verifyConsumeLanded`
   * but for the OUTPUT side, keyed on the tx id.
   *
   * `'discarded'` is read from the status itself rather than inferred from a
   * missing block number, which a discarded record also has — collapsing the two
   * reported the node's rejection as a tx still waiting for a block.
   */
  async getTransactionCommitState(txId: string): Promise<TransactionCommitState> {
    const transactions = await this.client.transactions.list();
    const record = transactions.find(tx => tx.id().toHex() === txId);
    if (!record) return 'not-found';
    const status = record.transactionStatus();
    if (status.isDiscarded()) return 'discarded';
    return status.getBlockNum() !== undefined ? 'committed' : 'pending';
  }

  async waitForTransactionCommit(
    transactionId: string,
    maxWaitMs: number = 60_000,
    delayMs: number = COMMIT_WAIT_POLL_INTERVAL_MS
  ): Promise<void> {
    await this.client.transactions.waitFor(transactionId, { timeout: maxWaitMs, interval: delayMs });
  }
}

/**
 * Reject once {@link DELEGATED_PROVE_TIMEOUT_MS} passes without a delegated prove
 * answering.
 *
 * The remote prove is awaited on a gRPC call carrying no deadline of its own, so a prover
 * that accepts a request and then never responds parks that await forever — while the
 * client lock is STILL HELD, so every later write queues behind a transaction that can
 * never finish. Only a REJECTION could reach the local-prover fallback; silence could not,
 * which is the difference between a prover that fails and one that stalls, and is what
 * turned a single slow proof into an unbounded claim stall (#718).
 *
 * Timing out abandons only the RESPONSE — the request itself cannot be cancelled — so
 * every call site must be one where re-running the work cannot move funds twice. See each
 * caller for why it qualifies.
 *
 * The budget is RUNNING time (#473): monotonic time minus the stretches the platform froze
 * our JS, `performance.now()` off mobile. A plain timer expired on resume from a freeze and
 * threw away a remote proof that may have arrived during it, for a full local re-prove. The
 * transport deadline `remoteProver` gives the SDK equals this budget; that one is a plain
 * timer a freeze can still expire, which is what {@link proveDelegated} answers.
 */
export function withDelegatedProveTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = setRunningTimeout(
      () => reject(new Error(`${label} timed out after ${DELEGATED_PROVE_TIMEOUT_MS}ms waiting for the remote prover`)),
      DELEGATED_PROVE_TIMEOUT_MS
    );
    promise.then(
      value => {
        cancel();
        resolve(value);
      },
      error => {
        cancel();
        reject(error);
      }
    );
  });
}

/**
 * Run one delegated prove under {@link withDelegatedProveTimeout}, and re-prove it remotely
 * once when the platform froze our JS while it was in flight (#473).
 *
 * The SDK's transport deadline is a plain JS timer inside the wasm client, so a freeze that
 * outlasts it fails the request on resume although the prover may well have answered. That
 * is no prover failure, and the local fallback would cost a full on-device prove, so an
 * attempt that fails with frozen time behind it gets exactly one more attempt with a fresh
 * remote prover under a fresh deadline. `beforeRetry` runs first and throws when the hold
 * the prove runs under is gone. A trap is never retried: it belongs to the lock. The retry's
 * failure, and every other one, propagates to the caller's local fallback.
 *
 * Re-proving is safe for the reason the local fallback is: the executed transaction is
 * borrowed and only the prover is consumed, and every caller proves before it submits.
 */
export async function proveDelegated<T>(
  prove: (prover: TransactionProver | undefined) => Promise<T>,
  label: string,
  beforeRetry: () => void
): Promise<T> {
  const frozenAtStart = frozenMs();
  try {
    return await withDelegatedProveTimeout(prove(remoteProver()), label);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError || frozenMs() <= frozenAtStart) throw error;
    console.warn(`[${label}] failed across a frozen stretch; retrying the remote prover once`, error);
    beforeRetry();
    return await withDelegatedProveTimeout(prove(remoteProver()), label);
  }
}

/**
 * Handed to every `proveWithFallback` callback so it can declare its point of no
 * return. See {@link proveWithFallback} for why that matters.
 */
export interface ProveAttempt {
  /**
   * MUST be called immediately before the attempt's first irreversible network
   * write (`submit`). After it is called, `proveWithFallback` will never re-run
   * the callback — a retry could otherwise broadcast the transaction twice.
   */
  markSubmitting(): void;
  /**
   * Bracket this attempt's PROVE with a WASM-lock watchdog pause when the
   * attempt is running the local prover, and run it unchanged otherwise (issue
   * #775). Local proving is deliberately unbounded — it is the fallback for when
   * delegated proving is down, so capping it would leave nothing to fall back to
   * — while a delegated prove has its own deadline and stays on the clock.
   *
   * Callers wrap only the prove (`executed.prove(...)`), never the whole
   * callback: pausing the callback would disable the watchdog across
   * execute → prove → submit → apply, i.e. across exactly the operation #775
   * wedges.
   */
  pauseWatchdogForLocalProve<T>(op: () => Promise<T>): Promise<T>;
  /**
   * True when this attempt is local AND the realm installed a local prove transport
   * (only the offscreen document does, #945). A caller that sees true proves with
   * {@link proveInWorker} and submits with `submitProven`; its `else` branch is the
   * in-realm path every delegated attempt and every other realm keeps.
   */
  provesInWorker(): boolean;
  /**
   * Prove `result` in the realm's prove worker under this write's lock hold. Refuses
   * with `WasmClientPoisonedError` once the client is disposed or the hold is gone:
   * an evicted flow's entry hold may already be its successor's.
   */
  proveInWorker(result: Pick<TransactionResult, 'serialize'>): Promise<ProvenTransaction>;
  /**
   * True while this write still owns the WASM lock it took and its client is live: what a retry
   * after a parking await has to ask before its next WASM call (#1233). False for a write that
   * holds no lock, for the reason `proveInWorker` refuses one.
   */
  holdIsCurrent(): boolean;
  /**
   * Retire this write's client for a trap caught inside its submitting hold. No-op unless
   * {@link holdIsCurrent} is true: the hold read at entry is a successor's once this write was
   * evicted, and retiring that hold would poison the successor's healthy client.
   */
  retireCaughtTrap(cause: WebAssembly.RuntimeError): void;
  /**
   * True once recovery took this write's client away: the client is disposed or marked poisoned,
   * or the lock hold the write took is no longer the lock's (#1233). A write that took no hold
   * answers from its client alone, so the lockless unit tests still run. A pre-submit step that sees
   * true stops with `WasmClientPoisonedError`: its next WASM call would borrow a client the flow no
   * longer owns.
   */
  evicted(): boolean;
}

/**
 * Select the prover and run `fn(prover, attempt)` for a transaction. Shared by
 * EVERY wallet transaction path (guardian and non-guardian) so proving behaves
 * identically everywhere:
 *  - delegate (setting on) → `fn(undefined, …)`, so the caller proves via its
 *    remote prover; on failure, fall back to the local/native prover below.
 *  - otherwise → `fn(localProver, …)`, where localProver is the native Rust prover
 *    on mobile (off the main thread via @miden/native-prover) and the WASM local
 *    prover on desktop/extension.
 *
 * On mobile we must NEVER prove with WASM on the main thread — it freezes the UI
 * for the whole multi-second prove. Callers driving the raw inner WebClient
 * directly (the guardian pipeline) must pass an explicit remote prover in the
 * delegate branch, since the raw client's default prover is the main-thread WASM
 * one; see `generateGuardianTransaction`.
 *
 * FUNDS SAFETY — why the fallback is gated. `fn` is not a prove step: for every
 * caller it also SUBMITS and APPLIES. Retrying it wholesale after a failure at or
 * after `submit()` re-broadcasts the transaction — with a freshly built request
 * (a new random note serial, so a different output note that the node has no
 * reason to reject as a duplicate), debiting the user twice for one transfer. It
 * also destroyed the apply-after-submit classification: the original error was
 * discarded in favour of the retry's, so `isApplyAfterSubmitError` no longer fired
 * and a transfer that IS on chain was marked Failed, then re-queued by the user's
 * Retry into a third send. So the retry runs ONLY when the attempt provably never
 * reached submit: `attempt.markSubmitting()` was not called AND the error is not
 * the SDK's apply-after-submit variant (belt and braces — a caller whose write is
 * opaque, with no seam to mark, must call `markSubmitting()` before it). The
 * guardian pipelines (`runGuardianPipeline`, offscreen `guardianPipeline`) get
 * this right structurally by re-proving the SAME executed transaction; the
 * gate is how the callers that own their whole write reach the same guarantee.
 *
 * `liveness` is REQUIRED, not conveniently optional: it is the only thing that
 * stops an evicted flow's local prove from pausing a successor's watchdog (see
 * the `hold` comment below). An omissible parameter would make the unsafe
 * variant the shorter one to write.
 */
/**
 * The configured remote prover as an EXPLICIT handle, or undefined when no prover
 * endpoint is resolvable for the effective network (in which case the caller keeps
 * the SDK's default-prover behaviour).
 *
 * Exists because "delegate" is expressed to `proveWithFallback` callbacks as
 * `prover === undefined`, and passing that straight through to `prove()` selects the
 * SDK's default-prover fallback — which needs an initialized client and therefore
 * hangs in the offscreen realm. Naming the prover turns the same call into the pure
 * computation the SDK documents as safe on a bare client.
 */
export function remoteProver(): TransactionProver | undefined {
  const endpoint = getEffectiveProverUrl();
  if (!endpoint) return undefined;
  try {
    // Name the gRPC deadline. Unset, the SDK applies its own ~10s default, which a
    // 0.16 consume on a loaded 2-core CI runner routinely exceeds: measured healthy
    // consumes there took 9.9s and 12.1s, straddling it, which is why the failure
    // looked non-deterministic. Exceeding it fails the prove with
    // `DeadlineExceeded: Request timed out`, and the caller then re-proves on the
    // deliberately unbounded LOCAL prover while holding the offscreen WASM mutex —
    // turning a proof that was seconds from finishing into a wedged claim (#718).
    // It is `DELEGATED_PROVE_TIMEOUT_MS` on every platform, so a remote prove that stops
    // answering leaves the SDK's per-client `_serializeWasmCall` chain within the same
    // 120 s our own deadline gives up at, and no fallback queues behind it. On mobile
    // this is a plain JS timer that a freeze can expire on resume; `proveDelegated`
    // re-proves such an attempt remotely once (#473).
    return TransactionProver.newRemoteProver(endpoint, BigInt(DELEGATED_PROVE_TIMEOUT_MS));
  } catch (error) {
    // A trap is not a construction failure: it goes to the lock this runs under.
    if (error instanceof WebAssembly.RuntimeError) throw error;
    // Never break a prove over prover construction — the caller falls back to the
    // SDK default, i.e. exactly the previous behaviour.
    return undefined;
  }
}

export async function proveWithFallback<T>(
  fn: (prover: TransactionProver | undefined, attempt: ProveAttempt) => Promise<T>,
  delegateTransaction: boolean | undefined,
  liveness: ClientLiveness
): Promise<T> {
  assertE2eTransactionsAllowed();
  recordProveTiming(`withProverFallback entered delegateTransaction=${delegateTransaction}`);
  const shouldDelegate = delegateTransaction === true;

  // Mobile builds prove via the native iOS / Android Capacitor plugin
  // (@miden/native-prover) instead of WASM. iOS WKWebView can't be made
  // crossOriginIsolated under Capacitor 8, so the MT WASM bundle can't
  // instantiate; rather than fall back to (very slow) ST WASM, we
  // route to a native Rust prover linked into the app. Same wire
  // format as RemoteTransactionProver — bytes in, bytes out — so the
  // SDK dispatch path is unchanged downstream.
  const localProverFactory = (): TransactionProver => {
    if (isMobile()) {
      return TransactionProver.newCallbackProver(buildNativeProverCallback());
    }
    return TransactionProver.newLocalProver();
  };

  // Flipped by the callback right before its first irreversible write. Read in
  // the catch below to decide whether a retry is safe — see the docstring.
  let submitReached = false;
  // Whether the attempt currently running uses the local prover, i.e. whether
  // `pauseWatchdogForLocalProve` should pause (issue #775). Set immediately
  // before each `fn(...)` below, so the flag always describes the live attempt.
  let localProveAttempt = false;
  // This write's lock hold. Read at entry, which is NOT the start of the locked
  // section — the write has already awaited the client and the SDK's own layers
  // — so it is only this flow's own hold while this flow still owns the lock. If
  // recovery evicted it, the ambient hold is the SUCCESSOR's, and passing that
  // to a pause would silence the innocent successor's watchdog for the length of
  // a corpse's local prove: the wedge #775 exists to prevent, with the backstop
  // switched off. The `liveness` gate below is what makes the read safe, since
  // recovery always disposes (or marks) the client before releasing the mutex,
  // so a disposed client identifies the caller as a corpse.
  const hold = getCurrentWasmLockHold();
  const attempt: ProveAttempt = {
    markSubmitting: () => {
      submitReached = true;
    },
    pauseWatchdogForLocalProve: op => {
      if (!localProveAttempt || liveness.disposed) return op();
      // The E2E frame-gap check measures the page between these two markers (#945).
      recordProveTiming('local-prove-window open');
      return withWasmLockWatchdogPaused(op, hold).finally(() => recordProveTiming('local-prove-window close'));
    },
    provesInWorker: () => localProveAttempt && getLocalProveTransport() !== null,
    // Same gate as the pause above: an evicted flow's entry hold may be its
    // successor's. `proveInWorker` itself refuses a hold that is no longer current.
    proveInWorker: result =>
      liveness.disposed || hold === null
        ? Promise.reject(evictedPoisonError('worker prove refused: no live hold'))
        : proveInWorker(result, hold),
    holdIsCurrent: () => !liveness.disposed && hold !== null && getCurrentWasmLockHold() === hold,
    retireCaughtTrap: cause => {
      if (attempt.holdIsCurrent()) retireWasmClientForCaughtTrap(hold!, cause);
    },
    evicted: () => liveness.disposed || (hold !== null && getCurrentWasmLockHold() !== hold)
  };

  const startedAt = performance.now();
  // Open for the whole attempt so the SDK's own `proveTransaction` timings,
  // which arrive through `lib/telemetry/sdk-observer` while `fn` is running,
  // land on this attempt's entry. Closed in `finally`: an attempt left open
  // would make the next one's observations ambiguous and get them dropped.
  const telemetryAttempt = beginProveAttempt();
  // Starts the prove worker's cold start now, so it overlaps execute and sign (#945).
  if (!shouldDelegate) getLocalProveTransport()?.prewarm();
  try {
    localProveAttempt = !shouldDelegate;
    const result = !shouldDelegate ? await fn(localProverFactory(), attempt) : await fn(undefined, attempt);
    const pathLabel = shouldDelegate ? 'delegate' : isMobile() ? 'native-mobile' : 'local';
    const durationMs = performance.now() - startedAt;
    recordProveTiming(
      `path=${pathLabel} duration_ms=${durationMs.toFixed(1)} platform=${isMobile() ? 'mobile' : 'desktop'}`
    );
    // #466: always-on structured timing so an occasional 20s+ prove is visible.
    telemetryAttempt.record({ path: pathLabel, durationMs, fellBack: false });
    // Both literals named rather than picked inside the call, so the source scan
    // in `instrumentation-coverage.test.ts` sees each step reported.
    reportProve(shouldDelegate ? { startedAt, step: 'prove_delegate' } : { startedAt, step: 'prove_local' });
    // A successful prover call (whether local or remote) means the prover
    // pathway the wallet actually uses is healthy. If we'd previously
    // marked the prover as down, clear it now — the old design never
    // cleared and the banner pinned forever after a single transient 502.
    clearConnectivityIssue('prover');
    return result;
  } catch (err) {
    if (isOneClickDeadlineError(err)) throw markErrorBeforeSubmit(err);
    // A private order that can never be posted is refused on every build, so it takes no local fallback.
    if (err instanceof UnpostablePrivateOrderError) throw markErrorBeforeSubmit(err);
    // A tolerant reclaim whose input notes were all dropped fails on every prover, so it takes no local fallback.
    if (err instanceof EmptyIgnoredInputNotesError) throw markErrorBeforeSubmit(err);
    // A failed crossing write stopped the attempt before its submit, and no prover failed (#1081).
    if (isSubmitCrossingUnrecorded(err)) throw submitReached ? err : markErrorBeforeSubmit(err);
    // `submitReached` / `isApplyAfterSubmitError`: the attempt got far enough that
    // re-running it could broadcast the transaction a second time. Propagate the
    // ORIGINAL error untouched so `generateTransactionsLoop`'s
    // `isApplyAfterSubmitError` classification still sees it.
    // A trap is not a delegated-prover failure: re-running would deserialize the request again on the trapped
    // client, so it takes the non-retryable tail to its lock.
    if (
      shouldDelegate &&
      !submitReached &&
      !isApplyAfterSubmitError(err) &&
      !(err instanceof WebAssembly.RuntimeError)
    ) {
      // An evicted write must not re-run: the fallback would execute, prove and submit on a client
      // recovery took away, while the row already takes the kill path (#1233).
      if (attempt.evicted()) {
        reportProve({ startedAt, step: 'prove_delegate', error: err });
        throw evictedPoisonError('operation abandoned before the local fallback');
      }
      const remoteDurationMs = performance.now() - startedAt;
      // The remote prover path failed. Whether or not we can fall back
      // locally, the user-facing surface should know remote proving is
      // unavailable. Only categorize transport-shaped errors so we
      // don't trip the banner on semantic WASM errors (e.g. "note has
      // already been consumed").
      if (isLikelyNetworkError(err)) {
        markConnectivityIssue('prover');
      }
      // Fall back to the local path. On mobile this is the native
      // Rust prover; on desktop / extension it's the WASM local prover.
      recordProveTiming('delegate failed, retrying with local prover');
      const fallbackStartedAt = performance.now();
      const fallbackPath = isMobile() ? 'native-mobile' : 'local';
      try {
        localProveAttempt = true;
        const result = await fn(localProverFactory(), attempt);
        recordProveTiming(
          `path=${fallbackPath}-fallback duration_ms=${(performance.now() - fallbackStartedAt).toFixed(1)}`
        );
        // #466: the user waited for the stalled remote attempt AND the local
        // re-prove — record the total wall time + the remote portion, since this
        // remote→local doubling is the prime 20s+ suspect.
        telemetryAttempt.record({
          path: fallbackPath,
          durationMs: performance.now() - startedAt,
          fellBack: true,
          remoteDurationMs
        });
        // Reported as `completed`, because it was — and that is exactly why it
        // needs reporting. A fallback is invisible in every other signal: the
        // transaction lands, nothing fails, and the only trace is a user who
        // waited twice. The `prove_fallback` step is the whole fact.
        reportProve({ startedAt, step: 'prove_fallback' });
        return result;
      } catch (fallbackErr) {
        // A tolerant reclaim whose input notes were all dropped fails on every prover, so it is no failed fallback.
        if (fallbackErr instanceof EmptyIgnoredInputNotesError) {
          throw submitReached ? fallbackErr : markErrorBeforeSubmit(fallbackErr);
        }
        // The fallback proved and then stopped before its submit, so it is no failed prove (#1081).
        if (isSubmitCrossingUnrecorded(fallbackErr)) {
          throw submitReached ? fallbackErr : markErrorBeforeSubmit(fallbackErr);
        }
        // Both remote and local proving failed — a 20s+ that ends in failure is
        // exactly the worst #466 case, so record it before the error propagates.
        telemetryAttempt.record({
          path: fallbackPath,
          durationMs: performance.now() - startedAt,
          fellBack: true,
          remoteDurationMs,
          failed: true
        });
        reportProve({ startedAt, step: 'prove_fallback', error: fallbackErr });
        // Keep the remote failure attached: the retry's error is the one that
        // matters (it is the attempt that could have reached the chain), but the
        // original explains WHY there was a retry at all, and it was previously
        // dropped entirely. Only set when nothing else owns `cause`. This cannot
        // mis-classify the row: `isApplyAfterSubmitError` walks the cause chain,
        // and an apply-after-submit original never reaches this retry (it is
        // excluded by the gate above).
        if (fallbackErr instanceof Error && fallbackErr.cause === undefined) {
          fallbackErr.cause = err;
        }
        // Every attempt marks its submit, so an error from one that never did is before its submit (#1081).
        throw submitReached ? fallbackErr : markErrorBeforeSubmit(fallbackErr);
      }
    }
    // The non-delegated path failed and there is nothing to fall back to. Kept
    // out of the branch above so a local-only prover failure — the whole of
    // mobile, and any desktop build with delegation off — is not silently the
    // one prove outcome that goes unreported.
    reportProve({ startedAt, step: 'prove_local', error: err });
    // Not retryable (local prove, already-submitted attempt, or an
    // apply-after-submit failure): the original error propagates, tagged when
    // its attempt never reached its submit (#1081).
    throw submitReached ? err : markErrorBeforeSubmit(err);
  } finally {
    telemetryAttempt.end();
  }
}

/**
 * `TransactionProver` exposes `serialize()` returning a descriptor like
 * `"local"` or `"remote|<endpoint>[|<timeout_ms>]"` (per the SDK's wasm-bindgen
 * docstring). Used to decide whether a given prover is the local one — in
 * which case we route the prove step through the offscreen document for
 * multi-threading — vs. a remote one — which stays on the SDK's bundled
 * path since it's just an RPC.
 */
function isLocalProver(prover: TransactionProver): boolean {
  try {
    return (prover as unknown as { serialize: () => string }).serialize() === 'local';
  } catch (error) {
    // A trap is not an unreadable descriptor: it goes to the lock this runs under.
    if (error instanceof WebAssembly.RuntimeError) throw error;
    return false;
  }
}

/**
 * Build the `(accountId, request)` tuple for a send transaction's execute
 * step, shared by the offscreen-prove and staged send paths so both build the
 * same request from a given set of params. No two builds are byte-identical:
 * the note's serial number is random.
 *
 * Note: a fresh `AccountId` is allocated for the subsequent `executeTransaction`
 * rather than sharing one. As of SDK 0.15.9 neither `executeTransaction` nor the
 * note builders consume their `AccountId` by value (the generated glue reads
 * `__wbg_ptr` without `__destroy_into_raw`), so this is belt-and-braces — but
 * re-check the glue before relying on sharing, since a method that DOES move its
 * argument leaves the JS handle nulled.
 */
async function buildSendExecuteArgs(
  wasm: any,
  inner: any,
  senderAccountId: string,
  recipientAccountId: string,
  faucetId: string,
  noteType: NoteType | string,
  amount: string | bigint,
  resolveReclaimAfter: () => number | undefined
): Promise<{ accountId: any; request: TransactionRequest }> {
  const senderId = resolveAccountId(wasm, senderAccountId);
  const receiverId = resolveAccountId(wasm, recipientAccountId);
  // noteType arrives as either an SDK enum or the row's literal
  // 'public'/'private' string; `isPrivateNoteType` takes both and
  // throws on anything else rather than silently downgrading to public. The
  // enum is numeric (`Private = 0`), so the former `typeof === 'object'` arm
  // never matched and every non-'private' value fell through to public.
  const nt = isPrivateNoteType(noteType) ? wasm.NoteType.Private : wasm.NoteType.Public;
  // The sender's local account supplies the outgoing asset's vault key
  // (callback flag included) — see `buildSendTransactionRequest`.
  const senderAccount = await inner.getAccount(resolveAccountId(wasm, senderAccountId));
  const request = buildSendTransactionRequest(
    senderAccount ?? undefined,
    senderId,
    receiverId,
    faucetId,
    typeof amount === 'string' ? BigInt(amount) : amount,
    nt,
    EXPIRATION_DELTA_BLOCKS,
    resolveReclaimAfter()
  );
  const senderIdForExec = resolveAccountId(wasm, senderAccountId);
  return { accountId: senderIdForExec, request };
}

/**
 * Mirror of the SDK's `resolveAccountRef` (js/utils.js) — converts a string
 * account identifier (hex or bech32) into the wasm-bindgen `AccountId` type
 * that lower-level methods like `executeTransaction` and `getAccount` take.
 * The wallet stores account IDs as bech32 (`mtst1...` for testnet), but in
 * places (URL params, dApp inputs) a `0x`-prefixed hex form may also appear,
 * so handle both.
 *
 * The composite `WalletAccount.publicKey` form (`<address>_<suffix>`) is reduced
 * to its address first, exactly as `walletAccountIdToSdk` does for the SW-side
 * path — every caller here passes an ACCOUNT id, and `Address.fromBech32` only
 * parses the composite form for suffixes whose routing parameters happen to
 * decode. Ids without a `_` are unaffected. This matters most for the sender
 * account read (`getAccount`): without the split, a composite id could throw
 * where nothing read the account at all before.
 *
 * Note: each call returns a freshly-allocated `AccountId`. As of SDK 0.15.9 the
 * methods used here borrow rather than move it, but some wasm-bindgen methods do
 * move their argument (`exportAccountFile` is one) and leave the JS handle
 * nulled, so allocating per call site keeps that distinction from mattering.
 */
function resolveAccountId(wasm: any, ref: string): any {
  const address = ref.split('_')[0] ?? ref;
  if (address.startsWith('0x') || address.startsWith('0X')) {
    // Lowercase the prefix for the same reason `accountRefToSdk` does: the hex
    // DIGITS are case-insensitive but `fromHex` requires a literal '0x' and
    // throws on '0X…', so the uppercase arm led straight to a guaranteed throw.
    return wasm.AccountId.fromHex(`0x${address.slice(2)}`);
  }
  return wasm.AccountId.fromBech32(address);
}
