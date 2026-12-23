import {
  BridgeOperationAlreadyAdmittedError,
  captureBridgeWalletScope,
  prepareBridgeOperation,
  type BridgeOperationInput
} from 'lib/bridge/operation';
import { assertCompactEpochScope, assertEpochReviewedOutput } from 'lib/epoch/bridge';
import type { EpochReviewedOutput } from 'lib/epoch/types';
import { getMessage } from 'lib/i18n/core';
import { readTransactionIndexChunks, statusTypeIndexSpecs } from 'lib/miden/db/index-query';
import type { HotKeyActivationMode, IOneClickTrackingData } from 'lib/miden/db/types';
import { ClaimFeeNote, claimFeeDecisions, isWorthClaiming, totalClaimableAmount } from 'lib/miden/fees/spendable';
import { getOrCreateMultisigService, type GuardianAccountProvider } from 'lib/miden/front/guardian-manager';
import { resolveGuardianEndpoint } from 'lib/miden/guardian/account';
import { GuardianRotationInProgressError } from 'lib/miden/guardian/rotation-in-progress';
import { MidenNameRegistryMismatchError } from 'lib/miden/name/errors';
import { registerNameRowAccounts, type RegisterNameRequest } from 'lib/miden/name/note';
import { getMidenNameScope } from 'lib/miden/name/scope';
import { importedNoteIds } from 'lib/miden/note-quarantine';
import * as Repo from 'lib/miden/repo';
import { assertSwapQueueAvailable } from 'lib/miden/swap/admission';
import { assertSwapVaultBalance } from 'lib/miden/swap/balance';
import {
  getActiveOverride,
  getEffectiveNetworkName,
  hasCustomEndpointOverride,
  isNoteTransportConfigured,
  provenBadgeNetwork
} from 'lib/miden-chain/effective-endpoints';
import { cacheScope, getNativeAssetId } from 'lib/miden-chain/native-asset';
import { nearIntentsEvmChainId } from 'lib/one-click/chains';
import { assertOneClickQuoteBinding } from 'lib/one-click/client';
import { assertOneClickFundingDeadlineMatches } from 'lib/one-click/deadline';
import { type PrivateBridgeRecord, privateBridgeTotal, serializePrivateBridgeRecord } from 'lib/private-bridge/record';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import { sameGuardianEndpoint } from 'lib/settings/helpers';
import { throwIfAborted } from 'lib/shared/abort';
import { WalletAccount } from 'lib/shared/types';
import type { ConsumeEntryPoint } from 'lib/telemetry/transaction-failure';
import { isRecord } from 'lib/update/guards';
import { getUsdcxRemoteDomain, usdcxSourceChains } from 'lib/usdcx/constant';
import type { UsdcxSourceChain } from 'lib/usdcx/constant';
import { requireUsdcxFaucetId } from 'lib/usdcx/withdrawal';
import { WalletType } from 'screens/onboarding/types';

import { queueNoteImport } from '../activity/notes';
import { compareAccountIds } from '../activity/utils';
import { midenClientProxy } from '../back/miden-client-proxy';
import {
  ForeignNoteClaimRefusedError,
  isOwnClaimableNote,
  requiresOwnClaimableNotes
} from '../claimable-note-ownership';
import {
  BridgedReceiveTransaction,
  BridgedSendTransaction,
  ConsumeTransaction,
  EarnDepositTransaction,
  EarnWithdrawTransaction,
  IAgglayerDelivery,
  IApprovedCustomEffects,
  IBridgedSendNoteParams,
  IBridgeProvider,
  IConsumedAssetTotal,
  IConsumeMidenNameExtraInputs,
  IConsumeSwapSettleExtraInputs,
  IMarketDepositExtraInputs,
  IMidenNameClaimLink,
  isLiveTransaction,
  ITransaction,
  ITransactionStatus,
  RegisterNameTransaction,
  IUsdcxBurn,
  NEAR_INTENTS_NO_EVM_CHAIN_ID,
  ReplaceHotKeyTransaction,
  SendTransaction,
  SwapTransaction,
  SwitchGuardianTransaction,
  Transaction,
  UpdateProcedureThresholdTransaction
} from '../db/types';
import {
  assertValidRecallBlocks,
  CalendarRecallReviewRequiredError,
  resolveSendReclaimHeight,
  toNoteTypeString,
  toPersistedNoteType
} from '../helpers';
import { accountRefToSdk, getBech32AddressFromAccountId, sameWalletAccountId } from '../sdk/helpers';
import { withWasmClientLock } from '../sdk/miden-client';
import { isWasmClientPoisonedError } from '../sdk/wasm-client-poison';
import {
  admitOutgoingTransaction,
  hasSpendingLimits,
  type QueueCommitGuards,
  queueOutgoingTransaction,
  queueUnattributableCustomTransaction,
  resolveOutgoingSpendUsd,
  spendsOf
} from '../spending-limits/queue';
import { SpendingLimitAuthorization, SpendingLimitPriceUnavailableError } from '../spending-limits/types';
import { ConsumableNote, NoteTypeEnum, NoteType as NoteTypeString } from '../types';
import { unattendedClaimBackoffSec } from './claim-backoff';
import {
  ClaimBelowFloorError,
  ClaimFeeContext,
  ClaimFeeRefusedError,
  claimFeeNotes,
  getClaimFeeAhead,
  readClaimFeeContext
} from './claim-fee';
import {
  BRIDGED_SEND_MISSING_REQUEST_ERROR,
  EARN_DEPOSIT_MISSING_REQUEST_ERROR,
  NOTE_HELD_BY_ANOTHER_TRANSACTION_ERROR
} from './constants';
import { getNoteHoldingTransactions } from './get';
import { hotKeyRotationLockName, isLiveRotationRow } from './rotation-funding';
import { holdsNotes } from './verdict-rules';

export { ClaimBelowFloorError, ClaimFeeRefusedError } from './claim-fee';

/** A fee that the chain charges: a known, finite amount above zero. */
const isChargedFee = (fee: number | null): fee is number => fee !== null && Number.isFinite(fee) && fee > 0;

// A network-only onboarding choice uses canonical endpoints; a developer override does not prove a chain.
const badgeNetwork = () => (hasCustomEndpointOverride(getActiveOverride()) ? undefined : getEffectiveNetworkName());

/** A worker claim refused at a row write because its caller can no longer sign it; the call's rows are rolled back. */
export class ClaimInsertRefusedError extends Error {
  constructor() {
    super('Claim not queued: its caller can no longer sign it');
    this.name = 'ClaimInsertRefusedError';
  }
}

/** A custom transaction inserted before a carried-note import failed; callers must retain its queued id. */
export class TransactionQueuedError extends Error {
  readonly transactionId: string;

  constructor(transactionId: string, options: { cause: unknown }) {
    super(`Transaction ${transactionId} is queued but its carried notes could not be queued`, options);
    this.name = 'TransactionQueuedError';
    this.transactionId = transactionId;
  }
}

export const requestCustomTransaction = async (
  accountId: string,
  transactionRequestBytes: string,
  inputNoteIds?: string[],
  importNotes?: string[],
  delegateTransaction?: boolean,
  recipientAccountId?: string,
  /** Per-faucet value leaving the account, from the approval-time dry run. */
  spentAssetTotals?: IConsumedAssetTotal[],
  spendingLimitAuthorization?: SpendingLimitAuthorization,
  /** The dApp origin asking; see `ITransaction.dappOrigins`. */
  dappOrigin?: string,
  /** The NFTs the approval-time dry run showed leaving; see `ITransaction.approvedNftOutflow`. */
  approvedNftOutflow?: string[],
  /** What the approval-time dry run showed leaving the account's holdings; see `ITransaction.approvedOutflow`. */
  approvedOutflow?: IConsumedAssetTotal[],
  /**
   * The effects of the approval-time dry run that the user approved, with the note ids signing binds; see
   * `ITransaction.approvedEffects`. Generation proposes the row only when its own dry run gives the same effects, so a
   * row without them is never proposed.
   */
  approvedEffects?: IApprovedCustomEffects
): Promise<string> => {
  const byteArray = new Uint8Array(Buffer.from(transactionRequestBytes, 'base64'));
  const transaction = new Transaction(
    accountId,
    byteArray,
    inputNoteIds,
    delegateTransaction,
    recipientAccountId,
    spentAssetTotals,
    approvedEffects
  );
  // On the row from its insert, before the confirm releases the carried notes' quarantine and a sync lap can list them.
  transaction.heldNoteIds = [...new Set([...(inputNoteIds ?? []), ...importedNoteIds(importNotes)])];
  if (dappOrigin !== undefined) {
    transaction.dappOrigins = [dappOrigin];
    transaction.initiatingDappOrigin = dappOrigin;
  }
  if (approvedNftOutflow !== undefined) transaction.approvedNftOutflow = approvedNftOutflow;
  if (approvedOutflow !== undefined) transaction.approvedOutflow = approvedOutflow;
  // A measured empty list is not a spend, so it keeps the plain insert. A list that moves value
  // goes through the priced chokepoint. An unattributable charge is not that empty list: the insert
  // rechecks the policy under one write lock and refuses when a limit is present.
  if (spentAssetTotals !== undefined && spentAssetTotals.length > 0) {
    await queueOutgoingTransaction({ ...transaction, spentAssetTotals }, spentAssetTotals, spendingLimitAuthorization);
  } else if (spentAssetTotals === undefined) {
    await queueUnattributableCustomTransaction(transaction, spendingLimitAuthorization);
  } else {
    await Repo.transactions.add(transaction);
  }

  if (importNotes) {
    try {
      for (const noteBytes of importNotes) {
        await queueNoteImport(noteBytes);
      }
    } catch (cause) {
      throw new TransactionQueuedError(transaction.id, { cause });
    }
  }

  return transaction.id;
};

export const initiateConsumeTransactionFromId = async (
  accountId: string,
  noteId: string,
  delegateTransaction?: boolean,
  // Forwarded to `initiateConsumeNotesTransaction`'s bounded-retry gate. Every
  // caller of this helper runs behind an explicit user approval (the dApp
  // consume sheet, the failed-bridge "Reclaim funds" button), so they pass
  // `true`: auto-consume's backoff must not swallow a claim the user just
  // approved and answer it with the previous attempt's Failed row.
  manualRetry?: boolean,
  // A dApp's own consume request, by its origin. The dedup may answer with the dApp transaction holding the note, and
  // that id would let this dApp read another transaction's outcome and output notes, private ones included
  // (`waitForTransaction`), so only a claim may answer it, and the claim then lists the origin so the dApp may wait on
  // it. The wallet's own callers pass none and link the user to the holder instead.
  dappOrigin?: string,
  entryPoint?: ConsumeEntryPoint,
  // Miden Name delivery claim link: persisted atomically when the row is queued or adopted inside `queueConsumeRows`.
  midenNameClaim?: IMidenNameClaimLink
): Promise<string> => {
  // Routed through `midenClientProxy.getInputNoteSummary` (issue #260, slice 7a):
  // flag-ON it reads the OFFSCREEN client that owns the note (the SW client is
  // dormant then and may not have it → a spurious "not found"); flag-OFF is the
  // byte-identical inline `getInputNote(noteId)` reduction under the caller lock.
  const summary = await withWasmClientLock(async () => midenClientProxy.getInputNoteSummary(noteId));
  if (!summary) {
    throw new Error(`Note with id ${noteId} not found`);
  }
  const note: ConsumableNote = {
    id: noteId,
    faucetId: '',
    amount: '',
    senderAddress: '',
    isBeingClaimed: false,
    type: summary.noteType !== undefined ? toNoteTypeString(summary.noteType) : 'unknown'
  };
  const feeNotes: ClaimFeeNote[] =
    summary.assets === null
      ? [{ faucetId: '', amount: '', assetsUnknown: true }]
      : summary.assets.map(asset => ({ ...asset, carriesMoreAssets: false }));

  const { committedId } = await queueConsumeRows(
    accountId,
    [note],
    delegateTransaction,
    manualRetry,
    undefined,
    undefined,
    undefined,
    dappOrigin,
    midenNameClaim
      ? row => {
          const result = applyMidenNameClaimToExtraInputs(row, midenNameClaim, noteId);
          if (result.kind === 'update') row.extraInputs = result.extraInputs;
        }
      : undefined,
    entryPoint,
    undefined,
    undefined,
    new Map([[noteId, feeNotes]]),
    undefined,
    undefined,
    midenNameClaim
  );
  return committedId;
};

// NOTE: this used to take a `background` flag that routed Guardian auto-consume
// through the COLD key, because iOS hot-key signing was gated behind Face ID
// (`.userPresence` on the SE key) and a silent background claim must not pop a
// biometric prompt every AutoSync tick. That gate has been removed - the SE hot
// key is `.privateKeyUsage`-only again and signs silently - so background and
// user-initiated consumes are identical and both take the standard hot-bound
// path (see generateGuardianTransaction).
/** Single-note consume - a thin wrapper over the batch path. */
export const initiateConsumeTransaction = async (
  accountId: string,
  note: ConsumableNote,
  delegateTransaction?: boolean,
  manualRetry?: boolean,
  entryPoint?: ConsumeEntryPoint,
  canSign?: () => boolean,
  // The claim floor's fee, from an auto-consumer's per-note fallback. The queue refuses an auto-consume of a note
  // that is worth less than the floor by itself (#2192).
  verificationBaseFee?: number | null
): Promise<string> => {
  return initiateConsumeNotesTransaction(
    accountId,
    [note],
    delegateTransaction,
    manualRetry,
    undefined,
    verificationBaseFee,
    entryPoint,
    canSign
  );
};

/** What {@link queueConsumeNotes} committed: the row id callers link to, and the row covering each note. */
export interface ConsumeNotesQueueResult {
  committedId: string;
  /** The row each note joined, or the live, Completed, note-holding or Failed row that kept it out. */
  coveringTxIdByNoteId: Map<string, string>;
  feeRefusedNoteIds: string[];
}

/** Settlement refused a payback chunk because one note of its cohort is backing off or held, and nothing covers it. */
export class ClaimCohortRefusedError extends Error {
  constructor() {
    super('Claim not queued: a payback of this order is backing off or held');
    this.name = 'ClaimCohortRefusedError';
  }
}

/**
 * Queue ONE consume transaction for many notes (Claim All / Claim Group) -
 * both the wallet's consume request (`buildConsumeTransactionRequest`) and the
 * Guardian consume proposal take many notes, so batching is one proof/submit
 * instead of N.
 *
 * Per-note dedup against all non-Failed consume txs, including Completed ones.
 * Reason: getConsumableNotes() can still return a note for a short window after a local
 * consume completes (chain-sync lag). Without this, auto-consume polling creates a new
 * tx every 5s until the sync catches up. Notes that are already covered by a live row
 * (scalar `noteId` or batch `noteIds` index) are dropped from the batch. Failed txs are
 * excluded by the existing-non-Failed dedup so retries can recover from transient
 * failures, but bounded by the terminal-safe exponential-backoff policy
 * (RETRY_COOLDOWN_SEC · 2^(n-1), capped at MAX_RETRY_BACKOFF_SEC) so a deterministic
 * failure decays to a daily probe instead of an endless drip (#215, #313).
 *
 * The check-and-add is wrapped in a Dexie `rw` transaction so concurrent callers for the
 * same noteId are serialized at the DB layer. Without this, two callers that slip past
 * the isBeingClaimed gate (e.g. two Explore re-renders racing the NoteClaimStarted
 * intercom round-trip) both see `[]` from the check and both `.add()`, producing two
 * queued consume rows - the second of which fails on-chain with "note has already been
 * consumed" and spuriously trips the connectivity-issue banner.
 *
 * Returns the queued batch row id, or - when every note was deduped away - the
 * id of the row that blocked the most recent note (live/Completed dedup winner
 * or the most recent Failed row from the backoff gate), so callers always get
 * a stable "this note already has a tx" response. `coveringTxIdByNoteId` names the
 * row covering EACH note, because a partly deduplicated batch's id covers only the
 * notes that joined it.
 *
 * `settlementLink` is swap settlement's: the order a row settles, written in the insert that creates the row, so
 * no running processor ever sees a settlement claim without it (#1644).
 *
 * `cohortNoteIds`, when passed, is every payback of the order this pass is about to claim, across all of its chunks.
 * Inside the same dedup transaction, before any row is written, a member that is backing off or held by a dApp
 * transaction, and that no live or completed claim covers, refuses the call with {@link ClaimCohortRefusedError}
 * and writes nothing. A member a live or completed claim already covers does not block. Callers that omit the cohort
 * keep skipping those notes one by one.
 */
export const queueConsumeNotes = async (
  accountId: string,
  notes: ConsumableNote[],
  delegateTransaction?: boolean,
  manualRetry?: boolean,
  isolateNotesWithFailedBatch?: boolean,
  verificationBaseFee?: number | null,
  entryPoint?: ConsumeEntryPoint,
  canSign?: () => boolean,
  settlementLink?: IConsumeSwapSettleExtraInputs,
  cohortNoteIds?: readonly string[]
): Promise<ConsumeNotesQueueResult> =>
  queueConsumeRows(
    accountId,
    notes,
    delegateTransaction,
    manualRetry,
    isolateNotesWithFailedBatch,
    verificationBaseFee,
    undefined,
    undefined,
    settlementLink
      ? row => {
          row.extraInputs = { ...(row.extraInputs ?? {}), ...settlementLink };
        }
      : undefined,
    entryPoint,
    canSign,
    undefined,
    undefined,
    undefined,
    cohortNoteIds
  );

/**
 * Queue the creator-side reclaim of a zero-fill PSWAP tip. Its tip is still an
 * output note, so the ordinary consume builder (which resolves input-note ids)
 * cannot build it later. Persist the already fee-aware request and settlement
 * link in the same Dexie transaction that inserts the row; an active processing
 * loop must never observe the row in between those writes.
 */
export const initiatePswapReclaimTransaction = async (
  accountId: string,
  note: ConsumableNote,
  requestBytes: Uint8Array,
  swapOrderTxId: string,
  delegateTransaction?: boolean,
  canSign?: () => boolean
): Promise<string> =>
  (
    await queueConsumeRows(
      accountId,
      [note],
      delegateTransaction,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      row => {
        row.requestBytes = requestBytes;
        row.extraInputs = { swapOrderTxId, swapSettleKind: 'reclaim' };
      },
      'swap_settlement',
      canSign
    )
  ).committedId;

/** The sale a GC purchase fills, as `findLiveGcSale` (`lib/miden/arcade/gc-sale.ts`) quotes it. */
export interface GcPurchaseQuote {
  saleNoteId: string;
  sellerAccountId: string;
  /** The pay faucet (USDCx) and the fill, in base units. */
  payFaucetId: string;
  fillAmount: bigint;
  /** The GC faucet and what the fill buys, in base units. */
  gcFaucetId: string;
  expectedAmount: bigint;
}

/**
 * Queue an Arcade GC purchase: a consume row on the seller's public PSWAP sale note, with the fill and the GC it
 * buys recorded on the row. The row carries no request yet: the fee-aware fill request is built from the node's
 * copy of the note right before it runs (`gcPurchaseOf` in `lib/miden/transaction`), so nothing here needs the
 * WASM client and the extension popup can queue it. Dedup is per sale note, like every claim: a purchase that is
 * live or completed on this note blocks another, which is right, since the note is spent once it completes and
 * the next purchase fills the remainder under a new id. A deliberate tap retries a failed note at once.
 */
export const initiateGcPurchaseTransaction = async (
  accountId: string,
  quote: GcPurchaseQuote,
  delegateTransaction?: boolean,
  spendingLimitAuthorization?: SpendingLimitAuthorization
): Promise<string> =>
  (
    await queueConsumeRows(
      accountId,
      [
        {
          id: quote.saleNoteId,
          faucetId: quote.gcFaucetId,
          amount: quote.expectedAmount.toString(),
          senderAddress: quote.sellerAccountId,
          isBeingClaimed: false,
          type: NoteTypeEnum.Public,
          carriesMoreAssets: false
        }
      ],
      delegateTransaction,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      row => {
        row.extraInputs = {
          gcPurchase: {
            saleNoteId: quote.saleNoteId,
            sellerAccountId: quote.sellerAccountId,
            payFaucetId: quote.payFaucetId,
            fillAmount: quote.fillAmount.toString(),
            gcFaucetId: quote.gcFaucetId,
            expectedAmount: quote.expectedAmount.toString()
          }
        };
      },
      'arcade_gc_purchase',
      undefined,
      undefined,
      undefined,
      {
        spends: [{ faucetId: quote.payFaucetId, amount: quote.fillAmount }],
        authorization: spendingLimitAuthorization
      }
    )
  ).committedId;

/** Options for {@link initiateRotationFundingClaim}; each has the meaning of its `initiateConsumeNotesTransaction` twin. */
export interface RotationFundingClaimOptions {
  delegate?: boolean;
  manualRetry?: boolean;
  verificationBaseFee?: number | null;
  canSign?: () => boolean;
}

/**
 * Queue the everyday-key rotation gate's claim (#805): native notes only, on rows stamped
 * `rotationFunding`, which generation signs with the recovery key. Refuses before any
 * write when given no notes, the native asset is unknown, or a note's `faucetId` is
 * anything else - the empty-list and native-asset refusals name this entry, not
 * `queueConsumeRows`' shared one, and the native-asset refusal is an early refusal only:
 * a `ConsumableNote` names just its note's first fungible asset, so the actual guarantee
 * that every asset in the row is native is `assertRotationFundingNotesNative`, checked
 * again at generation time.
 *
 * Otherwise the shared queue, with isolation on: per-note dedup against every live
 * consume row of the account, flagged or not. Only the #215 backoff differs, counting
 * nothing but earlier flagged failures (see `queueConsumeRows`).
 *
 * Callers must hold the `hotKeyRotationLockName` Web Lock for the account before calling
 * this; only `enqueueRotationFundingClaim` below does.
 */
export const initiateRotationFundingClaim = async (
  accountId: string,
  notes: ConsumableNote[],
  opts: RotationFundingClaimOptions = {}
): Promise<string> => {
  if (notes.length === 0) {
    throw new Error('initiateRotationFundingClaim requires at least one note');
  }
  let nativeFaucetId: string | null;
  try {
    nativeFaucetId = await getNativeAssetId();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    nativeFaucetId = null;
  }
  if (!nativeFaucetId) {
    throw new Error('Rotation funding claim refused: the native asset is not known yet');
  }
  const foreign = notes.find(note => note.faucetId !== nativeFaucetId);
  if (foreign) {
    throw new Error(`Rotation funding claim refused: note ${foreign.id} is not the native asset`);
  }
  const { committedId } = await queueConsumeRows(
    accountId,
    notes,
    opts.delegate,
    opts.manualRetry,
    true,
    opts.verificationBaseFee,
    true,
    undefined,
    undefined,
    'rotation_funding',
    opts.canSign
  );
  return committedId;
};

/**
 * Queue the gate's funding claim unless the rotation is live, under the rotation's own
 * lock. Resolves to the id `initiateRotationFundingClaim` returns, or `null` when a
 * rotation row blocked it.
 */
export async function enqueueRotationFundingClaim(
  accountPublicKey: string,
  notes: ConsumableNote[],
  opts: RotationFundingClaimOptions
): Promise<string | null> {
  let txId: string | null = null;
  await navigator.locks.request(hotKeyRotationLockName(accountPublicKey), async () => {
    const [rotation] = await readTransactionIndexChunks(
      Repo.transactions,
      statusTypeIndexSpecs([
        [ITransactionStatus.Queued, 'replace-hot-key'],
        [ITransactionStatus.GeneratingTransaction, 'replace-hot-key']
      ]),
      row => isLiveRotationRow(row, accountPublicKey),
      { limit: 1 }
    );
    if (rotation) return;
    txId = await initiateRotationFundingClaim(accountPublicKey, notes, opts);
  });
  return txId;
}

/** What this account's consume rows say about a new claim of one note. */
export interface NoteClaimCoverage {
  /** This account's consume rows covering the note, rows restored from a backup excluded. */
  rows: ITransaction[];
  /** A claim that keeps any other out: live, completed, or holding its notes while the reconciler judges it. */
  liveOrCompleted?: ITransaction;
  /** The note's most recent failed claim, while the backoff since it still runs. */
  backingOff?: ITransaction;
}

/**
 * The dedup and backoff reads `queueConsumeRows` makes for one note. Shared with swap settlement, so a reclaim the
 * queue would refuse is never built; the queue runs it inside its rw transaction, so its check and add stay atomic.
 */
export const noteClaimCoverage = async (
  accountId: string,
  noteId: string,
  nowSec: number,
  // The rotation gate's claim (#805) counts only earlier rotation-funding failures in its backoff.
  rotationFunding?: boolean
): Promise<NoteClaimCoverage> => {
  // Read every consume row covering this noteId once (scalar `noteId` index for legacy/single rows, multi-entry
  // `noteIds` for batch rows), then partition: the blocking rows (dedup) and every lifetime Failed (backoff).
  const byScalar = await Repo.transactions.where('noteId').equals(noteId).toArray();
  const byBatch = await Repo.transactions.where('noteIds').equals(noteId).toArray();
  const dedupedRows = new Map([...byScalar, ...byBatch].map(tx => [tx.id, tx]));
  const rows = [...dedupedRows.values()].filter(
    // `restoredFromBackup` rows are excluded: dedup asks "did THIS wallet
    // already claim this note", and a restored row is not evidence of that -
    // it is whatever the backup's author wrote. Counting one would let a
    // dump naming a note id block that note from ever being claimed, for
    // auto-consume and for an explicit Claim alike.
    tx => tx.type === 'consume' && !tx.restoredFromBackup && compareAccountIds(tx.accountId, accountId)
  );

  // A live or completed claim wins, and so does one that holds its notes while the reconciler still judges it
  // (#1081): a second consume would compete for the nullifier the reconciler reads. One that holds nothing does
  // not block, since only a verdict would ever release it.
  const liveOrCompleted = rows.find(
    tx => isLiveTransaction(tx) || tx.status === ITransactionStatus.Completed || holdsNotes(tx, nowSec)
  );

  const failures = rows
    .filter(tx => tx.status === ITransactionStatus.Failed && (!rotationFunding || tx.rotationFunding === true))
    .sort((a, b) => (b.completedAt ?? b.initiatedAt) - (a.completedAt ?? a.initiatedAt));
  const mostRecentFailed = failures[0];
  // Exponential backoff keyed on the note+account's LIFETIME failure count:
  // the required idle gap doubles with every failure (RETRY_COOLDOWN_SEC ·
  // 2^(n-1)), capped at MAX_RETRY_BACKOFF_SEC. Counting lifetime failures -
  // not a sliding window - is what terminates the storm; see the policy note
  // on the constants below (#215, #313).
  const backoffSec = unattendedClaimBackoffSec(failures.length);
  const backingOff =
    mostRecentFailed && nowSec - (mostRecentFailed.completedAt ?? mostRecentFailed.initiatedAt) < backoffSec
      ? mostRecentFailed
      : undefined;

  return { rows, liveOrCompleted, backingOff };
};

const queueConsumeRows = async (
  accountId: string,
  notes: ConsumableNote[],
  delegateTransaction?: boolean,
  // True when this is an explicit user-initiated claim/retry (the Claim,
  // Retry, Claim All / Claim Group buttons) rather than auto-consume's
  // background polling. The bounded-retry failure gate below exists only to
  // throttle auto-consume's retry storms (#215); it must NOT suppress a user
  // who deliberately taps Retry.
  manualRetry?: boolean,
  // Auto-consume only. A note that already carries a FAILED BATCH row is given a
  // row of its own instead of rejoining a batch.
  //
  // This is what actually delivers the poison-note isolation the auto-consume call
  // sites describe. Their own `try/catch` around this function cannot: this is a
  // queue write, so it throws only on a DB error or the empty-notes guard, while an
  // un-consumable note fails much later, at generation time, inside the processing
  // loop. A Miden transaction is atomic, so that failure fails the whole batch and
  // - because the backoff gate above counts a shared row's failure once for EVERY
  // note id it carries - one poison note dragged its healthy batch-mates into the
  // same doubling backoff, up to the 24h cap. Per-note rows used to confine that to
  // the offending note; batching reinstated it.
  //
  // Splitting on the NEXT enqueue rather than at the moment of failure is deliberate:
  // it keeps this decision inside the same dedup/backoff transaction that already
  // owns "what may be queued for this note", and it never requeues a row as a fresh
  // write - an abandoned pipeline can still submit, so a requeue there could become a
  // second payment. The cost is one recovery pass at N fees after a batch failure,
  // which is the trade the call sites already promise and strictly better than
  // stranding every healthy note for a day.
  //
  // Off by default, because it changes how many rows one call creates: the swap
  // settlement path links its returned id to a swap order, and manual Claim All
  // navigates to it.
  isolateNotesWithFailedBatch?: boolean,
  // The claim floor's fee (`getClaimFloorBaseFee`), when the caller is an unattended auto-consumer.
  // Required for isolation to be SAFE, not merely for it to happen.
  //
  // Auto-consume admits a batch when the notes are worth one fee TOGETHER. Isolation
  // then turns that one transaction into N, each paying its own fee -- so a note that
  // only ever justified a shared claim must not be isolated, or the wallet spends more
  // than it collects on its own initiative. With the fee in hand, such a note stays
  // batched instead (see the isolation branch for why batched, not dropped).
  //
  // `null`/omitted isolates every candidate, which is right for a manual retry: the user
  // asked, so the isolation compares against 0, not the unknown fee the claim floor refuses.
  verificationBaseFee?: number | null,
  // The rotation gate's claim (#805): stamped on every row this creates, and the only
  // earlier failures its backoff counts. An ordinary row's failure (a hot-bound claim, a
  // dApp request) says nothing about whether a recovery-key claim can succeed, and must
  // not park the only way out of the gate.
  rotationFunding?: boolean,
  // The dApp origin whose consume request this is (`initiateConsumeTransactionFromId`): every row this creates lists it
  // from its insert. See `ITransaction.dappOrigins`.
  dappOrigin?: string,
  // Applied before insertion. Used by prepared request rows whose bytes and
  // routing metadata must become visible atomically with the queued row.
  initializeRow?: (row: ConsumeTransaction) => void,
  // Stamped on every row this creates, in the same insert, so a failed claim's report can name it from the row.
  entryPoint?: ConsumeEntryPoint,
  // The service worker's own claims only, which nobody signs while the vault is locked. Asked right before each row
  // is written, after every await of the call, so a lock that landed meanwhile queues nothing: a refusal throws
  // `ClaimInsertRefusedError`, which aborts this Dexie transaction and rolls back the rows the call already wrote.
  canSign?: () => boolean,
  feeContext?: ClaimFeeContext,
  feeNotesById?: ReadonlyMap<string, readonly ClaimFeeNote[]>,
  outgoing?: { spends: readonly IConsumedAssetTotal[]; authorization?: SpendingLimitAuthorization },
  // Every payback of one swap order this pass will claim, across chunks. Checked below, before any row is written,
  // with the same coverage and held-note reads as the per-note loop. One member backing off or held by a dApp
  // transaction, and not covered by a live or completed claim, writes nothing and throws `ClaimCohortRefusedError`.
  // A covered member does not block. Omitted, each note is skipped on its own.
  cohortNoteIds?: readonly string[],
  midenNameClaim?: IMidenNameClaimLink
): Promise<ConsumeNotesQueueResult> => {
  if (notes.length === 0) {
    throw new Error('initiateConsumeNotesTransaction requires at least one note');
  }
  // A claim from the claim list takes only this account's notes, whatever list the
  // caller read: a stale or older list can still name another trader's PSWAP order,
  // and consuming it fills that order from this account's balance (#2118).
  if (midenNameClaim === undefined && requiresOwnClaimableNotes(entryPoint)) {
    const foreign = notes
      .filter(note => !isOwnClaimableNote(note) || note.swapOrder?.role === 'tip')
      .map(note => note.id);
    if (foreign.length > 0) throw new ForeignNoteClaimRefusedError(foreign);
  }

  // This pre-pass saves a WASM probe only; the rw transaction still decides what may be written.
  const mayWrite = await Repo.db.transaction('r', Repo.transactions, async () => {
    const heldNoteIds = new Set((await getNoteHoldingTransactions(accountId)).flatMap(row => row.heldNoteIds ?? []));
    const nowSec = Math.floor(Date.now() / 1000);
    for (const note of notes) {
      const { liveOrCompleted, backingOff } = await noteClaimCoverage(accountId, note.id, nowSec, rotationFunding);
      if (!liveOrCompleted && !heldNoteIds.has(note.id) && (manualRetry || !backingOff)) return true;
    }
    return false;
  });
  const context =
    feeContext ??
    (mayWrite
      ? await readClaimFeeContext(accountId)
      : { vaultFeeAsset: null, nativeAssetId: null, verificationBaseFee: null });

  // The claim floor applies to auto-consume only (#2192). A user claim always queues, and the rotation gate and swap
  // settlement have their own rules.
  const unattended = entryPoint === 'auto_consume' && !manualRetry;
  // The fee this call read is newer than the caller's. Use it when it is a real fee, so a fee that the chain reports
  // after the caller measured its batch still applies. Without it, the caller's fee applies: 0 on a chain with no
  // fee, and null (unknown) refuses the claim.
  const claimFloorFee = isChargedFee(context.verificationBaseFee)
    ? context.verificationBaseFee
    : (verificationBaseFee ?? null);
  // For other callers an unknown fee isolates each candidate, as before.
  const isolationFee = unattended ? claimFloorFee : (verificationBaseFee ?? 0);

  let outgoingPrice: bigint | SpendingLimitPriceUnavailableError | undefined;
  if (outgoing !== undefined && mayWrite && (await hasSpendingLimits(accountId))) {
    outgoingPrice = await resolveOutgoingSpendUsd(outgoing.spends);
  }
  const tables = outgoing !== undefined ? [Repo.spendingLimits, Repo.transactions] : [Repo.transactions];
  const insertRows = async (): Promise<ConsumeNotesQueueResult | undefined> => {
    const queueable: ConsumableNote[] = [];
    // Notes that have already lost a shared batch row and so must not join another.
    const isolate: ConsumableNote[] = [];
    let blockingId: string | null = null;
    // A skipped note's row is the one that kept it out, not the one the other notes joined.
    const coveringTxIdByNoteId = new Map<string, string>();
    const nowSec = Math.floor(Date.now() / 1000);
    // The notes a dApp transaction will consume, held while it is live or awaiting its verdict and for a grace window
    // after it completed (`isNoteHoldingRow`): a claim of one races that transaction for the note, or follows it into
    // a nullifier the note list has not read yet. Read by `heldNoteIds`, since completion can re-type the row.
    const heldByDappTransaction = new Map<string, string>();
    for (const row of await getNoteHoldingTransactions(accountId)) {
      for (const noteId of row.heldNoteIds ?? []) {
        if (!heldByDappTransaction.has(noteId)) heldByDappTransaction.set(noteId, row.id);
      }
    }

    // The cohort is re-read on every chunk. A note this pass already admitted is a live claim and does not block;
    // one backing off or held anywhere refuses the chunk, so the pass cannot queue the others alone.
    if (cohortNoteIds !== undefined) {
      for (const noteId of cohortNoteIds) {
        const { liveOrCompleted, backingOff } = await noteClaimCoverage(accountId, noteId, nowSec, rotationFunding);
        if (!liveOrCompleted && (backingOff || heldByDappTransaction.has(noteId))) {
          throw new ClaimCohortRefusedError();
        }
      }
    }

    // Grant inside the same rw transaction as dedup so removeClaimMadeElsewhere cannot delete an adopted row in between.
    const grantOrigin = async (id: string): Promise<void> => {
      if (dappOrigin === undefined) return;
      const row = await Repo.transactions.where({ id }).first();
      // A dApp transaction carries `heldNoteIds` whatever its type, since completion can re-type it as a consume.
      if (row?.type !== 'consume' || row.heldNoteIds !== undefined) {
        throw new Error(NOTE_HELD_BY_ANOTHER_TRANSACTION_ERROR);
      }
      if (row.dappOrigins?.includes(dappOrigin)) return;
      await Repo.transactions.where({ id }).modify((dbTx: ITransaction) => {
        dbTx.dappOrigins = [...(dbTx.dappOrigins ?? []), dappOrigin];
      });
    };

    for (const note of notes) {
      const {
        rows: sameAccount,
        liveOrCompleted,
        backingOff
      } = await noteClaimCoverage(accountId, note.id, nowSec, rotationFunding);
      if (liveOrCompleted) {
        await grantOrigin(liveOrCompleted.id);
        blockingId = blockingId ?? liveOrCompleted.id;
        coveringTxIdByNoteId.set(note.id, liveOrCompleted.id);
        if (midenNameClaim) {
          await Repo.transactions.where({ id: liveOrCompleted.id }).modify((dbTx: ITransaction) => {
            const applied = applyMidenNameClaimToExtraInputs(dbTx, midenNameClaim, note.id);
            if (applied.kind !== 'update') return false;
            dbTx.extraInputs = applied.extraInputs;
            return undefined;
          });
        }
        // An explicit user retry must take effect NOW, even when the blocking row
        // is one the loop has backed off (guardian 429 requeue → nextEligibleAt up
        // to 5 min, #617; likewise the 409 / prover-outage requeues). Dedup still
        // wins - we never queue a second row for the same note - but clearing the
        // cooldown lets the existing row be picked on the next cycle instead of
        // making a deliberate tap look like it did nothing. Same reasoning as
        // `requeueFailedTransaction`, which clears it for the Failed-row path.
        if (
          manualRetry &&
          liveOrCompleted.status === ITransactionStatus.Queued &&
          (liveOrCompleted.nextEligibleAt ||
            liveOrCompleted.unauthorizedRetryUntil !== undefined ||
            liveOrCompleted.claimedElsewhereCheckUntil !== undefined)
        ) {
          await Repo.transactions.where({ id: liveOrCompleted.id }).modify((dbTx: ITransaction) => {
            dbTx.nextEligibleAt = undefined;
            // Same reasoning as the cooldown above: a deliberate tap earns a
            // fresh unauthorized-retry budget, or the row stays terminal on its
            // next unauthorized failure however long the user waits.
            dbTx.unauthorizedRetryUntil = undefined;
            // And a fresh Guardian-history check window for a multi-device claim retry.
            dbTx.claimedElsewhereCheckUntil = undefined;
            // And the guardian backoff, so the tapped row's next requeue waits its arm's base cooldown (#1223).
            dbTx.requeueStreak = undefined;
          });
        }
        continue;
      }

      // Unlike a claim above, a tap leaves the dApp transaction's own backoff alone: it is not a retry of that row.
      const dappTransactionId = heldByDappTransaction.get(note.id);
      if (dappTransactionId !== undefined) {
        await grantOrigin(dappTransactionId);
        blockingId = blockingId ?? dappTransactionId;
        coveringTxIdByNoteId.set(note.id, dappTransactionId);
        continue;
      }

      // Bounded-retry gate: no row blocks this note+account, only Failed ones and claims that hold nothing remain.
      // Skipped entirely for explicit user retries (`manualRetry`) - a deliberate
      // tap must always queue a fresh attempt rather than be throttled by the
      // auto-consume backoff.
      if (!manualRetry && backingOff) {
        await grantOrigin(backingOff.id);
        blockingId = blockingId ?? backingOff.id;
        coveringTxIdByNoteId.set(note.id, backingOff.id);
        continue;
      }

      // A shared row that failed is not evidence about THIS note - it names every note
      // it carried. Give the note its own row so its next outcome is its own.
      const failedBatchRow = sameAccount.find(
        tx =>
          tx.status === ITransactionStatus.Failed &&
          (tx.noteIds?.length ?? 0) > 1 &&
          (!rotationFunding || tx.rotationFunding === true)
      );
      // A row of its own means a FEE of its own, so only a note that can pay for a
      // transaction by itself may be isolated. Auto-consume admits a batch on what its
      // notes are worth TOGETHER, which says nothing about any one of them.
      //
      // A note that cannot fund its own transaction therefore STAYS IN THE BATCH, and
      // that is the whole answer for it: batched is the only way it can ever be claimed,
      // so removing it from batches means the wallet never claims it at all. Twenty
      // notes at 20x the base fee are each below the floor and together worth 400x - an
      // earlier revision of this dropped every one of them, permanently, because the
      // failed-batch row that made them isolation candidates is never pruned.
      //
      // The residual is that such a note can fail a batch again and cost its mates
      // another lap of the #215 backoff. That is bounded (the backoff doubles and the
      // batch total is re-checked each pass) and strictly better than stranding real
      // value forever, whereas isolating it would pay a fee larger than it collects.
      if (isolateNotesWithFailedBatch && failedBatchRow && isWorthClaiming(note.amount, isolationFee)) {
        isolate.push(note);
      } else {
        queueable.push(note);
      }
    }

    // Isolation must not leave behind a batch that cannot pay for its own transaction.
    // The caller measured the FULL set against one fee; pulling the worthy notes out
    // into rows of their own leaves a remainder that was never measured on its own, and
    // a remainder of one below-floor note is simply that note claimed alone at a loss --
    // exactly what excluding it from isolation was meant to avoid.
    //
    // So when the remainder cannot stand by itself, nothing is isolated this pass: the
    // whole set goes out as one batch for one fee, which is what the caller verified.
    // The poison note keeps its mates for one more lap of the #215 backoff, and no note
    // is either claimed at a loss or stranded.
    if (
      isolate.length > 0 &&
      queueable.length > 0 &&
      !isWorthClaiming(totalClaimableAmount(queueable.map(n => n.amount)), isolationFee)
    ) {
      queueable.push(...isolate);
      isolate.length = 0;
    }

    // Auto-consume only (#2192). The caller measured its FULL set against one fee. The
    // loop above then removed each note that a claim covers, a dApp transaction holds or
    // the #215 backoff parks, and the caller cannot see the backoff. The remainder is the
    // transaction that pays the fee, so the remainder is measured here, after every filter.
    //
    // A remainder below the floor is not queued. Its notes stay pending until more notes
    // arrive or the user claims them. Without this check, one dust note was claimed alone
    // for a full fee each time a larger note of its batch was in backoff.
    //
    // The isolated notes need no second check: each one passed the floor by itself above.
    if (
      unattended &&
      queueable.length > 0 &&
      !isWorthClaiming(totalClaimableAmount(queueable.map(n => n.amount)), claimFloorFee)
    ) {
      queueable.length = 0;
    }

    if (queueable.length === 0 && isolate.length === 0) {
      // No note was removed, so no row answers for these notes: the whole set is below the floor.
      if (blockingId === null) throw new ClaimBelowFloorError();
      return { committedId: blockingId, coveringTxIdByNoteId, feeRefusedNoteIds: [] };
    }

    // A cap created after the price probe needs a value before admission. Leave the lock and
    // resolve it, then run dedup again in the new write transaction before admitting any row.
    if (outgoing !== undefined && outgoingPrice === undefined && (await hasSpendingLimits(accountId))) {
      return undefined;
    }

    const ahead = await getClaimFeeAhead(accountId);
    const feeRefusedNoteIds: string[] = [];
    const createdIds: string[] = [];
    // No await between the check and the write it guards.
    const insert = async (rowNotes: ConsumableNote[]): Promise<void> => {
      const feeNotes = claimFeeNotes(rowNotes, feeNotesById);
      const [decision] = claimFeeDecisions(
        [feeNotes],
        ahead,
        context.vaultFeeAsset,
        context.nativeAssetId,
        context.verificationBaseFee
      );
      if (decision?.shortfall) {
        feeRefusedNoteIds.push(...rowNotes.map(note => note.id));
        return;
      }
      const row = newRow(rowNotes);
      row.feeAdmission = decision?.admission;
      if (decision?.admission === 'balance_unknown') {
        row.feeBalanceUnknownReason = context.balanceUnknownReason ?? 'unavailable';
      }
      if (canSign && !canSign()) throw new ClaimInsertRefusedError();
      const admitted =
        outgoing === undefined
          ? row
          : await admitOutgoingTransaction(row, outgoing.spends, outgoingPrice, outgoing.authorization, nowSec);
      await Repo.transactions.add(admitted);
      createdIds.push(row.id);
      for (const note of rowNotes) coveringTxIdByNoteId.set(note.id, row.id);
      // Keep the original facts: no earlier row's fee is charged against a later row.
      ahead.push(...feeNotes);
    };
    const newRow = (rowNotes: ConsumableNote[]): ConsumeTransaction => {
      const row = Object.assign(new ConsumeTransaction(accountId, rowNotes, delegateTransaction, feeNotesById), {
        badgeNetwork: badgeNetwork()
      });
      if (rotationFunding) row.rotationFunding = true;
      if (dappOrigin !== undefined) {
        row.dappOrigins = [dappOrigin];
        row.initiatingDappOrigin = dappOrigin;
      }
      if (entryPoint !== undefined) row.consumeEntryPoint = entryPoint;
      initializeRow?.(row);
      return row;
    };
    // One row EACH for the isolated notes, then one shared row for the remainder. A
    // single-note row is exactly what `initiateConsumeTransaction` produces, so an
    // isolated note rejoins the ordinary per-note lifecycle.
    for (const note of isolate) {
      await insert([note]);
    }
    if (queueable.length > 0) {
      await insert(queueable);
    }
    const committedId = createdIds[0] ?? blockingId;
    if (committedId === null) throw new ClaimFeeRefusedError();
    return { committedId, coveringTxIdByNoteId, feeRefusedNoteIds };
  };
  const result = await Repo.db.transaction('rw', tables, insertRows);
  if (result !== undefined) return result;
  outgoingPrice = await resolveOutgoingSpendUsd(outgoing!.spends);
  return (await Repo.db.transaction('rw', tables, insertRows))!;
};

/** {@link queueConsumeNotes}, for the callers that need only the committed row id. */
export const initiateConsumeNotesTransaction = async (...args: Parameters<typeof queueConsumeNotes>): Promise<string> =>
  (await queueConsumeNotes(...args)).committedId;

/**
 * Bounded-retry policy for auto-consume.
 *
 * Background: the consume dedup at `initiateConsumeTransaction` excludes
 * `Failed` rows by design so retries can recover from *transient* failures
 * (e.g., kernel `auth::request` errors that clear once chain state
 * advances). But without a brake, an upstream deterministic failure
 * combined with auto-consume's polling cadence + tab-switch remounts
 * produces an unbounded retry storm - one user empirically observed 122+
 * consume/Failed rows for 2 notes in 38 minutes (#215).
 *
 * The original #215 fix was a sliding *window* throttle (cap N failures per
 * 30 min, then one attempt per 5 min). That bounds the *rate* but never the
 * *lifetime*: old failures age out of the window, so a note that
 * `getConsumableNotes` keeps offering yet that fails on-chain every time (a
 * deterministic rejection the consumability annotation misses, a `mock`
 * network, an "already consumed" race) drips one failure every 5 min
 * forever - 49 failures over 4 days in the captured profile (#313).
 *
 * Policy (terminal-safe exponential backoff):
 *   - n = the note+account's LIFETIME Failed rows.
 *   - Require RETRY_COOLDOWN_SEC · 2^(n-1) of idle since the most recent
 *     Failed `completedAt` before allowing another attempt, capped at
 *     MAX_RETRY_BACKOFF_SEC.
 *
 * The interval therefore grows without bound (15 min → 30 → 60 → … → 24 h),
 * so the storm decays to at most a daily probe. It stays a *probe*, not a
 * permanent give-up: a note that later becomes consumable (its reclaim
 * height is reached, chain state advances) is retried at the next expiry and
 * recovers on its own - no failure-class parsing, no stuck-forever state. A
 * transient failure that clears early still retries promptly because a
 * Completed row reactivates the existing-non-Failed dedup branch, and an
 * explicit user Retry (`manualRetry`) bypasses the backoff entirely.
 *
 * The first wait is 15 minutes, not 5: a failed claim is shown to the user with
 * its error and the time of the next attempt (`failed-claims.ts`), so a quick
 * second failure adds nothing that the user can act on.
 *
 * The constants and the schedule are in `claim-backoff.ts`, which the display
 * modules read without this queue.
 */
export { MAX_RETRY_BACKOFF_SEC, RETRY_COOLDOWN_SEC } from './claim-backoff';

/**
 * Queue a swap (PSWAP-create) transaction: the account offers `offeredAmount`
 * of `offeredFaucetId` in exchange for `requestedAmount` of `requestedFaucetId`.
 * The offered side maps onto `faucetId`/`amount`; the requested side lives in
 * `extraInputs`. Dispatched via `MidenClientInterface.swapTransaction`.
 *
 * `noteType` is the type of the ORDER note. A private order reaches the solver only through the solver's Wallet
 * Orders API, so the caller offers it only while that API is on and open; this function does not check the API.
 * The row keeps `noteType` only for a private order, so a public row has the same shape as before.
 */
export const initiateSwapTransaction = async (
  accountId: string,
  offeredFaucetId: string,
  offeredAmount: bigint,
  requestedFaucetId: string,
  requestedAmount: bigint,
  delegateTransaction?: boolean,
  expirySeconds: number = 120,
  autoConsume: boolean = true,
  slippageBps?: number,
  spendingLimitAuthorization?: SpendingLimitAuthorization,
  noteType: NoteTypeString = NoteTypeEnum.Public
): Promise<string> => {
  // Normalized before any write, as a send's is: a numeric SDK value stored on the row would fail string compares.
  const persistedNoteType = toPersistedNoteType(noteType);
  const scope = cacheScope();
  await assertSwapVaultBalance(accountId, offeredFaucetId, offeredAmount, scope);
  const dbTransaction = new SwapTransaction(
    accountId,
    offeredFaucetId,
    offeredAmount,
    requestedFaucetId,
    requestedAmount,
    delegateTransaction,
    expirySeconds,
    autoConsume,
    slippageBps
  );
  dbTransaction.extraInputs.balanceScope = scope;
  if (persistedNoteType === NoteTypeEnum.Private) dbTransaction.noteType = NoteTypeEnum.Private;
  await queueOutgoingTransaction(
    { ...dbTransaction, badgeNetwork: badgeNetwork() },
    spendsOf(dbTransaction),
    spendingLimitAuthorization,
    undefined,
    () => assertSwapQueueAvailable(accountId, scope)
  );

  return dbTransaction.id;
};

/**
 * Queue a send.
 *
 * Refuses a PRIVATE send outright when no note-transport endpoint is configured
 * for the effective network, rather than queueing one that cannot possibly be
 * delivered. Throwing here is the whole point: this runs BEFORE anything is
 * queued, proved or submitted, so the user keeps their assets and sees an error
 * they can act on. Allowing it through inverts that: with no transport every relay
 * fails with `NoteTransportError::Disabled` and no retry can do better, so the send
 * would land on chain and reach nobody. Every private send on such a network would
 * be an unrecoverable loss.
 *
 * This is not hypothetical: `MIDEN_NOTE_TRANSPORT_LAYER_ENDPOINTS` has no mainnet
 * entry, and mainnet is a selectable network.
 *
 * Public sends are unaffected - the chain carries the whole note, so they need no
 * transport at all and must keep working on a transport-less network.
 */
export const initiateSendTransaction = async (
  senderAccountId: string,
  recipientAccountId: string,
  faucetId: string,
  noteType: NoteTypeString,
  amount: bigint,
  recallBlocks?: number,
  delegateTransaction?: boolean,
  spendingLimitAuthorization?: SpendingLimitAuthorization,
  /** The dApp origin asking; absent for the wallet's own sends. See `ITransaction.dappOrigins`. */
  dappOrigin?: string,
  calendarRecallTarget?: string,
  recipientName?: string
): Promise<string> => {
  // Every send funnels through here - the wallet's own review screen and the
  // dApp boundary both - so this is where the reclaim window has to be sound.
  // It is stored on chain as a 32-bit block height, and a value that does not
  // fit is truncated rather than refused: a window just past the limit wraps to
  // zero and the note becomes reclaimable the moment it lands, while the screen
  // that asked for consent says years. The review screen reaches this by
  // `parseInt`ing a date the user picked from a calendar, so an out-of-range
  // choice is a couple of taps away and needs no hostile page at all.
  assertValidRecallBlocks(recallBlocks);
  if (calendarRecallTarget !== undefined) {
    if (dappOrigin !== undefined) throw new CalendarRecallReviewRequiredError();
    resolveSendReclaimHeight(0, recallBlocks, calendarRecallTarget);
  }

  if (noteType === NoteTypeEnum.Private && !isNoteTransportConfigured()) {
    throw new Error(
      'Private sends are unavailable on this network: no note transport service is configured, so the recipient could never receive the note. Send publicly instead.'
    );
  }

  const dbTransaction = new SendTransaction(
    senderAccountId,
    amount,
    recipientAccountId,
    faucetId,
    noteType,
    recallBlocks,
    delegateTransaction
  );
  if (recipientName !== undefined) dbTransaction.recipientName = recipientName;
  if (calendarRecallTarget !== undefined) dbTransaction.extraInputs.calendarRecallTarget = calendarRecallTarget;
  if (dappOrigin !== undefined) {
    dbTransaction.dappOrigins = [dappOrigin];
    dbTransaction.initiatingDappOrigin = dappOrigin;
  }
  await queueOutgoingTransaction(
    { ...dbTransaction, badgeNetwork: badgeNetwork() },
    spendsOf(dbTransaction),
    spendingLimitAuthorization
  );

  return dbTransaction.id;
};

/** The Miden send that a 1Click quote must bind: who sends, to which deposit address, which faucet and how much. */
export interface OneClickMidenSend {
  senderAccountId: string;
  depositAddress: string;
  faucetId: string;
  amount: bigint;
}

/**
 * Check that the 1Click tracking binds exactly this Miden send, before any row is queued: the quote signature and its
 * binding to the request, the funding deadline, the direction, the sender, the refund address (this account), the
 * deposit address (the note recipient), the amount (`amountIn`) and the configured faucet. Returns the tracking with
 * its funding deadline. Throws on any difference.
 */
export const assertOneClickMidenSend = (
  oneClick: IOneClickTrackingData,
  send: OneClickMidenSend
): IOneClickTrackingData => {
  assertOneClickQuoteBinding(oneClick.request, oneClick.quote, false, oneClick.config);
  const fundingDeadline = assertOneClickFundingDeadlineMatches(
    oneClick.fundingDeadline,
    oneClick.request.deadline,
    oneClick.quote.quote.deadline
  );
  const midenAsset = oneClick.originAsset;
  const configuredAsset = oneClick.config.midenAssets.find(asset => asset.assetId === midenAsset.assetId);
  if (
    oneClick.direction !== 'miden-to-evm' ||
    midenAsset.blockchain !== 'miden' ||
    oneClick.destinationAsset.blockchain === 'miden' ||
    oneClick.accountId !== send.senderAccountId ||
    !sameWalletAccountId(oneClick.request.refundTo, oneClick.accountAddress) ||
    !sameWalletAccountId(oneClick.accountAddress, send.senderAccountId) ||
    oneClick.quote.quote.depositAddress !== send.depositAddress ||
    oneClick.quote.quote.amountIn !== send.amount.toString() ||
    oneClick.faucetId !== send.faucetId ||
    !configuredAsset ||
    configuredAsset.faucetId !== send.faucetId
  ) {
    throw new Error('The 1Click send does not match the signed Miden route.');
  }
  return { ...oneClick, fundingDeadline };
};

/**
 * Queue a NEAR Intents send from Miden as a `bridged-send` row with `provider: 'near-intents'`. The Miden leg is a
 * public P2ID note to the 1Click deposit address (`secondaryAccountId`) with no recall: the wallet must not take back
 * a deposit that 1Click can already have swapped, and a refund comes back from 1Click to `refundTo`. The real
 * recipient on the destination chain is `destinationAddress`. The row is a spend of `amount` of `faucetId` for the
 * spending limit, as a plain send is.
 */
export const initiateNearIntentsSendTransaction = async (
  send: OneClickMidenSend,
  oneClick: IOneClickTrackingData,
  spendingLimitAuthorization?: SpendingLimitAuthorization,
  delegateTransaction?: boolean,
  marketDeposit?: IMarketDepositExtraInputs,
  shieldFunding?: true
): Promise<string> => {
  const tracking = assertOneClickMidenSend(oneClick, send);
  const chainId = tracking.destinationAsset.blockchain;
  const chainName = tracking.config.chains.find(chain => chain.id === chainId)?.name ?? chainId;
  const dbTransaction = new BridgedSendTransaction(
    send.senderAccountId,
    send.amount,
    tracking.request.recipient,
    nearIntentsEvmChainId(chainId) ?? NEAR_INTENTS_NO_EVM_CHAIN_ID,
    'near-intents',
    send.faucetId
  );
  if (delegateTransaction !== undefined) {
    dbTransaction.delegateTransaction = delegateTransaction;
  }
  dbTransaction.secondaryAccountId = send.depositAddress;
  dbTransaction.noteType = NoteTypeEnum.Public;
  dbTransaction.displayMessage = 'Sending through NEAR Intents';
  dbTransaction.extraInputs = {
    ...dbTransaction.extraInputs,
    destinationChain: { id: chainId, name: chainName },
    outputAmount: tracking.quote.quote.amountOutFormatted,
    outputSymbol: tracking.destinationAsset.symbol,
    oneClick: tracking,
    ...(marketDeposit ? { marketDeposit } : {}),
    ...(shieldFunding ? { shieldFunding } : {})
  };
  await queueOutgoingTransaction(
    { ...dbTransaction, badgeNetwork: badgeNetwork() },
    spendsOf(dbTransaction),
    spendingLimitAuthorization
  );

  return dbTransaction.id;
};

/**
 * Queue a cross-chain Miden→EVM send (`bridged-send`). For the agglayer (Slow)
 * route, `requestBytes` is a pre-built B2AGG `TransactionRequest` (own output
 * note). For the epoch (Fast) route, `requestBytes` is the pre-built P2IDE
 * collateral request carrying the mandate-binding attachment (smallocator
 * PR #38, built by `buildEpochCollateralRequestBytes`) and `bridgeEpochSend`
 * drives the surrounding intent out-of-band. Either way the standard pipeline
 * proves + submits the request via `newTransaction`, then
 * `completeBridgedSendTransaction` records it. `ownNoteId` is the one note those
 * bytes create, which signing is bound to (`ITransaction.approvedOutputNoteIds`).
 * A call without the bytes throws `BRIDGED_SEND_MISSING_REQUEST_ERROR` before the
 * row is queued or its spend is booked.
 */
export const initiateBridgedSendTransaction = async (
  accountId: string,
  amount: bigint,
  faucetId: string,
  destinationAddress: string,
  destinationNetwork: number,
  provider: IBridgeProvider,
  ownNoteId: string,
  requestBytes: Uint8Array,
  delegateTransaction?: boolean,
  sendParams?: IBridgedSendNoteParams,
  spendingLimitAuthorization?: SpendingLimitAuthorization,
  agglayerExitTxHash?: string,
  usdcxBurn?: IUsdcxBurn,
  agglayerRoute?: AgglayerRecoveryConfig,
  epochAllocatorUrl?: string,
  operation?: BridgeOperationInput,
  epochReviewedOutput?: EpochReviewedOutput,
  marketDeposit?: IMarketDepositExtraInputs,
  shieldFunding?: true
): Promise<string> => {
  const walletScope = operation ? captureBridgeWalletScope() : undefined;
  if (!requestBytes?.length) throw new Error(BRIDGED_SEND_MISSING_REQUEST_ERROR);
  const dbTransaction = new BridgedSendTransaction(
    accountId,
    amount,
    destinationAddress,
    destinationNetwork,
    provider,
    faucetId,
    requestBytes,
    delegateTransaction,
    sendParams,
    agglayerExitTxHash
  );
  if (provider === 'agglayer') {
    if (!agglayerRoute) throw new Error('AggLayer recovery values are required');
    dbTransaction.extraInputs.agglayerRoute = agglayerRoute;
  }
  if (provider === 'epoch') {
    dbTransaction.extraInputs.epochCollateralRequestBytes = new Uint8Array(requestBytes);
    dbTransaction.extraInputs.epochAllocatorUrl = epochAllocatorUrl;
    if (epochReviewedOutput !== undefined)
      dbTransaction.extraInputs.epochReviewedOutput = structuredClone(epochReviewedOutput);
  }
  if (provider === 'usdcx') {
    if (!requestBytes || !usdcxBurn) throw new Error('USDCx burn requires a persisted request and note id');
    dbTransaction.extraInputs.usdcxBurn = usdcxBurn;
    dbTransaction.noteType = NoteTypeEnum.Public;
  }
  if (marketDeposit) {
    dbTransaction.extraInputs.marketDeposit = marketDeposit;
  }
  if (shieldFunding) {
    dbTransaction.extraInputs.shieldFunding = true;
  }
  dbTransaction.approvedOutputNoteIds = [ownNoteId];
  (dbTransaction as ITransaction).badgeNetwork = provenBadgeNetwork();
  try {
    if ((operation && walletScope) || epochReviewedOutput !== undefined) {
      await queueOutgoingTransaction(
        dbTransaction,
        spendsOf(dbTransaction),
        spendingLimitAuthorization,
        undefined,
        async () => {
          if (operation && walletScope) {
            dbTransaction.extraInputs.bridgeOperation = await prepareBridgeOperation(
              dbTransaction,
              operation,
              walletScope
            );
          }
          if (epochReviewedOutput !== undefined) {
            assertEpochReviewedOutput(dbTransaction.extraInputs.epochReviewedOutput);
            if (!operation) assertCompactEpochScope(dbTransaction.extraInputs.epochReviewedOutput);
          }
        }
      );
    } else {
      await queueOutgoingTransaction(dbTransaction, spendsOf(dbTransaction), spendingLimitAuthorization);
    }
  } catch (error) {
    if (error instanceof BridgeOperationAlreadyAdmittedError) return error.rowId;
    throw error;
  }

  return dbTransaction.id;
};

/**
 * Queue the send of the private note of a private bridge-out (`lib/private-bridge`). The record is in the same write as
 * the row, so the wallet has the note before the note can leave the account. A remote prover learns no more here than at
 * the release, where it gets the whole private note with its sender.
 */
export const initiatePrivateBridgeTransaction = async (
  accountId: string,
  record: PrivateBridgeRecord,
  requestBytes: Uint8Array,
  delegateTransaction: boolean,
  spendingLimitAuthorization?: SpendingLimitAuthorization
): Promise<string> => {
  const dbTransaction = new BridgedSendTransaction(
    accountId,
    privateBridgeTotal(record),
    record.destinationAddress,
    record.destinationChainId,
    'private-usdcx',
    getBech32AddressFromAccountId(accountRefToSdk(requireUsdcxFaucetId())),
    requestBytes,
    delegateTransaction
  );
  dbTransaction.noteType = NoteTypeEnum.Private;
  dbTransaction.approvedOutputNoteIds = [record.noteId];
  dbTransaction.extraInputs.privateBridge = serializePrivateBridgeRecord(record);
  await queueOutgoingTransaction(dbTransaction, spendsOf(dbTransaction), spendingLimitAuthorization);
  return dbTransaction.id;
};

/**
 * Queue the transaction that takes the money of a private bridge-out back: a consume row on the private note. The
 * request is built from the record right before it runs. The queue has one live or completed claim for each note, so a
 * second call gives the same row, and a failed one can run again at once.
 */
export const initiatePrivateTakeBackTransaction = async (
  bridge: Pick<ITransaction, 'id' | 'accountId'>,
  record: PrivateBridgeRecord,
  delegateTransaction: boolean
): Promise<string> =>
  (
    await queueConsumeRows(
      bridge.accountId,
      [
        {
          id: record.noteId,
          faucetId: getBech32AddressFromAccountId(accountRefToSdk(requireUsdcxFaucetId())),
          amount: privateBridgeTotal(record).toString(),
          senderAddress: bridge.accountId,
          isBeingClaimed: false,
          type: NoteTypeEnum.Private,
          carriesMoreAssets: false
        }
      ],
      delegateTransaction,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      row => {
        row.extraInputs = { privateBridgeTakeBack: { bridgeTxId: bridge.id } };
      },
      'private_note_take_back'
    )
  ).committedId;

/**
 * Queue the recallable Miden P2IDE note that collateralizes an Earn deposit.
 * `requestBytes` is the pre-built P2IDE collateral request carrying the
 * mandate-binding attachment (smallocator PR #38, built by
 * `buildEpochCollateralRequestBytes`); the pipeline submits it verbatim.
 * Nothing downstream can rebuild that binding, so a call without the bytes
 * throws `EARN_DEPOSIT_MISSING_REQUEST_ERROR` before the row is queued or its
 * spend is booked. `ownNoteId` is the one note those bytes create, which signing
 * is bound to (`ITransaction.approvedOutputNoteIds`).
 */
export const initiateEarnDepositTransaction = async (
  accountId: string,
  amount: bigint,
  evmRecipient: string,
  marketUid: string,
  faucetId: string,
  sendParams: IBridgedSendNoteParams,
  delegateTransaction: boolean,
  requestBytes: Uint8Array,
  ownNoteId: string,
  spendingLimitAuthorization?: SpendingLimitAuthorization,
  epochAllocatorUrl?: string,
  protocol?: '1delta' | 'dummy-lending',
  chainId?: number,
  commitGuards?: QueueCommitGuards
): Promise<string> => {
  throwIfAborted(commitGuards?.signal);
  if (!requestBytes?.length) throw new Error(EARN_DEPOSIT_MISSING_REQUEST_ERROR);
  const dbTransaction = new EarnDepositTransaction(
    accountId,
    amount,
    evmRecipient,
    marketUid,
    faucetId,
    sendParams,
    delegateTransaction,
    requestBytes,
    protocol,
    chainId
  );
  dbTransaction.extraInputs.epochAllocatorUrl = epochAllocatorUrl;
  dbTransaction.approvedOutputNoteIds = [ownNoteId];
  (dbTransaction as ITransaction).badgeNetwork = provenBadgeNetwork();
  if (commitGuards) {
    await queueOutgoingTransaction(
      dbTransaction,
      spendsOf(dbTransaction),
      spendingLimitAuthorization,
      undefined,
      undefined,
      commitGuards
    );
  } else {
    await queueOutgoingTransaction(dbTransaction, spendsOf(dbTransaction), spendingLimitAuthorization);
  }
  return dbTransaction.id;
};

export interface InitiateRegisterNameArgs {
  accountId: string;
  label: string;
  priceBaseUnits: bigint;
  networkFeeBaseUnits: bigint;
  /** The request from `buildRegisterNameRequest`. The pipeline submits these bytes as they are. */
  request: RegisterNameRequest;
  delegateTransaction?: boolean;
  spendingLimitAuthorization?: SpendingLimitAuthorization;
}

/**
 * Queue a `register-name` row. The row spends the price of the name, so it goes
 * through the spending-limit chokepoint like every other outgoing transaction.
 */
export const initiateRegisterNameTransaction = async (args: InitiateRegisterNameArgs): Promise<string> => {
  if (args.request.registryScope !== getMidenNameScope()) {
    throw new MidenNameRegistryMismatchError('the deployment changed after the request was built');
  }
  const accounts = registerNameRowAccounts();
  const dbTransaction = new RegisterNameTransaction({
    accountId: args.accountId,
    label: args.label,
    network: accounts.network,
    paymentFaucetId: accounts.paymentFaucetId,
    registryAccountId: accounts.registryAccountId,
    priceBaseUnits: args.priceBaseUnits,
    networkFeeBaseUnits: args.networkFeeBaseUnits,
    requestBytes: args.request.requestBytes,
    registrationNoteId: args.request.registrationNoteId,
    reclaimHeight: args.request.reclaimHeight,
    builtAtBlock: args.request.builtAtBlock,
    delegateTransaction: args.delegateTransaction
  });
  await queueOutgoingTransaction(
    { ...dbTransaction, badgeNetwork: badgeNetwork() },
    spendsOf(dbTransaction),
    args.spendingLimitAuthorization
  );
  return dbTransaction.id;
};

type MidenNameClaimApplyResult =
  | { kind: 'update'; extraInputs: Record<string, unknown> }
  | { kind: 'already-tagged' }
  | { kind: 'declined' };

function sameMidenNameClaimLink(a: IMidenNameClaimLink | undefined, b: IMidenNameClaimLink): boolean {
  return a !== undefined && a.label === b.label && a.registerTxId === b.registerTxId;
}

function applyMidenNameClaimToExtraInputs(
  tx: ITransaction,
  link: IMidenNameClaimLink,
  noteId?: string
): MidenNameClaimApplyResult {
  if (tx.type !== 'consume' || tx.restoredFromBackup === true) return { kind: 'declined' };
  const current: Partial<IConsumeMidenNameExtraInputs> & Record<string, unknown> = isRecord(tx.extraInputs)
    ? tx.extraInputs
    : {};

  if (noteId === undefined) {
    if ((tx.noteIds?.length ?? 0) > 1) return { kind: 'declined' };
    if (current.midenNameClaim && current.midenNameClaim.registerTxId !== link.registerTxId) {
      return { kind: 'declined' };
    }
    const singleNoteId = tx.noteIds?.[0] ?? tx.noteId;
    if (singleNoteId === undefined) {
      if (sameMidenNameClaimLink(current.midenNameClaim, link)) return { kind: 'already-tagged' };
      return { kind: 'update', extraInputs: { ...current, midenNameClaim: link } };
    }
    const normalized = singleNoteId.toLowerCase();
    const existingForNote = current.midenNameClaims?.[normalized];
    if (existingForNote && existingForNote.registerTxId !== link.registerTxId) return { kind: 'declined' };
    if (sameMidenNameClaimLink(current.midenNameClaim, link) && sameMidenNameClaimLink(existingForNote, link)) {
      return { kind: 'already-tagged' };
    }
    return {
      kind: 'update',
      extraInputs: {
        ...current,
        midenNameClaim: link,
        midenNameClaims: { ...(current.midenNameClaims ?? {}), [normalized]: link }
      }
    };
  }

  const normalized = noteId.toLowerCase();
  const noteIds = tx.noteIds ?? (tx.noteId !== undefined ? [tx.noteId] : undefined);
  if (noteIds && !noteIds.some(id => id.toLowerCase() === normalized)) return { kind: 'declined' };
  const existingClaims = current.midenNameClaims ?? {};
  const existingForNote = existingClaims[normalized];
  if (existingForNote && existingForNote.registerTxId !== link.registerTxId) return { kind: 'declined' };
  const isBatch = (noteIds?.length ?? 0) > 1;
  if (!isBatch && current.midenNameClaim && current.midenNameClaim.registerTxId !== link.registerTxId) {
    return { kind: 'declined' };
  }
  if (isBatch) {
    if (sameMidenNameClaimLink(existingForNote, link)) return { kind: 'already-tagged' };
    return {
      kind: 'update',
      extraInputs: { ...current, midenNameClaims: { ...existingClaims, [normalized]: link } }
    };
  }
  if (sameMidenNameClaimLink(current.midenNameClaim, link) && sameMidenNameClaimLink(existingForNote, link)) {
    return { kind: 'already-tagged' };
  }
  return {
    kind: 'update',
    extraInputs: {
      ...current,
      midenNameClaim: link,
      midenNameClaims: { ...existingClaims, [normalized]: link }
    }
  };
}

/**
 * Mark a consume row (or one note of a batch consume row) as the claim of a
 * Miden Name delivery note. When the consume completes,
 * `completeConsumeTransaction` labels it "Name received" and moves each linked
 * `register-name` row to `owned`.
 */
export const tagConsumeAsMidenNameClaim = async (
  txId: string,
  label: string,
  registerTxId: string,
  noteId?: string
): Promise<boolean> => {
  let tagged = false;
  await Repo.transactions.where({ id: txId }).modify(tx => {
    const applied = applyMidenNameClaimToExtraInputs(tx, { label, registerTxId }, noteId);
    // `false`, not a bare return - dexie re-puts the deep clone for any other value.
    if (applied.kind === 'declined') return false;
    if (applied.kind === 'already-tagged') {
      tagged = true;
      return false;
    }
    tx.extraInputs = applied.extraInputs;
    tagged = true;
    return undefined;
  });
  return tagged;
};

/**
 * Insert the tracking-only row for a Smart Withdraw. The row is born `Completed`
 * (see `EarnWithdrawTransaction`) so it never enters the prove/submit FIFO loop;
 * its lifecycle is driven by `updateEarnWithdrawPhase` (complete.ts).
 */
export const initiateEarnWithdrawTransaction = async (
  accountId: string,
  amount: bigint,
  evmOwner: string,
  marketUid: string,
  faucetId: string,
  sourceAmount: string,
  sourceSymbol = 'USDC',
  submissionAttemptId?: string,
  attemptStartedAt?: number,
  sourceDecimals?: number,
  protocol?: '1delta' | 'dummy-lending',
  chainId?: number
): Promise<string> => {
  const dbTransaction = new EarnWithdrawTransaction(
    accountId,
    amount,
    evmOwner,
    marketUid,
    faucetId,
    sourceAmount,
    sourceSymbol,
    submissionAttemptId,
    attemptStartedAt,
    sourceDecimals,
    protocol,
    chainId
  );
  (dbTransaction as ITransaction).badgeNetwork = provenBadgeNetwork();
  await Repo.transactions.add(dbTransaction);
  return dbTransaction.id;
};

/** Insert a tracking-only EVM → Miden bridge row. */
export const initiateBridgedReceiveTransaction = async (args: {
  accountId: string;
  amount: bigint;
  faucetId: string;
  provider: IBridgeProvider;
  sourceAddress: string;
  sourceChainId?: number;
  agglayerRoute?: AgglayerRecoveryConfig;
  /** agglayer: the deposited ERC-20's delivery faucet; absent on a native-ETH deposit. */
  agglayerDelivery?: IAgglayerDelivery;
  usdcxSource?: UsdcxSourceChain;
  epochAllocatorUrl?: string;
  sourceAmount: string;
  sourceSymbol: string;
  outputAmount?: string;
  outputSymbol?: string;
  pendingRelayDepositId?: string;
  operation?: BridgeOperationInput;
}): Promise<string> => {
  const walletScope = args.operation ? captureBridgeWalletScope() : undefined;
  const dbTransaction = new BridgedReceiveTransaction(
    args.accountId,
    args.amount,
    args.faucetId,
    args.provider,
    args.sourceAddress,
    args.sourceAmount,
    args.sourceSymbol,
    args.outputAmount,
    args.outputSymbol
  );
  // A pending deposit and its tracking row share a durable identity across the storage handoff.
  if (args.pendingRelayDepositId !== undefined) dbTransaction.id = args.pendingRelayDepositId;
  dbTransaction.extraInputs.sourceChainId = args.sourceChainId;
  if (args.provider === 'agglayer') {
    if (!args.agglayerRoute) throw new Error('AggLayer recovery values are required');
    dbTransaction.extraInputs.agglayerRoute = args.agglayerRoute;
    if (args.agglayerDelivery) dbTransaction.extraInputs.agglayerDelivery = args.agglayerDelivery;
  }
  if (args.provider === 'epoch') dbTransaction.extraInputs.epochAllocatorUrl = args.epochAllocatorUrl;
  if (args.provider === 'usdcx' && args.sourceChainId !== undefined) {
    dbTransaction.extraInputs.usdcxSource = args.usdcxSource ?? usdcxSourceChains().get(args.sourceChainId);
    dbTransaction.extraInputs.usdcxMidenDomain =
      dbTransaction.extraInputs.usdcxSource?.midenDomain ?? getUsdcxRemoteDomain();
  }
  if (!args.operation || !walletScope) {
    await Repo.transactions.add({ ...dbTransaction, badgeNetwork: badgeNetwork() });
    return dbTransaction.id;
  }
  const operation = args.operation;
  try {
    return await Repo.db.transaction('rw', Repo.transactions, async () => {
      dbTransaction.extraInputs.bridgeOperation = await prepareBridgeOperation(dbTransaction, operation, walletScope);
      await Repo.transactions.add({ ...dbTransaction, badgeNetwork: badgeNetwork() });
      return dbTransaction.id;
    });
  } catch (error) {
    if (error instanceof BridgeOperationAlreadyAdmittedError) return error.rowId;
    throw error;
  }
};

/**
 * The stored Guardian account a structural change targets, or `refusal` thrown. The row is queued under
 * its `publicKey`, not the caller's spelling: completion otherwise learns the stored id only from a
 * post-commit account read, and when that read fails it acts on the queued spelling, which the vault
 * matches exactly and so misses.
 */
const resolveGuardianWalletAccount = async (
  accountId: string,
  guardianProvider: GuardianAccountProvider,
  refusal: string
): Promise<WalletAccount> => {
  const accounts = await guardianProvider.getAccounts();
  const account = accounts.find(candidate => sameWalletAccountId(candidate.publicKey, accountId));
  if (!account || account.type !== WalletType.Guardian) {
    throw new Error(refusal);
  }
  return account;
};

/**
 * Queue a switch-guardian transaction for a Guardian account. The per-account
 * `guardianEndpoint` is NOT updated here - it's persisted only after the
 * on-chain proposal lands, in `completeSwitchGuardianTransaction`.
 *
 * Deduped against a rotation that is already in flight for this account. Unlike
 * the value-moving types, a duplicate here is not merely wasteful: rotations are
 * serialized per account (`withGuardianAccountLock`), so the second row starts
 * only AFTER the first has committed and persisted the new endpoint, and it then
 * performs a whole second on-chain `update_guardian` to the guardian the account
 * already has. Returning the live id instead sends the caller to the rotation
 * that is actually running - the UI navigates to `/generating-transaction/:txId`
 * with whatever comes back - but only when the in-flight row targets the SAME
 * operator; a request for a different one is refused rather than silently
 * redirected (see the check below).
 *
 * Completed and Failed rows are deliberately NOT deduped against: a finished
 * rotation must never block the next one, and a failed rotation is the case the
 * user most needs to be able to re-run (`switch-guardian` has no Retry).
 */
export const initiateSwitchGuardianTransaction = async (
  accountId: string,
  newGuardianEndpoint: string,
  delegateTransaction: boolean | undefined,
  guardianProvider: GuardianAccountProvider
): Promise<string> => {
  const account = await resolveGuardianWalletAccount(
    accountId,
    guardianProvider,
    'Switch guardian is only supported for Guardian accounts'
  );
  const storedAccountId = account.publicKey;
  const previousGuardianEndpoint = resolveGuardianEndpoint(account);

  // Check-and-add inside one rw transaction, like the consume dedup above, so
  // two taps landing together cannot both pass the check.
  //
  // `filter` rather than an index lookup: `type` is not an indexed key path (see
  // the v1.5 schema in repo.ts), and `accountId` is indexed but only matches an
  // exact string, whereas the same account can be spelled more than one way -
  // which is why `compareAccountIds` exists. A scan of the transaction table is
  // what `getAllUncompletedTransactions` already does per queue lap.
  return Repo.db.transaction('rw', Repo.transactions, async () => {
    const [inFlight] = await readTransactionIndexChunks(
      Repo.transactions,
      statusTypeIndexSpecs([
        [ITransactionStatus.Queued, 'switch-guardian'],
        [ITransactionStatus.GeneratingTransaction, 'switch-guardian']
      ]),
      row => !row.restoredFromBackup && compareAccountIds(row.accountId, storedAccountId),
      { limit: 1 }
    );
    if (inFlight) {
      // Returning the live id is right only for a genuine duplicate - the same
      // rotation, asked for twice. When the in-flight row targets a DIFFERENT
      // operator, handing back its id would navigate the user to a rotation to
      // an endpoint they did not choose and report it as theirs, and nothing
      // downstream would ever correct it (`TransactionSummaryBadge` renders
      // nothing for `switch-guardian`). Refuse instead, naming the rotation that
      // holds the account, so the caller can say what is actually running.
      //
      // An in-flight row with NO recorded endpoint is refused too. `type` says
      // it is always present, so an empty one means a corrupt or truncated row -
      // and "I cannot tell what that rotation targets" is not grounds for
      // claiming it is this one.
      const inFlightEndpoint = inFlight.extraInputs?.newGuardianEndpoint;
      if (!inFlightEndpoint || !sameGuardianEndpoint(inFlightEndpoint, newGuardianEndpoint)) {
        throw new GuardianRotationInProgressError(inFlightEndpoint);
      }
      return inFlight.id;
    }

    const dbTransaction = new SwitchGuardianTransaction(
      storedAccountId,
      newGuardianEndpoint,
      delegateTransaction,
      previousGuardianEndpoint
    );
    await Repo.transactions.add(dbTransaction);
    return dbTransaction.id;
  });
};

/**
 * Queue a replace-hot-key transaction for a Guardian account. The new hot key
 * is generated lazily inside `generateGuardianTransaction` (so the cold service
 * + secureHotKey facade are only touched once we're actually processing the
 * tx) and persisted to the vault BEFORE submission. Cold-signed; default
 * `update_signers` threshold (1) means cold alone satisfies on-chain.
 *
 * `mode` selects the target signer set. `replace` (the default) removes the
 * other device keys. `add` keeps them and adds the new hot key. The row
 * records the mode, so a later run of the row uses the same mode.
 */
export const initiateReplaceHotKeyTransaction = async (
  accountId: string,
  delegateTransaction: boolean | undefined,
  guardianProvider: GuardianAccountProvider,
  mode: HotKeyActivationMode = 'replace',
  request?: { expected: string | undefined }
): Promise<string> => {
  const account = await resolveGuardianWalletAccount(
    accountId,
    guardianProvider,
    'Replace hot key is only supported for Guardian accounts'
  );
  if (request && (!account.requiresHotKeyRotation || account.hotKeyRotationRequest !== request.expected)) {
    throw new Error('The wallet activation request changed');
  }
  const dbTransaction = new ReplaceHotKeyTransaction(account.publicKey, delegateTransaction);
  // Record the guardian now: the account's endpoint moves with any later switch, and the history row
  // must keep naming the one this rotation ran under. That is the endpoint every guardian operation
  // resolves (the account's own, else the network default), as the switch records its previous one.
  const guardianEndpoint = resolveGuardianEndpoint(account);
  dbTransaction.extraInputs = {
    mode,
    ...(guardianEndpoint && { guardianEndpoint }),
    ...(account.hotKeyRotationRequest && { rotationRequest: account.hotKeyRotationRequest })
  };
  return queueRecoveryChange(dbTransaction);
};

/** Queue removal of one device. The recovery key signs this account update. */
export const initiateRevokeDeviceTransaction = async (
  accountId: string,
  commitment: string,
  delegateTransaction: boolean | undefined,
  guardianProvider: GuardianAccountProvider
): Promise<string> => {
  if (!/^0x[0-9a-f]{64}$/i.test(commitment)) throw new Error('Invalid signer commitment');
  const account = await resolveGuardianWalletAccount(accountId, guardianProvider, 'Guardian account required');
  const transaction = new ReplaceHotKeyTransaction(account.publicKey, delegateTransaction);
  transaction.extraInputs = {
    revokedSignerCommitment: commitment,
    guardianEndpoint: resolveGuardianEndpoint(account)
  };
  transaction.displayMessage = getMessage('revokeDevice');
  return queueRecoveryChange(transaction);
};

// The on-chain hardening a freshly-created 3-key Guardian account gets (see
// createGuardianAccount): changing the guardian requires both device keys.
// Creation also pins `update_procedure_threshold` to 2 so this override can't be
// lowered by one signer; that pairing is only reachable at build time, so this
// self-heal - which repairs pre-0.17 accounts whose hardening tx was dropped -
// still checks and raises the one procedure it was written for.
const GUARDIAN_PROCEDURE_HARDENING = { procedure: 'update_guardian', threshold: 2 } as const;

/**
 * Ensure a Guardian account carries the `update_guardian` threshold-2 hardening
 * that fresh 3-key accounts have. Migrated legacy accounts lack it; recovered /
 * fresh accounts already have it (so this no-ops). Enqueues a cold-signed
 * `update_procedure_threshold` when missing.
 *
 * Best-effort with ONE exception: a WASM client eviction is re-thrown. This used
 * to be a blanket catch, and "never throws" is the wrong contract for a function
 * whose first act is `getOrCreateMultisigService` - a hold, reached on any
 * service-cache miss, whose `MultisigService.init` raises
 * `WasmClientPoisonedError` by design. Swallowed into `undefined`, an eviction
 * was answered as "the hardening is not worth doing": the guardian sync's own
 * poison `.catch` on this call was unreachable code, the pass went on to the
 * next account and took fresh holds while the abandoned call was still inside
 * WASM, and the lap was booked as a clean guardian success - the fuse falsely
 * exonerated for the very park it exists to record. An eviction is not a verdict
 * on the hardening; it is the realm telling every caller to stop taking holds,
 * and it has to reach them.
 *
 * The other side of that contract belongs to the caller: this function is called
 * PAST the terminal status write on the rotation-completion path, so a caller
 * whose catch marks the transaction failed must scope its own (see
 * `completeReplaceHotKeyTransaction`).
 *
 * Idempotent (gated on the on-chain threshold already being 2), so besides the
 * post-rotation call it's also invoked self-healingly from the guardian sync -
 * closing the window where a migrated account is 3-key but `update_guardian` is
 * still threshold-1 because the original hardening tx was dropped.
 *
 * Returns the queued transaction's id when it actually enqueued one, and
 * `undefined` when the account was already hardened or the check failed. The
 * `requestSWTransactionProcessing()` nudge below is EXTENSION-ONLY (it returns
 * immediately off-extension), and this function is deliberately kept free of any
 * frontend imports - pulling `lib/store` in here would drag Zustand into the
 * service-worker init chain. So a caller that runs off-extension and is not
 * itself inside `generateTransactionsLoop` must take the returned id as its cue
 * to start the loop (see `syncGuardianAccounts`); otherwise the row would sit
 * Queued until the next app launch reaped or resumed it.
 */
export const ensureGuardianProcedureThresholds = async (
  accountId: string,
  delegateTransaction: boolean | undefined,
  guardianProvider: GuardianAccountProvider,
  /**
   * Bound the service build's hold at the sync ceiling rather than the
   * five-minute backstop - passed by the cadence caller (the idle loop's
   * guardian sync) and nobody else, exactly as `getOrCreateMultisigService`
   * documents for its own parameter. Left unset, a hold reached from the ~3 s
   * loop armed at the backstop, which is five minutes of frozen wallet per lap
   * and four laps to light the account's fuse. Narrowly reachable - it needs a
   * service-cache miss - but that miss is precisely the post-eviction
   * generation bump the sync ceiling exists for.
   */
  boundAtSyncCeiling = false
): Promise<string | undefined> => {
  try {
    // Loading the service fetches the on-chain account config, including its
    // procedure thresholds.
    const service = await getOrCreateMultisigService(accountId, guardianProvider, boundAtSyncCeiling);
    if (
      service.getProcedureThreshold(GUARDIAN_PROCEDURE_HARDENING.procedure) === GUARDIAN_PROCEDURE_HARDENING.threshold
    ) {
      return undefined;
    }
    const txId = await initiateUpdateProcedureThresholdTransaction(
      accountId,
      GUARDIAN_PROCEDURE_HARDENING.procedure,
      GUARDIAN_PROCEDURE_HARDENING.threshold,
      delegateTransaction,
      guardianProvider
    );
    // Nudge the processor to pick up the freshly-queued tx. Dynamic import to
    // avoid a static cycle with the activity barrel. Scoped catch: the row is
    // already persisted at this point, so a failed nudge must not swallow its id -
    // the caller needs it to start the loop off-extension. A row left un-nudged is
    // still picked up by the next processing cycle.
    try {
      const { requestSWTransactionProcessing } = await import('lib/miden/activity');
      requestSWTransactionProcessing();
    } catch (nudgeError) {
      console.warn('[guardian] could not nudge the transaction processor for the hardening tx:', nudgeError);
    }
    return txId;
  } catch (e) {
    // The one error that is not about the hardening. See the contract above:
    // an eviction abandons a call that is still inside WASM, so it has to reach
    // the caller rather than be reported as "already hardened".
    if (isWasmClientPoisonedError(e)) throw e;
    console.warn('[guardian] procedure-threshold hardening skipped (non-fatal):', e);
    return undefined;
  }
};

export const initiateUpdateProcedureThresholdTransaction = async (
  accountId: string,
  procedure: string,
  threshold: number,
  delegateTransaction: boolean | undefined,
  guardianProvider: GuardianAccountProvider
): Promise<string> => {
  const account = await resolveGuardianWalletAccount(
    accountId,
    guardianProvider,
    'update-procedure-threshold is only supported for Guardian accounts'
  );
  const dbTransaction = new UpdateProcedureThresholdTransaction(
    account.publicKey,
    procedure,
    threshold,
    delegateTransaction
  );
  return queueRecoveryChange(dbTransaction);
};

/** The activation mode of a hot-key rotation row; a revocation and the other recovery changes have none. */
function activationModeOf(transaction: ITransaction): HotKeyActivationMode | undefined {
  if (transaction.type !== 'replace-hot-key' || transaction.extraInputs?.revokedSignerCommitment) return undefined;
  return transaction.extraInputs?.mode ?? 'replace';
}

async function queueRecoveryChange(transaction: ITransaction): Promise<string> {
  return Repo.db.transaction('rw', Repo.transactions, async () => {
    const matchExisting = (row: ITransaction) =>
      !row.restoredFromBackup &&
      row.type === transaction.type &&
      compareAccountIds(row.accountId, transaction.accountId) &&
      (row.status === ITransactionStatus.Queued || row.status === ITransactionStatus.GeneratingTransaction) &&
      row.extraInputs?.revokedSignerCommitment === transaction.extraInputs?.revokedSignerCommitment &&
      row.extraInputs?.procedure === transaction.extraInputs?.procedure &&
      row.extraInputs?.threshold === transaction.extraInputs?.threshold;
    const [existing] = await readTransactionIndexChunks(
      Repo.transactions,
      statusTypeIndexSpecs([
        [ITransactionStatus.Queued, transaction.type],
        [ITransactionStatus.GeneratingTransaction, transaction.type]
      ]),
      matchExisting,
      { limit: 1 }
    );
    if (existing) {
      // One live rotation per account, run in the mode it was queued with: a Replace cuts every other
      // device off and an Add keeps them, so returning one for the other would let the recovery seed
      // authorize a change the user did not ask for. A second row would run two rotations against one
      // signer set, so the other mode is refused until this one ends. A missing mode is a replace.
      if (
        activationModeOf(existing) !== activationModeOf(transaction) ||
        existing.extraInputs?.rotationRequest !== transaction.extraInputs?.rotationRequest
      ) {
        throw new Error(getMessage('recoveryActionUnavailable'));
      }
      return existing.id;
    }
    await Repo.transactions.add(transaction);
    return transaction.id;
  });
}
