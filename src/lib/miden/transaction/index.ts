import {
  type Note,
  NoteType,
  type TransactionRequest,
  TransactionProver,
  type TransactionResult
} from '@miden-sdk/miden-sdk/lazy';
import { GuardianExecutionRefusedError, type Proposal } from '@openzeppelin/miden-multisig-client';
import { v4 as uuid } from 'uuid';

import { configKey } from 'lib/bridge/core/routes';
import {
  assertBridgeOperationCurrent,
  bridgeOperationOf,
  hasBridgeOperation,
  isSepoliaBurn
} from 'lib/bridge/operation';
import { assertCompactEpochScope, assertEpochReviewedOutput } from 'lib/epoch/bridge';
import { getMessage } from 'lib/i18n/core';
import {
  deleteEphemeralClaimSecret,
  peekEphemeralClaimSecret,
  popNextEphemeralClaimCandidate
} from 'lib/miden/claim-links/ephemeral-secrets';
import { ClaimPacketDelegationForbiddenError } from 'lib/miden/claim-links/errors';
import { MAX_RED_PACKET_SLOTS } from 'lib/miden/claim-links/note-script-roots';
import type { IConsumeClaimPacketLink } from 'lib/miden/claim-links/types';
import { readTransactionIndexChunks, statusIndexSpecs } from 'lib/miden/db/index-query';
import { FEE_RESERVE_MULTIPLE } from 'lib/miden/fees/spendable';
import {
  clearGuardianServiceFor,
  getOrCreateMultisigService,
  isGuardianAccount,
  type GuardianAccountProvider
} from 'lib/miden/front/guardian-manager';
import {
  ColdProposalAdoptionError,
  GUARDIAN_CANDIDATE_HOLD_MS,
  isProposalChainSyncError,
  MultisigService,
  PRIOR_CANDIDATE_CHECK_TIMEOUT_MS,
  ProposalChainSyncError,
  type AbandonTicket,
  type ClaimedNotesHistoryRead,
  type ProposalSyncPhase
} from 'lib/miden/guardian';
import { hasSignerCommitment } from 'lib/miden/guardian/account';
import { ClaimStartedElsewhereError, claimNoteKeys } from 'lib/miden/guardian/claims-elsewhere';
import {
  createDirectSwitchGuardianRequest,
  didDirectSwitchLand,
  directSwitchTriggerFor,
  GuardianWriteDiscardedError,
  isHotKeyRotatedOutError,
  isGuardianSwitchDiscardedError,
  readChainAccountCommitment,
  readLastSyncedVerdict
} from 'lib/miden/guardian/direct-switch';
import { OUTGOING_GUARDIAN_DEADLINE_MS, withTimeout } from 'lib/miden/guardian/discover';
import {
  extractConsumeMetadataFromProposalNotes,
  GuardianExecutionFailedError,
  inspectNoteFileBytes,
  isConclusiveGuardianExecutionRefusal,
  isGuardianExecutionBusyRefusal,
  isGuardianExecutionConflictRefusal,
  isGuardianExecutionInDoubt,
  retireTrapForCurrentContext
} from 'lib/miden/guardian/execution';
import { GUARDIAN_REQUEST_TIMEOUT_MS } from 'lib/miden/guardian/native-http';
import {
  INLINE_PROOF_BUDGET_MS,
  isFailedReexecution,
  isProofFreshnessUnknownError,
  isStaleProofError,
  markFailedReexecution,
  type ProofPass,
  withFreshProof
} from 'lib/miden/guardian/proof-freshness';
import {
  OUTGOING_SPEND_TYPES,
  proposeRebased,
  shortfallTargetOf,
  withRequestOrder,
  type RebasedShortfallTarget
} from 'lib/miden/guardian/rebased-proposal';
import {
  clearGuardianCandidate,
  getGuardianCandidate,
  getGuardianCandidateGen,
  GuardianBackpressureError,
  type GuardianCandidate,
  guardianRetryAfterSec,
  isGuardianCommitmentMismatch,
  isGuardianPendingConflict,
  isGuardianRateLimited,
  isNewGuardianAnswer,
  recordGuardianCandidate,
  withGuardianAccountLock,
  withGuardianConflictRetry
} from 'lib/miden/guardian/serialize';
import { assertGuardianInSync } from 'lib/miden/guardian/sync-guard';
import { assertIgnoredInputNotesConsumed, prepareGuardianTipExecution } from 'lib/miden/guardian/tip-execution';
import { assertMidenNameRegistrationLive } from 'lib/miden/name/guard';
import * as Repo from 'lib/miden/repo';
import { prepareCustomRequestBytes } from 'lib/miden/sdk/custom-request';
import {
  classifyProposalCreateRejection,
  hasOwnPoisonedRequestNoteConsumedText
} from 'lib/miden/sdk/proposal-create-error-family';
import { observeVaultShortfallInHold } from 'lib/miden/sdk/vault-shortfall-observer';
import { assertSwapAccountBalance, assertSwapVaultBalance, readSwapFeeContext } from 'lib/miden/swap/balance';
import { monotonicNowMs } from 'lib/miden/sync-backoff';
import { syncUnderBoundedLock } from 'lib/miden/sync-lock';
import {
  cacheScope,
  getNativeAssetId,
  getNativeAssetIdSync,
  getVerificationBaseFeeSync,
  isVerificationBaseFeeKnownAbsent,
  refreshVerificationBaseFee
} from 'lib/miden-chain/native-asset';
import { beginBackgroundExecution } from 'lib/mobile/background-execution';
import { runningNow, setRunningTimeout } from 'lib/mobile/background-time';
import {
  assertOneClickDeadline,
  assertOneClickFundingDeadlineMatches,
  isOneClickDeadlineError
} from 'lib/one-click/deadline';
import { isExtension, isMobile } from 'lib/platform';
import { generateHotKey, type GeneratedHotKey } from 'lib/secure-hot-key';
import { commitmentFromPublicKeyHex, sameCommitment } from 'lib/secure-hot-key/commitment';
import { sameGuardianEndpoint } from 'lib/settings/helpers';
import {
  annotateClaimElsewhereDiagnostics,
  type ClaimElsewhereHistoryState,
  type ClaimElsewhereNoteState
} from 'lib/telemetry/claim-elsewhere-diagnostics';
import { classifyError } from 'lib/telemetry/classify';
import {
  annotateCrash,
  withProposalStep,
  type ProposalGuard,
  type ProposalStep,
  type ServiceAccountReadOutcome
} from 'lib/telemetry/crash-diagnostics';
import {
  logOperationStep,
  withOperationStep,
  type DiagnosticStep,
  type DiagnosticStepOutcome
} from 'lib/telemetry/diagnostic-log';
import { annotateGuardianProving, type GuardianProvingSubstep } from 'lib/telemetry/guardian-proving-diagnostics';
import {
  markSubmitGateRecordFailure,
  readSubmitGateRecordFailureReason,
  type OffscreenGuardianSubmitGateFailureReason
} from 'lib/telemetry/offscreen-guardian-diagnostics';
import { reportProve } from 'lib/telemetry/report-operation';
import { annotateChainSyncTimeout, isChainSyncTimeoutError } from 'lib/telemetry/signing-timeout-diagnostics';
import {
  annotateStateConflictReport,
  snapshotStateConflictReport,
  type PreflightSyncIpcErrorClass
} from 'lib/telemetry/state-conflict-diagnostics';
import {
  DEFERRAL_COUNT_MAX_STORED,
  headOfLineStageOf,
  validateCandidateAbandonOutcome,
  type BackpressureReason,
  type CandidateAbandonOutcome,
  type HeadOfLineStage,
  type HeadOfLineStatus,
  type HeadOfLineType,
  type QueueLoopIdleReason
} from 'lib/telemetry/terminal-report-diagnostics';
import {
  annotateTransactionExecution,
  unobservedTransactionExecution
} from 'lib/telemetry/transaction-execution-diagnostics';
import {
  type ConsumeDeferralCause,
  reportTransactionFailure,
  submitRejectedNodeError
} from 'lib/telemetry/transaction-failure';
import { operationOfType } from 'lib/telemetry/transaction-operation';
import {
  annotateVaultShortfall,
  applyConsumeUnavailableFallback,
  isFeeShortBalanceState,
  isVaultShortfallErrorValue,
  snapshotVaultShortfall,
  type VaultShortfallBalanceState,
  type VaultShortfallKind,
  type VaultShortfallNoteCount,
  type VaultShortfallPendingSend
} from 'lib/telemetry/vault-shortfall-diagnostics';
import { logger } from 'shared/logger';

import {
  beginAttemptInThisRealm,
  cancelStaleQueuedTransactions,
  cancelStuckTransactions,
  cancelTransaction,
  cancelTransactionAfterPipelineStopped,
  endAttemptInThisRealm,
  markStartedInThisRealm,
  MAX_QUEUED_AGE,
  resolveExpiredInProgressBlocker,
  verifyConsumeLanded
} from './cancel';
import { persistedClaimFeeNotes } from './claim-fee';
import {
  CLAIMED_ELSEWHERE_CHECK_SEC,
  claimNoteIdsOf,
  hasNonRemovableExtraInputs,
  isClaimRowEligibleForElsewhere,
  isRemovableClaim,
  notesConsumedOutsideClient,
  removeClaimMadeElsewhere
} from './claim-made-elsewhere';
import { claimPacketSlotsOf, settleLandedClaimPacketConsume } from './claim-packet-settlement';
import {
  completeBridgedSendTransaction,
  completeConsumeTransaction,
  completeCustomTransaction,
  completeEarnDepositTransaction,
  completeRegisterNameTransaction,
  completeReplaceHotKeyTransaction,
  completeSendTransaction,
  completeSwapTransaction,
  landedSwapOrder,
  completeSwitchGuardianTransaction,
  completeUpdateProcedureThresholdTransaction,
  finishConsumeSideEffects,
  midenNameClaimLinksOf,
  syncClaimPacketSlotRecords
} from './complete';
import {
  EARN_DEPOSIT_MISSING_REQUEST_ERROR,
  isGuardianOutage,
  isNodeOutage,
  ProposalEffectRefusedError,
  ProposalFeeUnknownError,
  ROTATION_FUNDING_NON_NATIVE_ERROR,
  ROTATION_FUNDING_NOTE_UNAVAILABLE_ERROR,
  ROTATION_PENDING_CONSUME_ERROR,
  RotationGateConsumeRefusal,
  TRANSACTION_EXPIRED_ERROR
} from './constants';
import { assertCustomEffectsApproved, customEffectsCheckAccess, verifyPreparedCustomRequest } from './custom-effects';
import { type RawSigner, withEffectCheckedSigner } from './effect-checked-signer';
import { getAllUncompletedTransactions, getTransactionsInProgress, getUncompletedTransactions } from './get';
import {
  type AttemptContext,
  claimBridgeSubmit,
  completedSwapFields,
  countNoteDeliveryWrite,
  isGuardianUnauthorizedExecutionError,
  isLockedError,
  landedTransactionIdFields,
  landedValueRowFields,
  type LandedWithoutResult,
  markAttemptPreSubmitEnd,
  markAttemptPreSubmitEndOrThrow,
  markMayHaveSubmitted,
  pinGuardianCrossing,
  recordBridgeNoteLanded,
  recordKeptCandidate,
  recordNoteDelivery,
  retractSubmitCrossing,
  recordLeafEnd,
  recordSubmitCrossing,
  setTransactionStage,
  stampPostSubmitStage,
  swapOrderExpiresAt,
  undeliveredDisplayMessage,
  updateTransactionStatus
} from './helper';
import {
  forgetLandedCompletion,
  keptLandingFacts,
  type LandedCompletion,
  readLandedCompletion
} from './landed-completion-reads';
import { keptLandedTransactionId, readLandedResultFields } from './landed-result-fields';
import { recordPositionEvents } from './position-recorder';
import { assertProposalEffectApproved } from './proposal-effect-guard';
import {
  clearHeadOfLineBlockerKey,
  compareQueuedOrder,
  isQueuedRowEligible,
  noteQueueSighting,
  peekHeadOfLineBlockerKey,
  peekQueueLoopIdleReason,
  pruneQueueAdmission,
  queueSightingFor,
  recordHeadOfLineBlockerKey,
  recordQueueAdmission,
  recordQueueLoopIdleReason,
  retainQueueSightings,
  upgradedQueueSighting,
  type QueueAdmissionMember,
  type QueueSighting
} from './queue-admission-diagnostics';
import {
  type CandidateRelease,
  landedDeliveryTargetValues,
  landedExecuteDeliveryValues
} from './reconcile-unconfirmed';
import { bridgeProviderOf, hasPendingBridgeSubmit } from './retry';
import { tagLockedSignReason } from './sign-callback';
import { completeSignatureSwitch, parkSignatureSwitch } from './signature-switch';
import { readRowWithinTerminalBudget, writeCommittedCompleted } from './terminal-write';
import { queuedUncertainBurn } from './uncertain-burn';
import { attemptMayHaveCrossed, canAwaitVerdict, isFailedSignatureSwitchBeforeSubmit } from './verdict-rules';
import { adoptBridgeDeliveries, adoptLandedConsume } from '../activity/bridge-in';
import { isLikelyNetworkError, isPermanentHttpRejection } from '../activity/connectivity-classify';
import { clearConnectivityIssue, markConnectivityIssue } from '../activity/connectivity-state';
import { importAllNotes } from '../activity/notes';
import { compareAccountIds } from '../activity/utils';
import {
  dispatchGuardianPipeline,
  midenClientProxy,
  runsWasmInThisRealm,
  type SubmitGate
} from '../back/miden-client-proxy';
import { isOperationAbortedError } from '../back/offscreen-codec';
import { isOffscreenAvailable } from '../back/offscreen-prover';
import { getRecoveryAction } from '../back/recovery-authorization';
import {
  BridgedSendTransaction,
  ConsumeTransaction,
  EarnDepositTransaction,
  hasLeftQueue,
  IBridgeProvider,
  IConsumeGcPurchaseExtraInputs,
  INoteDeliveryState,
  IRequeueStreak,
  IRequeueStreakArm,
  type ISwapExtraInputs,
  type ISwapLandedOrder,
  ITransaction,
  ITransactionStage,
  ITransactionStatus,
  isCurrentRotationRequest,
  ITransactionType,
  nearIntentsSendTrackingOf,
  ReplaceHotKeyTransaction,
  SendTransaction,
  StageDetail,
  STRUCTURAL_GUARDIAN_TYPES,
  type SubmitEvidenceFields,
  SwapTransaction,
  SwitchGuardianTransaction,
  Transaction,
  UpdateProcedureThresholdTransaction
} from '../db/types';
import { GUARDIAN_EXPIRATION_DELTA_BLOCKS, isPrivateNoteType, resolveSendReclaimHeight } from '../helpers';
import {
  applyAfterSubmit,
  isLandedTailError,
  LandedTailError,
  landedTailErrorIn,
  orderNoteBytesOf,
  recordedSwapOrder,
  requestOrderOf,
  submittedSwapOrder
} from '../sdk/apply-after-submit';
import { assertE2eTransactionsAllowed } from '../sdk/e2e-write-policy';
import {
  accountRefToSdk,
  buildPswapCreateRequest,
  buildSendTransactionRequest,
  canonicalWalletAccountId,
  feeAwareRequestBuilder,
  randomFeeSalt,
  sameWalletAccountId,
  walletAccountIdToSdk
} from '../sdk/helpers';
import { retireLandedTrap, retiringLandedTraps } from '../sdk/landed-trap-retirement';
import {
  assertWasmHoldCurrent,
  getCurrentWasmLockHold,
  getMidenClient,
  retireWasmClientForCaughtTrap,
  retireWasmClientForUnheldTrap,
  type WasmClientLockOptions,
  type WasmLockHold,
  withHoldSigner,
  withWasmClientLock,
  withWasmLockWatchdogPaused
} from '../sdk/miden-client';
import {
  getRealmReaderClient,
  isDelegatedProveTimeoutError,
  proveDelegated,
  type PswapConsumeRequestInputs
} from '../sdk/miden-client-interface';
import { buildNativeProverCallback } from '../sdk/native-prover-mobile';
import { classifyPreflightSyncError } from '../sdk/preflight-sync-error';
import { getUnsettledChainTipReadCount, isPswapReadUnsettledError, readChainTip } from '../sdk/pswap-order-note';
import {
  carriesIndefiniteSubmitOutcome,
  errorMessageParts,
  extractLanded,
  extractSdkErrorCode,
  hasErrorBeforeSubmit,
  isApplyAfterSubmitError,
  isClientTerminatedKill,
  isIndefiniteSubmitOutcomeError,
  isInsideSubmitLeaf,
  isKilledBeforeSubmit,
  isKilledPipeline,
  isLockEvictedError,
  isPoisonedPipeline,
  isRequestNoteConsumedError,
  isRunningPipelineKill,
  isStaleInitialCommitmentError,
  isSubmitCrossingUnrecorded,
  isTransactionDiscardedError,
  landedOrderFacts,
  markErrorBeforeSubmit,
  markInsideSubmitLeaf,
  markKilledBeforeSubmit,
  markLockEvictedError,
  markSubmitCrossingState,
  readSubmitCrossingState,
  rethrowTrapOrKill,
  someInCauseChain,
  SubmitCrossingUnrecordedError,
  type SubmitCrossingState
} from '../sdk/sdk-error-code';
import { recordServiceAccountReadError } from '../sdk/service-account-read-error';
import { readSubmitEvidence } from '../sdk/submit-evidence';
import {
  assertTestGuardianRequestAuthorization,
  authorizeTestGuardianRequest,
  type TestGuardianAuthorizationKind
} from '../sdk/test-guardian-authorization';
import { observeTransactionExecutionRequest } from '../sdk/transaction-execution-diagnostics';
import { isSyncWatchdogEviction, WasmClientPoisonedError } from '../sdk/wasm-client-poison';
import { isPrivateSwapOrder, unpostablePrivateOrderError } from '../swap/order-note-type';
import { isRecoveredReturnOrder } from '../swap/recovered-order';

export * from './cancel';
export * from './complete';
export * from './constants';
export * from './get';
export * from './helper';
export * from './initiate';
export * from './retry';
export * from './terminal-write';
export * from './verdict-rules';

// Transaction types whose proposal creator is side-effect-free and idempotent on
// a pending-delta 409, so returning the tx to the queue for a later cycle is safe.
// Structural ops are deliberately EXCLUDED: `replace-hot-key` mints its hardware
// hot key before its proposal and persists it only once the proposal exists, so a
// requeue after a 409 would mint and orphan another key every cycle; it waits the
// conflict out in-process instead, with the one key. `switch-guardian` /
// `update-procedure-threshold` create a proposal (and switch-guardian cold
// co-signs) whose re-run can register a duplicate delta and push the commitment
// past the guardian's expected single delta. Those fall through to cancelTransaction.
const REQUEUEABLE_ON_PENDING_CONFLICT: ReadonlySet<ITransactionType> = new Set<ITransactionType>([
  'send',
  'consume',
  'swap',
  'earn-deposit',
  'execute',
  // Pre-built bytes, like `swap`: a requeue proposes the SAME register note (same
  // serial, same note id), so the chain cannot accept it two times. The guard runs
  // again on each attempt, before the proposal.
  'register-name'
]);

// Minus `execute`, only ever a dApp request: the dApp reads its five-minute wait running out as a failure, while a
// requeued row can land up to MAX_QUEUED_AGE later. A dApp `send` is awaited too and stays, as on the 409, 429 and
// prover arms, because its row carries no origin to tell it from the user's own.
const GUARDIAN_UNREACHABLE_REQUEUEABLE: ReadonlySet<ITransactionType> = new Set<ITransactionType>(
  [...REQUEUEABLE_ON_PENDING_CONFLICT].filter(type => type !== 'execute')
);

// Guardian tx-types whose leaf pipeline is safe to run offscreen (issue #260).
// Slice 6a routed the four value-moving types (send / consume / swap / execute);
// slice 6b adds the three STRUCTURAL types (switch-guardian / replace-hot-key /
// update-procedure-threshold). All nine (6a/6b + the 7c bridged-send / earn-deposit
// below) cross the SAME serializable waist: by
// the time control reaches the leaf, `signAndCreateTransactionRequest` has folded
// every co-signature (hot + cold + guardian) into the `tr` advice map, which
// `TransactionRequest.serialize()` preserves (§4.0), so only `executeRequest →
// prove → submit → apply` moves. Everything the structural types add is SW-side
// and BEFORE/AFTER this leaf, unchanged flag-on vs flag-off: the switch-guardian
// cold co-sign and the replace-hot-key `persistNewHotKey` run before dispatch, and
// the post-pipeline `waitForTransactionCommit` (id re-derived from the round-tripped
// result) runs after. A killed structural leaf → Failed with NO auto-requeue (the
// slice-6a behavior; structural types are excluded from REQUEUEABLE_TYPES, so the
// only recovery is a user-initiated re-run that builds a fresh proposal against the
// post-change chain state - never a double-apply). Slice 7c adds the last two
// value-moving guardian types (bridged-send / earn-deposit): both are hot-bound
// custom-proposal sends whose `tr` reaches the leaf fully co-signed via the SAME
// `signAndCreateTransactionRequest` (no cold co-sign - they are not structural), so
// they cross the identical serializable waist as the recallable send / swap already
// routed here. Their completion handlers already consume an offscreen-round-tripped
// result flag-on (the non-guardian leaf moved offscreen in slice 7b feeds the same
// completeBridgedSend / completeEarnDeposit), and a wedge-kill →
// OperationAbortedError falls through the guardian catch to cancelTransaction →
// Failed with NO silent auto-requeue (earn-deposit and Epoch bridged-send are both
// excluded from REQUEUEABLE_TYPES, and bridged-send is user-tap-only - never
// auto-requeued - so a killed-then-retried send-style write can't double-spend), and
// a round-tripped apply-after-submit failure reaches the guardian classifier via the
// forwarded error TEXT (`isApplyAfterSubmitError`; → both Fail, byte-identical to
// their flag-off inline apply throw). An unknown type is not in the set, so it stays
// inline too.
const OFFSCREEN_ROUTABLE_GUARDIAN_TYPES: ReadonlySet<ITransactionType> = new Set<ITransactionType>([
  'send',
  'consume',
  'swap',
  'execute',
  'switch-guardian',
  'replace-hot-key',
  'switch-signature-scheme',
  'update-procedure-threshold',
  'bridged-send',
  'earn-deposit',
  // Keep registration writes on the same client as account sync and name claims.
  'register-name'
]);

/**
 * A zero-fill PSWAP reclaim is represented as a consume row for history,
 * deduplication, retry/backoff, and completion, but its note is creator-owned
 * output rather than an input note. Its fee-aware request is therefore built
 * during settlement and persisted on the row; a Guardian row rebuilds it in
 * each proposal's hold.
 */
const preparedPswapReclaimBytes = (transaction: ITransaction): Uint8Array | undefined =>
  transaction.type === 'consume' && transaction.extraInputs?.swapSettleKind === 'reclaim'
    ? transaction.requestBytes
    : undefined;

/**
 * An Arcade GC purchase is a consume row too (`initiateGcPurchaseTransaction`), but its note is the seller's public
 * PSWAP sale note, which this client never tracked, so the ordinary consume builder cannot resolve it. Its fee-aware
 * fill request is built on the node's copy of the note: in the proposal's hold for a Guardian account, right before
 * execution for a basic one, and persisted on the row either way.
 */
const gcPurchaseOf = (transaction: ITransaction): PswapConsumeRequestInputs | undefined => {
  const purchase: IConsumeGcPurchaseExtraInputs['gcPurchase'] | undefined =
    transaction.type === 'consume' ? transaction.extraInputs?.gcPurchase : undefined;
  return purchase
    ? {
        noteId: purchase.saleNoteId,
        fillAmount: BigInt(purchase.fillAmount),
        creatorAccountId: purchase.sellerAccountId
      }
    : undefined;
};

/**
 * Whether a row's caller BLOCKS on `waitForTransactionCompletion(txId)` and then
 * reads `resultBytes` / `outputNoteIds` back off the finished row:
 *
 *   - `earn-deposit`           → `createEarnP2IDNote` (lib/epoch/earn-note.ts)
 *   - `bridged-send` (EPOCH)   → `createBridgeP2IDNote` (lib/epoch/miden-note.ts)
 *
 * Both are the Miden half of an Epoch flow: a recallable P2IDE collateral note whose
 * id the caller needs before it can submit the surrounding intent.
 *
 * A post-submit failure (an apply-after-submit error, the one landed shape) leaves
 * NO `TransactionResult` to repopulate those fields from. Marking such a row
 * Completed would hand the waiter `TransactionResult.deserialize(undefined)`, which
 * throws inside the liveQuery observer AFTER `cleanup()` has already cleared the
 * timeout - the promise then never settles and the Epoch flow hangs forever while the
 * activity row claims success. So these rows must be marked Failed instead: the
 * caller resolves via the error branch, the flow can run its own failure handling
 * (`markBridgedSendFailed`), and the landed collateral note is recorded so the
 * activity row offers Reclaim funds at its recall height. Neither is blindly
 * re-queued into a duplicate note - `earn-deposit` and Epoch `bridged-send` are
 * both excluded from `REQUEUEABLE_TYPES`.
 *
 * The gate is per-ROUTE, not per-type, because only ONE of the two `bridged-send`
 * routes has an awaiting caller. The Agglayer (Slow) route enters via
 * `initiateB2AggBridge` (lib/agglayer/b2agg/index.ts), which returns the txId
 * immediately and never awaits the row - it carries a self-contained pre-built
 * B2AGG `requestBytes` and needs nothing read back off it. Failing an Agglayer row
 * whose note IS on chain is actively harmful: `BridgeClaimSection` gates the deposit
 * tracker and the whole Connect-wallet / Claim-Asset block on
 * `status !== Failed`, so a Failed row removes the only in-wallet path to claim the
 * bridged funds on L1, and the Epoch-only "Reclaim funds" fallback does not apply.
 * So an Agglayer row takes the generic “mark Completed, sync will reconcile” path
 * instead, exactly like a plain send.
 *
 * A `bridged-send` with no recorded `provider` (no such row is written by this
 * codebase - `IBridgedSendExtraInputs.provider` is required) is treated as NOT
 * result-awaiting, matching `isRequeueableTransaction`'s handling of the same field.
 */
const RESULT_AWAITING_BRIDGE_PROVIDER: IBridgeProvider = 'epoch';

const isResultAwaitingRow = (tx: Pick<ITransaction, 'type' | 'extraInputs'>): boolean => {
  if (tx.type === 'earn-deposit') return true;
  if (tx.type === 'bridged-send') return bridgeProviderOf(tx) === RESULT_AWAITING_BRIDGE_PROVIDER;
  return false;
};

// Cooldown (seconds) applied to a tx requeued on Guardian backpressure (#312): a
// pending-delta 409 or the settlement gate's refusal. A Guardian request cut off at
// its deadline is not backpressure: it waits out the unreachable arm's cooldown
// below. A persistently-busy tx is always the OLDEST Queued row by
// initiatedAt, so without a backoff it is re-picked every cycle, re-asking the
// Guardian and starving another account's freshly-queued tx until it ages out at
// MAX_QUEUED_AGE. Setting `nextEligibleAt = now + this` makes the loop skip it
// for at least one cycle so other accounts drain first. Kept comfortably above
// the processing loop's ~5s poll interval so the skip is not a race;
// MAX_QUEUED_AGE stays the terminal cap.
const PENDING_CONFLICT_REQUEUE_COOLDOWN_SEC = 15;

// Cooldown (seconds) applied to a tx requeued after a transient remote-prover
// outage (#419). A delegated prove step that fails at the 'proving' stage is
// PRE-submit - nothing reached the chain - so instead of terminal-failing the
// user's transfer we return it to the queue and retry, letting it complete once
// the prover recovers. Kept a bit longer than the pending-conflict cooldown to
// avoid hammering a downed prover; MAX_QUEUED_AGE stays the terminal cap.
const PROVER_OUTAGE_REQUEUE_COOLDOWN_SEC = 30;

// Cooldown (seconds) applied after an ordinary pre-send sync failure. It matches
// the sync circuit breaker's first backoff window: long enough not to hammer a
// temporarily inconsistent RPC pool, while MAX_QUEUED_AGE remains the terminal cap.
const SYNC_FAILURE_REQUEUE_COOLDOWN_SEC = 30;

// Cooldown (seconds) for a tx requeued because `isGuardianOutage` reads the guardian as down (#779): a transport
// failure with no HTTP response (refused, DNS, TLS, a timeout), a 5xx, or a 2xx whose body does not parse as JSON. A
// connection refusal answers in milliseconds, so a shorter wait would only hammer a dead operator.
const GUARDIAN_UNREACHABLE_REQUEUE_COOLDOWN_SEC = 60;

// Cooldown (seconds) for a tx requeued because the node stopped answering before its submit (#2060). The base of the
// same doubling, from the failed pre-send sync's window: the next attempt starts with a sync of its own.
const NODE_OUTAGE_REQUEUE_COOLDOWN_SEC = SYNC_FAILURE_REQUEUE_COOLDOWN_SEC;

// Ceiling (seconds) on the doubling the unreachable, node, 409 and 429 arms give a row they requeue again (#1223). Four
// times the unreachable base: once the guardian is back a row waits at most four minutes, under the 300 s a guardian's
// 429 can already ask for, and a 240 s wait still outlasts the laps of up to seven rows that each spend a 30 s gateway
// timeout, or three that each run to the 60 s Guardian request cut-off, so the rows between them get laps.
const GUARDIAN_REQUEUE_BACKOFF_CAP_SEC = 240;

// Fallback cooldown (seconds) for a tx requeued after a guardian 429 (#617),
// used only when the guardian didn't send a `retry_after_secs`. The guardian
// declares rate-limit rejections retryable, so terminal-failing a value-moving
// transfer on one loses the user's transaction to a transient limit. Prefer the
// server's own figure via `guardianRetryAfterSec`; MAX_QUEUED_AGE stays the
// terminal cap.
const RATE_LIMIT_REQUEUE_COOLDOWN_SEC = 30;
// The guardian's `retry_after_secs` is advisory and must be CLAMPED before it
// becomes `nextEligibleAt`, in both directions:
//   - Too small (0, or anything under the ~5s SW / 10s UI poll cadence) and the
//     requeued row - still the oldest by initiatedAt, which requeueing does not
//     refresh - is re-picked every single cycle, re-running syncState under the
//     global WASM lock and re-hitting the guardian that just said back off, while
//     head-of-line blocking every other account's tx. That is exactly the
//     starvation PENDING_CONFLICT_REQUEUE_COOLDOWN_SEC exists to prevent.
//   - Too large and the row never becomes eligible before MAX_QUEUED_AGE (30
//     min from initiatedAt) reaps it, so the user waits out the whole cap for
//     zero retries and gets a generic "expired" message.
// Cooldown (seconds) applied to a tx deferred because the wallet LOCKED mid-sign
// (issue #313). The deferral has to return the row to `Queued`: `generateTransaction`
// advances it to `GeneratingTransaction` BEFORE any signing, and
// `getTransactionsInProgress()` selects exactly that status, so a row left there
// head-of-line blocks `generateTransactionsLoop` for EVERY account until
// `cancelStuckTransactions` reaps it at MAX_WAIT_BEFORE_CANCEL (30 min desktop /
// 2 min mobile) - the terminal note-claim failure the #313 guard exists to prevent.
// The cooldown keeps a still-locked wallet from re-attempting (and re-syncing)
// every ~5s poll, and is short enough that the first post-unlock cycle picks the
// tx up; MAX_QUEUED_AGE stays the terminal cap.
const LOCKED_REQUEUE_COOLDOWN_SEC = 15;

// Cooldown (seconds) applied to a tx requeued after the guardian's co-signature
// was rejected at execution ("transaction is unauthorized"). The bound state
// moved between the guardian signing and the local execute, so the retry only
// needs the account to settle - a block or two - before a fresh proposal is
// signed against the current state. Matched to the pending-delta cooldown: same
// class of transient race, and the same starvation constraint applies (it must
// stay comfortably above the loop's ~5s poll so the requeued row doesn't get
// re-picked every cycle). Unlike that path, MAX_QUEUED_AGE is not what ends it:
// UNAUTHORIZED_EXECUTION_MAX_RETRY_AGE_SEC below caps it far sooner, so a
// signature that is genuinely - rather than racily - unauthorized fails with
// that reason instead of ageing out under a generic one.
const UNAUTHORIZED_EXECUTION_REQUEUE_COOLDOWN_SEC = 15;

// How long after its FIRST unauthorized failure a row stays retryable (stamped
// on the row as `unauthorizedRetryUntil`, not measured from `initiatedAt` - see
// that field's doc for why enqueue time is the wrong clock).
//
// The race this arm exists for clears once the account settles - a block or two -
// so a row still being rejected minutes later is not racing: it is genuinely
// unauthorized (a rotated-out hot key, a missing co-signature, a threshold that
// no longer holds), and no number of retries will change that. Without a bound,
// those rows would ride the cooldown all the way to MAX_QUEUED_AGE, holding the
// user on a progress screen for 30 minutes and then reporting a generic
// "expired" INSTEAD of the reason they actually got - strictly worse than the
// terminal failure this arm replaced. A handful of attempts at the cooldown
// below, then the real error surfaces.
const UNAUTHORIZED_EXECUTION_MAX_RETRY_AGE_SEC = 180;

// Spread added to each cooldown, as full jitter over a window wider than the
// base. The trigger for this failure is guardian latency under load, so the
// wallets hitting it are hitting it together; a narrow spread would march them
// back in near-lockstep and help hold the guardian in the degraded state that
// caused the failure.
//
// It does NOT reliably outlast the candidate quarantine left by the failed
// attempt's `abandonCandidate`, which is an intent rather than an immediate
// release, so a draw anywhere in this range can still land inside it. That is
// survivable rather than free: the retry earns a 409, which the backpressure arm
// requeues at the pending-conflict cooldown, and widening this range past a
// minute to avoid it would cost every retry the delay, on a three-minute budget.
// The decorrelation argument above is what justifies the width; outlasting the
// quarantine is not claimed.
const UNAUTHORIZED_EXECUTION_JITTER_SEC = 40;

/**
 * The jittered cooldown an unauthorized-at-execution requeue waits, in seconds.
 *
 * Pure, and takes the draw as an argument, so the boundary values can be pinned
 * without a `Math.random` spy. That is not cosmetic: a constant-returning spy
 * left in place across an assertion failure makes jest's own source-map sort -
 * which uses `Math.random` to pick its pivot - degenerate, and the run dies with
 * `RangeError: Maximum call stack size exceeded` INSTEAD of printing which
 * expectation failed. The two tests pinning this range are the ones that would
 * report nothing, so the range moved out of them and into a unit test.
 */
export const unauthorizedRequeueCooldownSec = (draw: number): number =>
  UNAUTHORIZED_EXECUTION_REQUEUE_COOLDOWN_SEC + Math.floor(draw * UNAUTHORIZED_EXECUTION_JITTER_SEC);

// The unauthorized-execution arm's requeue set: the pending-conflict set MINUS
// `earn-deposit`. Derived rather than restated so a type added there is picked
// up here too, with the one exclusion made explicit.
//
// `earn-deposit` is left out as a scope choice. This arm retries on a short cap
// of its own (UNAUTHORIZED_EXECUTION_MAX_RETRY_AGE_SEC) that does not extend to
// Earn, so a deposit that races a signature fails at once and the user
// re-initiates it.
// Exported for its test: this set is what stands between a structural op and a
// requeue this arm would run after the persist - for replace-hot-key that rerun
// reads the persisted key back rather than minting, so it stays excluded to
// leave a failed rotation for the user to re-initiate, not for a re-mint risk;
// for switch-guardian / update-procedure-threshold it is still the
// duplicate-delta risk a rerun can register. It is derived rather than written
// out, so nothing else pins its membership. A behavioural test cannot exercise a
// structural type through this arm (see the membership test's own premise for
// why), which would otherwise leave both directions of the set free to drift.
export const UNAUTHORIZED_EXECUTION_REQUEUEABLE: ReadonlySet<ITransactionType> = new Set<ITransactionType>(
  [...REQUEUEABLE_ON_PENDING_CONFLICT].filter(type => type !== 'earn-deposit')
);

const MIN_RATE_LIMIT_REQUEUE_COOLDOWN_SEC = PENDING_CONFLICT_REQUEUE_COOLDOWN_SEC;
const MAX_RATE_LIMIT_REQUEUE_COOLDOWN_SEC = 300;

/**
 * The cooldown a guardian arm gives a row it requeues for the `streak`-th time in a row: the arm's `baseSec`, doubled
 * for each earlier requeue in the streak and capped at GUARDIAN_REQUEUE_BACKOFF_CAP_SEC, but never below `baseSec`,
 * because a 429's base is the guardian's own retry-after and the cap must not cut that short.
 *
 * Pure and exported for its unit test, so the doubling and both bounds are pinned without driving a pipeline.
 */
export const guardianRequeueBackoffSec = (baseSec: number, streak: number): number =>
  Math.min(baseSec * 2 ** Math.max(streak - 1, 0), Math.max(baseSec, GUARDIAN_REQUEUE_BACKOFF_CAP_SEC));

/** The streak a requeue down `arm` gives the row: one longer when the row's last requeue was also `arm`'s. */
const nextRequeueStreak = (
  row: Pick<ITransaction, 'requeueStreak'> | undefined,
  arm: IRequeueStreakArm
): IRequeueStreak => ({ arm, count: row?.requeueStreak?.arm === arm ? row.requeueStreak.count + 1 : 1 });

/**
 * Guardian backpressure (#312): a pending-delta 409 (a paused or released account is not one) or the settlement gate's
 * refusal, both meaning the Guardian is still settling the account's previous delta. A request the fetch boundary cut
 * off is not backpressure: it says only that the Guardian did not answer, which `isGuardianOutage` reads as unreachable.
 */
const isGuardianBackpressure = (error: unknown): boolean =>
  isGuardianPendingConflict(error) ||
  isGuardianExecutionBusyRefusal(error) ||
  isGuardianExecutionConflictRefusal(error) ||
  error instanceof GuardianBackpressureError;

const backpressureReasonOf = (error: unknown): BackpressureReason => {
  if (error instanceof GuardianBackpressureError) return 'prior_candidate_settling';
  if (isGuardianExecutionBusyRefusal(error) || isGuardianExecutionConflictRefusal(error)) {
    return 'http_409_unclassified';
  }
  if (isGuardianPendingConflict(error)) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    if (code === 'conflict_pending_delta') return 'conflict_pending_delta';
    if (code === 'conflict_pending_proposal') return 'conflict_pending_proposal';
    return 'http_409_unclassified';
  }
  return 'unavailable';
};

/**
 * The attempt a dispatch belongs to (#1081), built from the pick-time row: an offscreen execute's stamp can land after
 * its completion rewrote the stored type to a send, so the origin travels with the stamp. A row without an attempt id
 * here never went through pickup; failing before the leaf runs is the safe end.
 */
const attemptContextOf = (transaction: ITransaction, guardianProposalNonce?: number): AttemptContext => {
  if (transaction.attemptId === undefined) {
    throw new Error(`Transaction ${transaction.id} reached its write leaf without an attempt id`);
  }
  return {
    attemptId: transaction.attemptId,
    fromExecute: transaction.type === 'execute',
    ...(guardianProposalNonce === undefined ? {} : { guardianProposalNonce })
  };
};

/**
 * Build the row-bound per-step stage stamp handed to a write pipeline (PR #524):
 * `stage => setTransactionStage(txId, stage)`, unfailable except for one write.
 *
 * A stage stamp is telemetry for the generating-transaction screen's per-step
 * durations - never transaction state - so it must not be able to fail a
 * funds-moving write. Two of the four pipelines that receive one AWAIT it mid-write
 * (`MidenClientInterface.sendTransaction`'s `await onStage?.(…)` on the flag-OFF
 * send, and `runGuardianPipeline`'s `await setStage(…)` on the flag-OFF guardian
 * leaf), so a Dexie hiccup inside `setTransactionStage` would propagate straight out
 * of the write. The other two are already safe by construction - flag-ON both
 * pipelines post the stamp across the offscreen bus and the SW-side
 * `handleOffscreenStageEvent` swallows a throwing callback - which is exactly why
 * the guard belongs HERE, at the single place the callback is produced, rather than
 * at each consumer: every path then inherits it once, and the invariant no longer
 * depends on which realm the leaf happened to run in.
 *
 * The exception is a reliable 'submitting' stamp's crossing write (#1081): it is the
 * submit's precondition, so its failure stops the leaf before the submit rather than
 * letting a write reach the network unrecorded.
 */
const isConfirmedKill = (error: unknown): boolean =>
  isLockEvictedError(error) || isOperationAbortedError(error) || isClientTerminatedKill(error);

const hasUnretiredSubmitCrossing = (error: unknown): boolean => {
  if (!isSubmitCrossingUnrecorded(error)) return false;
  const state = readSubmitCrossingState(error);
  return state === undefined || state === 'unretired';
};

const stageStampFor =
  (
    txId: string,
    attempt: AttemptContext | undefined
  ): ((stage: ITransactionStage, detail?: StageDetail) => Promise<void>) =>
  async (stage, detail) => {
    // 'submitting' is stamped immediately before the submit call, so it is the exact crossing the double-send guard
    // needs, recorded even for an unreliable stamp and even once the row is terminal: a concurrent cancel makes the
    // row terminal without stopping the pipeline. The crossing is recorded per attempt with the evidence the leaf
    // read (#1081). Without an attempt (see the Guardian leaf) only the flag can be recorded.
    if (stage === 'submitting') {
      const tagIfReliable = (err: unknown, reason: OffscreenGuardianSubmitGateFailureReason) => {
        if (detail?.reliable !== false) markSubmitGateRecordFailure(err, reason);
      };
      let crossingWritten = false;
      let crossingAttemptMismatch = false;
      try {
        const { assertWalletStorageAvailable } = await import('../storage-health');
        try {
          await assertWalletStorageAvailable();
        } catch (err) {
          tagIfReliable(err, 'storage_unavailable');
          throw err;
        }
        try {
          if (attempt === undefined) {
            await markMayHaveSubmitted(txId);
            crossingWritten = true;
          } else {
            const wrote = await recordSubmitCrossing(txId, detail?.evidence, attempt);
            // Treat undefined (e.g. from test mocks) conservatively as written; only explicit false proves mismatch.
            crossingAttemptMismatch = wrote === false;
            crossingWritten = wrote !== false;
            if (crossingAttemptMismatch && detail?.reliable !== false) {
              throw new Error(`Attempt ${attempt.attemptId} is no longer current for transaction ${txId}`);
            }
          }
        } catch (err) {
          tagIfReliable(err, 'crossing_write_failed');
          throw err;
        }
        if (detail?.reliable !== false) {
          const { retainWalletTransfer } = await import('../back/storage-recovery');
          await retainWalletTransfer(txId);
          try {
            await assertWalletStorageAvailable();
          } catch (err) {
            markSubmitGateRecordFailure(err, 'storage_unavailable');
            throw err;
          }
        }
      } catch (err) {
        // A reliable stamp is written in this realm before its submit call, so failing it keeps the write off the
        // network. A replayed one arrives after the fact and can only under-report, which the attempt's catch backs up.
        if (detail?.reliable !== false) {
          let crossingState: SubmitCrossingState = crossingWritten ? 'unretired' : 'unwritten';
          if (crossingWritten && attempt !== undefined) {
            try {
              await markAttemptPreSubmitEndOrThrow(txId, attempt.attemptId);
              crossingState = 'retired';
            } catch (retireErr) {
              console.warn(
                `[submit-evidence] could not retire the unrecorded crossing of attempt ${attempt.attemptId} on ${txId}`,
                retireErr
              );
              crossingState = 'unretired';
            }
          }
          const reason = readSubmitGateRecordFailureReason(err);
          const unrecorded = new SubmitCrossingUnrecordedError(txId, err, reason);
          markSubmitCrossingState(unrecorded, crossingState);
          // The recovery copy needs the vault. A lock that lands here is before the submit, as a lock at the sign is,
          // so the row gets the same tag: the loop puts it back in the queue and does not fail it. Only when an
          // attempt exists and any crossing this stamp wrote is retired: without an attempt, `markMayHaveSubmitted`
          // left a row-level flag with no entry to retire.
          if (
            reason === 'wallet_locked' &&
            attempt !== undefined &&
            !crossingAttemptMismatch &&
            crossingState !== 'unretired'
          ) {
            tagLockedSignReason(unrecorded, 'locked');
          }
          throw unrecorded;
        }
        console.warn(`Stage stamp '${stage}' for transaction ${txId} failed; ignoring`, err);
        return;
      }
    }
    try {
      // An UNRELIABLE stamp (replayed from the offscreen realm) records the boundary for the progress screen but must
      // not author `stage`: the requeue gates read that field to conclude a failed guardian tx never reached the chain.
      await setTransactionStage(txId, stage, { timingOnly: detail?.reliable === false });
    } catch (err) {
      console.warn(`Stage stamp '${stage}' for transaction ${txId} failed; ignoring`, err);
    }
  };

/**
 * An offscreen leaf's submit gate (#1644), for one attempt. The leaf submits only once this answers yes, and
 * it answers yes only after the reliable 'submitting' stamp recorded the crossing (a stamp that throws leaves it shut)
 * and while the attempt has not settled, so an attempt it never answered yes for never called submit. `settle` is
 * called first thing when the attempt's outcome is decided; a gate still recording then answers no.
 */
type OffscreenSubmitGateOptions = {
  reviewedBurn?: ITransaction;
  retractCrossing?: () => Promise<void>;
  retireCrossing?: () => Promise<void>;
};

const offscreenSubmitGate = (
  stamp: (stage: ITransactionStage, detail?: StageDetail) => Promise<void>,
  options?: OffscreenSubmitGateOptions
) => {
  const { reviewedBurn, retractCrossing, retireCrossing } = options ?? {};
  let opened = false;
  let settled = false;
  let retractGeneration = 0;
  let pending: Promise<void> = Promise.resolve();
  const activeHandlers = new Set<Promise<unknown>>();
  const track = (run: Promise<unknown>): void => {
    activeHandlers.add(run);
    void run
      .finally(() => {
        activeHandlers.delete(run);
      })
      .catch(() => undefined);
  };
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = pending.then(fn, fn);
    pending = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };
  const drain = async (): Promise<void> => {
    while (true) {
      const currentPending = pending;
      const handlers = [...activeHandlers];
      await currentPending;
      if (handlers.length > 0) {
        await Promise.allSettled(handlers);
      }
      if (pending === currentPending && activeHandlers.size === 0) {
        break;
      }
    }
  };
  const retireBestEffort = async (): Promise<boolean> => {
    if (!retireCrossing) return false;
    try {
      await retireCrossing();
      return true;
    } catch {
      /* retirement is best-effort so pre-submit errors remain visible */
      return false;
    }
  };
  const gate: SubmitGate = Object.assign(
    async (evidence?: SubmitEvidenceFields) => {
      if (settled) return false;
      const entryGeneration = retractGeneration;
      return enqueue(async () => {
        if (settled || retractGeneration !== entryGeneration) return false;
        try {
          await stamp('submitting', { evidence });
        } catch (error) {
          if (isSubmitCrossingUnrecorded(error)) {
            if (hasUnretiredSubmitCrossing(error)) await retireBestEffort();
          } else if (settled || hasErrorBeforeSubmit(error)) {
            await retireBestEffort();
          }
          throw error;
        }
        opened = true;
        if (settled) {
          if (await retireBestEffort()) opened = false;
          return false;
        }
        if (retractGeneration !== entryGeneration) return false;
        return true;
      });
    },
    {
      ...(reviewedBurn
        ? {
            recheck: async () => {
              if (settled || !opened) return false;
              const generation = retractGeneration;
              // This is a read of the original crossing, never another stamp or another attempt.
              const { assertQueuedSepoliaCurrent } = await import('./sepolia-approval');
              await assertOwnedNativeBridgeSource(reviewedBurn);
              assertQueuedSepoliaCurrent(reviewedBurn);
              return opened && !settled && generation === retractGeneration;
            }
          }
        : {}),
      ...(retractCrossing
        ? {
            retract: async () => {
              if (settled) return false;
              retractGeneration += 1;
              return enqueue(async () => {
                if (settled) return false;
                await retractCrossing();
                opened = false;
                return !settled;
              });
            }
          }
        : {}),
      settle: () => {
        settled = true;
      },
      failClosed: async () => {
        settled = true;
        await enqueue(async () => {
          if (await retireBestEffort()) opened = false;
        });
      },
      track
    }
  );
  return {
    gate,
    opened: () => opened,
    settle: () => {
      settled = true;
    },
    drain
  };
};

/** Pending liveness wakes, keyed by transaction id, so each row has at most one. */
const requeueWakes = new Map<string, ReturnType<typeof setTimeout>>();

/** Delay before retrying a wake that could not drive its row. */
const REQUEUE_WAKE_REARM_MS = 3000;

/**
 * Absolute ceiling on how long one row's wake chain may keep re-arming, measured
 * from the first wake. NOT the functional bound - the chain normally ends when
 * the row leaves Queued - just a last resort for a row that never does, and the
 * only thing bounding a chain whose row read keeps failing. Sized above
 * `MAX_QUEUED_AGE` so the reaper, which needs one of these laps to run at all,
 * gets its chance first.
 */
const MAX_REQUEUE_WAKE_LIFETIME_MS = (MAX_QUEUED_AGE + 60) * 1000;

/**
 * How long a wake waits for a Queued row: until a beat past its `nextEligibleAt`, or until its reap boundary if that
 * comes first, for the reasons the re-arm in `scheduleRequeueWake` gives. A backed-off cooldown can outlast the
 * boundary (#1223). `fallbackReapsAt` stands in for a row whose `initiatedAt` is unusable.
 */
const requeueWakeDelayMs = (
  row: { readonly initiatedAt?: number; readonly nextEligibleAt?: number },
  fallbackReapsAt: number
): number => {
  const { initiatedAt, nextEligibleAt } = row;
  const reapsAt =
    initiatedAt !== undefined && Number.isFinite(initiatedAt)
      ? (initiatedAt + MAX_QUEUED_AGE) * 1000 + REQUEUE_WAKE_REARM_MS
      : fallbackReapsAt;
  return Math.max(Math.min((nextEligibleAt ?? 0) * 1000 + 1000, reapsAt) - Date.now(), REQUEUE_WAKE_REARM_MS);
};

/**
 * True unless a Queued row awaits its recovery seed: the loop never picks such a row and the reaper never expires
 * it, so a wake for it would re-arm after every run for as long as it waits for the seed. Shared by
 * `generateTransactionsLoop`'s pick and `nextQueuedWakeDelayMs`'s filter so the exclusion is decided once.
 */
const loopCanPick = (tx: { readonly awaitingRecoverySeed?: boolean }): boolean => !tx.awaitingRecoverySeed;

type HeadOfLineBlockerSummary = {
  type: HeadOfLineType;
  status: HeadOfLineStatus;
  stage: HeadOfLineStage;
  key: string;
};

const headOfLineBlockerOf = (row: ITransaction): HeadOfLineBlockerSummary => ({
  type: operationOfType(row.type),
  status: row.status === ITransactionStatus.GeneratingTransaction ? 'generating' : 'queued',
  stage: headOfLineStageOf(row.stage),
  key: `${row.id}:${row.initiatedAt}:${row.queuedSeq ?? ''}`
});

type QueueSightingRow = QueueAdmissionMember & {
  queueSighting?: QueueSighting;
  queueSightingAt?: number;
  queueSightingSeq?: number | null;
  headOfLineType?: HeadOfLineType;
  headOfLineStatus?: HeadOfLineStatus;
  headOfLineStage?: HeadOfLineStage;
};

type QueueSightingUpdate = {
  row: QueueSightingRow;
  observation: 'not_reached' | 'in_progress_gate' | 'row_ineligible' | 'selected';
  blocker?: HeadOfLineBlockerSummary;
};

const blockerFieldsChanged = (
  row: QueueSightingRow,
  observation: 'not_reached' | 'in_progress_gate',
  blocker: HeadOfLineBlockerSummary
): boolean => {
  if (row.headOfLineType !== blocker.type || row.headOfLineStatus !== blocker.status) return true;
  if (observation === 'not_reached') return row.headOfLineStage !== blocker.stage;
  return peekHeadOfLineBlockerKey(row, observation) !== blocker.key && row.headOfLineStage !== blocker.stage;
};

/**
 * Persist queued sighting upgrades (and head-of-line blocker changes for `not_reached` or `in_progress_gate`)
 * in one read-write transaction. Only rows still in `Queued` at the matching `(initiatedAt, queuedSeq)` incarnation
 * are modified, so concurrently cancelled, expired, or retried rows are never touched. For `not_reached`, stage
 * changes refresh whenever the persisted stage differs; for `in_progress_gate`, intra-run stage-only advances on
 * the same blocker are skipped to limit write churn (so its cached fallback may reflect an earlier stage if the
 * blocker exits before expiry). Rotating blockers whose persisted `(type, status, stage)` already match refresh
 * only the in-memory `blockerKeys` entry without issuing an IndexedDB write.
 */
const persistQueueSightings = (updates: readonly QueueSightingUpdate[]): void => {
  const pending = updates.filter(({ row, observation, blocker }) => {
    if (!row.id) return false;
    if (typeof row.initiatedAt !== 'number' || !Number.isFinite(row.initiatedAt)) return false;
    if (
      row.queuedSeq !== undefined &&
      row.queuedSeq !== null &&
      (typeof row.queuedSeq !== 'number' || !Number.isFinite(row.queuedSeq))
    ) {
      return false;
    }
    const isBlockedLook = observation === 'not_reached' || observation === 'in_progress_gate';
    const sameIncarnation = row.queueSightingAt === row.initiatedAt && row.queueSightingSeq === (row.queuedSeq ?? null);
    const current = sameIncarnation ? row.queueSighting : undefined;
    const upgraded = upgradedQueueSighting(current, observation);
    if (upgraded !== undefined) return true;
    if (!isBlockedLook || blocker === undefined || !sameIncarnation || current !== observation) return false;
    if (blockerFieldsChanged(row, observation, blocker)) return true;
    if (observation === 'in_progress_gate' && peekHeadOfLineBlockerKey(row, observation) !== blocker.key) {
      recordHeadOfLineBlockerKey(row, observation, blocker.key);
    }
    return false;
  });
  if (pending.length === 0) return;
  const committedKeys: Array<{
    row: QueueSightingRow;
    observation: 'not_reached' | 'in_progress_gate' | 'row_ineligible' | 'selected';
    key?: string;
    clear?: boolean;
  }> = [];
  const applyAll = async (): Promise<void> => {
    for (const { row, observation, blocker } of pending) {
      const isBlockedLook = observation === 'not_reached' || observation === 'in_progress_gate';
      const initiatedAt = row.initiatedAt;
      const queuedSeq = row.queuedSeq ?? null;
      await Repo.transactions.where({ id: row.id }).modify(stored => {
        if (
          stored.status !== ITransactionStatus.Queued ||
          stored.initiatedAt !== initiatedAt ||
          (stored.queuedSeq ?? null) !== queuedSeq
        ) {
          return false;
        }
        const storedSameIncarnation =
          stored.queueSightingAt === stored.initiatedAt && stored.queueSightingSeq === (stored.queuedSeq ?? null);
        const storedCurrent = storedSameIncarnation ? stored.queueSighting : undefined;
        const next = upgradedQueueSighting(storedCurrent, observation);
        const updateBlocker =
          isBlockedLook &&
          blocker !== undefined &&
          (next !== undefined ||
            (storedSameIncarnation &&
              storedCurrent === observation &&
              blockerFieldsChanged(stored, observation, blocker)));
        if (!next && !updateBlocker) {
          if (
            observation === 'in_progress_gate' &&
            blocker !== undefined &&
            storedSameIncarnation &&
            storedCurrent === observation &&
            peekHeadOfLineBlockerKey(stored, observation) !== blocker.key
          ) {
            committedKeys.push({ row, observation, key: blocker.key });
          }
          return false;
        }
        if (next) {
          stored.queueSighting = next;
          stored.queueSightingAt = initiatedAt;
          stored.queueSightingSeq = queuedSeq;
        }
        if (updateBlocker && blocker !== undefined) {
          stored.headOfLineType = blocker.type;
          stored.headOfLineStatus = blocker.status;
          stored.headOfLineStage = blocker.stage;
          committedKeys.push({ row, observation, key: blocker.key });
        } else if (next === 'row_ineligible' || next === 'selected') {
          stored.headOfLineType = undefined;
          stored.headOfLineStatus = undefined;
          stored.headOfLineStage = undefined;
          committedKeys.push({ row, observation, clear: true });
        }
        return undefined;
      });
    }
  };
  void Repo.db
    .transaction('rw', Repo.transactions, applyAll)
    .then(() => {
      for (const entry of committedKeys) {
        if (entry.clear) clearHeadOfLineBlockerKey(entry.row);
        else if (
          entry.key !== undefined &&
          (entry.observation === 'not_reached' || entry.observation === 'in_progress_gate')
        ) {
          recordHeadOfLineBlockerKey(entry.row, entry.observation, entry.key);
        }
      }
    })
    .catch(() => undefined);
};

/** Latest pre-send sync step for this queued incarnation. A failed write does not stop the sync. */
const rememberPreflightSync = async (
  row: Pick<ITransaction, 'id' | 'initiatedAt' | 'queuedSeq'>,
  step: 'entered' | 'returned' | 'threw',
  errorClass?: PreflightSyncIpcErrorClass
): Promise<void> => {
  if (!row.id) return;
  const initiatedAt = row.initiatedAt;
  const queuedSeq = row.queuedSeq ?? null;
  await Repo.transactions.where({ id: row.id }).modify(stored => {
    if (stored.initiatedAt !== initiatedAt || (stored.queuedSeq ?? null) !== queuedSeq) return false;
    stored.preflightSync = step;
    stored.preflightSyncAt = initiatedAt;
    stored.preflightSyncSeq = queuedSeq;
    stored.preflightSyncErrorClass = step === 'threw' ? errorClass : undefined;
    return undefined;
  });
};

/**
 * What one pass of the transaction loop did. `processed`: it ran a row that left the queue (Completed or Failed) or
 * was parked for its recovery seed. `requeued`: it ran a row that went back to the queue with a cooldown (the
 * Guardian or the network turned it away). `idle`: nothing it could run, a row already in flight, or the loop lock
 * held by another driver. `failed`: the row's pipeline threw, or the pass itself did.
 */
export type TransactionsLoopOutcome = 'processed' | 'requeued' | 'idle' | 'failed';

/**
 * True for a Queued row the loop's pick would take at `nowSec` (unix seconds). The pick and the extension processor's
 * choice to skip its wait between passes both call it, so the processor never hurries toward a row the pick skips.
 */
export const isQueuedRowReady = (
  row: Pick<ITransaction, 'status' | 'nextEligibleAt' | 'awaitingRecoverySeed'>,
  nowSec: number
): boolean => isQueuedRowEligible(row, nowSec);

/**
 * How long until the soonest of `rows` that is Queued next needs a drive, by the same rule as a requeue wake, or
 * `undefined` when none does. The extension's service worker arms a one-shot alarm from it when a processing run ends,
 * because the run stops after a fixed number of passes and a backed-off row can come due after it has (#1223).
 *
 * Rows `loopCanPick` excludes are left out too, for the same reason.
 */
export const nextQueuedWakeDelayMs = (
  rows: readonly Pick<ITransaction, 'status' | 'initiatedAt' | 'nextEligibleAt' | 'awaitingRecoverySeed'>[]
): number | undefined => {
  const fallbackReapsAt = Date.now() + MAX_REQUEUE_WAKE_LIFETIME_MS;
  const delays = rows
    .filter(row => row.status === ITransactionStatus.Queued && loopCanPick(row))
    .map(row => requeueWakeDelayMs(row, fallbackReapsAt));
  return delays.length > 0 ? Math.min(...delays) : undefined;
};

/**
 * Keep a requeued row moving, OFF-extension only.
 *
 * The extension's service worker drives the queue itself: each kick runs the loop
 * for at most sixty passes, 5 s apart, and a later kick (a new transaction, the
 * guardian-sync kick when an outage clears, the one-shot alarm a run arms for
 * the soonest row it leaves Queued) starts it again. Mobile and desktop
 * have none: the only driver for a send is the generating-transaction screen's
 * interval, cleared on unmount, and the screen's own copy invites the user to
 * leave. Before this arm existed a failure here ended the row terminally inside
 * the same call, so nothing needed to come back for it; now it is Queued, and
 * without a wake it would sit untouched until the next app launch's orphan
 * recovery: a send that silently does nothing, which is worse than the failure
 * it replaced.
 *
 * A single fire is not enough, because firing does not imply progress. The wake
 * can be swallowed three ways that all look identical from here:
 * `safeGenerateTransactionsLoop` takes the loop lock with `ifAvailable` and
 * returns when another driver holds it; `generateTransactionsLoop` returns early
 * while any row is in flight; and it services the oldest ELIGIBLE row, which may
 * not be ours. A one-shot timer that lands on any of those leaves the row in
 * exactly the state the wake exists to prevent. So the wake re-checks its own
 * row afterwards and re-arms while the row is still waiting, which also covers
 * the case where the retry requeues again for a DIFFERENT reason (a 409 or 429
 * from the same overloaded guardian) and returns down an arm that schedules no
 * wake of its own.
 *
 * Re-arming stops as soon as the row leaves Queued - completed, failed, or
 * cancelled by the user.
 *
 * It is NOT bounded by a count of attempts. A count is the wrong bound twice
 * over: every one of the three ways a wake gets swallowed above can repeat, so
 * lock contention alone could spend a fixed budget without the row ever being
 * looked at; and a count decrements across successive requeues, so a row that
 * legitimately retried twice would arrive at its third attempt with less
 * liveness cover than its first.
 *
 * So the chain is paced by the row's STATE, not by any clock of its own: it
 * re-arms for as long as the row is still Queued, and the only other exit is an
 * absolute ceiling that exists so a row nothing will ever move cannot leave
 * timers running for the life of the process. That ceiling RESOLVES the row
 * rather than walking away from it - off-extension this chain is the only
 * driver, so it expires the row itself when the reaper's own predicate would,
 * and hands over to a chain starting from now when the id has meanwhile been
 * retried into a younger incarnation (see the ceiling block below).
 *
 * Every time-based bound tried here was wrong, in both directions. A ceiling
 * captured at chain start expired while the row was still
 * retryable, because `requeueTransactionForRetry` pushes `unauthorizedRetryUntil`
 * out by the cooldown of any unrelated backoff - two rate limits outlive it. And
 * stopping at the row's own queue age abandoned it on exactly the lap that
 * failed to do the work, since the reaper that age refers to runs inside the
 * loop this wake drives. Both produced the same silent no-op the wake exists to
 * prevent; only "is the row still waiting?" answers it.
 */
function scheduleRequeueWake(
  txId: string,
  delayMs: number,
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  guardianProvider: GuardianAccountProvider,
  chainStartedAt: number = Date.now()
): void {
  if (isExtension()) return;
  const existing = requeueWakes.get(txId);
  if (existing !== undefined) clearTimeout(existing);
  const hardExpiresAt = chainStartedAt + MAX_REQUEUE_WAKE_LIFETIME_MS;
  const timer = setTimeout(() => {
    requeueWakes.delete(txId);
    void (async () => {
      try {
        await safeGenerateTransactionsLoop(signCallback, false, guardianProvider);
      } catch (e) {
        console.warn(`[Guardian] requeue wake for ${txId} failed to drive the loop`, e);
      }
      if (Date.now() >= hardExpiresAt) {
        // Stopping here is not enough: off-extension this chain is the ONLY thing
        // that will ever drive the row, so a ceiling that merely returns strands a
        // row that is still Queued. The reaper cannot be relied on to have run -
        // it lives inside `generateTransactionsLoop` behind an `ifAvailable` lock,
        // and one legitimate holder can keep that lock for
        // `WASM_LOCK_PAUSED_WATCHDOG_MS` (30 min) across a watchdog-paused local
        // prove, which is the delegated-prover-down path this file has its own
        // requeue arm for. Past `reapsAt` the laps are 3s apart, so the reaper's
        // guaranteed window is only about a minute against that.
        //
        // So produce the terminal state directly instead of asserting it and
        // walking away - but only for a row the reaper ITSELF would expire, by
        // its own predicate rather than by this chain's clock. The two can
        // disagree: `requeueFailedTransaction` refreshes `initiatedAt` on the
        // SAME row id, and this map is keyed by id, so a user who cancels and
        // retries mid-chain gets a NEW incarnation that an old chain would
        // otherwise expire minutes into its own life, told it "expired after
        // being queued too long". Re-deriving the age keeps the claim above
        // honest - this adds no outcome the reaper would not have produced.
        //
        // `cancelTransaction` takes no lock (Dexie plus a notifier that no-ops
        // off-extension), so it cannot block against the holder, and it refuses
        // to downgrade a row that finished in the meantime.
        try {
          const stranded = await Repo.transactions.where({ id: txId }).first();
          const strandedAgeSec = stranded ? Math.floor(Date.now() / 1000) - stranded.initiatedAt : 0;
          // An unusable stamp counts as stale, not as fresh: a row whose
          // `initiatedAt` is absent or non-numeric is one
          // `cancelStaleQueuedTransactions` skips FOREVER, since its filter is a
          // `>` comparison that NaN loses. Routing that row to the hand-over
          // below would re-arm a chain whose ceiling reaches this same verdict
          // every 31 minutes for the life of the process, so the ceiling ends it
          // - the row's last chance, which is what a ceiling is for. Tested on
          // the FIELD, matching the `reapsAt` calculation below, rather than on
          // the subtraction: `Date.now()/1000 - "1700000000"` coerces to a finite
          // number, so a difference-based test would silently disagree with
          // `reapsAt` on exactly the input this reasoning is about.
          //
          // A NEGATIVE age is a clock that moved backwards, not a corrupt stamp,
          // and its MAGNITUDE is what matters - the rule `pipelineMayStillBeRunning`
          // already states for this same arithmetic: a small skew stays live,
          // erring toward funds safety, while a wildly inconsistent stamp is
          // treated as telling us nothing. A one-second NTP correction must not
          // expire a row a user retried a moment ago and be reported to them as
          // "queued too long".
          const adoptable =
            Number.isFinite(stranded?.initiatedAt) &&
            strandedAgeSec <= MAX_QUEUED_AGE &&
            strandedAgeSec >= -MAX_QUEUED_AGE;
          if (stranded && queuedUncertainBurn(stranded)) {
            await restoreUnconfirmedBurn(stranded.id);
            return;
          }
          if (stranded?.status === ITransactionStatus.Queued && !adoptable) {
            // Guarded on Queued at WRITE time, not just here. Unlike
            // `cancelStaleQueuedTransactions` - which does the same thing from
            // inside the loop lock, where no other driver can be picking rows up
            // - this runs outside it, and the row is long past `nextEligibleAt`
            // by now, so a concurrent lap could advance it to
            // `GeneratingTransaction` between this read and the write. Failing
            // that row would report a failure for a pipeline still running, and
            // one that can still submit.
            const capturedInitiatedAt = stranded.initiatedAt;
            const capturedQueuedSeq = stranded.queuedSeq ?? null;
            const strandedSighting = queueSightingFor(stranded);
            const expiredContext =
              strandedSighting === 'not_reached' || strandedSighting === 'in_progress_gate'
                ? await resolveExpiredInProgressBlocker(Date.now())
                : undefined;
            const expired = await cancelTransaction(
              stranded,
              TRANSACTION_EXPIRED_ERROR,
              'Failed',
              ITransactionStatus.Queued,
              undefined,
              undefined,
              undefined,
              dbTx => {
                if (
                  queuedUncertainBurn(dbTx) ||
                  !Object.is(dbTx.initiatedAt, capturedInitiatedAt) ||
                  !Object.is(dbTx.queuedSeq ?? null, capturedQueuedSeq)
                ) {
                  return false;
                }
                if (!Number.isFinite(dbTx.initiatedAt)) return true;
                const currentAgeSec = Math.floor(Date.now() / 1000) - dbTx.initiatedAt;
                return currentAgeSec > MAX_QUEUED_AGE || currentAgeSec < -MAX_QUEUED_AGE;
              },
              expiredContext
            );
            // Reported from the return value rather than asserted, because the
            // guard above can legitimately decline: this is the log a future
            // investigation reads to find out whether the row actually ended
            // here or was taken over by a driver that got to it first.
            console.warn(
              `[Guardian] requeue wake for ${txId} hit its absolute ceiling; ` +
                (expired ? 'expired the row' : 'another driver had already taken it')
            );
            // A DECLINED expiry is not an ending. The claimant's attempt can
            // finish by requeueing rather than completing, and the arms that do
            // that schedule no wake - so returning here would leave a Queued row
            // with no driver off-extension, the strand this ceiling was made to
            // resolve. Hand over to a chain starting from now instead: it costs
            // one timer, and if the claimant does finish the row the next lap
            // reads a terminal status and stops.
            if (!expired) {
              scheduleRequeueWake(txId, REQUEUE_WAKE_REARM_MS, signCallback, guardianProvider);
            }
            return;
          }
          if (stranded?.status === ITransactionStatus.Queued) {
            // Younger than the reaper's cap: a fresh incarnation of this id, so
            // this chain's clock is measuring someone else's transaction. It
            // still needs a driver, and off-extension a send has no other
            // guaranteed one - the flows that call
            // `startBackgroundTransactionProcessing` drive their own operations,
            // not this row - so hand over to a chain that starts from now rather
            // than abandoning it on an inherited deadline.
            console.warn(`[Guardian] requeue wake for ${txId} adopted a newer row; restarting its chain`);
            scheduleRequeueWake(txId, REQUEUE_WAKE_REARM_MS, signCallback, guardianProvider);
            return;
          }
        } catch (e) {
          console.warn(`[Guardian] requeue wake for ${txId} could not expire its row at the ceiling`, e);
        }
        console.warn(`[Guardian] requeue wake for ${txId} hit its absolute ceiling; stopping`);
        return;
      }
      let row;
      try {
        row = await Repo.transactions.where({ id: txId }).first();
      } catch (e) {
        // A read failure is not a reason to abandon the row - that read is the
        // only thing standing between it and being stranded - so come back.
        // Bounded by the ceiling checked above, so a read that never recovers
        // cannot re-arm forever.
        console.warn(`[Guardian] requeue wake for ${txId} could not read its row; retrying`, e);
        scheduleRequeueWake(txId, REQUEUE_WAKE_REARM_MS, signCallback, guardianProvider, chainStartedAt);
        return;
      }
      if (row === undefined || hasLeftQueue(row)) {
        return;
      }
      if (row.status !== ITransactionStatus.Queued) {
        // In flight under another driver. NOT a reason to stop: that attempt can
        // end by requeueing rather than finishing, through the rate-limit (429),
        // prover-outage or locked-wallet arms, none of which schedules a wake (only
        // the backpressure, unauthorized and unreachable arms do). Stopping
        // here on `GeneratingTransaction` would hand the row back to a queue
        // with no driver off-extension, which is the strand this chain exists to
        // prevent, and the row would look healthy on the way there. So watch it
        // to a terminal state instead; the drive above is a cheap no-op while a
        // row is in flight (`generateTransactionsLoop` returns early), and the
        // ceiling still bounds the watching.
        scheduleRequeueWake(txId, REQUEUE_WAKE_REARM_MS, signCallback, guardianProvider, chainStartedAt);
        return;
      }
      // Still Queued, so keep coming back. The stops are the row reaching a
      // TERMINAL state or vanishing (checked above) and the absolute ceiling -
      // deliberately not the row's own age. Age looks like the natural bound, because a row past
      // MAX_QUEUED_AGE is one `cancelStaleQueuedTransactions` will fail as
      // expired, but that reaper runs INSIDE `generateTransactionsLoop`, which
      // this wake is what drives off-extension, and the drive above takes the
      // loop lock with `ifAvailable` - a lap that loses it to a long-running
      // pipeline reaps nothing. Stopping on age would then abandon the row on
      // exactly the lap that failed to do the work, leaving it Queued forever
      // with nothing to reap it. So age only paces the wait; it never ends it.
      // Come back when the row is next eligible - or at the reap boundary if
      // that comes first, since past it the row needs a drive to be reaped and
      // waiting out a long cooldown first would only delay that.
      // A beat past `nextEligibleAt`, as `requeueWithWake` arms it: this re-arm
      // replaces the wake a requeue inside the lap just set, and a timer aimed at
      // the boundary itself can fire on a clock still short of it, wasting the lap.
      scheduleRequeueWake(txId, requeueWakeDelayMs(row, hardExpiresAt), signCallback, guardianProvider, chainStartedAt);
    })();
  }, delayMs);
  requeueWakes.set(txId, timer);
}

/** What an arm stamps on the row it requeues, on top of the requeue itself. */
type RequeueExtraValues = {
  unauthorizedRetryUntil?: number;
  claimedElsewhereCheckUntil?: number;
  requeueStreak?: IRequeueStreak;
  guardianBusy?: true;
  backpressureReason?: BackpressureReason;
  candidateAbandonOutcome?: CandidateAbandonOutcome;
  candidateAbandonGen?: number;
};

type CandidateAbandonState = { outcome: CandidateAbandonOutcome; gen: number };
type OneShotCandidateAbandonOutcome = 'other_endpoint' | 'abandon_window_expired' | 'abandon_succeeded';

const isOneShotCandidateAbandonOutcome = (
  value: CandidateAbandonOutcome | undefined
): value is OneShotCandidateAbandonOutcome =>
  value === 'other_endpoint' || value === 'abandon_window_expired' || value === 'abandon_succeeded';

/**
 * Preserve a one-shot `releaseUnabandonedCandidate` action outcome when a follow-up attempt on the same candidate
 * generation only sees the cleared or unmarked `guardianCandidates` state left behind by that transition
 * (`other_endpoint` -> `no_prior_candidate`, `abandon_window_expired` / `abandon_succeeded` -> `abandon_not_marked`
 * or `no_prior_candidate` after `assertPriorCandidateSettled` clears the plain record).
 */
const mergeCandidateAbandonState = (
  prior: CandidateAbandonState | undefined,
  next: CandidateAbandonState | undefined
): CandidateAbandonState | undefined => {
  if (prior === undefined) return next;
  if (next === undefined) return prior;
  const isPostMutationFallback =
    prior.gen === next.gen &&
    isOneShotCandidateAbandonOutcome(prior.outcome) &&
    (next.outcome === 'no_prior_candidate' ||
      (prior.outcome !== 'other_endpoint' && next.outcome === 'abandon_not_marked'));
  return isPostMutationFallback ? prior : next;
};

const candidateAbandonExtra = (
  state: CandidateAbandonState | undefined
): Pick<RequeueExtraValues, 'candidateAbandonOutcome' | 'candidateAbandonGen'> =>
  state === undefined ? {} : { candidateAbandonOutcome: state.outcome, candidateAbandonGen: state.gen };

// Local per-tx record binding a persisted one-shot abandon outcome to the candidate generation it acted on.
const lastOneShotAbandonByTx = new Map<
  string,
  { outcome: OneShotCandidateAbandonOutcome; gen: number; deferralAt: number; deferralSeq: number | null }
>();
const MAX_ONE_SHOT_ABANDON_ENTRIES = 256;

/**
 * Return a tx to the Queued state for a later generateTransactionsLoop cycle
 * instead of terminal-failing it, backing it off with `nextEligibleAt` so it
 * doesn't starve other accounts' queued txs. Called by the guardian arms for a
 * remote-prover outage (#419) and a rate-limit 429, by `requeueWithWake` for the
 * Guardian-backpressure (#312), unreachable-guardian (#779), unreachable-node
 * (#2060) and unauthorized-at-execution arms, and by the loop's pre-send sync
 * failure and locked-wallet requeues. Clearing `processingStartedAt` avoids
 * cancelStuckTransactions reaping it as stalled; cancelStaleQueuedTransactions
 * (MAX_QUEUED_AGE) is the backstop for callers that set no cap of their own, and
 * the unauthorized arm sets a much shorter one via `unauthorizedRetryUntil`.
 *
 * A backing-off arm passes the row's `requeueStreak` in `extraValues`, with a cooldown it has already doubled; every
 * other requeue clears the streak (#1223). Only the backpressure arm passes `guardianBusy`, and every other requeue
 * clears it the same way (#312). Returns the row's `initiatedAt` and the `nextEligibleAt` written, which a wake is
 * timed from.
 */
async function requeueTransactionForRetry(
  txId: string,
  txType: ITransactionType,
  stage: ITransactionStage,
  cooldownSec: number,
  cause: ConsumeDeferralCause,
  extraValues?: RequeueExtraValues,
  expectedAttemptId?: string
): Promise<{ initiatedAt: number | undefined; nextEligibleAt: number }> {
  // A guardian recallable `send` freezes an ABSOLUTE reclaim height (syncHeight +
  // recallBlocks) and its asset when its bytes are first built, so a wrong callback
  // flag there fails the kernel's remove-asset assertion on every cycle for as long
  // as the bytes survive. Drop the cached request so the next cycle rebuilds it.
  // Safe: nothing reached the chain on a pre-submit requeue.
  //
  // An Earn deposit keeps its bytes. They carry the mandate-binding attachment,
  // built once at initiate (`buildEpochCollateralRequestBytes`), and nothing on the
  // row can rebuild it: every rebuild path mints a plain P2IDE the allocator
  // refuses to bind. Their frozen reclaim height is safe to reuse, because the
  // SDK's reclaim window carries a 1000-block buffer that outlasts the caller's
  // 5-minute wait, and `assertEarnDepositIntentLive` refuses the submit once that
  // wait gives up. `swap` keeps its bytes too: the PSWAP flow requires
  // byte-identical reuse.
  //
  // The pre-submit argument holds for the attempt running RIGHT NOW (all callers
  // requeue from proposal creation, execution or proving), but not necessarily for the row:
  // a user Retry of a send that died post-submit keeps its bytes and stamps
  // `mayHaveSubmitted`, and the fresh attempt can then hit a 409 here. Clearing
  // on the strength of this attempt's stage would rebuild the note id that is
  // the only thing stopping the chain from accepting a second payment, so the
  // sticky flag vetoes the clear.
  //
  // On the unauthorized-at-execution arm that veto is ALWAYS on for a guardian
  // recallable send, and deliberately so. `generateGuardianTransaction` stamps
  // `mayHaveSubmitted` before dispatching the leaf for any row carrying bytes -
  // an over-approximation it makes because the offscreen realm cannot report
  // where it died - so by the time an unauthorized failure lands here the flag
  // is set. That arm CAN prove pre-submit from its error text, unlike the stage
  // gates, but it cannot prove anything about an EARLIER attempt on the same
  // row, which is what the flag actually records. So the bytes are kept: the
  // reused serial pins the note id, which the node rejects as a duplicate while
  // the first copy is in flight, and Retry asks before it reuses them, at the
  // cost of retrying against the reclaim height built on the first attempt.
  // Reversing that would need the crossing tracked per attempt, not per row.
  //
  // Folded into the status write rather than a second `modify`: as two writes, a
  // service-worker death between them left the row Queued with its stale bytes
  // intact - the exact state this clear exists to prevent, and self-perpetuating
  // once the row is picked up again. `updateTransactionStatus` Object.assigns
  // `otherValues`, so the undefined lands in the same transaction as the status.
  const { aborted, requeued, pendingCacheUpdate } = await Repo.db.transaction('rw', Repo.transactions, async () => {
    const row = await Repo.transactions.where({ id: txId }).first();
    const nextEligibleAt = Math.floor(Date.now() / 1000) + cooldownSec;
    if (expectedAttemptId !== undefined && row?.attemptId !== expectedAttemptId) {
      return {
        aborted: true,
        requeued: { initiatedAt: row?.initiatedAt, nextEligibleAt },
        pendingCacheUpdate: undefined
      };
    }
    const clearRequestBytes = txType === 'send' && row?.mayHaveSubmitted !== true;
    // The unauthorized and claimed-elsewhere budgets are wall clocks, so time this row
    // spends backing off for an UNRELATED reason would otherwise be charged against them.
    // Push each active deadline out by whatever this cooldown costs.
    //
    // Neither arm itself has its own value moved: `extraValues` is spread AFTER this below,
    // so a caller that passes its own deadline overwrites what is computed here. That
    // ordering is the guard - keep the two spreads in this order.
    const carriedDeadline = {
      ...(row?.unauthorizedRetryUntil !== undefined
        ? { unauthorizedRetryUntil: row.unauthorizedRetryUntil + cooldownSec }
        : {}),
      ...(row?.claimedElsewhereCheckUntil !== undefined
        ? { claimedElsewhereCheckUntil: row.claimedElsewhereCheckUntil + cooldownSec }
        : {})
    };
    // Every caller requeues a pre-submit attempt, so bridge submit claims, direct-switch markers, and a single-key
    // swap's unsubmitted order note never outlive their attempt.
    await Repo.transactions.where({ id: txId }).modify(tx => {
      if (expectedAttemptId !== undefined && tx.attemptId !== expectedAttemptId) return false;
      const ei: Record<string, unknown> | undefined = tx.extraInputs;
      if (ei === undefined) return false;
      const clearOrderNoteBytes =
        tx.type === 'swap' &&
        tx.requestBytes === undefined &&
        tx.mayHaveSubmitted !== true &&
        ei.orderNoteBytes !== undefined;
      if (
        ei.submitClaimed === undefined &&
        ei.switchedDirectly === undefined &&
        ei.directSwitchReason === undefined &&
        !clearOrderNoteBytes
      ) {
        return false;
      }
      const { submitClaimed: _claim, switchedDirectly: _switched, directSwitchReason: _switchReason, ...rest } = ei;
      if (clearOrderNoteBytes) delete rest.orderNoteBytes;
      tx.extraInputs = rest;
      return undefined;
    });
    const rowInitiatedAt = row !== undefined && Number.isFinite(row.initiatedAt) ? row.initiatedAt : undefined;
    const rowQueuedSeq =
      row?.queuedSeq === undefined || row.queuedSeq === null
        ? null
        : typeof row.queuedSeq === 'number' && Number.isFinite(row.queuedSeq)
          ? row.queuedSeq
          : undefined;
    const canBindDeferral = rowInitiatedAt !== undefined && rowQueuedSeq !== undefined;
    const hasValidDeferralCount =
      canBindDeferral &&
      row?.deferralAt === rowInitiatedAt &&
      Object.is(row.deferralSeq, rowQueuedSeq) &&
      typeof row.deferralCount === 'number' &&
      Number.isInteger(row.deferralCount) &&
      row.deferralCount >= 0;
    const deferralCount = !canBindDeferral
      ? undefined
      : hasValidDeferralCount
        ? Math.min(row.deferralCount! + 1, DEFERRAL_COUNT_MAX_STORED)
        : row?.lastDeferral !== undefined
          ? undefined
          : 1;
    const { backpressureReason, candidateAbandonOutcome, candidateAbandonGen, ...rowExtraValues } = extraValues ?? {};
    const storedBackpressureReason =
      cause === 'guardian_backpressure' && canBindDeferral ? (backpressureReason ?? 'unavailable') : undefined;
    const currentCandidateGen =
      row === undefined ? 0 : getGuardianCandidateGen(canonicalWalletAccountId(row.accountId));
    const savedOneShot = lastOneShotAbandonByTx.get(txId);
    const priorCandidateAbandon: CandidateAbandonState | undefined =
      canBindDeferral &&
      savedOneShot !== undefined &&
      savedOneShot.deferralAt === rowInitiatedAt &&
      Object.is(savedOneShot.deferralSeq, rowQueuedSeq) &&
      savedOneShot.gen === currentCandidateGen
        ? { outcome: savedOneShot.outcome, gen: savedOneShot.gen }
        : undefined;
    const validatedNextOutcome = validateCandidateAbandonOutcome(candidateAbandonOutcome);
    const nextCandidateAbandon: CandidateAbandonState | undefined =
      validatedNextOutcome === undefined
        ? undefined
        : {
            outcome: validatedNextOutcome,
            gen:
              typeof candidateAbandonGen === 'number' &&
              Number.isInteger(candidateAbandonGen) &&
              candidateAbandonGen >= 0
                ? candidateAbandonGen
                : currentCandidateGen
          };
    const mergedCandidateAbandon = mergeCandidateAbandonState(priorCandidateAbandon, nextCandidateAbandon);
    const isCurrentCandidateGen =
      mergedCandidateAbandon !== undefined && mergedCandidateAbandon.gen === currentCandidateGen;
    const storedCandidateAbandonOutcome = !canBindDeferral
      ? undefined
      : storedBackpressureReason === 'conflict_pending_delta'
        ? isCurrentCandidateGen
          ? mergedCandidateAbandon.outcome
          : 'unavailable'
        : isCurrentCandidateGen && isOneShotCandidateAbandonOutcome(mergedCandidateAbandon.outcome)
          ? mergedCandidateAbandon.outcome
          : undefined;
    const pendingCacheUpdate =
      canBindDeferral && isCurrentCandidateGen && isOneShotCandidateAbandonOutcome(mergedCandidateAbandon.outcome)
        ? {
            outcome: mergedCandidateAbandon.outcome,
            gen: mergedCandidateAbandon.gen,
            deferralAt: rowInitiatedAt,
            deferralSeq: rowQueuedSeq
          }
        : undefined;
    await updateTransactionStatus(txId, ITransactionStatus.Queued, {
      processingStartedAt: undefined,
      attemptId: undefined,
      failureDiagnostics: undefined,
      stage,
      lastDeferral: cause,
      backpressureReason: storedBackpressureReason,
      candidateAbandonOutcome: storedCandidateAbandonOutcome,
      deferralCount,
      deferralAt: canBindDeferral ? rowInitiatedAt : undefined,
      deferralSeq: canBindDeferral ? rowQueuedSeq : undefined,
      // Reset the per-stage timing stamps: the row re-enters at `stage`, and the
      // stamps are first-entry-wins, so a stale original would make that step span
      // the whole cooldown plus every failed attempt in the generating-transaction
      // step timings.
      stageTimestamps: undefined,
      nextEligibleAt,
      // Only a backing-off arm passes a streak, in `extraValues`, so any other requeue ends the row's.
      requeueStreak: undefined,
      // Only the backpressure arm passes it, so any other requeue ends the busy state on screen (#312).
      guardianBusy: undefined,
      ...(clearRequestBytes ? { requestBytes: undefined } : {}),
      ...carriedDeadline,
      ...rowExtraValues
    });
    return { aborted: false, requeued: { initiatedAt: row?.initiatedAt, nextEligibleAt }, pendingCacheUpdate };
  });
  if (aborted) return requeued;
  if (pendingCacheUpdate !== undefined) {
    lastOneShotAbandonByTx.delete(txId);
    if (lastOneShotAbandonByTx.size >= MAX_ONE_SHOT_ABANDON_ENTRIES) {
      const oldest = lastOneShotAbandonByTx.keys().next().value;
      if (oldest !== undefined) lastOneShotAbandonByTx.delete(oldest);
    }
    lastOneShotAbandonByTx.set(txId, pendingCacheUpdate);
  } else {
    lastOneShotAbandonByTx.delete(txId);
  }
  return requeued;
}

/**
 * Requeue a pre-submit row at `stage` ('creating-proposal' for a guardian row) and,
 * off the extension, arm its wake. The wake fires a beat past eligibility, so the loop does not
 * re-read the row while `nextEligibleAt` still excludes it and go straight back
 * to sleep, or at the row's reap boundary when a backed-off cooldown outlasts it.
 */
async function requeueWithWake(
  txId: string,
  txType: ITransactionType,
  cooldownSec: number,
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  guardianProvider: GuardianAccountProvider,
  cause: ConsumeDeferralCause,
  extraValues?: RequeueExtraValues,
  stage: ITransactionStage = 'creating-proposal'
): Promise<void> {
  const requeued = await requeueTransactionForRetry(txId, txType, stage, cooldownSec, cause, extraValues);
  // The new chain's ceiling stands in for an unusable `initiatedAt`, as `hardExpiresAt` does on a re-arm.
  scheduleRequeueWake(
    txId,
    requeueWakeDelayMs(requeued, Date.now() + MAX_REQUEUE_WAKE_LIFETIME_MS),
    signCallback,
    guardianProvider
  );
}

/**
 * The Completed fields of a landed value-moving row: its label and delivery, and the id its failure carried. Which notes
 * it owes, if any, is what its tail recorded or `appliedDeliveryValues` adds (see `landedValueRowFields`).
 */
const landedRowFields = (tx: ITransaction, error: unknown) => {
  const landed = landedFactsOf(error);
  return { ...landedValueRowFields(tx, landed.privateOutputNotes), ...landedTransactionIdFields(landed) };
};

/**
 * What a landed failure says about its transaction: the facts an apply-after-submit error carried, or a tail's id and
 * order, in the form `extractLanded` gives the other source's. A tail is `applied`: it runs only on a result its leaf
 * returned, and every leaf returns one only after its local apply resolved.
 */
const landedFactsOf = (error: unknown): LandedWithoutResult => {
  const tail = landedTailErrorIn(error);
  if (tail === undefined) return extractLanded(error);
  return {
    ...landedTransactionIdFields({ transactionId: tail.transactionId }),
    ...landedOrderFacts(tail.orderId, tail.orderNoteId),
    applied: true
  };
};

/**
 * `facts` as the landing of `attemptId` knows them on `row`, the row as its write finds it: when they name no order, the
 * one that attempt's 'submitting' stamp recorded, which a single-key swap's leaf read off its request before the
 * submit. A single-key swap saves no request, so a landing that read nothing off the result (a trap, an offscreen
 * result that did not serialize) has no other record of its order.
 */
const withSubmittedOrder = (
  row: ITransaction,
  facts: LandedWithoutResult,
  attemptId: string | undefined
): LandedWithoutResult => {
  if (row.type !== 'swap' || facts.orderId !== undefined || attemptId === undefined) return facts;
  const order = submittedSwapOrder(row.submitEvidence, entry => entry.attemptId === attemptId);
  return order === undefined ? facts : { ...facts, ...order };
};

/**
 * The order a landing holds on `row`, the row as its write finds it: the one the landed facts read or the landing
 * attempt's stamp recorded, else, on a row holding no order of a landing yet, the one its saved request recorded beside
 * the bytes stored with it. None for a row that already holds its own order, which the completion that stamped it read
 * off the result.
 */
const landingOrderOf = (
  row: ITransaction,
  orderId: string | undefined,
  orderNoteId: string | undefined
): { orderId: string; orderNoteId?: string } | undefined => {
  if (row.type !== 'swap' || row.status === ITransactionStatus.Completed || row.extraInputs?.orderId != null) {
    return undefined;
  }
  if (orderId !== undefined) return { orderId, orderNoteId };
  return row.extraInputs?.landedOrder == null ? recordedSwapOrder(row.extraInputs) : undefined;
};

/**
 * Stamp a landed row's transaction id before a result-awaiting arm fails it (#1233), so its receipt
 * still names the transaction, and hold a swap's order beside it. Guard-free like `markMayHaveSubmitted`:
 * the cancel that follows is what makes the row terminal, and a Cancel or the reaper that finalizes the
 * row before its Completed write lands still leaves both. Each fact is recorded without the other, since
 * they are separate reads. An order the facts do not name can be the one the landing attempt's stamp
 * recorded (`withSubmittedOrder`) or the row's saved request recorded (`landingOrderOf`), anchored at this
 * landing like a read one. A failed write is logged, never thrown: the store that just failed the apply can
 * fail this one too, and the cancel is what releases the awaiting caller.
 */
const recordLandedFacts = async (txId: string, error: unknown, attemptId: string | undefined): Promise<void> => {
  const facts = landedFactsOf(error);
  const { transactionId } = facts;
  const landedAt = Math.floor(Date.now() / 1000); // seconds
  // Facts that name nothing still reach the row: a trap leaves them empty, and the recorded order is on the row.
  try {
    await Repo.transactions.where({ id: txId }).modify(row => {
      const { orderId, orderNoteId } = withSubmittedOrder(row, facts, attemptId);
      const order = landingOrderOf(row, orderId, orderNoteId);
      if (transactionId === undefined && order === undefined) return false;
      if (transactionId !== undefined) row.transactionId = transactionId;
      if (order !== undefined) {
        const landedOrder: ISwapLandedOrder = {
          orderId: order.orderId,
          expiresAt: swapOrderExpiresAt(row.extraInputs, landedAt),
          ...(order.orderNoteId === undefined ? {} : { noteId: order.orderNoteId })
        };
        row.extraInputs = { ...row.extraInputs, landedOrder };
      }
      return undefined;
    });
  } catch (recordError) {
    console.warn('Could not record the landed facts', { txId, recordError });
  }
};

/**
 * Run a landed row's post-submit tail under `retiringLandedTraps`, and reject with `LandedTailError` for whatever leaves
 * it: the leaf resolved, so the catches record the row as landed instead of failing it, and Retry cannot submit it again
 * (PR #2183). Signature switches also use this classification so their finalization can resume on the existing row.
 * Other structural rows settle on the node's verdict themselves once they hold their id. An id read failure leaves
 * those tails as `LandedTailError` (`readTailTransactionId`).
 *
 * Each tail first reads, under the generation the wrapper recorded, what its completion reads off the result: the
 * outgoing guardian's delta push, the commit wait and a Guardian row's sync can replace the client, and the completion
 * then writes the values read here. A structural row's completion reads only the id, bytes and fee
 * (`readLandedResultFields`); a value row's reads each field its completion reads, in that completion's own order
 * (`readLandedCompletion`). Neither read throws, so the switch delta is still pushed, and a Guardian value row still
 * synced, before a failed read leaves the tail. A value row's failure names the id and swap order its read kept, else
 * reads the handle late.
 */
const runLandedTail = async (
  transaction: ITransaction,
  result: TransactionResult,
  run: () => Promise<void>
): Promise<void> => {
  const structural = STRUCTURAL_GUARDIAN_TYPES.includes(transaction.type);
  let read: LandedCompletion | undefined;
  try {
    await retiringLandedTraps(transaction.id, result, () => {
      if (structural) readLandedResultFields(result, transaction.id);
      else read = readLandedCompletion(transaction, result);
      return run();
    });
  } catch (error) {
    if (structural && transaction.type !== 'switch-signature-scheme') throw error;
    const kept = keptLandingFacts(read);
    throw new LandedTailError(error, {
      transactionId:
        kept.transactionId ?? keptLandedTransactionId(result) ?? readLandedTransactionId(transaction.id, result),
      ...(transaction.type === 'swap'
        ? (kept.order ?? landedSwapOrder(transaction.id, result, isPrivateSwapOrder(transaction)))
        : {})
    });
  } finally {
    if (!structural) forgetLandedCompletion(result);
  }
};

/**
 * Report a landed row whose post-submit tail threw, once, as the `landed` outcome: the row is Completed, so it is
 * evidence, not an error. `row` is the row as the arm read it before its write, so the stage names where the tail
 * stopped. It names the tail's own error, since the report reads its identity and realm off the top-level message.
 */
const reportLandedTail = (row: ITransaction, error: unknown): void => {
  const tail = landedTailErrorIn(error);
  if (tail === undefined || row.restoredFromBackup) return;
  reportTransactionFailure({
    point: 'pipeline',
    outcome: 'landed',
    type: row.type,
    stage: row.stage,
    delegateTransaction: row.delegateTransaction,
    diagnostics: row.failureDiagnostics,
    entryPoint: row.consumeEntryPoint,
    lastDeferral: row.lastDeferral,
    feeAdmission: row.feeAdmission,
    feeBalanceUnknownReason: row.feeBalanceUnknownReason,
    error: tail.cause
  });
};

/**
 * The delivery target of a landed row whose local apply completed before its failure (`applied`: a tail that failed,
 * or a trap serializing the offscreen result): the store holds the notes, so a private send owes the ones the landing
 * attempt's 'submitting' stamp recorded, as a reconciler landing bound to that transaction would, and an execute the
 * private ones among them, to its row's recipient. `row` is the row as the write found it and `completed` the row with
 * its landed fields. None after an apply that failed, which left the notes out of the store.
 */
const appliedDeliveryValues = (
  row: ITransaction,
  completed: ITransaction,
  error: unknown,
  attemptId: string | undefined
) => {
  if (landedFactsOf(error).applied !== true || attemptId === undefined) return undefined;
  const entry = completed.submitEvidence?.find(candidate => candidate.attemptId === attemptId);
  if (entry?.transactionId === undefined) return undefined;
  return (
    landedDeliveryTargetValues(completed, { boundTransactionId: entry.transactionId }) ??
    landedExecuteDeliveryValues(row, entry)
  );
};

/**
 * Record the private notes an applied execute owes on a row that a Cancel or the reaper finalized while its pipeline
 * ran on: neither stops the pipeline, so the leaf submitted and applied, and the landed write, which leaves a finalized
 * row alone, recorded none. Unguarded on terminal status, as a cancelled pipeline's own relay record is
 * (`recordNoteDelivery`), and bound to the landing attempt's stamp as `appliedDeliveryValues` binds it. It writes only
 * the owed notes, their recipient and 'undelivered', with the relay schedule cleared, so the sweep pushes them from the
 * completedAt the finalizing write stamped. That write's status, error, label, completedAt and root stay. Logged,
 * never thrown, as the landed record is.
 */
const recordFinalizedExecuteDelivery = async (
  txId: string,
  error: unknown,
  attemptId: string | undefined
): Promise<void> => {
  let wrote = false;
  try {
    await Repo.transactions.where({ id: txId }).modify(row => {
      if (!hasLeftQueue(row)) return false;
      // Only an execute's values name `relayNoteIds`; a send's target, which Retry records, is not taken here.
      const owed = appliedDeliveryValues(row, row, error, attemptId);
      if (owed === undefined || !('relayNoteIds' in owed) || !owed.relayNoteIds?.length) return false;
      row.relayNoteIds = owed.relayNoteIds;
      row.relayRecipientId = owed.relayRecipientId;
      row.noteDelivery = 'undelivered';
      delete row.relayAttempts;
      delete row.nextRelayAt;
      delete row.relayRetriesStopped;
      wrote = true;
      return undefined;
    });
  } catch (recordError) {
    console.warn('Could not record the private notes a finalized execute owes', { txId, recordError });
    return;
  }
  if (wrote) countNoteDeliveryWrite();
};

/**
 * Write a landed row's Completed verdict from the row as stored, retried as a committed rotation's terminal write is:
 * an IndexedDB abort under contention recurs at once and then clears, and a row left in progress is reaped into Failed,
 * which a Retry on the offscreen route could submit again. Each attempt reads the row afresh, so a delivery the tail
 * recorded and the order the landed record held are kept, and a row another writer finalized keeps what that write
 * left, gaining only the private notes an applied execute owes (`recordFinalizedExecuteDelivery`). The failure's own
 * order facts, else the order the landing attempt's stamp recorded, stand in for a landed record that did not commit,
 * and an applied send's or execute's delivery target is recorded in the same write. Returns the row as read before the
 * write that landed, whose stage is still the one the tail stopped at, or undefined when no write landed.
 */
const writeLandedCompleted = async (
  txId: string,
  error: unknown,
  attemptId: string | undefined
): Promise<ITransaction | undefined> => {
  let delivery: ReturnType<typeof appliedDeliveryValues>;
  const written = await writeCommittedCompleted(
    txId,
    row => {
      const completedAt = Math.floor(Date.now() / 1000); // seconds
      const landedFields = landedRowFields(row, error);
      delivery = appliedDeliveryValues(row, { ...row, ...landedFields }, error, attemptId);
      return {
        ...landedFields,
        completedAt,
        ...(row.type === 'swap'
          ? completedSwapFields(row, completedAt, withSubmittedOrder(row, landedFactsOf(error), attemptId))
          : {}),
        ...delivery
      };
    },
    'landed'
  );
  if (written === undefined) {
    await recordFinalizedExecuteDelivery(txId, error, attemptId);
    return undefined;
  }
  // A recorded target is a delivery write, so an idle sweep looks again; an execute that owes no note records none.
  if (delivery !== undefined && ('outputNoteIds' in delivery || 'relayNoteIds' in delivery)) {
    countNoteDeliveryWrite();
  }
  return written;
};

/** What a landed arm's log says failed: the leaf's local apply, or a step of the tail after it. */
const landedFailureText = (error: unknown): string =>
  isLandedTailError(error) ? 'a post-submit step failed after the transaction landed' : 'local apply failed';

/** The error a landed row's Failed write names: the tail's own, so its report and its copy read as they did before. */
const landedFailureOf = (error: unknown): unknown => landedTailErrorIn(error)?.cause ?? error;

/** The landed id for the row's receipt, or undefined when the result no longer reads. */
const readLandedTransactionId = (landing: string, result: TransactionResult): string | undefined => {
  try {
    return result.executedTransaction().id().toHex();
  } catch (error) {
    // No lock sees this trap: the read runs past submit, outside any hold.
    retireLandedTrap(error, landing, result);
    return undefined;
  }
};

/**
 * The executed transaction's id a structural row's tail asks the node about, as the tail's first read kept it, else
 * read again here, before its commit wait. A read that throws leaves the tail before any node verdict: the trap is
 * retired once under the row and the read rejects as `LandedTailError` with no id, which the Guardian catch settles
 * through the structural landed reconcile.
 */
const readTailTransactionId = (transaction: Pick<ITransaction, 'id'>, result: TransactionResult): string => {
  const kept = keptLandedTransactionId(result);
  if (kept !== undefined) return kept;
  try {
    return result.executedTransaction().id().toHex();
  } catch (error) {
    // No lock sees this trap: the read runs past submit, outside any hold.
    retireLandedTrap(error, transaction.id, result);
    throw new LandedTailError(error);
  }
};

/**
 * Run the side effects a structural Guardian op needs after its submit landed on
 * chain but its local apply failed (an apply-after-submit error). Without this the
 * op would be cancelled with the account unreconciled.
 *
 * replace-hot-key → swap the vault hot pointer (idempotent).
 * update-procedure-threshold → evict the cached service, then mark Completed
 *   without the result fields. No re-register: the apply failed, so the local
 *   store still holds the pre-update account, and pushing it would put the
 *   guardian behind the chain. The guardian learns the update when the
 *   co-signed candidate canonicalizes.
 * Both complete only on the node's committed verdict (`requireLandedCommit`): a resolved
 *   submit is not a commit, and the rotation's swap deletes the old hot key. No verdict or no
 *   id fails the row with nothing completed, and the cold heal finishes a rotation that lands
 *   later; a discard abandons the co-signed candidate first.
 * switch-guardian → rebuild the outgoing service, which completion uses to adopt
 *   the post-switch state before `finalizeGuardianSwitch` registers the LOCAL
 *   account (after a failed apply that is the pre-switch state, #1233) + persist
 *   the per-account endpoint. The replace-hot-key and switch-guardian completion
 *   handlers tolerate a missing TransactionResult. When the node discarded the
 *   switch, completion throws `GuardianSwitchDiscardedError`; a coordinated row
 *   first abandons its proposal's candidate on the outgoing guardian through
 *   `abandonDiscardedCandidate`, the helper the coordinated commit wait shares, with
 *   the nonce the row recorded, or, with no outgoing service (a direct row, or a
 *   rebuild that failed), flags that candidate's record for the next proposal's
 *   retry instead (#1317), then rethrows that error so the caller fails the row on
 *   the node's verdict. Any other rejection is rethrown without the abandon.
 * `landed` is what the failure said about the write: the id the receipt shows (#1233).
 * Reached from either landed shape (`settleLandedStructuralRow`). After a tail's failed id read the apply had
 *   succeeded, but with no id a rotation or threshold update is refused before any completion, and a switch only
 *   reads the local copy before it completes unconfirmed.
 */
async function reconcileStructuralApplyFailure(
  tx: ITransaction,
  guardianProvider: GuardianAccountProvider,
  landed: LandedWithoutResult
): Promise<void> {
  if (tx.type === 'replace-hot-key') {
    await requireLandedCommit(tx, guardianProvider, landed);
    await completeReplaceHotKeyTransaction(tx as ReplaceHotKeyTransaction, undefined, guardianProvider, landed);
    return;
  }
  if (tx.type === 'update-procedure-threshold') {
    // Evict first: evicting a cache is harmless whether or not the update landed, and the
    // cached hot service may hold the pre-update threshold map.
    clearGuardianServiceFor(tx.accountId);
    await requireLandedCommit(tx, guardianProvider, landed);
    // `completeUpdateProcedureThresholdTransaction` minus the fields only a TransactionResult
    // carries, and minus its re-register: the local store still holds the pre-update account.
    // Retried, never thrown: the node confirmed the update, so a failed write must not reach the cancel.
    await writeCommittedCompleted(
      tx.id,
      {
        ...landedTransactionIdFields(landed),
        displayMessage: 'Account secured',
        completedAt: Math.floor(Date.now() / 1000) // seconds
      },
      'procedure threshold update'
    );
    return;
  }
  // A switch that ran the DIRECT fallback (old guardian unreachable) can't
  // rebuild a MultisigService here - `getOrCreateMultisigService` loads from
  // the OLD guardian. Completion handles the undefined-service case by
  // registering on the new guardian directly.
  //
  // When the row already recorded that it took the direct path, don't even ask.
  // The build can only fail, and it is not free to let it: the operator shape
  // that produced the unreachable verdict is typically one that accepts the
  // connection and goes silent, so this call would hold the WASM lock until the
  // fetch boundary cuts the request off (GUARDIAN_REQUEST_TIMEOUT_MS) for an
  // answer the row already has. A row without the marker (an older row, or a
  // reconcile on the coordinated path) asks under the same deadline as the
  // switch arms.
  let service: MultisigService | undefined;
  const tookDirectPath =
    tx.type === 'switch-guardian' && (tx as SwitchGuardianTransaction).extraInputs?.switchedDirectly === true;
  if (!tookDirectPath) {
    try {
      service = await withOutgoingGuardianDeadline(
        () => getOrCreateMultisigService(tx.accountId, guardianProvider),
        'loading the outgoing guardian service for the switch reconcile'
      );
    } catch (error) {
      // "Cannot co-sign for this account" belongs here as much as "is down", and
      // this site is the sharpest of the three: the rotation has ALREADY been
      // submitted, so a rethrow puts the caller on the "reconcile failed;
      // cancelling" path and a switch that is on chain ends Failed with the vault
      // still naming the old operator. `account_released` is the answer this very
      // state produces - the operator saw the switch land and stood down - and it
      // arrives as a 409, so before this it was rethrown by the one branch whose
      // job is to finalize a rotation the outgoing operator can no longer help
      // with. Completion handles the undefined service by registering on the new
      // guardian directly, which is exactly what a released operator leaves us
      // needing.
      //
      // A refusal (any HTTP 4xx, a 401 included) is the same condition here: the
      // old operator cannot help, and the switch is already submitted.
      const reconcileTrigger = directSwitchTriggerFor(error);
      if (reconcileTrigger === undefined) throw error;
      console.warn(`[Guardian] old guardian ${reconcileTrigger} during switch reconcile - finalizing directly`, error);
    }
  }
  // `commitUnconfirmed: true`, unconditionally. This reconcile is reached only after the
  // submit SUCCEEDED (an apply-after-submit error, which no pre-submit step produces),
  // which establishes that the node accepted the transaction, and nothing more. No
  // commit wait ran here and `didDirectSwitchLand` was
  // never called, so this path has strictly LESS evidence of a commit than the direct
  // path's `landed === undefined` case that the flag was introduced for. Defaulting it
  // to false let this exit render the full-confidence receipt.
  try {
    await completeSwitchGuardianTransaction(
      tx as SwitchGuardianTransaction,
      undefined,
      service,
      guardianProvider,
      true,
      landed
    );
  } catch (error) {
    // The outgoing guardian may hold the executed delta for a nonce the chain will never see, and a
    // later switch meets that candidate as a 409. Not gated on `switchDeltaPushed`: a silent push can
    // still land after its deadline, and the guardian refuses an abandon for a nonce with no candidate.
    const switchInputs = (tx as SwitchGuardianTransaction).extraInputs;
    const nonce = switchInputs?.switchProposalNonce;
    const proposalId = switchInputs?.switchProposalId;
    if (isGuardianSwitchDiscardedError(error) && typeof nonce === 'number') {
      if (service) {
        await abandonDiscardedCandidate(
          tx.accountId,
          service,
          nonce,
          typeof proposalId === 'string' ? proposalId : undefined
        );
      } else flagCandidateForAbandon(tx.accountId, nonce);
    }
    throw error;
  }
}

/**
 * #260 follow-up #3a - node-verified requeue for a deadline-killed CONSUME write.
 *
 * A wedge-killed offscreen write surfaces as a retryable `OperationAbortedError`
 * (issue #260). Today a killed consume falls through to `cancelTransaction` →
 * Failed even when the consume actually LANDED on chain before the offscreen realm
 * was torn down. That Failed-but-landed consume is SAFE from double-spend (a
 * re-consume collides on the note nullifier), but the status is misleading: the
 * note WAS claimed. A consume's input `noteId` is known BEFORE execute (it is on
 * the tx row) and the note's on-chain consumed-state is authoritative, so before
 * failing a killed consume we ask the node whether the note landed as consumed and
 * mark it Completed if so.
 *
 * Returns `true` when the caller must NOT fail the row - either because this
 * marked it Completed, or because the node reports the consume already in flight
 * (`'processing'`), which the stuck reaper resolves on a later cycle. Returns
 * `false` to fall through to the existing `cancelTransaction` → Failed.
 *
 * FUNDS-SAFETY - a false 'Received' is impossible. 'landed' requires a node-positive
 * consumed state, and this path completes ONLY on `'landed-local'`: a note consumed
 * by THIS client's own tracked tx, provably my consume. `'landed-external'`
 * (`ConsumedExternal`) is consumed by *someone* but NOT provably me - a reclaimable
 * P2IDE the sender may have reclaimed lands in that state - so it is NOT treated as
 * landed here and falls through to Failed. The residual is a SAFE false-Failed: a
 * landed-but-untracked consume shows Failed while a re-consume harmlessly collides
 * on the note nullifier and the next sync reconciles the row - never a false
 * 'Received' telling the user they got funds a third party actually took. A missing
 * note, `'invalid'`, `'not-landed'`, or a query error (`'unknown'`) likewise return
 * `false` → the unchanged funds-safe Failed path.
 *
 * `'processing'` is the one verdict that is neither: the note is spent by a
 * transaction of OURS that was submitted and applied locally, so failing the row
 * would report a claim that reached the node as Failed (and count it toward the
 * per-note auto-consume backoff), while completing it would call a not-yet-committed
 * block 'Received'. It therefore returns `true` WITHOUT writing a terminal status -
 * the row stays in progress and `verifyStuckTransactionsFromNode` resolves it once
 * the note settles into a consumed state or reverts to `Committed`. SCOPE is CONSUME only: send / swap
 * / execute / bridged-send / earn-deposit have no node-checkable post-kill identity
 * (their tx-id/output-note are lost with the killed result) - a separate deferred
 * follow-up (#3b) handles them, and this helper leaves that send-style path untouched.
 */
async function tryCompleteKilledConsume(transaction: Transaction, error: unknown): Promise<boolean> {
  // A lock-recovery eviction (issue #775) is the same shape as an offscreen
  // deadline kill: the consume was killed from outside with its outcome
  // unknown, so it gets the same node adjudication instead of a blind Failed.
  // Either one counts wherever a caller wrapped it (#1313).
  if (!isKilledPipeline(error)) return false;
  if (transaction.type !== 'consume') return false;
  const consumeTx = transaction as ConsumeTransaction;
  if (!consumeTx.noteId) return false;

  // sync: true - this resolves ONE killed tx and wants the freshest possible note
  // state before deciding (the background reaper rides AutoSync and passes false).
  //
  // Except when the thing that just died IS the sync (#777), which the COMMITTED
  // stage says and the error shape does not. On a row this pipeline owns,
  // `'syncing'` is only written around the pre-flight sync (the locked-vault
  // requeue reuses the name, but on a `Queued` row), so reading it here means the
  // kill landed on that sync - and a second one joins the same never-settling promise the SDK
  // memoises in a module-level map the wallet cannot reach, buying nothing but
  // another full ceiling of the whole app's WASM access while the user waits on a
  // consume verdict.
  //
  // Keyed on the stage rather than on `reason === 'watchdog'` because the
  // mechanism answers a different question and gets both cases wrong: a
  // watchdog-evicted PROVE would skip a sync that is perfectly safe to run (the
  // prove was what parked, and losing freshness can turn a landed consume into a
  // Failed row), while a pre-flight sync killed by the offscreen dispatch
  // deadline is an `OperationAbortedError` and would still dispatch a doomed
  // second sync. Same equivalence `cancelTransactionAfterPipelineStopped` already
  // draws between the two kill shapes on this path.
  //
  // Skipping costs only freshness, never safety: the sync is best-effort inside
  // `verifyConsumeLanded` for exactly that reason, and a stale read can only
  // under-report "landed", which fails safe.
  const committed = await Repo.transactions.where({ id: transaction.id }).first();
  const freshSyncWorthTrying = committed?.stage !== 'syncing';
  // A watchdog-evicted pre-flight sync fails without a read (#1233): nothing executed in this attempt,
  // and the read would be the first hold after the eviction.
  if (committed?.stage === 'syncing' && someInCauseChain(error, isSyncWatchdogEviction)) return false;
  let nodeRead = false;
  const verdict = await verifyConsumeLanded(consumeTx, freshSyncWorthTrying, () => {
    nodeRead = true;
  });
  if (nodeRead) {
    annotateCrash(error, { consumeVerdict: verdict });
  }
  // In flight: submitted and applied locally, block not committed yet. Neither
  // terminal state is honest, so leave the row for the reaper (see above).
  if (verdict === 'processing') return true;
  // Complete ONLY on 'landed-local' (provably this client's own consume). See the
  // FUNDS-SAFETY note above: 'landed-external'/'invalid'/'not-landed'/'unknown' →
  // funds-safe Failed, never a false 'Received'.
  if (verdict !== 'landed-local') return false;

  // The node confirms the note is consumed on chain by this client's own tx - the
  // consume DID land. Mirror completeConsumeTransaction's label: a self-reclaim
  // (note sender === my account) shows 'Reclaimed', a claim of someone else's note
  // shows 'Received'. NO requeue.
  const reclaimed = compareAccountIds(consumeTx.accountId, consumeTx.secondaryAccountId ?? '');
  await updateTransactionStatus(transaction.id, ITransactionStatus.Completed, {
    displayMessage: reclaimed ? 'Reclaimed' : 'Received',
    completedAt: Math.floor(Date.now() / 1000) // seconds
  });
  await adoptLandedConsume(transaction.id);
  await settleLandedClaimPacketConsume(transaction.id);
  return true;
}

/**
 * Throws when `openEarnPosition` has already abandoned this earn deposit, so the
 * collateral note must NOT be submitted. Called by BOTH leaves - the Guardian one
 * and the non-Guardian one - each inside its own error handling, which is why it
 * is a helper rather than a single check at the top of `generateTransaction`.
 *
 * `openEarnPosition` gives up on a deposit whose queued row didn't complete within
 * `waitForTransactionCompletion`'s 5 minutes (or whose Epoch intent was aborted)
 * and records that by patching `extraInputs.epochStatus = 'failed'` (earn.ts). That
 * patch does NOT touch `status` - unlike the bridged-send abandonment path
 * (`markBridgedSendFailed`, which writes `Failed` and so removes the row from the
 * Queued scan, while a bridged-send already picked up is stopped by its submit
 * claim) - leaving the row Queued and well inside MAX_QUEUED_AGE, so the FIFO
 * loop still picks it up once the queue drains. Submitting it then mints a P2IDE
 * collateral note to the Epoch allocator with no live intent behind it: the funds
 * are stranded until the note's reclaim height (MIDEN_MIN_RECLAIM_BLOCKS +
 * MIDEN_RECLAIM_BUFFER_BLOCKS) and the activity row falsely reads "Deposited to
 * lending".
 *
 * The row is re-read rather than trusted from memory: the in-memory copy was loaded
 * when the loop picked the row, which can be minutes earlier - exactly the window in
 * which the caller gives up.
 *
 * The throw is terminal (→ cancelTransaction → Failed), and a Failed earn-deposit is
 * never auto-requeued: it is excluded from REQUEUEABLE_TYPES precisely so it cannot
 * be replayed into a duplicate note.
 */
const assertEarnDepositIntentLive = async (transaction: ITransaction): Promise<void> => {
  const freshRow = await Repo.transactions.where({ id: transaction.id }).first();
  const row: ITransaction = freshRow ?? transaction;
  if (row.extraInputs?.epochStatus === 'failed') {
    throw new Error(
      'Earn deposit was already abandoned by the caller (epochStatus=failed) - refusing to submit an orphan collateral note.'
    );
  }
};

/**
 * An Earn deposit's precondition for both leaves: its intent is still live, the collateral request built at initiate,
 * and the one note recorded with those bytes, which are returned. Nothing on the row can rebuild that request's
 * mandate-binding attachment, so a row without the bytes or without that one note fails here. A failure is before fee
 * discovery and before the guardian service load, so an unknown chain fee or a guardian outage cannot requeue it.
 */
const requireEarnDepositRequestBytes = async (transaction: ITransaction): Promise<Uint8Array> => {
  await assertEarnDepositIntentLive(transaction);
  if (!transaction.requestBytes) throw new Error(EARN_DEPOSIT_MISSING_REQUEST_ERROR);
  if (transaction.approvedOutputNoteIds?.length !== 1) {
    throw new ProposalEffectRefusedError(
      transaction.type,
      'the transaction has no recorded note of its own',
      getMessage('proposalEffectRefused')
    );
  }
  return transaction.requestBytes;
};

/**
 * A prebuilt-request outgoing row's precondition for both leaves: the non-empty request stored on the row, and the one
 * note recorded when those bytes were built. Signing may use only that pair. Bytes are judged first, so a row missing
 * both names the bytes. Called before any network call, so a guardian outage cannot requeue a row that fails it.
 */
const requireRecordedRequest = (transaction: ITransaction): Uint8Array => {
  if (!transaction.requestBytes?.length) {
    throw new ProposalEffectRefusedError(
      transaction.type,
      'the transaction has no request bytes of its own',
      getMessage('proposalEffectRefused')
    );
  }
  if (transaction.approvedOutputNoteIds?.length !== 1) {
    throw new ProposalEffectRefusedError(
      transaction.type,
      'the transaction has no recorded note of its own',
      getMessage('proposalEffectRefused')
    );
  }
  return transaction.requestBytes;
};

const requireBridgedSendRecordedRequest = requireRecordedRequest;
const requireRegisterNameRecordedRequest = requireRecordedRequest;

const requireClaimPacketRecordedRequest = (transaction: ITransaction): Uint8Array => {
  if (!transaction.requestBytes?.length) {
    throw new ProposalEffectRefusedError(
      transaction.type,
      'the transaction has no request bytes of its own',
      getMessage('proposalEffectRefused')
    );
  }
  const claimPacket = transaction.type === 'send' ? transaction.extraInputs?.claimPacket : undefined;
  const builtNoteIds = transaction.approvedOutputNoteIds;
  if (
    !claimPacket ||
    !builtNoteIds ||
    builtNoteIds.length < 1 ||
    builtNoteIds.length > MAX_RED_PACKET_SLOTS ||
    builtNoteIds.length !== claimPacket.slotCount
  ) {
    throw new ProposalEffectRefusedError(
      transaction.type,
      'the Red Packet transaction has no valid recorded output notes',
      getMessage('proposalEffectRefused')
    );
  }
  return transaction.requestBytes;
};

const isNoteAlreadySpentOrNullifiedError = (error: unknown): boolean => {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /already\s*(spent|consumed|nullified|exists)|nullifier|note\s+is\s+(spent|consumed)|input\s+notes?\s+.*\b(spent|consumed|invalid)/i.test(
    msg
  );
};

const isNonReclaimClaimPacketConsume = (transaction: ITransaction): boolean => {
  const slots = claimPacketSlotsOf(transaction);
  return Boolean(slots && slots.length > 0 && !slots.every(slot => slot.isReclaim === true));
};

const clearClaimPacketRequestBytesIfNeeded = (transaction: ITransaction) => {
  if (isNonReclaimClaimPacketConsume(transaction)) {
    transaction.requestBytes = undefined;
  }
};

const clearInMemoryClaimPacketSecretIfNeeded = (transaction: ITransaction) => {
  if (isNonReclaimClaimPacketConsume(transaction)) {
    deleteEphemeralClaimSecret(transaction.id);
    transaction.requestBytes = undefined;
  }
};

const isAbandonedWriteError = (error: unknown): boolean =>
  isKilledPipeline(error) ||
  isIndefiniteSubmitOutcomeError(error) ||
  isGuardianExecutionInDoubt(error) ||
  (error instanceof GuardianExecutionFailedError && !error.rolledBack);

const isCrossedOrInDoubtClaimPacketError = (error: unknown): boolean =>
  isApplyAfterSubmitError(error) || isAbandonedWriteError(error);

const attemptHasCrossedOrKeptCandidate = (
  row: Pick<ITransaction, 'submitEvidence'> | undefined,
  attemptId: string | undefined
): boolean =>
  attemptId !== undefined &&
  (attemptMayHaveCrossed(row, attemptId) ||
    row?.submitEvidence?.some(entry => entry.attemptId === attemptId && entry.candidateKept === true) === true);

const runWithClaimPacketSlotRetry = async <T>(
  transaction: ITransaction,
  initialSlots: readonly IConsumeClaimPacketLink[],
  isReclaim: boolean,
  runAttempt: (slots: readonly IConsumeClaimPacketLink[], secretBytes32: Uint8Array | undefined) => Promise<T>,
  onAttemptError?: () => void
): Promise<T> => {
  let currentSlots = initialSlots;
  while (true) {
    const attemptSlots = currentSlots;
    const secretBytes32 = !isReclaim ? peekEphemeralClaimSecret(transaction.id) : undefined;
    try {
      return await runAttempt(attemptSlots, secretBytes32);
    } catch (err) {
      onAttemptError?.();
      if (
        !isReclaim &&
        transaction.attemptId !== undefined &&
        !isCrossedOrInDoubtClaimPacketError(err) &&
        isNoteAlreadySpentOrNullifiedError(err)
      ) {
        const prevAttemptId = transaction.attemptId;
        let currentRow: ITransaction | undefined;
        try {
          currentRow = await Repo.transactions.where({ id: transaction.id }).first();
        } catch {
          throw err;
        }
        if (attemptHasCrossedOrKeptCandidate(currentRow, prevAttemptId)) {
          throw err;
        }
        const nextCandidate = popNextEphemeralClaimCandidate(transaction.id);
        if (nextCandidate) {
          nextCandidate.secretWordBytes32.fill(0);
          const { link } = nextCandidate;
          try {
            const amount = BigInt(link.amount);
            const nextAttemptId = uuid();
            await Repo.db.transaction('rw', [Repo.transactions, Repo.claimPackets], async () => {
              let applied = false;
              const modified = await Repo.transactions.where({ id: transaction.id }).modify(row => {
                if (
                  row.type !== 'consume' ||
                  row.status !== ITransactionStatus.GeneratingTransaction ||
                  row.attemptId !== prevAttemptId ||
                  attemptHasCrossedOrKeptCandidate(row, prevAttemptId) ||
                  row.extraInputs?.claimPacketClaim?.noteId !== attemptSlots[0]?.noteId
                ) {
                  return false;
                }
                row.attemptId = nextAttemptId;
                row.stage = 'sending';
                row.stageTimestamps =
                  row.stageTimestamps?.syncing === undefined ? {} : { syncing: row.stageTimestamps.syncing };
                row.extraInputs = { ...row.extraInputs, claimPacketClaim: link };
                row.noteId = link.noteId;
                row.noteIds = [link.noteId];
                row.amount = amount;
                applied = true;
                return undefined;
              });
              if (!applied || modified !== 1) throw err;
              await syncClaimPacketSlotRecords({
                localTxId: transaction.id,
                claimPacketSlots: [link],
                targetStatus: 'pending',
                recordedTxId: transaction.id,
                strict: true
              });
            });
            currentSlots = [link];
            transaction.attemptId = nextAttemptId;
            transaction.extraInputs = { ...transaction.extraInputs, claimPacketClaim: link };
            transaction.noteId = link.noteId;
            transaction.noteIds = [link.noteId];
            transaction.amount = amount;
          } catch {
            deleteEphemeralClaimSecret(transaction.id);
            throw err;
          }
          continue;
        }
      }
      throw err;
    } finally {
      secretBytes32?.fill(0);
    }
  }
};

export const EPOCH_BRIDGE_ABANDONED_ERROR =
  'This bridge was already abandoned, so its collateral note was not submitted.';

/**
 * An Epoch bridged-send's precondition for submitting, called by both leaves just before their submit: the row's
 * submit claim (`claimBridgeSubmit`). A row `markBridgedSendFailed` already failed is refused, so its collateral note
 * is never minted; every other row returns at once.
 */
const requireBridgeSubmitClaim = async (transaction: ITransaction): Promise<void> => {
  if (transaction.type !== 'bridged-send' || bridgeProviderOf(transaction) !== 'epoch') return;
  if (!(await claimBridgeSubmit(transaction.id))) throw new Error(EPOCH_BRIDGE_ABANDONED_ERROR);
};

/**
 * The status verdict for a structural row whose submit already resolved, from either landed shape: its local apply
 * failed, or its tail's id read did. The reconcile runs the finalization the happy path would; when it rejects, a
 * rotation or threshold update fails on the reconcile's verdict error, and a switch only on the node's discard, as the
 * direct path's discard does (#1233).
 */
const settleLandedStructuralRow = async (
  transaction: Transaction,
  guardianProvider: GuardianAccountProvider,
  error: unknown
): Promise<void> => {
  if (transaction.type === 'switch-signature-scheme') {
    await parkSignatureSwitch(transaction, landedFactsOf(error).transactionId);
    return;
  }
  try {
    await reconcileStructuralApplyFailure(transaction, guardianProvider, landedFactsOf(error));
  } catch (reconcileError) {
    console.error(`Structural-op landed reconcile failed; cancelling (${landedFailureText(error)})`, reconcileError);
    await cancelTransactionAfterPipelineStopped(
      transaction,
      transaction.type !== 'switch-guardian' || isGuardianSwitchDiscardedError(reconcileError)
        ? reconcileError
        : landedFailureOf(error),
      transaction.attemptId
    );
  }
};

/**
 * The only status verdict for a non-structural row whose submit already resolved, shared by the Guardian catch and
 * the loop catch: its local apply failed, or its post-submit tail threw. The landed id and a swap's order are
 * recorded before the row is read, and that record is not gated on the row still being queued, so a Cancel or the
 * reaper that finalized it during the tail still leaves the id on the receipt and the order on the row. A missing row
 * and a stored structural row stop after the record. A result-awaiting row (an earn deposit, or an Epoch
 * bridged-send) records its collateral note and is failed, so the caller waiting on `resultBytes` stops; one that has
 * already left the queue is not failed again. Every other stored row is Completed. `attemptId` is the attempt the
 * catch picked the row with, which is what the cancel compares. A store error leaving here would fail the landed row on
 * the Guardian route and strand it for the reaper on the loop route, so the row is read under the terminal write's
 * budget, and a row it cannot read stops as a missing one does.
 */
const settleLandedValueRow = async (txId: string, error: unknown, attemptId: string | undefined): Promise<void> => {
  await recordLandedFacts(txId, error, attemptId);
  const tx = await readRowWithinTerminalBudget(txId, 'landed');
  if (tx === undefined) return;
  // The Guardian catch settles both landed shapes of a structural row before they reach here
  // (`settleLandedStructuralRow`). A stored structural row has no status write on this path.
  if (STRUCTURAL_GUARDIAN_TYPES.includes(tx.type)) return;
  if (isResultAwaitingRow(tx)) {
    console.warn(
      `${tx.type} submitted but ${landedFailureText(error)} - marking Failed so the awaiting caller stops waiting:`,
      error
    );
    // Logged, not thrown, as the landed record is: the cancel after it is what releases the awaiting caller.
    try {
      await recordBridgeNoteLanded(tx.id);
    } catch (recordError) {
      console.warn('Could not record the landed bridge note', { txId: tx.id, recordError });
    }
    if (!hasLeftQueue(tx)) {
      await cancelTransactionAfterPipelineStopped(tx, landedFailureOf(error), attemptId);
    }
    return;
  }
  console.warn(`A submit landed but ${landedFailureText(error)} - marking Completed; sync will reconcile:`, error);
  // From the stored row, not the pick-time one: a tail that relayed its notes recorded the delivery there. A row that
  // has left the queue keeps what its finalizing write left, the id stamped above included; an applied execute gains
  // only the private notes it owes.
  const written = await writeLandedCompleted(txId, error, attemptId);
  if (written) reportLandedTail(written, error);
  if (tx.type === 'consume') {
    await adoptLandedConsume(tx.id);
    await settleLandedClaimPacketConsume(tx.id);
  }
};

const isOwnedNativeBridge = (transaction: ITransaction): boolean =>
  transaction.type === 'bridged-send' && (hasBridgeOperation(transaction) || isSepoliaBurn(transaction));

const hasEpochReviewedOutput = (transaction: ITransaction): boolean =>
  transaction.type === 'bridged-send' &&
  transaction.extraInputs?.provider === 'epoch' &&
  Object.prototype.hasOwnProperty.call(transaction.extraInputs, 'epochReviewedOutput');

const isReviewedNativeBridge = (transaction: ITransaction): boolean =>
  isOwnedNativeBridge(transaction) || hasEpochReviewedOutput(transaction);

async function assertOwnedNativeBridgeSource(transaction: ITransaction, stored?: ITransaction): Promise<void> {
  if (!isReviewedNativeBridge(transaction)) return;
  const row = stored ?? (await Repo.transactions.where({ id: transaction.id }).first());
  if (hasEpochReviewedOutput(transaction)) {
    assertEpochReviewedOutput(transaction.extraInputs.epochReviewedOutput);
    assertEpochReviewedOutput(row?.extraInputs.epochReviewedOutput);
    if (configKey(transaction.extraInputs.epochReviewedOutput) !== configKey(row?.extraInputs.epochReviewedOutput))
      throw new Error('Epoch reviewed output changed');
    if (!isOwnedNativeBridge(transaction)) assertCompactEpochScope(transaction.extraInputs.epochReviewedOutput);
  }
  if (!isOwnedNativeBridge(transaction)) return;
  const expected = bridgeOperationOf(transaction);
  const operation = row && bridgeOperationOf(row);
  if (
    !row ||
    !expected ||
    !operation ||
    expected.operationId !== operation.operationId ||
    expected.revision !== operation.revision ||
    configKey(expected.sepoliaBurn) !== configKey(operation.sepoliaBurn)
  )
    throw new Error('Bridge operation identity changed');
  if (isSepoliaBurn(transaction)) {
    const { assertQueuedSepoliaCurrent } = await import('./sepolia-approval');
    assertQueuedSepoliaCurrent(transaction);
    assertQueuedSepoliaCurrent(row);
    assertBridgeOperationCurrent(row, expected);
    return;
  }
  assertBridgeOperationCurrent(transaction, expected);
  assertBridgeOperationCurrent(row, expected);
  assertBridgeOperationCurrent(row, operation);
}

// Earlier Retry writes could put an unresolved withdrawal back in Queued. Preserve all original evidence and
// return it to Unconfirmed so a stale queue snapshot cannot overwrite a landing or node verdict; rows with provable
// submitEvidence are reconciled passively, while legacy unprovable rows stay Unconfirmed for manual status checks.
async function restoreUnconfirmedBurn(id: string): Promise<void> {
  await Repo.transactions.where({ id }).modify(row => {
    if (!queuedUncertainBurn(row)) return false;
    row.status = ITransactionStatus.Unconfirmed;
    row.completedAt ??= Math.floor(Date.now() / 1000);
    return undefined;
  });
}

async function mayStartOwnedNativeBridge(transaction: ITransaction): Promise<boolean> {
  if (!isOwnedNativeBridge(transaction)) {
    if (hasEpochReviewedOutput(transaction)) await assertOwnedNativeBridgeSource(transaction);
    return true;
  }
  const row = await Repo.transactions.where({ id: transaction.id }).first();
  if (!row) throw new Error('Bridge operation is unavailable');
  // The existing node verdict, not a generated id or a lease, decides whether an earlier source can be retried.
  if (row.status !== ITransactionStatus.Queued && row.status !== ITransactionStatus.GeneratingTransaction) return false;
  if (hasPendingBridgeSubmit(row)) {
    if (queuedUncertainBurn(row)) await restoreUnconfirmedBurn(row.id);
    return false;
  }
  await assertOwnedNativeBridgeSource(transaction, row);
  return true;
}

const postStampBridgeVetoes = new WeakSet<object>();

function isPostStampBridgeVeto(error: unknown): boolean {
  return error !== null && typeof error === 'object' && postStampBridgeVetoes.has(error);
}

function ownedBridgeStageStamp(
  transaction: ITransaction,
  stamp?: ReturnType<typeof stageStampFor>
): ReturnType<typeof stageStampFor> {
  return async (stage, detail) => {
    const checkSource = stage === 'submitting' && detail?.reliable !== false;
    // Replayed offscreen stages are observations; only the awaited native stamp/submit gate may permit a write.
    if (checkSource) {
      try {
        await assertOwnedNativeBridgeSource(transaction);
      } catch (error) {
        throw markErrorBeforeSubmit(error);
      }
    }
    await stamp?.(stage, detail);
    // Sepolia rechecks after opening via submitGate.recheck() (offscreen / single-key inline) or
    // recheckBeforeSubmit inside runPipelineInner (Guardian inline); non-Sepolia reviewed bridges recheck here
    // so a source change during the stamp write still vetoes submission and retires the crossing as pre-submit.
    if (checkSource && !isSepoliaBurn(transaction)) {
      try {
        await assertOwnedNativeBridgeSource(transaction);
      } catch (error) {
        if (error !== null && typeof error === 'object') postStampBridgeVetoes.add(error);
        throw markErrorBeforeSubmit(error);
      }
    }
  };
}

function isOutgoingSpendRow(row: Pick<ITransaction, 'type' | 'extraInputs'>): boolean {
  return OUTGOING_SPEND_TYPES.has(row.type) || (row.type === 'consume' && Boolean(row.extraInputs?.gcPurchase));
}

function isPlainIncomingClaim(consumeTx: ConsumeTransaction): boolean {
  return (
    consumeTx.consumeEntryPoint !== 'dapp' &&
    !consumeTx.initiatingDappOrigin &&
    !consumeTx.dappOrigins?.length &&
    !consumeTx.rotationFunding &&
    !hasNonRemovableExtraInputs(consumeTx.extraInputs) &&
    !consumeTx.extraInputs?.swapOrderTxId &&
    !consumeTx.extraInputs?.swapSettleKind
  );
}

function allConsumeNotesPopulated(consumeTx: ConsumeTransaction): boolean {
  const ids = new Set([...(consumeTx.noteIds ?? []), ...(consumeTx.noteId !== undefined ? [consumeTx.noteId] : [])]);
  if (ids.size === 0) return false;
  const records = new Map(consumeTx.consumedNotes?.map(note => [note.id, note]));
  return Array.from(ids).every(id => {
    const note = records.get(id);
    return Boolean(id.trim() && note && (note.feeAssets === undefined || note.feeAssets.length > 0));
  });
}

function gcPurchaseShortfallTarget(consumeTx: ConsumeTransaction | undefined): RebasedShortfallTarget | undefined {
  const purchase = consumeTx?.extraInputs?.gcPurchase;
  if (!purchase?.payFaucetId) return undefined;
  try {
    return { faucetId: purchase.payFaucetId, amount: BigInt(purchase.fillAmount) };
  } catch {
    return undefined;
  }
}

function consumeNoteCountOf(consumeTx: ConsumeTransaction): VaultShortfallNoteCount {
  const consumeNoteIds = consumeTx.noteIds?.length > 0 ? consumeTx.noteIds : consumeTx.noteId ? [consumeTx.noteId] : [];
  return consumeNoteIds.length === 1 ? 'one' : consumeNoteIds.length > 1 ? 'multiple' : 'unavailable';
}

export async function enrichVaultShortfallBeforeCancel(transaction: Transaction, error: unknown): Promise<void> {
  try {
    if (!isVaultShortfallErrorValue(error)) return;
    const existing = snapshotVaultShortfall(error);
    let hasPendingSend: VaultShortfallPendingSend = 'unavailable';
    try {
      const pending = await getUncompletedTransactions(transaction.accountId);
      hasPendingSend = pending.some(row => row.id !== transaction.id && isOutgoingSpendRow(row)) ? 'yes' : 'no';
    } catch {
      hasPendingSend = 'unavailable';
    }
    const isOutgoing = isOutgoingSpendRow(transaction);
    const consumeTx = transaction.type === 'consume' ? (transaction as ConsumeTransaction) : undefined;
    const consumeNoteCount: VaultShortfallNoteCount =
      consumeTx && !isOutgoing ? consumeNoteCountOf(consumeTx) : 'not_applicable';

    let vaultShortfallKind: VaultShortfallKind = existing?.vaultShortfallKind ?? 'unavailable';
    let vaultBalanceState: VaultShortfallBalanceState = existing?.vaultBalanceState ?? 'unavailable';

    if (consumeTx && !isOutgoing) {
      const fallback = applyConsumeUnavailableFallback(
        { vaultShortfallKind, vaultBalanceState, hasPendingSend, consumeNoteCount },
        consumeTx.type,
        consumeTx.feeAdmission,
        consumeTx.feeBalanceUnknownReason
      );
      if (fallback) {
        vaultShortfallKind = fallback.vaultShortfallKind;
        vaultBalanceState = fallback.vaultBalanceState;
      }
    }

    if (
      consumeTx &&
      isPlainIncomingClaim(consumeTx) &&
      vaultShortfallKind === 'stale_or_unknown' &&
      isFeeShortBalanceState(vaultBalanceState)
    ) {
      const nativeAssetId = getNativeAssetIdSync();
      const baseFee = getVerificationBaseFeeSync();
      if (
        nativeAssetId &&
        baseFee !== null &&
        Number.isFinite(baseFee) &&
        baseFee > 0 &&
        Number.isSafeInteger(Math.ceil(baseFee * FEE_RESERVE_MULTIPLE))
      ) {
        const notes = persistedClaimFeeNotes(consumeTx);
        const notesAllKnown =
          allConsumeNotesPopulated(consumeTx) &&
          notes.length > 0 &&
          notes.every(
            note =>
              !note.assetsUnknown &&
              !note.carriesMoreAssets &&
              Boolean(note.faucetId.trim()) &&
              Boolean(note.amount.trim())
          );
        const anyNoteNative = notes.some(
          note => note.faucetId === nativeAssetId || note.extraAssets?.some(asset => asset.faucetId === nativeAssetId)
        );
        if (notesAllKnown && !anyNoteNative) {
          vaultShortfallKind = 'fee_asset';
        }
      }
    }

    annotateVaultShortfall(error, {
      vaultShortfallKind,
      vaultBalanceState,
      hasPendingSend,
      consumeNoteCount
    });
  } catch {
    /* Observation cannot replace the cancellation flow. */
  }
}

async function tagPreSubmitSepoliaError(transaction: ITransaction, error: unknown): Promise<unknown> {
  if (
    !isSepoliaBurn(transaction) ||
    isInsideSubmitLeaf(error) ||
    isKilledPipeline(error) ||
    isApplyAfterSubmitError(error) ||
    isIndefiniteSubmitOutcomeError(error) ||
    isGuardianExecutionInDoubt(error) ||
    error instanceof GuardianExecutionFailedError
  ) {
    return error;
  }
  let currentRow: ITransaction | undefined;
  try {
    currentRow = await Repo.transactions.where({ id: transaction.id }).first();
  } catch {
    return error;
  }
  return attemptMayHaveCrossed(currentRow, transaction.attemptId) ? error : markErrorBeforeSubmit(error);
}

async function cancelGeneratedTransaction(
  transaction: Transaction,
  error: unknown,
  attemptId: string | undefined,
  provider: GuardianAccountProvider
) {
  await enrichVaultShortfallBeforeCancel(transaction, error);
  await cancelTransactionAfterPipelineStopped(transaction, error, attemptId);
  if (
    transaction.type !== 'switch-signature-scheme' ||
    !provider.finalizeSignatureSwitch ||
    !provider.releaseFailedSignatureSwitch ||
    isKilledPipeline(error) ||
    carriesIndefiniteSubmitOutcome(error)
  ) {
    return;
  }
  try {
    if (isFailedSignatureSwitchBeforeSubmit(await Repo.transactions.get(transaction.id))) {
      await provider.releaseFailedSignatureSwitch(transaction.id);
    }
  } catch {
    logger.warning('Could not release the unused signature switch key');
  }
}

export const generateTransaction = async (
  transaction: Transaction,
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  useWorker: boolean = true,
  guardianProvider: GuardianAccountProvider
) => {
  if (!(await mayStartOwnedNativeBridge(transaction))) return;
  let getAccounts = guardianProvider.getAccounts;
  if (guardianProvider.prepareRecoveryTransaction) {
    const preparation = await guardianProvider.prepareRecoveryTransaction(transaction.id);
    if (!preparation.ready) return;
    if (transaction.type === 'switch-signature-scheme') {
      const staged = await Repo.transactions.get(transaction.id);
      if (!staged || staged.status !== ITransactionStatus.Queued) return;
      (transaction as ITransaction).extraInputs = staged.extraInputs;
    }
    const { coldPublicKey } = preparation;
    if (coldPublicKey) {
      // A hot-key-only import stores no cold public key. The seed prompt derived
      // one for this transaction; hand it to the cold-signing builders in memory
      // only, for this run, and never write it to the account record.
      getAccounts = async () =>
        (await guardianProvider.getAccounts()).map(account =>
          !account.coldPublicKey && sameWalletAccountId(account.publicKey, transaction.accountId)
            ? { ...account, coldPublicKey }
            : account
        );
    }
  }
  // A requeue wake drives the whole loop with this wrapped provider, so another row can wrap it again. That row's
  // id arrives here and must reach the vault, which finds a recovery authorization by it.
  const provider: GuardianAccountProvider = {
    ...guardianProvider,
    getAccounts,
    signWord: (publicKey, wordHex, transactionId, rotationProposal, beforeSign) => {
      if (beforeSign) return guardianProvider.signWord(publicKey, wordHex, transactionId, rotationProposal, beforeSign);
      return rotationProposal === true
        ? guardianProvider.signWord(publicKey, wordHex, transactionId ?? transaction.id, true)
        : guardianProvider.signWord(publicKey, wordHex, transactionId ?? transaction.id);
    }
  };
  try {
    await generateTransactionWithProvider(transaction, signCallback, useWorker, provider);
  } finally {
    // Never let the release become the pipeline's outcome. On mobile and desktop
    // this is an intercom round trip (store/index.ts), so it can reject; thrown
    // from `finally` it would replace the generate's own result or error AND
    // skip the clearing, stranding the derived cold key with its idle timer
    // already disarmed by beginRecoveryAuthorization.
    await guardianProvider
      .releaseRecoveryAuthorization?.(transaction.id)
      .catch(e => console.warn('[generateTransaction] recovery authorization release failed:', e));
  }
};

// Tracks whether `syncUnderBoundedLock()` itself threw for the current `generateTransaction` call.
const preflightSyncThrewByAttempt = new WeakMap<Transaction, boolean>();
// Tracks the closed `releaseUnabandonedCandidate` outcome and candidate generation for the current attempt.
const candidateAbandonOutcomeByAttempt = new WeakMap<ITransaction, CandidateAbandonState>();
const recordCandidateAbandonOutcome = (
  transaction: ITransaction,
  outcome: CandidateAbandonOutcome,
  gen: number
): void => {
  const merged = mergeCandidateAbandonState(candidateAbandonOutcomeByAttempt.get(transaction), { outcome, gen });
  if (merged !== undefined) candidateAbandonOutcomeByAttempt.set(transaction, merged);
};

const generateTransactionWithProvider = async (
  transaction: Transaction,
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  _useWorker: boolean = true,
  guardianProvider: GuardianAccountProvider
) => {
  assertE2eTransactionsAllowed();
  // Sync state first to ensure we have latest account state
  // Separate lock acquisition to avoid holding lock during network call
  // Errors propagate to the loop, which requeues ordinary transient failures
  // while preserving the terminal handling for abandoned operations.
  const syncingStartedAt = Date.now();
  await setTransactionStage(transaction.id, 'syncing');
  await rememberPreflightSync(transaction, 'entered').catch(() => undefined);
  preflightSyncThrewByAttempt.delete(transaction);
  candidateAbandonOutcomeByAttempt.delete(transaction);
  try {
    await syncUnderBoundedLock();
  } catch (error) {
    annotateClaimElsewhereDiagnostics(error, undefined);
    await rememberPreflightSync(transaction, 'threw', classifyPreflightSyncError(error)).catch(() => undefined);
    preflightSyncThrewByAttempt.set(transaction, true);
    throw error;
  }
  await rememberPreflightSync(transaction, 'returned').catch(() => undefined);
  await assertOwnedNativeBridgeSource(transaction);

  // Mark transaction as in progress
  // Each run is its own attempt, so evidence, ends and acknowledgements name the run they are about (#1081).
  transaction.attemptId = uuid();
  delete (transaction as ITransaction).failureDiagnostics;
  markStartedInThisRealm(transaction.id);
  await updateTransactionStatus(transaction.id, ITransactionStatus.GeneratingTransaction, {
    processingStartedAt: Math.floor(Date.now() / 1000), // seconds
    stage: 'sending',
    stageTimestamps: { syncing: syncingStartedAt },
    // Running again, so the transaction screen stops saying the Guardian is busy (#312).
    guardianBusy: undefined,
    failureDiagnostics: undefined,
    attemptId: transaction.attemptId
  });

  // Route Guardian accounts through Guardian service
  let isGuardian: boolean;
  try {
    isGuardian = await withProposalStep('service_select', () =>
      isGuardianAccount(transaction.accountId, guardianProvider)
    );
  } catch (error) {
    if (isSepoliaBurn(transaction) && !isKilledPipeline(error)) throw markErrorBeforeSubmit(error);
    throw error;
  }
  if (isGuardian) {
    try {
      // Serialize guardian transactions per account: the guardian co-signs one
      // delta per account at a time, and concurrent same-account txs make its
      // expected commitment diverge from on-chain, stalling canonicalization
      // for minutes (see guardian/serialize.ts and OpenZeppelin/guardian#303).
      // Canonicalize the lock key: the same guardian account can arrive as a bare
      // bech32 address (dApp) or the composite publicKey (in-wallet); both must take
      // the SAME per-account chain, else concurrent deltas stall canonicalization.
      await withGuardianAccountLock(canonicalWalletAccountId(transaction.accountId), () =>
        generateGuardianTransactionOnFreshState(transaction, signCallback, guardianProvider)
      );
      candidateAbandonOutcomeByAttempt.delete(transaction);
    } catch (error) {
      const candidateAbandon = candidateAbandonOutcomeByAttempt.get(transaction);
      if (!isLockedError(error)) candidateAbandonOutcomeByAttempt.delete(transaction);
      annotateClaimElsewhereDiagnostics(error, undefined);
      // A throw after the leaf resolved is a landed row (PR #2183). It is settled before the locked arm and every kill
      // and requeue arm below, each of which would requeue or fail a write the node already holds, and never reaches
      // them.
      if (isLandedTailError(error)) {
        if (STRUCTURAL_GUARDIAN_TYPES.includes(transaction.type)) {
          await settleLandedStructuralRow(transaction, guardianProvider, error);
        } else {
          await settleLandedValueRow(transaction.id, error, transaction.attemptId);
        }
        await recordPositionEvents(transaction.id, { anchor: landedFactsOf(error).applied === true });
        return;
      }
      // The wallet locked (vault === null) somewhere in the guardian flow: DEFER,
      // don't cancel. Re-throw so generateTransactionsLoop's locked-requeue path
      // leaves the tx Queued for retry after unlock instead of marking it Failed
      // and losing the note-claim (issue #313).
      if (isLockedError(error)) {
        const cancelError = await tagPreSubmitSepoliaError(transaction, error);
        throw cancelError;
      }
      // The leaf's landed shape (#1233): every leaf wraps a failure after its submit resolved in the apply-after-submit
      // error, so a canonicalization refusal here was raised before submit and must take the non-landed arms below.
      // A structural op never ran its completion handler, so the vault hot pointer, the guardian registration or the
      // cached threshold map is un-reconciled. Cancelling would strand the account. Run the finalization the happy
      // path would, minus a threshold update's re-register (the local store still holds the pre-update account).
      if (isApplyAfterSubmitError(error)) {
        if (STRUCTURAL_GUARDIAN_TYPES.includes(transaction.type)) {
          await settleLandedStructuralRow(transaction, guardianProvider, error);
        } else {
          await settleLandedValueRow(transaction.id, error, transaction.attemptId);
        }
        await recordPositionEvents(transaction.id, { anchor: landedFactsOf(error).applied === true });
        return;
      }
      // An offscreen wedge-kill (deadline / `closeDocument`) surfaces as a
      // retryable OperationAbortedError (issue #260). It is NOT special-cased here:
      // it falls through to `cancelTransaction` → Failed, exactly like the proven
      // non-guardian loop (an abort there also falls through to cancel → Failed at
      // `generateTransactionsLoop`) and exactly like the guardian flag-OFF path.
      //
      // We do NOT auto-requeue it. A guardian send/swap/execute has no input-note
      // nullifier: each retry builds a FRESH proposal (new random output-note serial)
      // gated only by the account nonce, so a kill that fired AFTER the offscreen
      // submit landed on chain, then a requeue, would let the retry build and co-sign
      // a SECOND valid send - the recipient receives a second note and the account is
      // debited twice, with no nullifier to reject it (the offscreen path also cannot
      // distinguish a pre-submit from a post-submit abort, so any requeue is
      // unconditional). Only `consume` re-consumes the same note (nullifier collision
      // rejects the retry), but for consistency it too Fails here, matching
      // non-guardian consume. A safe "verify submit landed on chain via node, then
      // requeue only if provably not-landed" recovery is a prerequisite for the
      // flag-flip slice (guardian AND non-guardian alike) - not this PR.
      //
      // Flag-OFF is byte-unchanged: OperationAbortedError only arises from the
      // offscreen dispatch (`dispatchGuardianPipeline`), reached only when
      // `shouldRouteGuardianLeafOffscreen` is true (MIDEN_USE_OFFSCREEN_CLIENT on).
      // The inline flag-OFF leaf (`runGuardianPipeline`) never throws it, so the
      // (former) abort branch was unreachable with the flag off - its removal
      // cannot change flag-OFF behavior.
      //
      // Guardian backpressure (#312): a pending-delta 409 or the settlement gate's refusal, both saying the Guardian is
      // still settling the account's previous delta. Neither is terminal for a VALUE-MOVING op: a candidate settles on
      // its own and the proposal creator is side-effect-free, so the row goes back to the queue on the first
      // occurrence. Waiting it out here held this account's lock and the loop's Web Lock for about a minute, which
      // stalled every account's queue. The requeue clears processingStartedAt (a bare return would leave it
      // GeneratingTransaction for cancelStuckTransactions to reap), backs the row off with `nextEligibleAt`, arms a wake
      // off the extension and marks it `guardianBusy`, whose copy names the previous transaction. A Guardian request
      // the fetch boundary cut off is not backpressure: it says only that the Guardian did not answer, so it takes the
      // unreachable arm below. MAX_QUEUED_AGE remains the terminal cap.
      //
      // Structural ops are gated OUT (see REQUEUEABLE_ON_PENDING_CONFLICT): they still wait out a 409 in process, and
      // one that outlasts that wait falls through to cancelTransaction - the user retries.
      //
      // A repeat doubles the cooldown (#1223), so two rows on one stalled account do not take turns at the front of
      // the queue for as long as the stall lasts.
      //
      // This arm and the ones below read the failure's stage and the row's requeue streak off the stored row: the
      // in-memory `transaction` is the row as the loop picked it.
      const currentRow = await Repo.transactions.where({ id: transaction.id }).first();
      // Both kill shapes, at any depth of the cause chain, matching `cancel.ts` and the
      // locked-vault gate below: a requeue re-broadcasts, so the backpressure,
      // delegated-prove, 429, unreachable and unauthorized arms below refuse the whole
      // abandonment class rather than half of it (#1313). (Every `OperationAbortedError` that
      // can carry a guardian pipeline today is produced next to a realm teardown, so
      // the pipeline really is dead and the requeue would be legitimate - this is the
      // invariant made local rather than inherited from that adjacency.)
      // The indefinite outcome counts too: it proves the submit call was reached, whatever stage the row still reads
      // (a failed 'submitting' stamp leaves 'proving'), which breaks every arm's pre-submit premise (#1081). So does a
      // crossing on record, since the SDK promotes only a submit request's own lost answer: a failed connection or
      // an unreadable answer stays a plain RPC error, and the node may hold the write (#2060).
      let abandonedWrite =
        isAbandonedWriteError(error) || attemptHasCrossedOrKeptCandidate(currentRow, transaction.attemptId);
      // Both proposal stages are pre-submit; the 429 and unreachable arms below gate on this (see the 429 arm).
      const failedAtProposal = currentRow?.stage === 'creating-proposal' || currentRow?.stage === 'signing-proposal';
      // Another device of the account has this claim (multi-device): the row is removed with no failure, or waits for
      // the Guardian's history to name its notes. Before the arms below, each of which would requeue or fail the row.
      if (!abandonedWrite && failedAtProposal) {
        if (
          await settleClaimMadeElsewhere(
            transaction,
            error,
            currentRow,
            signCallback,
            guardianProvider,
            candidateAbandon
          )
        ) {
          return;
        }
        const refreshedRow = await Repo.transactions.where({ id: transaction.id }).first();
        abandonedWrite = attemptHasCrossedOrKeptCandidate(refreshedRow, transaction.attemptId);
      } else if (failedAtProposal) {
        try {
          if (
            transaction.type === 'consume' &&
            isClaimRowEligibleForElsewhere(currentRow, transaction.attemptId) &&
            !(
              isGuardianExecutionInDoubt(error) ||
              (error instanceof GuardianExecutionFailedError && !error.rolledBack)
            ) &&
            hasOwnPoisonedRequestNoteConsumedText(error)
          ) {
            annotateClaimElsewhereDiagnostics(error, { claimElsewhereExit: 'poisoned_pipeline' });
          }
        } catch {}
      }
      if (!abandonedWrite && REQUEUEABLE_ON_PENDING_CONFLICT.has(transaction.type) && isGuardianBackpressure(error)) {
        const requeueStreak = nextRequeueStreak(currentRow, 'guardian-pending-conflict');
        const cooldown = guardianRequeueBackoffSec(PENDING_CONFLICT_REQUEUE_COOLDOWN_SEC, requeueStreak.count);
        const backpressureReason = backpressureReasonOf(error);
        console.warn(`[Guardian] Guardian still settling the previous delta, requeueing in ${cooldown}s`, error);
        await requeueWithWake(
          transaction.id,
          transaction.type,
          cooldown,
          signCallback,
          guardianProvider,
          'guardian_backpressure',
          { requeueStreak, guardianBusy: true, backpressureReason, ...candidateAbandonExtra(candidateAbandon) }
        );
        return;
      }
      // A DELEGATED prove step that failed at the 'proving' stage is a PRE-submit
      // failure (submit is stamped 'submitting' and runs only AFTER prove), so
      // nothing reached the chain - requeue for a later cycle instead of killing
      // the user's transfer on a transient remote-prover outage (#419). It retries
      // (with backoff) and completes once the prover recovers. Re-read the row: the
      // in-memory `transaction` still carries the stage it was picked at, not the
      // 'proving' stage set mid-run. An earn-deposit is requeued like the other
      // members of REQUEUEABLE_ON_PENDING_CONFLICT, keeping its bytes. Structural
      // ops are gated out: by this stage replace-hot-key's key is already
      // persisted, so it is excluded to leave a failed rotation for the user to
      // re-initiate, not for a re-mint risk, while switch-guardian /
      // update-procedure-threshold stay excluded for the
      // duplicate-delta risk a rerun can register; MAX_QUEUED_AGE remains the
      // terminal cap. The prover connectivity banner explains the wait and
      // auto-clears on the next success.
      //
      // A lock-recovery eviction is excluded (issue #775). The stage gate's
      // safety argument is that 'proving' precedes submit, which holds for an
      // error that STOPPED the pipeline - but an eviction only rejects the
      // caller: the abandoned pipeline runs on, and can still stamp 'submitting'
      // and submit. A delegated prove is deliberately not watchdog-paused, so it
      // sits squarely inside the window an eviction lands in, and requeueing
      // there would broadcast the transfer a second time. Falls through to the
      // funds-safe terminal path instead.
      // A crossing write that failed also leaves 'proving', but it is no prover failure (#1081), and neither is a proof
      // that kept going stale, whose copy tells the user to retry, an unreadable chain tip (#2193), a re-execution
      // that failed before it proved (#2060), nor a 1Click deadline refusal.
      if (
        transaction.delegateTransaction === true &&
        currentRow?.stage === 'proving' &&
        !abandonedWrite &&
        !(error instanceof GuardianExecutionFailedError) &&
        !(error instanceof GuardianExecutionRefusedError) &&
        !(error instanceof Error && error.name === 'GuardianClientStaleError') &&
        !isConclusiveGuardianExecutionRefusal(error) &&
        !isSubmitCrossingUnrecorded(error) &&
        !isStaleProofError(error) &&
        !isProofFreshnessUnknownError(error) &&
        !isFailedReexecution(error) &&
        !isOneClickDeadlineError(error) &&
        !someInCauseChain(error, isOneClickDeadlineError) &&
        REQUEUEABLE_ON_PENDING_CONFLICT.has(transaction.type)
      ) {
        console.warn('[Guardian] remote prove failed pre-submit - requeueing for a later cycle', error);
        markConnectivityIssue('prover');
        await requeueTransactionForRetry(
          transaction.id,
          transaction.type,
          'creating-proposal',
          PROVER_OUTAGE_REQUEUE_COOLDOWN_SEC,
          'delegated_prover_failed',
          candidateAbandonExtra(candidateAbandon)
        );
        return;
      }
      // The node stopped answering the execute, as the first requests after a resume often do (#2060). That is
      // pre-submit for the prover arm's reason, with its exclusions and its cap: MAX_QUEUED_AGE runs from
      // `initiatedAt`, which no requeue moves. The wake, the doubling and the types are the outage arm's, for its
      // reasons. What reaches here at 'proving' is a local prove or a re-execution's sync or execute, which stays on
      // that stage: the arm above took every delegated prove. Only the inline leaf gets here, since the offscreen one
      // never authors `stage`.
      if (
        (currentRow?.stage === 'executing' || currentRow?.stage === 'proving') &&
        !abandonedWrite &&
        !(error instanceof GuardianExecutionFailedError) &&
        !(error instanceof GuardianExecutionRefusedError) &&
        !(error instanceof Error && error.name === 'GuardianClientStaleError') &&
        !isConclusiveGuardianExecutionRefusal(error) &&
        !isSubmitCrossingUnrecorded(error) &&
        !isProofFreshnessUnknownError(error) &&
        !isGuardianUnauthorizedExecutionError(error) &&
        GUARDIAN_UNREACHABLE_REQUEUEABLE.has(transaction.type) &&
        isNodeOutage(error)
      ) {
        const requeueStreak = nextRequeueStreak(currentRow, 'node-unreachable');
        const cooldown = guardianRequeueBackoffSec(NODE_OUTAGE_REQUEUE_COOLDOWN_SEC, requeueStreak.count);
        console.warn(`[Guardian] node unreachable pre-submit, requeueing in ${cooldown}s`, error);
        await requeueWithWake(
          transaction.id,
          transaction.type,
          cooldown,
          signCallback,
          guardianProvider,
          'node_unreachable',
          { requeueStreak, ...candidateAbandonExtra(candidateAbandon) }
        );
        return;
      }
      // A guardian 429 is the server explicitly telling us to come back later -
      // it sets `meta.retryable` and usually `retry_after_secs` (#617). Failing a
      // value-moving tx on one loses the user's transfer to a transient limit, so
      // requeue it like the 409 and prover-outage cases above.
      //
      // The STAGE GATE is the safety property, not a nicety: 'creating-proposal'
      // and 'signing-proposal' are both PRE-submit, so nothing reached the chain
      // and a retry cannot double-spend. A 429 at or after 'sending' must NOT
      // requeue. We gate on the RE-READ row because the in-memory `transaction`
      // still carries the stage it was picked at, not the stage the failure
      // actually happened in. Structural ops stay excluded via
      // REQUEUEABLE_ON_PENDING_CONFLICT: at these stages replace-hot-key's key is
      // not yet persisted (the persist follows a successful proposal creation,
      // after both), so a requeue really would re-mint it; switch-guardian /
      // update-procedure-threshold stay excluded for the duplicate-delta risk
      // instead.
      //
      // Candidate cleanup differs per arm, and neither is a guarantee:
      // 'creating-proposal' fails before any candidate exists; 'signing-proposal'
      // fails after the inner catch has ATTEMPTED service.abandonCandidate -
      // best-effort, since that abandon can itself throw (logged, swallowed), and
      // even a successful abandon only records an intent (202) with the account
      // staying locked until the guardian worker confirms. A leftover candidate
      // surfaces as a 409 on the next cycle, which the pending-conflict requeue
      // above already handles.
      //
      // A repeat doubles the guardian's figure (#1223): a row that came back when told and was refused again was told
      // too short a wait, and several rows refused that way keep one eligible, and oldest, at every lap.
      if (
        !abandonedWrite &&
        isGuardianRateLimited(error) &&
        REQUEUEABLE_ON_PENDING_CONFLICT.has(transaction.type) &&
        failedAtProposal
      ) {
        const requeueStreak = nextRequeueStreak(currentRow, 'guardian-rate-limited');
        const cooldown = guardianRequeueBackoffSec(
          Math.min(
            Math.max(
              guardianRetryAfterSec(error) ?? RATE_LIMIT_REQUEUE_COOLDOWN_SEC,
              MIN_RATE_LIMIT_REQUEUE_COOLDOWN_SEC
            ),
            MAX_RATE_LIMIT_REQUEUE_COOLDOWN_SEC
          ),
          requeueStreak.count
        );
        console.warn(`[Guardian] rate limited (429) pre-submit - requeueing in ${cooldown}s`, error);
        await requeueTransactionForRetry(
          transaction.id,
          transaction.type,
          'creating-proposal',
          cooldown,
          'guardian_rate_limited',
          { requeueStreak, ...candidateAbandonExtra(candidateAbandon) }
        );
        return;
      }
      // No usable answer (no HTTP response, a 5xx, or a non-JSON 2xx): the guardian, or the node the proposal stages
      // also call, is down rather than refusing. A kernel failure a 5xx carries is not an outage and fails at once.
      // Same pre-submit stage gate as the 429 arm above, so a retry cannot double-spend (#779).
      //
      // A repeat doubles the wait (#1223). At a flat 60 s, three rows each failing at a 30 s gateway timeout keep one
      // of them eligible, and oldest, at every lap, so every other account's transaction waits until they expire.
      if (
        !abandonedWrite &&
        isGuardianOutage(error) &&
        GUARDIAN_UNREACHABLE_REQUEUEABLE.has(transaction.type) &&
        failedAtProposal
      ) {
        const requeueStreak = nextRequeueStreak(currentRow, 'guardian-unreachable');
        const cooldown = guardianRequeueBackoffSec(GUARDIAN_UNREACHABLE_REQUEUE_COOLDOWN_SEC, requeueStreak.count);
        console.warn(`[Guardian] guardian unreachable pre-submit, requeueing in ${cooldown}s`, error);
        await requeueWithWake(
          transaction.id,
          transaction.type,
          cooldown,
          signCallback,
          guardianProvider,
          'guardian_unreachable',
          { requeueStreak, ...candidateAbandonExtra(candidateAbandon) }
        );
        return;
      }
      // The guardian co-signed a summary bound to state that had moved by the
      // time `executeRequest` recomputed it, so the account's auth procedure
      // rejected the signature (see `isGuardianUnauthorizedExecutionError`).
      // The transfer is untouched and a fresh proposal against fresh state
      // succeeds, so terminal-failing here loses it to a pure race - one that
      // gets likelier the slower the guardian's round-trip is.
      //
      // This arm deliberately does NOT gate on `stage`, unlike the 429 above,
      // and the difference is what keeps it alive on the shipping path: the SW
      // bundle defaults MIDEN_USE_OFFSCREEN_CLIENT to 'true', so the leaf runs
      // in the offscreen realm, whose stage stamps are replayed as `timingOnly`
      // and never author `stage` (see `stageStampFor`). A row that died in the
      // offscreen execute still reads whichever stage the SW stamped last -
      // 'sending' - so an 'executing' gate would never once fire in production.
      //
      // The ERROR ITSELF carries the safety property the stage would have, and
      // carries it more strongly. `isGuardianUnauthorizedExecutionError` matches
      // only an execution-time rejection, and in BOTH leaves the execute call
      // precedes prove and submit and throws out of the pipeline - offscreen,
      // `guardianPipeline` reaches neither postStageEvent('submitting') nor
      // `provenTx.submit()`. So the transfer provably never reached the chain
      // and the retry cannot double-spend, which is the property an op with no
      // input-note nullifier needs. Structural ops stay excluded via
      // UNAUTHORIZED_EXECUTION_REQUEUEABLE: this arm fires after replace-hot-key's
      // key is already persisted, so a rerun would read it back rather than mint
      // another, and it is excluded to leave a failed rotation for the user to
      // re-initiate, not for a re-mint risk; switch-guardian /
      // update-procedure-threshold stay excluded for the duplicate-delta risk a
      // rerun can register. `earn-deposit` is excluded too, as a scope choice
      // (see UNAUTHORIZED_EXECUTION_REQUEUEABLE).
      //
      // Bounded by age so a row that is genuinely - rather than racily -
      // unauthorized surfaces that reason instead of ageing out as "expired";
      // see UNAUTHORIZED_EXECUTION_MAX_RETRY_AGE_SEC. The budget runs from the
      // FIRST unauthorized failure, stamped on the row, not from `initiatedAt`:
      // enqueue time would leave a row that waited behind a deep queue with no
      // budget at all, which is precisely the sustained-load case this exists for.
      //
      // This is a BACKSTOP, and should stay one. A block landing between the
      // co-signature and the execute no longer changes the summary: it binds the
      // block its auth args name (the proposal's `boundBlockNum`), the request
      // declares that block, and both leaves execute at the tip after
      // `prepareGuardianTipExecution`, so a client whose sync height has moved
      // reproduces it. Every retry here still costs a fresh proposal and
      // co-signature from a guardian that is by construction already loaded.
      const nowSec = Math.floor(Date.now() / 1000);
      // Jittered so a fleet that all hit this at the same moment - which is the
      // shape of the incident, since the trigger is guardian latency under load
      // - does not re-converge on the guardian in lockstep every cycle and hold
      // it in the degraded state that caused the failure.
      const cooldownSec = unauthorizedRequeueCooldownSec(Math.random());
      const unauthorizedDeadline =
        currentRow?.unauthorizedRetryUntil ?? nowSec + UNAUTHORIZED_EXECUTION_MAX_RETRY_AGE_SEC;
      if (
        // The text proves the execute step failed, not that the pipeline stopped there: a kill in the chain
        // may have abandoned one that still submits (#1313).
        !abandonedWrite &&
        isGuardianUnauthorizedExecutionError(error) &&
        UNAUTHORIZED_EXECUTION_REQUEUEABLE.has(transaction.type) &&
        // Room for the retry to actually RUN, not merely to be scheduled. The
        // cooldown is up to 54s against a 180s budget, so a late failure can be
        // inside the deadline while the attempt it schedules lands outside it -
        // the row would then sit Queued for most of a minute only to fail on
        // arrival for a reason it already had. Failing now shows the user the
        // guardian's actual error a minute sooner and costs no retry that could
        // have succeeded.
        nowSec + cooldownSec < unauthorizedDeadline
      ) {
        console.warn(
          '[Guardian] co-signature no longer authorized the executed tx (state moved under it) - ' +
            `requeueing ${transaction.id} (${transaction.type}) in ${cooldownSec}s, ` +
            `${unauthorizedDeadline - nowSec}s of retry budget left`,
          error
        );
        await requeueWithWake(
          transaction.id,
          transaction.type,
          cooldownSec,
          signCallback,
          guardianProvider,
          'guardian_unauthorized',
          { unauthorizedRetryUntil: unauthorizedDeadline, ...candidateAbandonExtra(candidateAbandon) }
        );
        return;
      }
      // Same error, retries exhausted. Said out loud because the two outcomes are
      // otherwise indistinguishable downstream: the row fails through the generic
      // path below either way, so a support log would show a racing transaction
      // that ran out of budget and a genuinely unauthorized one - a rotated-out
      // key, a threshold that no longer holds - as the same terminal failure.
      if (isGuardianUnauthorizedExecutionError(error) && UNAUTHORIZED_EXECUTION_REQUEUEABLE.has(transaction.type)) {
        // Two ways to get here and they read differently: the budget is spent, or
        // it has less left than the cooldown a retry would have to wait out.
        const remaining = unauthorizedDeadline - nowSec;
        console.warn(
          `[Guardian] ${transaction.id} (${transaction.type}) still unauthorized with no room left to retry ` +
            (remaining > 0
              ? `(${remaining}s of budget left, short of the ${cooldownSec}s cooldown)`
              : `(budget ended ${-remaining}s ago)`) +
            " - failing with the guardian's own reason",
          error
        );
      }
      // #260 follow-up #3a: a deadline-killed CONSUME (OperationAbortedError) may
      // have LANDED on chain before the offscreen realm was torn down. Its noteId
      // is known pre-execute, so verify against the node: only 'landed-local'
      // (provably this client's own consume) → Completed (the note WAS claimed)
      // instead of a misleading Failed; 'processing' (submitted + applied locally,
      // awaiting commit) leaves the row in progress for the stuck reaper;
      // 'landed-external' (not provably mine) / 'invalid' / 'not-landed' /
      // 'unknown' fall through to the funds-safe cancelTransaction below. CONSUME
      // only - send/swap/execute have no post-kill node identity (deferred #3b).
      const cancelError = await tagPreSubmitSepoliaError(transaction, error);
      if (!isInsideSubmitLeaf(error) && isConfirmedKill(error)) {
        markKilledBeforeSubmit(error);
      }
      if (await tryCompleteKilledConsume(transaction, error)) {
        await recordPositionEvents(transaction.id, { anchor: false });
        return;
      }
      await cancelGeneratedTransaction(transaction, cancelError, transaction.attemptId, guardianProvider);
    }
    return;
  }

  // MidenClient handles the full pipeline (execute → prove → submit → apply).
  //
  // EVERY non-guardian value-moving write routes through `midenClientProxy` so it
  // can run WHOLE-OP inside the offscreen realm when MIDEN_USE_OFFSCREEN_CLIENT is on
  // (issue #260) - a wedge anywhere in its execute→prove→submit→apply then becomes
  // killable. `consume` (slice 5a), `send`/`swap`/`execute` (slice 5b), and now
  // `bridged-send`/`earn-deposit` (slice 7b) all share this. Each proxy method's
  // flag-OFF path makes the calls the inline switch it replaced made (same
  // `withWasmClientLock`, same `getMidenClient()`, same underlying
  // `sendTransaction`/`newTransaction`), signing through the write's own signer for
  // its hold (`withHoldSigner`).
  // The proxy owns its own per-flag locking, so these are NOT wrapped in a caller
  // lock here (flag-on must not hold the SW WASM lock across the whole offscreen op -
  // that would stall SW sync and block the reverse-IPC sign handler).
  //
  // `bridged-send`/`earn-deposit` only wrap the SAME leaf write (`newTransaction`
  // for the request an Earn deposit and every bridged send carry) with extra
  // pre/post orchestration; the pre-build (guardian
  // requestBytes freeze) and the completion handlers are untouched - only the LEAF
  // write moves offscreen. Funds-safety mirrors the moved send/execute exactly: a
  // wedge-kill → OperationAbortedError → the generateTransactionsLoop catch →
  // cancelTransaction → Failed with NO auto-requeue (earn-deposit is excluded from
  // REQUEUEABLE_TYPES; bridged-send is user-retry-only, like send/execute - never
  // auto-requeued - so a killed-then-retried send-style write can't silently
  // double-spend), and a round-tripped `ApplyTransactionAfterSubmitFailed` reaches
  // that same classifier (→ earn-deposit Failed so its awaiting caller stops;
  // bridged-send Completed, sync reconciles).
  //
  // Every write signs through a signer of its own that refuses a claim or a dApp transaction moving more than its row
  // was approved to move (#2147), the check the Guardian leaf makes before its hot key signs. Taken here, outside every
  // WASM hold, so the fee lookup it starts with never waits on the node inside one.
  let result: TransactionResult;
  let leafEntered = false;
  try {
    // Validate before fee discovery; keep the pre-write read because the intent can change during that await.
    if (transaction.type === 'earn-deposit') await requireEarnDepositRequestBytes(transaction);
    if (transaction.type === 'bridged-send' && bridgeProviderOf(transaction) !== 'near-intents') {
      requireBridgedSendRecordedRequest(transaction);
    }
    if (transaction.type === 'register-name') {
      requireRegisterNameRecordedRequest(transaction);
    }
    result = await withEffectCheckedSigner(transaction, signCallback, async signer => {
      switch (transaction.type) {
        case 'consume': {
          // Only an eligible claim is stamped: a rotation-funding claim shares this leaf, and an entry on it would decide
          // nothing while its crossing relabelled it Not confirmed with no verdict ever coming (#1081).
          const attempt = canAwaitVerdict(transaction) ? attemptContextOf(transaction) : undefined;
          const claimPacketSlots = claimPacketSlotsOf(transaction);
          if (claimPacketSlots && claimPacketSlots.length > 0) {
            const isReclaim = claimPacketSlots.every(slot => slot.isReclaim === true);
            if (!isReclaim && transaction.delegateTransaction === true) {
              throw new ClaimPacketDelegationForbiddenError();
            }
            // Secret claim transactions ALWAYS prove locally (delegateTransaction = false) and never persist
            // `preparedPacketBytes` into Dexie or encrypted backups. Ephemeral secret stays in backend RAM
            // across pre-submit deferrals/unlocks and is cleared on terminal status or wallet lock.
            const delegate = isReclaim ? transaction.delegateTransaction : false;
            return await runWithClaimPacketSlotRetry(
              transaction,
              claimPacketSlots,
              isReclaim,
              async (currentSlots, secretBytes32) => {
                // Re-read per slot so a fallback rotation stamps its own attemptId rather than Slot 0's.
                const slotAttempt = canAwaitVerdict(transaction) ? attemptContextOf(transaction) : undefined;
                const buildConsume = (assertLive?: (step?: string) => void) =>
                  midenClientProxy.buildClaimPacketConsumeRequest(
                    transaction.accountId,
                    currentSlots,
                    secretBytes32,
                    assertLive
                  );
                const preparedPacketBytes = runsWasmInThisRealm()
                  ? await withWasmClientLock(
                      hold => buildConsume(step => assertWasmHoldCurrent(hold, 'in claim-packet-consume', step)),
                      { label: 'claim-packet-consume' }
                    )
                  : await buildConsume();
                return await runStampedWriteLeaf(
                  transaction.id,
                  slotAttempt,
                  (stamp, submitGate) =>
                    midenClientProxy.newTransaction(
                      transaction.accountId,
                      preparedPacketBytes,
                      delegate,
                      signer,
                      stamp,
                      submitGate
                    ),
                  { gated: true }
                );
              }
            );
          }
          const gcPurchase = gcPurchaseOf(transaction);
          // A GC purchase's request is built right before it runs, so it binds a height the node still serves and the
          // sale note the lineage holds now; a row that failed keeps the bytes of its last attempt until this rebuild.
          const preparedBytes = gcPurchase
            ? await midenClientProxy.buildPswapConsumeRequest(transaction.accountId, gcPurchase)
            : preparedPswapReclaimBytes(transaction);
          if (gcPurchase && preparedBytes) {
            transaction.requestBytes = preparedBytes;
            await Repo.transactions.where({ id: transaction.id }).modify(t => {
              t.requestBytes = preparedBytes;
            });
          }
          // A claim's own leaf keeps its fire-and-forget stamp: only a prepared request takes the gate.
          return runStampedWriteLeaf(
            transaction.id,
            attempt,
            (stamp, submitGate) =>
              preparedBytes
                ? midenClientProxy.newTransaction(
                    transaction.accountId,
                    preparedBytes,
                    transaction.delegateTransaction,
                    signer,
                    stamp,
                    submitGate
                  )
                : midenClientProxy.consumeNoteId(transaction as ConsumeTransaction, signer, stamp),
            { gated: Boolean(preparedBytes) }
          );
        }
        case 'send': {
          const sendTx = transaction as SendTransaction;
          if (sendTx.extraInputs?.claimPacket) {
            const claimPacketBytes = requireClaimPacketRecordedRequest(transaction);
            return runStampedWriteLeaf(transaction.id, attemptContextOf(transaction), (stamp, submitGate) =>
              midenClientProxy.newTransaction(
                transaction.accountId,
                claimPacketBytes,
                transaction.delegateTransaction,
                signer,
                stamp,
                submitGate
              )
            );
          }
          // The staged send stamps `executing`/`proving`/`submitting` as it runs so the
          // generating-transaction screen can time the proof + submit steps (#524).
          // Those stamps are keyed by the ROW id, which the offscreen write DTO
          // deliberately doesn't carry - so the proxy carries them on the OP id instead:
          // flag-OFF it hands this callback straight to the inline `sendTransaction`,
          // flag-ON it registers it op-scoped and replays the offscreen realm's
          // `OFFSCREEN_STAGE_EVENT`s through it. Both states therefore stamp, which
          // matters because the SW build (`vite.background.config.ts`) is the ONE build
          // that defaults the flag ON - a stage callback that rode the inline leaf only
          // would silently lose the timings on Chrome, the primary platform.
          return runStampedWriteLeaf(transaction.id, attemptContextOf(transaction), (stamp, submitGate) =>
            midenClientProxy.sendTransaction(transaction as SendTransaction, signer, stamp, submitGate)
          );
        }
        case 'swap': {
          return runStampedWriteLeaf(transaction.id, attemptContextOf(transaction), (stamp, submitGate) =>
            midenClientProxy.swapTransaction(transaction as SwapTransaction, signer, stamp, submitGate)
          );
        }
        case 'bridged-send':
        case 'earn-deposit': {
          if (transaction.type === 'bridged-send' && bridgeProviderOf(transaction) === 'near-intents') {
            // NEAR Intents send: a public P2ID to the 1Click deposit address whose quote deadline `sendTransaction`
            // checks before its submit. It awaits a verdict and stamps stages like a plain send.
            return runStampedWriteLeaf(transaction.id, attemptContextOf(transaction), (stamp, submitGate) =>
              midenClientProxy.sendTransaction(transaction as SendTransaction, signer, stamp, submitGate)
            );
          }
          // Both carry the request built at initiate. A bridged send without its own bytes, or without the one note
          // those bytes recorded, was refused before this signer. So was an Earn deposit without its bytes or without
          // that one note, since nothing can rebuild its mandate binding.
          //
          // The abandoned-intent guard the Guardian leaf has must apply here too: this
          // shared block had none, so a non-Guardian account still minted the orphan
          // collateral note. An Epoch `bridged-send` is stopped by `requireBridgeSubmitClaim`
          // instead: its abandonment writes `status = Failed`, and a Failed row is never claimed.
          const requestBytes =
            transaction.type === 'earn-deposit'
              ? await requireEarnDepositRequestBytes(transaction)
              : requireBridgedSendRecordedRequest(transaction);
          try {
            await assertOwnedNativeBridgeSource(transaction);
          } catch (error) {
            throw markErrorBeforeSubmit(error);
          }
          await requireBridgeSubmitClaim(transaction);
          // A BACKSTOP here, not a fix. This switch is the non-guardian leaf (guardian accounts
          // returned at the top of `generateTransaction`), and for a basic wallet miden-client
          // injects `one_to_one` conversion info itself when the request's auth arg is unset - so
          // these bytes were never actually failing for want of it. The annotation is kept so both
          // leaves take one code path, and it is safe because the client returns early rather than
          // colliding when an auth arg is already present, and the commitment built here is the
          // same shape it would have built. Persisted because the commitment carries a fresh salt;
          // the annotation is idempotent.
          // An earn deposit and an Epoch bridge stay unstamped: their callers need a terminal answer (#1081).
          const attempt = canAwaitVerdict(transaction) ? attemptContextOf(transaction) : undefined;
          if (isReviewedNativeBridge(transaction)) {
            let approval: ReturnType<typeof import('./sepolia-approval').sepoliaApproval>;
            if (isSepoliaBurn(transaction)) {
              try {
                approval = (await import('./sepolia-approval')).sepoliaApproval(transaction);
              } catch (error) {
                throw markErrorBeforeSubmit(error);
              }
            }
            let submittingStampEntered = false;
            const innerStamp = ownedBridgeStageStamp(transaction, stageStampFor(transaction.id, attempt));
            const stamp = (stage: ITransactionStage, detail?: StageDetail) => {
              if (stage === 'submitting') submittingStampEntered = true;
              return innerStamp(stage, detail);
            };
            const submitGate = offscreenSubmitGate(stamp, {
              reviewedBurn: approval ? transaction : undefined,
              retireCrossing:
                attempt === undefined
                  ? undefined
                  : () => markAttemptPreSubmitEndOrThrow(transaction.id, attempt.attemptId)
            });
            leafEntered = true;
            return runGatedWriteLeaf({
              txId: transaction.id,
              attempt,
              offscreen: writeLeafRunsOffscreen(),
              submitGate,
              tagUnopenedBeforeSubmit: true,
              wasSubmittingStampEntered: () => submittingStampEntered,
              leaf: () =>
                midenClientProxy.newTransaction(
                  transaction.accountId,
                  requestBytes,
                  transaction.delegateTransaction,
                  signer,
                  stamp,
                  submitGate.gate,
                  ...(approval ? [approval] : [])
                )
            });
          }
          return runStampedWriteLeaf(transaction.id, attempt, (stamp, submitGate) =>
            midenClientProxy.newTransaction(
              transaction.accountId,
              requestBytes,
              transaction.delegateTransaction,
              signer,
              stamp,
              submitGate
            )
          );
        }
        case 'execute':
        default: {
          // Same backstop as the branch above, on the same non-guardian leaf: a dApp `execute`
          // carries bytes the wallet did not build, so if anything ever does need the auth arg
          // attached post-hoc it is this one. For the wallet's own accounts the client still
          // injects, so this pre-empts rather than repairs.
          let executeBytes = transaction.requestBytes!;
          // An approved execute is submitted only when a fresh preparation of these bytes still gives
          // those effects. The check throws before `newTransaction`. A row with no approved record
          // keeps the bytes it already carries.
          if (transaction.type === 'execute' && transaction.approvedEffects !== undefined) {
            const approvedEffects = transaction.approvedEffects;
            executeBytes = await withWasmClientLock(async hold => {
              const client = await getMidenClient();
              assertWasmHoldCurrent(hold, 'after the custom request client build');
              const prepared = await prepareCustomRequestBytes(
                client.client,
                transaction.accountId,
                executeBytes,
                hold
              );
              assertWasmHoldCurrent(hold, 'after custom request preparation');
              await verifyPreparedCustomRequest(
                customEffectsCheckAccess(client.client, transaction.accountId, prepared, hold),
                approvedEffects,
                transaction.spentAssetTotals
              );
              assertWasmHoldCurrent(hold, 'after the custom request effects check');
              return prepared;
            });
          }
          if (executeBytes !== transaction.requestBytes) {
            transaction.requestBytes = executeBytes;
            await Repo.transactions.where({ id: transaction.id }).modify(t => {
              t.requestBytes = executeBytes;
            });
          }
          return runStampedWriteLeaf(transaction.id, attemptContextOf(transaction), (stamp, submitGate) =>
            midenClientProxy.newTransaction(
              transaction.accountId,
              executeBytes,
              transaction.delegateTransaction,
              signer,
              stamp,
              submitGate
            )
          );
        }
        case 'register-name': {
          // RPC-only guard, immediately before the write: the name must still be
          // free, the price and script allowlist unchanged, and the reclaim height
          // not near. A throw goes to the loop catch, which marks the row Failed
          // (no classifier there requeues these errors).
          const registerBytes = requireRegisterNameRecordedRequest(transaction);
          await assertMidenNameRegistrationLive(transaction);
          return runStampedWriteLeaf(transaction.id, attemptContextOf(transaction), (stamp, submitGate) =>
            midenClientProxy.newTransaction(
              transaction.accountId,
              registerBytes,
              transaction.delegateTransaction,
              signer,
              stamp,
              submitGate
            )
          );
        }
      }
    });
  } catch (error) {
    annotateClaimElsewhereDiagnostics(error, undefined);
    if (!isInsideSubmitLeaf(error) && isConfirmedKill(error)) {
      markKilledBeforeSubmit(error);
    } else if (
      isSepoliaBurn(transaction) &&
      !leafEntered &&
      !isInsideSubmitLeaf(error) &&
      !isKilledPipeline(error) &&
      !isApplyAfterSubmitError(error) &&
      !isIndefiniteSubmitOutcomeError(error)
    ) {
      throw markErrorBeforeSubmit(error);
    }
    // An unknown chain fee stops the check before it reads the summary, so the write fails before its submit. The
    // Guardian leaf requeues the same failure for the same types (`isGuardianOutage`), and so does this one, with the
    // same doubling wait but a cause and streak of its own, since no guardian is involved.
    if (!(error instanceof ProposalFeeUnknownError) || !GUARDIAN_UNREACHABLE_REQUEUEABLE.has(transaction.type)) {
      throw error;
    }
    // An intent abandoned during fee discovery must fail instead of requeueing.
    if (transaction.type === 'earn-deposit') await requireEarnDepositRequestBytes(transaction);
    const requeueStreak = nextRequeueStreak(
      await Repo.transactions.where({ id: transaction.id }).first(),
      'chain-fee-unknown'
    );
    const cooldown = guardianRequeueBackoffSec(GUARDIAN_UNREACHABLE_REQUEUE_COOLDOWN_SEC, requeueStreak.count);
    console.warn(`[transaction] the chain fee is not known yet, requeueing in ${cooldown}s`, error);
    await requeueWithWake(
      transaction.id,
      transaction.type,
      cooldown,
      signCallback,
      guardianProvider,
      'chain_fee_unknown',
      { requeueStreak },
      'syncing'
    );
    return;
  }

  // No lock and no realm listener sees a trap past submit outside any hold, and the Guardian catch ends one without
  // rethrowing, so each landed row's post-submit tail retires the client for a trap that leaves it.
  await runLandedTail(transaction, result, async () => {
    switch (transaction.type) {
      case 'send':
        await completeSendTransaction(transaction as SendTransaction, result);
        break;
      case 'consume':
        await completeConsumeTransaction(transaction.id, result);
        break;
      case 'swap':
        await completeSwapTransaction(transaction as SwapTransaction, result);
        break;
      case 'bridged-send':
        await completeBridgedSendTransaction(transaction as BridgedSendTransaction, result);
        break;
      case 'earn-deposit':
        await completeEarnDepositTransaction(transaction as EarnDepositTransaction, result);
        break;
      case 'register-name':
        await completeRegisterNameTransaction(transaction, result);
        break;
      case 'execute':
      default:
        await completeCustomTransaction(transaction, result);
        break;
    }
  });
};

/**
 * Build a transient cold-bound MultisigService for `accountId`. Cold signing
 * goes through the SDK keystore (not the SE/StrongBox-wrapped hot key) - used
 * for structural ops that must be cold-signed.
 */
const buildColdServiceForAccount = async (
  accountId: string,
  guardianProvider: GuardianAccountProvider,
  { forProposal = false }: { forProposal?: boolean } = {}
): Promise<MultisigService> => {
  // Only a proposal's preparation names its steps; abandoning or releasing a candidate is not one.
  const step = forProposal ? withProposalStep : <T>(_step: ProposalStep, operation: () => Promise<T>) => operation();
  const walletAccount = (await step('service_select', () => guardianProvider.getAccounts())).find(a =>
    sameWalletAccountId(a.publicKey, accountId)
  );
  if (!walletAccount) {
    throw atProposalStep(new Error(`Guardian account ${accountId} not found in provider`), forProposal, {
      proposalStep: 'service_select',
      proposalGuard: 'account_not_guardian'
    });
  }
  const sdkAccount = await (forProposal
    ? withProposalStep(
        'service_account_read',
        () => withWasmClientLock(async () => midenClientProxy.getAccount(walletAccount.publicKey)),
        undefined,
        recordServiceAccountReadError
      )
    : withWasmClientLock(async () => midenClientProxy.getAccount(walletAccount.publicKey)));
  if (!sdkAccount) {
    throw atProposalStep(new Error(`Guardian account ${accountId} not found in local client`), forProposal, {
      proposalStep: 'service_account_read',
      serviceAccountReadOutcome: 'missing_local'
    });
  }
  return step('service_load', () =>
    MultisigService.buildColdMultisigService(sdkAccount, walletAccount, guardianProvider.signWord)
  );
};

function atProposalStep(
  error: Error,
  forProposal: boolean,
  diagnostics: {
    proposalStep: ProposalStep;
    proposalGuard?: ProposalGuard;
    serviceAccountReadOutcome?: ServiceAccountReadOutcome;
  }
): Error {
  if (forProposal) annotateCrash(error, diagnostics);
  return error;
}

/**
 * The generation-time half of the gate claim's native-only rule (#805): every note the
 * row names must still be listed for the account, hold only the native asset, and be a
 * standard P2ID or P2IDE payment. Read from the consumable-note DTO, which carries every
 * fungible asset of a note where the claimable list keeps only the first, and the DTO's
 * own standard-payment verdict (a note whose script could not be read reads `false`, so
 * a missing verdict fails closed rather than passing). A note with no fungible asset
 * proves nothing, so it is refused too. The script matters because the recovery key and
 * the guardian sign this claim with no user step, and a note's script decides what
 * consuming it does. Throws before any service is built or anything reaches the guardian.
 */
const assertRotationFundingNotesNative = async (accountId: string, noteIds: string[]): Promise<void> => {
  let nativeFaucetId: string | null;
  try {
    nativeFaucetId = await getNativeAssetId();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) throw error;
    nativeFaucetId = null;
  }
  if (!nativeFaucetId) throw new RotationGateConsumeRefusal(ROTATION_FUNDING_NON_NATIVE_ERROR);
  const listed = await withWasmClientLock(async hold =>
    midenClientProxy.getConsumableNotes(accountId, step =>
      assertWasmHoldCurrent(hold, 'rotation funding: consumable-note read', step)
    )
  );
  for (const noteId of noteIds) {
    const note = listed.find(candidate => candidate.noteId === noteId);
    if (!note) throw new RotationGateConsumeRefusal(ROTATION_FUNDING_NOTE_UNAVAILABLE_ERROR);
    if (
      note.assets.length === 0 ||
      note.assets.some(asset => asset.faucetId !== nativeFaucetId) ||
      note.standardPayment !== true
    ) {
      throw new RotationGateConsumeRefusal(ROTATION_FUNDING_NON_NATIVE_ERROR);
    }
  }
};

/**
 * The service a Guardian consume proposes and signs with. Hot-bound, background claims
 * included: the cached hot service is cheaper than a transient cold one, and hot signing
 * is silent on every platform.
 *
 * The exception is a seed-recovered account whose rotation has not landed (#805). It has
 * no everyday key, and the rotation pays its fee out of a vault only a claim can fund.
 * The rotation gate's own claim (`rotationFunding`) therefore signs with the recovery
 * key, the signer the rotation itself uses, once its notes are proven native payments;
 * every other consume for such an account is refused before a service exists. A flagged
 * row whose account gained its everyday key in the meantime takes the hot service, still
 * checked.
 */
const consumeServiceFor = async (
  transaction: ITransaction,
  noteIds: string[],
  guardianProvider: GuardianAccountProvider
): Promise<MultisigService> => {
  const account = (await withProposalStep('service_select', () => guardianProvider.getAccounts())).find(a =>
    sameWalletAccountId(a.publicKey, transaction.accountId)
  );
  const rotationPending = account?.requiresHotKeyRotation === true && !account.hotPublicKey;
  if (transaction.rotationFunding === true) {
    await assertRotationFundingNotesNative(transaction.accountId, noteIds);
    if (rotationPending)
      return buildColdServiceForAccount(transaction.accountId, guardianProvider, { forProposal: true });
  } else if (rotationPending) {
    throw new RotationGateConsumeRefusal(ROTATION_PENDING_CONSUME_ERROR);
  }
  return getOrCreateMultisigService(transaction.accountId, guardianProvider);
};

/**
 * Build (and persist for retry) the serialized P2IDE send-request bytes for a
 * Guardian recallable send. `createP2idProposal` can only mint a plain P2ID, so
 * a note that needs a reclaim height - a user "recall by" send - is built here
 * as a P2IDE send request and driven through `createCustomProposal` instead.
 *
 * The P2IDE note's serial number is random, so the request must be built ONCE and
 * the SAME bytes reused for both `createCustomProposal` and
 * `signAndCreateTransactionRequest` - persisted on the row so a retry after a
 * restart reuses them, which is also what lets the node reject the duplicate note
 * while the first copy is in flight (the reused serial pins the note id); Retry asks
 * before it reuses them. A retry only rebuilds them when the row
 * proves nothing was broadcast; see `PRE_SUBMIT_STAGES`. Like the single-key
 * builder, Guardian resolves the approved recall term only when building fresh bytes.
 */
const ensureGuardianRecallableSendRequestBytes = async (
  transaction: ITransaction,
  recipientId: string,
  faucetId: string,
  amount: bigint,
  noteType: NoteType,
  recallBlocks: number | undefined,
  expirationDelta: number,
  calendarRecallTarget?: string
): Promise<Uint8Array> => {
  if (transaction.requestBytes) {
    // Pre-built bytes still need the fee auth. This early return used to hand back a request with
    // no conversion info and the proposal aborted with ERR_FEE_CONVERSION_INFO_MISSING -- the
    // fee auth attached below never ran for it.
    //
    // Persisted when it changes, because the commitment carries a fresh salt and
    // `prepareCustomExecution` re-derives it from whatever bytes it is given. The annotation is
    // idempotent, so repeat calls return the same request.
    return transaction.requestBytes;
  }
  // A fresh salt per build. miden-client derives the native 1/1 conversion info from
  // the block the auth args bind -- for a proposal, its `boundBlockNum` -- and commits
  // `hash(CONVERSION_INFO || SALT)` into the auth arg itself. The salt is serialized
  // with the request, and these bytes are built once and persisted, so the co-signed
  // summary reproduces. Rebuilt only when nothing was broadcast; see PRE_SUBMIT_STAGES.
  let feeSalt: ReturnType<typeof randomFeeSalt>;
  try {
    feeSalt = randomFeeSalt();
  } catch (error) {
    annotateCrash(error, { proposalStep: 'send_request_build' });
    throw error;
  }
  const requestBytes = await withWasmClientLock(async hold => {
    // Routed through `midenClientProxy` (issue #260, slice 7a) so flag-ON the height
    // is read from the OFFSCREEN client that owns the canonical sync state; flag-OFF
    // is byte-identical to the inline `getMidenClient().client.getSyncHeight()` this
    // used to run (the proxy reads run under this caller lock).
    // The plain read can park on the inline path, and an eviction ABANDONS this callback
    // rather than stopping it - re-check ownership before the next WASM call. Strictly
    // pre-submit (the bytes haven't even been built), so failing here costs one retry.
    const syncHeight = await withProposalStep('send_request_build', () => midenClientProxy.getSyncHeight());
    assertWasmHoldCurrent(hold, 'guardian P2IDE build: after the height read');
    // The sender's local account supplies the outgoing asset's vault key
    // (callback flag included) - see `buildSendTransactionRequest`.
    //
    // Read through `midenClientProxy`, like the sync height above, rather than a
    // transient `WasmWebClient.createClient(...)`. That transient client existed
    // to reach `newSendTransactionRequest`, a raw-client method; now that the
    // request is built from statically-imported SDK types the only thing left
    // needing a client is this account read, and the proxy does it better on both
    // counts. Correctness: flag-ON it reads from the OFFSCREEN client that owns
    // the canonical sync state and that will EXECUTE this request, so the vault
    // key is derived from the same account snapshot the kernel will check it
    // against - a separate client could disagree. Cost: no worker spawn and no
    // second multi-MB wasm instance inside the app-wide lock, which now matters
    // per requeue cycle rather than once, since a requeued `send` rebuilds
    // whenever its cached bytes were dropped - which is every requeue except one
    // on a row already flagged `mayHaveSubmitted` (see
    // `requeueTransactionForRetry`). The proxy read is unlocked by design and this
    // caller already holds `withWasmClientLock`, as its W2 contract requires.
    //
    // Passed as canonical hex: `walletAccountIdToSdk` strips the composite
    // `<address>_<suffix>` form, and the SDK's `resolveAccountRef` takes `0x…`
    // directly, so neither id shape can be rejected here.
    const account = await withProposalStep('send_request_build', async () =>
      midenClientProxy.getAccount(walletAccountIdToSdk(transaction.accountId).toString())
    );
    // The returned Account is a borrow of the client's RefCell - the request
    // build reads its vault, so touching it past an eviction IS the double
    // borrow, not merely a stale read.
    assertWasmHoldCurrent(hold, 'guardian P2IDE build: after the account read');
    const baseBuilder = await withProposalStep('send_request_build', async () =>
      feeAwareRequestBuilder(
        (await getMidenClient()).client,
        walletAccountIdToSdk(transaction.accountId).toString(),
        feeSalt
      )
    );
    assertWasmHoldCurrent(hold, 'guardian P2IDE build: after the fee-aware builder');
    return withProposalStep('send_request_build', async () => {
      const request = buildSendTransactionRequest(
        account ?? undefined,
        walletAccountIdToSdk(transaction.accountId),
        // The recipient is parsed as permissively as the non-guardian path rather
        // than bech32-only: an id the SDK's own `resolveAccountRef` accepts must
        // not be rejected just because the account holds a guardian.
        accountRefToSdk(recipientId),
        faucetId,
        amount,
        noteType,
        expirationDelta,
        resolveSendReclaimHeight(syncHeight, recallBlocks, calendarRecallTarget),
        baseBuilder
      );
      // Serialization is its own step: a wasm-bindgen panic arrives as a bare
      // `RuntimeError: unreachable`, and the labelled steps INSIDE the builder already
      // ruled themselves out, so this has to be distinguishable from "somewhere later
      // in the guardian pipeline".
      try {
        return request.serialize();
      } catch (err) {
        throw new Error('guardian P2IDE build: request.serialize() failed', { cause: err });
      }
    });
  });
  transaction.requestBytes = requestBytes;
  await withProposalStep('send_request_persist', () =>
    Repo.transactions.where({ id: transaction.id }).modify(t => {
      t.requestBytes = requestBytes;
    })
  );
  return requestBytes;
};

/**
 * Refuse to keep driving a guardian write whose lock hold is gone.
 *
 * An eviction rejects the holder's promise but does NOT stop its callback, so a
 * pipeline parked on a network round trip resumes and would run its next WASM call
 * with no mutex held, concurrently with whoever legitimately holds it - the
 * double-borrow the lock exists to prevent. Only ever called at points that are
 * provably pre-submit, so failing here cannot orphan a broadcast transaction.
 */
const assertStillHoldingLock = (hold: WasmLockHold, where: string): void => {
  if (getCurrentWasmLockHold() === hold) return;
  const error = new WasmClientPoisonedError('watchdog', new Error(`guardian pipeline abandoned ${where}`));
  markLockEvictedError(error);
  throw error;
};

/**
 * The guardian write LEAF PIPELINE - `executeRequest → prove → submit → apply`
 * for an already-signed, guardian-co-signed `TransactionRequest` (issue #260,
 * slice 6a).
 *
 * This is the VERBATIM extraction of the former inline block (the
 * `withWasmClientLock(...)` at the guardian submit site): same wrapped keystore
 * options, same prover selection (non-delegated `newLocalProver` / mobile
 * `newCallbackProver`; delegated remote `prove({})` with local fallback), same
 * `executing`/`proving`/`submitting` stage progression. It runs entirely SW-side
 * and is byte-identical to the old inline path - the flag-OFF branch of the
 * per-type route calls exactly this.
 *
 * When the offscreen client is enabled, the routable guardian types (value-moving
 * in slice 6a; structural - switch-guardian / replace-hot-key /
 * update-procedure-threshold - in slice 6b; bridged-send / earn-deposit in slice 7c)
 * run the SAME leaf offscreen via
 * `dispatchGuardianPipeline` instead; everything BEFORE this (proposal creation,
 * guardian HTTP co-sign, cold co-sign, mid-flight `persistNewHotKey`,
 * `signAndCreateTransactionRequest`) and AFTER it (abandonCandidate on failure,
 * waitForTransactionCommit, completion handlers) stays SW-side, unchanged.
 *
 * Returns the pipeline's `TransactionResult` (was: the executed-transaction
 * handle; the caller now re-derives the tx id from
 * `result.executedTransaction().id()`), so its shape matches what
 * `dispatchGuardianPipeline` re-hydrates from the offscreen round-trip.
 */
type RunGuardianPipelineOptions = {
  burnApproval?: { assertCurrent: () => void; signer: RawSigner };
  recheckBeforeSubmit?: () => Promise<void>;
  oneClickDeadline?: string;
  oneClickRequired?: boolean;
  onSubmitCallReached?: () => void;
  onLockEvicted?: () => void;
  testAuthorizationKind?: TestGuardianAuthorizationKind;
  retractSubmittingStage?: () => Promise<void>;
  shortfallContext?: {
    outgoing?: RebasedShortfallTarget;
    consumeNoteCount?: VaultShortfallNoteCount;
  };
};

const runGuardianPipeline = async (
  accountId: string,
  tr: TransactionRequest,
  delegateTransaction: boolean | undefined,
  setStage: (stage: ITransactionStage, detail?: StageDetail) => Promise<void>,
  {
    burnApproval,
    recheckBeforeSubmit,
    oneClickDeadline,
    oneClickRequired = false,
    onSubmitCallReached,
    onLockEvicted,
    testAuthorizationKind,
    retractSubmittingStage,
    shortfallContext
  }: RunGuardianPipelineOptions = {}
): Promise<TransactionResult> => {
  // MidenClient handles the full pipeline (execute → prove → submit → apply). The
  // sign inside `executeRequest` reaches the realm's installed signer (#878).
  let execution = unobservedTransactionExecution('guardian_signed_request');
  let escaped: { error: unknown; step: GuardianProvingSubstep } | undefined;
  const observe = (error: unknown, step: GuardianProvingSubstep) => {
    escaped = { error, step };
    annotateGuardianProving(error, { guardianProvingSubstep: step });
  };
  const runPipelineInner = async (hold: WasmLockHold, midenClient: Awaited<ReturnType<typeof getMidenClient>>) => {
    // The client build can be the LONGEST parking await in this hold - a first
    // build's genesis fetch goes to the same node everything else here is waiting
    // on. The offscreen copy of this pipeline checks the hold right after its own
    // build for that reason; this copy is otherwise covered only incidentally,
    // because a poison bumps the singleton's generation and hands a raced build
    // back terminated. Re-deriving it here makes the guarantee local.
    //
    // AFTER the stage write, not before it. `setTransactionStage` awaits a Dexie
    // `modify`, so it parks too, and a guard on its far side covers the build and
    // the write both - an eviction is monotonic (a hold that stops being current
    // never becomes current again), so the later check strictly subsumes the
    // earlier one. Checked before the write, the very next statement was a WASM
    // deserialize on whatever the eviction had since handed to a successor.
    await setStage('executing');
    assertStillHoldingLock(hold, 'after the client build and the executing stage write');
    const executeAtTip = async (recordLeg: ProofPass['recordLeg']) => {
      const prepareTipStartedAt = runningNow();
      await prepareGuardianTipExecution(midenClient.client, tr, () =>
        assertStillHoldingLock(hold, 'while preparing tip execution')
      );
      recordLeg('prepare_tip', runningNow() - prepareTipStartedAt);
      assertStillHoldingLock(hold, 'before executing at the tip');
      const canarySubmitDeadline = await assertTestGuardianRequestAuthorization(accountId, tr, testAuthorizationKind);
      assertStillHoldingLock(hold, 'after exact Guardian authorization verification');
      execution = observeTransactionExecutionRequest(tr, 'guardian_signed_request');
      const executeStartedAt = runningNow();
      const executed = await midenClient.client.transactions.executeRequest(accountId, tr);
      recordLeg('execute_request', runningNow() - executeStartedAt);
      assertStillHoldingLock(hold, 'after executing at the tip');
      assertIgnoredInputNotesConsumed(tr, () => executed.result.executedTransaction());
      return { executed, canarySubmitDeadline };
    };
    const executeAndProve = async ({ reexecuting, proveLocally, delegatedProveFailed, recordLeg }: ProofPass) => {
      // Marked only here: a stage the offscreen copy posts never authors the row's stage, so it has none to misread.
      const { executed: executedTx, canarySubmitDeadline } = await executeAtTip(recordLeg).catch((error: unknown) => {
        throw reexecuting ? markFailedReexecution(error) : error;
      });
      // Same pre-submit checks as the offscreen copy of this pipeline: an eviction
      // during `executeRequest` (a network round trip on the normal ceiling) abandons
      // this callback instead of stopping it, and mobile/desktop run THIS copy - the
      // platform #777 was reported on. A re-execution stays on 'proving', so the row's steps never run backwards.
      if (!reexecuting) await setStage('proving');
      assertStillHoldingLock(hold, 'before proving');
      let provenTx;
      if (!delegateTransaction || proveLocally) {
        // Local (non-delegated) proving. The guardian pipeline drives the raw
        // client directly, whose default local prover is the single-threaded
        // WASM one - which on iOS WKWebView runs on the main thread and freezes
        // the UI for the whole multi-second prove. Route to the native Rust
        // prover on mobile (off the main thread via @miden/native-prover),
        // exactly like `proveWithFallback`'s localProverFactory and the
        // delegated fallback below; WASM local prover elsewhere.
        let localProver: ReturnType<typeof TransactionProver.newLocalProver>;
        try {
          localProver = isMobile()
            ? TransactionProver.newCallbackProver(buildNativeProverCallback())
            : TransactionProver.newLocalProver();
        } catch (error) {
          observe(error, 'local_prover_build');
          throw error;
        }
        // Reported like every other prove. This is the one that runs on mobile,
        // where there is no offscreen document and no delegation, so leaving it out
        // would make mobile the platform whose proves are invisible.
        // Local proving is deliberately unbounded - pause the lock watchdog for
        // its duration, exactly like proveWithFallback's local attempts (#775).
        const localStartedAt = performance.now();
        const localProveLegStartedAt = runningNow();
        let provePending = true;
        try {
          provenTx = await withWasmLockWatchdogPaused(() => executedTx.prove({ prover: localProver }), hold);
          recordLeg('prove_local', runningNow() - localProveLegStartedAt);
          provePending = false;
          reportProve({ startedAt: localStartedAt, step: 'prove_local' });
        } catch (proveError) {
          escaped = undefined;
          annotateGuardianProving(proveError, undefined);
          reportProve({ startedAt: localStartedAt, step: 'prove_local', error: proveError });
          if (provePending) observe(proveError, 'prove_local');
          throw proveError;
        }
      } else {
        // Delegated (remote) proving. The client's default prover is the remote
        // gRPC prover on every platform, and its ~10s deadline is too tight for a
        // heavyweight guardian multisig proof when the machine is under load - a
        // single "Deadline expired" used to kill the whole co-signed transaction
        // (surfacing as the guardian 409 canonicalize-conflict retry loop and a
        // claim timeout), because the guardian pipeline drives the raw client
        // directly and had none of the local fallback the non-guardian path gets
        // for free from `proveWithFallback`. Give it that resilience: on remote
        // failure - or on a remote that never answers at all, which is a stall the
        // bare await could not see (see `withDelegatedProveTimeout`) - re-prove the
        // SAME executed tx locally. Re-proving is safe
        // because `proveTransaction` borrows the executed result (only the prover
        // is consumed, and each attempt passes a fresh one). The local prover
        // mirrors `proveWithFallback`: the native Rust prover on mobile (WASM
        // proving isn't viable in iOS WKWebView), the WASM local prover elsewhere.
        // Reported here as well as in `proveWithFallback`, because this is a second
        // implementation of the same fallback and shares none of that one's code.
        // Left out, every guardian operation would contribute nothing to prover
        // health - and this fallback exists precisely BECAUSE delegated proving was
        // failing under load, so it is the last path that should be silent about it.
        const proveStartedAt = performance.now();
        let activeDelegatedStart: number | undefined;
        let anyDelegatedProverAvailable = false;
        const flushActiveDelegatedLeg = () => {
          if (activeDelegatedStart === undefined) return;
          recordLeg('prove_delegated', runningNow() - activeDelegatedStart);
          activeDelegatedStart = undefined;
        };
        let delegatedPending = true;
        try {
          // Safe to bound here in the strongest sense available: this pipeline drives
          // execute/prove/submit itself, so the deadline provably expires BEFORE any
          // submit and the local re-prove cannot broadcast twice.
          // Explicit remote prover rather than `prove({})`: the empty form selects the
          // SDK's default-prover fallback, which "requires an initialized client" and so
          // never dispatches from a prover-only realm - the write then hangs until the
          // deadline below rather than proving in seconds (#718). A prove a freeze broke is
          // re-proved remotely once, and never once this hold is gone (#473).
          provenTx = await proveDelegated(
            delegatedProver => {
              if (delegatedProver) {
                anyDelegatedProverAvailable = true;
                activeDelegatedStart = runningNow();
              } else {
                activeDelegatedStart = undefined;
              }
              return executedTx.prove(delegatedProver ? { prover: delegatedProver } : {});
            },
            'Delegated guardian prove',
            () => {
              assertStillHoldingLock(hold, 'before the remote re-prove');
              flushActiveDelegatedLeg();
            }
          );
          flushActiveDelegatedLeg();
          delegatedPending = false;
          reportProve({ startedAt: proveStartedAt, step: 'prove_delegate' });
        } catch (proveError) {
          flushActiveDelegatedLeg();
          escaped = undefined;
          annotateGuardianProving(proveError, undefined);
          // The delegated prove was the longest parking await in this hold, and the
          // fallback below is a WASM call on `executedTx` - an object borrowed from
          // the client's RefCell. If the watchdog evicted us while the delegated
          // prove was parked, this catch runs on an abandoned callback and the local
          // re-prove is a second borrow of a client a successor now owns. The
          // eviction outranks the prove failure as the reason to stop, so it is
          // checked before the fallback rather than only after it. Still pre-submit.
          assertStillHoldingLock(hold, 'before the local prove fallback');
          // A trap is not a prover failure: the pipeline's lock retires it, and a re-prove would run on the trapped client.
          if (proveError instanceof WebAssembly.RuntimeError) {
            if (delegatedPending) observe(proveError, 'prove_delegate');
            throw proveError;
          }
          console.warn('Delegated guardian prove failed; retrying with local prover', proveError);
          delegatedProveFailed(
            !anyDelegatedProverAvailable
              ? 'remote_unavailable'
              : isDelegatedProveTimeoutError(proveError)
                ? 'timeout'
                : 'error'
          );
          // The outage the fallback is covering for. `proveWithFallback` marks this
          // too, and without it a prover failing only on guardian operations would
          // raise no banner and produce no `service_prover` event.
          if (isLikelyNetworkError(proveError)) markConnectivityIssue('prover');
          let fallbackProver: ReturnType<typeof TransactionProver.newLocalProver>;
          try {
            fallbackProver = isMobile()
              ? TransactionProver.newCallbackProver(buildNativeProverCallback())
              : TransactionProver.newLocalProver();
          } catch (error) {
            observe(error, 'fallback_prover_build');
            throw error;
          }
          let fallbackPending = true;
          const fallbackProveLegStartedAt = runningNow();
          try {
            provenTx = await withWasmLockWatchdogPaused(() => executedTx.prove({ prover: fallbackProver }), hold);
            recordLeg('prove_local', runningNow() - fallbackProveLegStartedAt);
            fallbackPending = false;
            reportProve({ startedAt: proveStartedAt, step: 'prove_fallback' });
          } catch (fallbackError) {
            escaped = undefined;
            annotateGuardianProving(fallbackError, undefined);
            reportProve({ startedAt: proveStartedAt, step: 'prove_fallback', error: fallbackError });
            if (fallbackPending) observe(fallbackError, 'prove_fallback');
            throw fallbackError;
          }
        }
      }
      let evidence: ReturnType<typeof readSubmitEvidence>;
      try {
        evidence = readSubmitEvidence(executedTx.result, provenTx.proof, () => getCurrentWasmLockHold() === hold);
      } catch (error) {
        observe(error, 'proof_evidence');
        throw error;
      }
      return { executedTx, provenTx, evidence, canarySubmitDeadline };
    };
    const retractStageBestEffort = async (): Promise<void> => {
      if (!retractSubmittingStage) return;
      try {
        await retractSubmittingStage();
      } catch (retractError) {
        console.warn('[Guardian] failed to retract submitting stage', retractError);
      }
    };
    const { executedTx, provenTx, canarySubmitDeadline } = await withFreshProof({
      executeAndProve,
      expirationBlockOf: proven => proven.evidence.expirationBlock,
      readTip: readChainTip,
      isUnsettledTipRead: isPswapReadUnsettledError,
      getUnsettledTipReads: getUnsettledChainTipReadCount,
      assertLive: () => assertStillHoldingLock(hold, 'after reading the chain tip'),
      budgetMs: INLINE_PROOF_BUDGET_MS,
      preferDelegated: Boolean(delegateTransaction),
      submitGate: {
        commit: async proven => {
          if (oneClickRequired) assertOneClickDeadline(oneClickDeadline);
          // Deliberately AFTER the stage write, not before it. Stamping 'submitting'
          // turns into `markMayHaveSubmitted`, and on an eviction that record is wanted:
          // the abandoned callback keeps running and can still reach `submit()`, so a
          // row that throws here must carry the crossing rather than look never-
          // broadcast to Retry. `abandonCandidate` re-derives the same conclusion from
          // the error shape, and exempts only the stages that are provably pre-WRITE;
          // checking before the write would drop this pipeline's own record of it.
          //
          // Still pre-submit as to the BROADCAST - that is the next step after the
          // post-gate freshness check - so throwing here cannot orphan a transaction
          // the network has seen.
          try {
            await setStage('submitting', { evidence: proven.evidence });
          } catch (error) {
            observe(error, 'submitting_stage_write');
            throw error;
          }
          escaped = undefined;
          try {
            assertStillHoldingLock(hold, 'before submit');
          } catch (error) {
            await retractStageBestEffort();
            throw error;
          }
        },
        retract: async () => {
          await retractSubmittingStage?.();
        }
      }
    });
    try {
      if (oneClickRequired) assertOneClickDeadline(oneClickDeadline);
      if (recheckBeforeSubmit) {
        await recheckBeforeSubmit();
        assertStillHoldingLock(hold, 'before submit');
      }
      burnApproval?.assertCurrent();
      if (canarySubmitDeadline !== undefined && Date.now() >= canarySubmitDeadline)
        throw new Error('Wallet canary slot expired before submitting the order');
    } catch (error) {
      await retractStageBestEffort();
      throw error;
    }
    onSubmitCallReached?.();
    const submittedTx = await provenTx.submit();
    // A rejected submit stays as it is: the node may not have the write. Once submit resolved it
    // does, so a failed local apply is retried in this hold while that is safe, and one that
    // outlasts the retries classifies as submitted (#1233).
    await applyAfterSubmit({
      apply: () => submittedTx.apply(),
      result: executedTx.result,
      readLocalAccount: accountId => midenClient.client.accounts.get(accountId),
      holdIsCurrent: () => getCurrentWasmLockHold() === hold,
      retireTrap: cause => retireWasmClientForCaughtTrap(hold, cause)
    });
    return executedTx.result;
  };
  const runPipeline = async (hold: WasmLockHold) => {
    const midenClient = await withProposalStep('client_build', () => getMidenClient());
    try {
      if (burnApproval) {
        burnApproval.assertCurrent();
        return await withHoldSigner(hold, burnApproval.signer, () => runPipelineInner(hold, midenClient));
      }
      return await runPipelineInner(hold, midenClient);
    } catch (error) {
      await observeVaultShortfallInHold({
        error,
        hold,
        readAccount: () => midenClient.client.accounts.get(accountId),
        outgoing: shortfallContext?.outgoing,
        consumeNoteCount: shortfallContext?.consumeNoteCount ?? 'unavailable'
      });
      throw error;
    }
  };
  try {
    return await withWasmClientLock(runPipeline, { onEvicted: onLockEvicted });
  } catch (error) {
    annotateGuardianProving(
      error,
      escaped !== undefined && escaped.error === error ? { guardianProvingSubstep: escaped.step } : undefined
    );
    annotateTransactionExecution(error, execution);
    throw error;
  }
};

// Route a value-moving guardian leaf offscreen only when the offscreen client is
// enabled AND the offscreen document API is present (mobile hardcodes the flag
// off - no chrome.offscreen). Read per-call (not a module const) so the route is
// deterministically togglable in tests; the heavy offscreen machinery it reaches
// lives in miden-client-proxy - already imported for syncState/getAccount - so
// there is no dead-code-elimination benefit to a module const here.
const shouldRouteGuardianLeafOffscreen = (type: ITransactionType): boolean =>
  process.env.MIDEN_USE_OFFSCREEN_CLIENT === 'true' &&
  isOffscreenAvailable() &&
  OFFSCREEN_ROUTABLE_GUARDIAN_TYPES.has(type);

/** Lock options for a hold made under {@link withOutgoingGuardianDeadline}: its watchdog fires at the deadline. */
const outgoingGuardianHold = (label: string): WasmClientLockOptions => ({
  watchdogMs: OUTGOING_GUARDIAN_DEADLINE_MS,
  label
});

// Where the proxy runs a non-Guardian write: read per call, like the Guardian route above, so tests can toggle it.
const writeLeafRunsOffscreen = (): boolean =>
  process.env.MIDEN_USE_OFFSCREEN_CLIENT === 'true' && isOffscreenAvailable();

/**
 * Run one attempt's write leaf (#1081). An offscreen leaf tags every error it raises before its submit call, so an
 * untagged failure (a result that failed to decode after the dispatch resolved, a serialize after the submit) may
 * have crossed and gets an evidence-less 'end' entry. An in-realm leaf writes its stamp before it submits, so its
 * stamp-free failure provably did not cross. A kill and the indefinite outcome are recorded by their own routes.
 */
const runWriteLeaf = async <T>(
  txId: string,
  attempt: AttemptContext | undefined,
  offscreen: boolean,
  leaf: () => Promise<T>
): Promise<T> => {
  try {
    return await leaf();
  } catch (error) {
    markInsideSubmitLeaf(error);
    if (
      attempt !== undefined &&
      offscreen &&
      !isKilledPipeline(error) &&
      !isIndefiniteSubmitOutcomeError(error) &&
      !hasErrorBeforeSubmit(error)
    ) {
      await recordLeafEnd(txId, attempt);
    }
    throw error;
  }
};

/**
 * Run a single-key write leaf with its attempt's 'submitting' stamp and submit gate (#1081): the stamp is the submit's
 * precondition on both routes, awaited by the inline leaf and through the gate by the offscreen one, which the proxy
 * alone tells apart. Without an attempt the leaf stamps nothing and gets no gate.
 */
/**
 * Wrap an offscreen-gated `runWriteLeaf` callback so failures settle `submitGate` synchronously before `runWriteLeaf`
 * inspects the failure or runs `recordLeafEnd`. `tagUnopenedBeforeSubmit` is reserved for paths that do not rely on
 * `recordLeafEnd` for untagged proxy decode errors.
 */
const runGatedWriteLeaf = async <T>({
  txId,
  attempt,
  offscreen,
  submitGate,
  tagUnopenedBeforeSubmit = false,
  wasSubmittingStampEntered,
  deferPreSubmitKillMark = false,
  leaf
}: {
  txId: string;
  attempt: AttemptContext | undefined;
  offscreen: boolean;
  submitGate: ReturnType<typeof offscreenSubmitGate>;
  tagUnopenedBeforeSubmit?: boolean;
  wasSubmittingStampEntered?: () => boolean;
  deferPreSubmitKillMark?: boolean;
  leaf: () => Promise<T>;
}): Promise<T> =>
  runWriteLeaf(txId, attempt, offscreen, async () => {
    try {
      return await leaf();
    } catch (error) {
      submitGate.settle();
      await submitGate.drain();
      if (submitGate.opened() && hasErrorBeforeSubmit(error)) {
        await submitGate.gate.failClosed?.();
      }
      if (!deferPreSubmitKillMark && offscreen && !submitGate.opened() && isKilledPipeline(error)) {
        markKilledBeforeSubmit(error);
      }
      if (tagUnopenedBeforeSubmit && !submitGate.opened() && (offscreen || !wasSubmittingStampEntered?.())) {
        throw markErrorBeforeSubmit(error);
      }
      throw error;
    } finally {
      submitGate.settle();
      await submitGate.drain();
    }
  });

const runInlineGuardianLeaf = async ({
  txId,
  attemptId,
  accountId,
  tr,
  delegateTransaction,
  stampStage,
  options,
  onSubmittingStageRecorded,
  onSubmittingStageRetracted,
  onPreSubmitFailure,
  tagUnopenedBeforeSubmit = false
}: {
  txId: string;
  attemptId: string | undefined;
  accountId: string;
  tr: TransactionRequest;
  delegateTransaction: boolean | undefined;
  stampStage: (stage: ITransactionStage, detail?: StageDetail) => Promise<void>;
  options?: Omit<RunGuardianPipelineOptions, 'onSubmitCallReached' | 'onLockEvicted' | 'retractSubmittingStage'>;
  onSubmittingStageRecorded?: () => void;
  onSubmittingStageRetracted?: () => void;
  onPreSubmitFailure?: () => void;
  tagUnopenedBeforeSubmit?: boolean;
}): Promise<TransactionResult> => {
  let inlineSubmittingStageStarted = false;
  let submittingStampInFlight = false;
  let submittingStampCompleted = false;
  let submittingRetracted = false;
  let inlineLockEvicted = false;
  let inlineSubmitCallReached = false;
  let endedPreSubmit = false;
  const wrappedSetStage = async (stage: ITransactionStage, detail?: StageDetail): Promise<void> => {
    if (stage === 'submitting') {
      inlineSubmittingStageStarted = true;
      submittingStampInFlight = true;
      submittingStampCompleted = false;
      submittingRetracted = false;
    }
    try {
      await stampStage(stage, detail);
    } finally {
      if (stage === 'submitting') submittingStampInFlight = false;
    }
    if (stage === 'submitting') {
      submittingStampCompleted = true;
      if (endedPreSubmit) {
        // Lock recovery can return while the detached crossing write is still pending. The catch cannot mark an entry
        // that has not landed yet, so retire it again after the awaited stage stamp creates it, without flipping
        // `submitStageRecorded` on the already-exited caller.
        if (attemptId !== undefined) await markAttemptPreSubmitEnd(txId, attemptId);
      } else {
        onSubmittingStageRecorded?.();
      }
    }
  };
  const retractSubmittingStage = async (): Promise<void> => {
    if (attemptId !== undefined) {
      await retractSubmitCrossing(txId, attemptId, 'proving');
      submittingRetracted = true;
      onSubmittingStageRetracted?.();
    }
    // Keep `inlineSubmittingStageStarted` true: once an inline pass entered 'submitting' and retracted before
    // `onSubmitCallReached`, a direct hold loss before submit must still classify as `inlineSubmitNotReached`.
  };
  try {
    return await runGuardianPipeline(accountId, tr, delegateTransaction, wrappedSetStage, {
      ...options,
      onSubmitCallReached: () => {
        inlineSubmitCallReached = true;
      },
      onLockEvicted: () => {
        inlineLockEvicted = true;
      },
      retractSubmittingStage
    });
  } catch (error) {
    markInsideSubmitLeaf(error);
    const confirmedPreSubmitKill = !inlineSubmitCallReached && isConfirmedKill(error);
    const inlineSubmitNotReached =
      !inlineSubmitCallReached && (inlineSubmittingStageStarted || inlineLockEvicted || confirmedPreSubmitKill);
    if (inlineSubmitNotReached) {
      let preSubmitCleanlyRetired = !submittingStampInFlight;
      if (
        preSubmitCleanlyRetired &&
        (submittingStampCompleted || isPostStampBridgeVeto(error) || hasUnretiredSubmitCrossing(error)) &&
        !submittingRetracted
      ) {
        if (attemptId === undefined) {
          preSubmitCleanlyRetired = false;
        } else {
          try {
            await markAttemptPreSubmitEndOrThrow(txId, attemptId);
            submittingRetracted = true;
            onSubmittingStageRetracted?.();
          } catch {
            preSubmitCleanlyRetired = false;
            if (isPostStampBridgeVeto(error) || hasUnretiredSubmitCrossing(error)) onSubmittingStageRecorded?.();
          }
        }
      }
      // When `inlineLockEvicted` fired while `stampStage('submitting')` is still parked on Dexie,
      // `assertStillHoldingLock` ('before submit') inside `runGuardianPipeline` blocks `submitProven()`,
      // so the Guardian candidate can be safely abandoned without waiting on the parked DB write, while
      // `markKilledBeforeSubmit` remains withheld until crossing retirement is actually confirmed.
      if (preSubmitCleanlyRetired || (submittingStampInFlight && inlineLockEvicted)) {
        endedPreSubmit = true;
        onPreSubmitFailure?.();
      }
      if (preSubmitCleanlyRetired && isKilledPipeline(error)) {
        markKilledBeforeSubmit(error);
      } else if (preSubmitCleanlyRetired && !isKilledPipeline(error)) {
        throw markErrorBeforeSubmit(error);
      }
    } else if (
      tagUnopenedBeforeSubmit &&
      !inlineSubmitCallReached &&
      !inlineSubmittingStageStarted &&
      !inlineLockEvicted &&
      !isKilledPipeline(error) &&
      !isApplyAfterSubmitError(error) &&
      !isIndefiniteSubmitOutcomeError(error)
    ) {
      throw markErrorBeforeSubmit(error);
    }
    throw error;
  }
};

const runStampedWriteLeaf = async <T>(
  txId: string,
  attempt: AttemptContext | undefined,
  leaf: (stamp?: ReturnType<typeof stageStampFor>, submitGate?: SubmitGate) => Promise<T>,
  { gated = true }: { gated?: boolean } = {}
): Promise<T> => {
  if (attempt === undefined) return runWriteLeaf(txId, undefined, writeLeafRunsOffscreen(), () => leaf());
  const stamp = stageStampFor(txId, attempt);
  if (!gated) return runWriteLeaf(txId, attempt, writeLeafRunsOffscreen(), () => leaf(stamp));
  const submitGate = offscreenSubmitGate(stamp, {
    retireCrossing: () => markAttemptPreSubmitEndOrThrow(txId, attempt.attemptId)
  });
  return runGatedWriteLeaf({
    txId,
    attempt,
    offscreen: writeLeafRunsOffscreen(),
    submitGate,
    leaf: () => leaf(stamp, submitGate.gate)
  });
};

/**
 * Reject once {@link OUTGOING_GUARDIAN_DEADLINE_MS} passes without the outgoing
 * guardian answering, with a message the unreachability classifier recognizes.
 *
 * Applied to the switch-guardian arms as a VERDICT - they are the only ones with
 * somewhere better to go, since every other guardian operation needs the operator,
 * so failing it sooner buys nothing - and to the post-failure `abandonCandidate`
 * of EVERY type as a CLEANUP BOUND. The two uses read differently and must not be
 * confused: a timeout on the former is what commits the caller to the direct path,
 * whereas a timeout on the latter is swallowed by its own catch (abandonment is
 * idempotent and best-effort, so a send is never failed by it). The cleanup is
 * bounded regardless of type because it runs inside the FIFO loop's Web Lock,
 * where an unbounded wait stops every account's transactions and disables the
 * stuck-row reaper that would otherwise clean up after it. The abandon retried
 * before a proposal (`releaseUnabandonedCandidate`, #1317) sits inside a switch
 * arm's try too, but it is bounded separately, at PRIOR_CANDIDATE_CHECK_TIMEOUT_MS,
 * and is never a verdict: its timeout is swallowed like the cleanup's.
 *
 * WHY a deadline is needed at all, when the WASM lock has a watchdog and the fetch
 * boundary cuts every Guardian request off at GUARDIAN_REQUEST_TIMEOUT_MS (#312).
 * The service load happens INSIDE `withWasmClientLock`, so an operator that
 * accepts the connection and then goes silent (the wedged-operator outage this
 * whole path exists to escape) holds the lock until that cut-off, and a hold the
 * watchdog evicts instead fails as `WasmClientPoisonedError`, which is
 * deliberately NOT unreachable (it is a local kill), so the fallback never fires
 * and the row fails terminally with no requeue and no Retry. The deadline gives
 * the caller an unreachable verdict whatever the hold does.
 *
 * It runs on running time, like the holds it stays ahead of: an overdue timer fires
 * the moment a frozen WebView resumes, ahead of the answer, and on a switch that
 * verdict is what commits the row to a unilateral on-chain rotation (#2060).
 *
 * The deadline does not cancel the request or release the lock (`GuardianHttpClient`
 * passes no signal), so the abandoned hold runs on until the fetch boundary cuts
 * its request off a minute in. What it changes is that the CALLER gets an
 * unreachable verdict at 30s and commits to the direct path; that path's own
 * `withWasmClientLock` then queues behind the abandoned holder and is admitted
 * once that hold ends. Slow, but it completes.
 *
 * The cold service load and both co-signs also hold the lock across their
 * operator round trip, and take {@link outgoingGuardianHold} as their watchdog
 * ceiling: a silent operator there is evicted at about the deadline, so the
 * direct path is admitted then rather than at the fetch boundary's cut-off. The
 * hot service load and the proposal push keep their own ceilings and the slow
 * path above.
 */
const withOutgoingGuardianDeadline = <T>(run: () => Promise<T>, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const cancelTimer = setRunningTimeout(
      () =>
        reject(new Error(`${what} timed out after ${OUTGOING_GUARDIAN_DEADLINE_MS}ms - treating it as unreachable`)),
      OUTGOING_GUARDIAN_DEADLINE_MS
    );
    // `run()` is invoked here rather than taking a ready promise, so a SYNCHRONOUS
    // throw from it has to be caught: uncaught, it would propagate out of the
    // executor and leave the timer armed, keeping an MV3 service worker awake for
    // 30s past a failure that already settled.
    try {
      run().then(
        value => {
          cancelTimer();
          resolve(value);
        },
        error => {
          cancelTimer();
          reject(error);
        }
      );
    } catch (syncError) {
      cancelTimer();
      reject(syncError);
    }
  });

/**
 * Hand the outgoing guardian the executed switch delta (#1233), so it canonicalizes the switch,
 * releases the account and serves the post-switch state, which the landed reconcile and the
 * background self-heal adopt from. Best-effort and deadline-bounded like the other outgoing-guardian
 * cleanups: a guardian that is down, or already holds a pending delta, must not cost the switch.
 * The outcome is recorded in memory, as the direct path marks `switchedDirectly`, and completion
 * persists it with the row's extraInputs: the reconcile adopts only from a guardian that took the
 * delta inside its deadline, the self-heal re-pushes one that did not, and a discard abandons the
 * proposal's nonce.
 */
const pushSwitchDeltaToOutgoingGuardian = async (
  transaction: ITransaction,
  service: MultisigService,
  proposal: Proposal
): Promise<void> => {
  const switchDeltaPushed = (await service.pushSwitchDeltaBounded(proposal.id)) === 'pushed';
  transaction.extraInputs = {
    ...transaction.extraInputs,
    switchDeltaPushed,
    switchProposalId: proposal.id,
    switchProposalNonce: proposal.nonce
  };
};

/**
 * Abandon the candidate a discarded structural write left on its guardian (#1233), deadline-bounded and
 * best-effort like the other outgoing-guardian cleanups. Safe although the submit resolved: a discarded
 * transaction has left the mempool and never lands, and the guardian refuses the abandon if it did. A failed
 * abandon flags that candidate's record under `accountId`, so the account's next proposal retries it (#1317).
 * The record is there to flag: every caller reaches this after the submit resolved, and `recordLeftCandidate`
 * wrote it, with its proposal's stamps, earlier in the same call stack.
 */
const abandonDiscardedCandidate = async (
  accountId: string,
  service: MultisigService,
  nonce: number,
  proposalId: string | undefined
): Promise<void> => {
  try {
    await withOutgoingGuardianDeadline(
      () => service.abandonCandidate(nonce, proposalId),
      'abandoning the discarded candidate on its guardian'
    );
  } catch (abandonError) {
    console.warn(`[Guardian] could not abandon the discarded candidate at nonce ${nonce}:`, abandonError);
    flagCandidateForAbandon(accountId, nonce);
  }
};

/** How long a landed write with no record verdict waits for the node to show its final commitment. */
export const LANDED_CONFIRM_BOUND_MS = 60_000;
/** The wait before each of those reads. */
export const LANDED_CONFIRM_POLL_MS = 3_000;

/**
 * Hold a landed rotation or threshold update to the node's committed verdict before the reconcile
 * completes it (#1233). The record is read first, after one verdict sync, because only the record can
 * show a discard. The failed apply left no record if it failed at or before writing it and a Pending one
 * otherwise, so that read rarely answers. When it does not and the landed facts carry the executed final
 * commitment, the node's commitment for the account confirms a commit without the record: polled for
 * LANDED_CONFIRM_BOUND_MS from the first read, inside the FIFO loop's processing lock and outside the WASM
 * client lock.
 * Returns only on committed. No id or no verdict throws with nothing abandoned, since the write may
 * still land. A discard abandons the candidate on a cold service, the kind both writes were proposed
 * on, which needs no hot key; a discarded write never lands, so the guardian still accepts the old one.
 * When no cold service can be built, the candidate's record is flagged for the next proposal's retry
 * instead (#1317).
 */
const requireLandedCommit = async (
  tx: ITransaction,
  guardianProvider: GuardianAccountProvider,
  landed: LandedWithoutResult
): Promise<void> => {
  const id = landed.transactionId;
  if (id === undefined) {
    throw new Error(
      `Guardian ${tx.type} was submitted, but its transaction id could not be read, so the node cannot confirm it; not completing it.`
    );
  }
  const deadline = monotonicNowMs() + LANDED_CONFIRM_BOUND_MS;
  let verdict = await didDirectSwitchLand(id);
  const finalCommitment = landed.finalAccountCommitment;
  // The record comes first because only it can show a discard. The node's commitment can confirm a commit
  // without it: the commitment binds the nonce and all storage, so only the executed post-state equals it.
  if (verdict === undefined && finalCommitment !== undefined) {
    verdict = await pollLandedCommit(tx.accountId, id, finalCommitment, deadline);
  }
  if (verdict === true) return;
  if (verdict === undefined) {
    throw new Error(`Guardian ${tx.type} ${id} was submitted, but the node has not confirmed it; not completing it.`);
  }
  const nonce = tx.extraInputs?.proposalNonce;
  const proposalId = tx.extraInputs?.proposalId;
  if (typeof nonce === 'number') {
    try {
      const service = await withOutgoingGuardianDeadline(
        () => buildColdServiceForAccount(tx.accountId, guardianProvider),
        'loading the cold service to abandon a discarded candidate'
      );
      await abandonDiscardedCandidate(
        tx.accountId,
        service,
        nonce,
        typeof proposalId === 'string' ? proposalId : undefined
      );
    } catch (buildError) {
      console.warn(
        `[Guardian] could not build the cold service to abandon the discarded candidate at nonce ${nonce}:`,
        buildError
      );
      flagCandidateForAbandon(tx.accountId, nonce);
    }
  }
  throw new GuardianWriteDiscardedError(`Guardian ${tx.type} ${id} did not land: the node discarded it.`);
};

/**
 * `requireLandedCommit`'s wait for a verdict the first record read did not give: true on committed,
 * false on discarded, undefined at the deadline. Each round reads the record without a sync, since the
 * realm's own sync keeps it current, and caps its wait and its node read to the time left as it began.
 * No round runs after a watchdog eviction of the first read's sync: its ceiling is longer than the bound.
 */
const pollLandedCommit = async (
  accountId: string,
  id: string,
  finalCommitment: string,
  deadline: number
): Promise<boolean | undefined> => {
  for (let remaining = deadline - monotonicNowMs(); remaining > 0; remaining = deadline - monotonicNowMs()) {
    await new Promise(resolve => setTimeout(resolve, Math.min(LANDED_CONFIRM_POLL_MS, remaining)));
    if ((await readChainAccountCommitment(accountId, remaining)) === finalCommitment) return true;
    const verdict = await readLastSyncedVerdict(id);
    if (verdict !== undefined) return verdict;
  }
  return undefined;
};

/**
 * The commit wait of a coordinated structural write, settled on the node's verdict (#1233). `service`'s
 * guardian holds a candidate for `proposal` by now: the switch's pushed delta, or the co-sign's for a
 * rotation or a threshold update.
 *
 * A wait that fails without the node's own discard asks the node once. Committed: return, and the
 * caller completes as after a resolved wait. Discarded: abandon the candidate, then fail. No verdict:
 * fail with the wait's error and abandon nothing, since the write may still land. Unlike the direct
 * path, no verdict never completes: a rotation's completion deletes the old hot key, so completing one
 * that never lands leaves the device without an on-chain signer. A wait the watchdog evicted asks
 * nothing and is the no-verdict arm: it parked the realm's sync, and a verdict sync would join it.
 */
const waitForStructuralCommit = async (
  id: string,
  service: MultisigService,
  proposal: Pick<Proposal, 'id' | 'nonce'>,
  type: ITransactionType,
  accountId: string
): Promise<void> => {
  try {
    await midenClientProxy.waitForTransactionCommit(id);
  } catch (waitError) {
    if (someInCauseChain(waitError, isSyncWatchdogEviction)) throw waitError;
    const discardedAtWait = isTransactionDiscardedError(waitError);
    const landed = discardedAtWait ? false : await didDirectSwitchLand(id);
    if (landed === true) {
      console.warn(
        `Guardian ${type} ${id} is confirmed on chain despite the failed commit wait; completing:`,
        waitError
      );
      return;
    }
    if (landed === undefined) throw waitError;
    await abandonDiscardedCandidate(accountId, service, proposal.nonce, proposal.id);
    throw new GuardianWriteDiscardedError(`Guardian ${type} ${id} did not land: the node discarded it.`, {
      cause: waitError
    });
  }
};

/**
 * One-line description of a classified guardian failure, for the audit field on
 * the row. Length-capped because this is persisted: a wasm trap's message can run
 * to kilobytes, and a row is not the place to keep one. The HTTP status is
 * included when present - it is what the classified verdict turned on, so a
 * later reader can judge whether that verdict was right.
 */
const describeError = (error: unknown): string => {
  const status =
    typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
      ? `HTTP ${error.status}: `
      : '';
  const message = errorMessageParts(error)[0] ?? String(error);
  return `${status}${message}`.slice(0, 300);
};

/**
 * DIRECT on-chain guardian switch - the fallback when the OUTGOING guardian is
 * unreachable. The proposal flow needs the old guardian as a coordination
 * mailbox (service load, proposal push, signature accumulation), but the
 * on-chain `update_guardian` is threshold-2 over the account's OWN keys, so an
 * unreachable old guardian must not be able to strand the account: build the
 * request locally, sign with hot + cold, and drive it through the SAME leaf
 * pipeline + commit-wait + completion as the proposal path. Completion gets an
 * undefined MultisigService and registers on the NEW guardian directly.
 *
 * No `abandonCandidate` on entry, and - unlike the two arms that call it after a
 * pushed proposal (cold co-sign and final co-sign) - that is a limitation rather
 * than a judgement that there is nothing to retract.
 *
 * Most ways to get here genuinely leave nothing behind: no proposal ever reached
 * the old guardian, or one did and that guardian is down anyway, in which case a
 * pending delta on it has no on-chain authority. The remaining case
 * exists only because the outgoing-guardian round trips are now DEADLINE-bounded:
 * `withOutgoingGuardianDeadline` rejects its caller at 30s but does not cancel
 * the request, so a merely SLOW-but-healthy operator can accept the proposal POST
 * after we have already given up on it. That leaves a real pending delta on a
 * live operator.
 *
 * It cannot be retracted from here: `abandonCandidate` needs the candidate nonce,
 * and the nonce was in the response the deadline fired on. The residual is a
 * later COORDINATED switch back to that same operator failing with a 409 that
 * `switch-guardian` cannot requeue through (it is excluded from
 * REQUEUEABLE_ON_PENDING_CONFLICT). Narrow - it needs the user to rotate back to
 * the operator that timed out - and strictly better than the alternative, which
 * is letting a slow operator block the recovery path this function IS.
 */
const generateDirectSwitchGuardianTransaction = async (
  transaction: SwitchGuardianTransaction,
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  guardianProvider: GuardianAccountProvider,
  reason: string
): Promise<void> => {
  const walletAccount = (await guardianProvider.getAccounts()).find(a =>
    sameWalletAccountId(a.publicKey, transaction.accountId)
  );
  if (!walletAccount) {
    throw new Error(`Guardian account ${transaction.accountId} not found in provider`);
  }

  // Mark the row BEFORE anything can fail, in both dexie and the in-memory copy
  // completion reads. The two paths leave different states behind on a partial
  // failure, and the direct one acts on a VERDICT (the outgoing operator is
  // unreachable) that can be wrong - so a row that cannot say which path it took,
  // or why, is not diagnosable after the fact.
  //
  // `switchedDirectly` began as pure audit but is now LOAD-BEARING:
  // `reconcileStructuralApplyFailure` reads it to skip rebuilding a
  // MultisigService from the outgoing guardian, which on this path is the
  // operator the row exists because it could not reach. The in-memory assignment
  // above is what that read consumes, so it stays correct even when the dexie
  // write below fails. `directSwitchReason` remains diagnostic only.
  transaction.extraInputs = {
    ...transaction.extraInputs,
    switchedDirectly: true,
    directSwitchReason: reason
  };
  await Repo.transactions
    .where({ id: transaction.id })
    .modify(row => {
      row.extraInputs = transaction.extraInputs;
    })
    .catch(markError => {
      // Non-fatal: never let it cost the rotation. Both consumers survive losing
      // it - `reconcileStructuralApplyFailure` reads the in-memory copy above, and
      // the in-progress screen falls back to the `signing-locally` stage stamped
      // just below (`isDirectGuardianSwitch`), which is a separate write. It is
      // NOT audit-only, so do not weaken either of those.
      console.warn('[Guardian] could not record the direct-switch marker on the row (non-fatal):', markError);
    });

  // Hot + cold both sign at build time, locally. NOT `signing-proposal`, whose
  // copy tells the user their guardian is signing - on this path no operator is
  // contacted at all, and the reason this path is running is that the outgoing
  // one could not be reached.
  await setTransactionStage(transaction.id, 'signing-locally');
  let tr: TransactionRequest;
  try {
    tr = await createDirectSwitchGuardianRequest(
      walletAccount,
      transaction.extraInputs.newGuardianEndpoint,
      guardianProvider.signWord
    );
  } catch (error) {
    // The build found this device's hot key in no slot of the chain's signer set: another
    // device rotated it out. That is a finding about the ACCOUNT, not
    // about this switch, and the row's failure is the only place it would otherwise
    // surface; persist it so the wallet can say that another device holds the
    // account (`isHotKeyRotatedOut`). Best-effort, then the row fails as before.
    if (isHotKeyRotatedOutError(error)) {
      await guardianProvider
        .markHotKeyRotatedOut?.(walletAccount.publicKey, error.hotPublicKey, error.onChainHotCommitment)
        .catch(markError => {
          console.warn(`[Guardian] could not record that ${walletAccount.publicKey} was rotated out:`, markError);
        });
    }
    throw error;
  }

  await setTransactionStage(transaction.id, 'sending');
  const attempt = attemptContextOf(transaction);
  let result: TransactionResult;
  if (shouldRouteGuardianLeafOffscreen(transaction.type)) {
    // Serialized outside the leaf: a request that cannot serialize never crossed, so it leaves no entry.
    const requestBytes = tr.serialize();
    const stamp = stageStampFor(transaction.id, attempt);
    const submitGate = offscreenSubmitGate(stamp, {
      retractCrossing: () => retractSubmitCrossing(transaction.id, attempt.attemptId, 'sending'),
      retireCrossing: () => markAttemptPreSubmitEndOrThrow(transaction.id, attempt.attemptId)
    });
    result = await runGatedWriteLeaf({
      txId: transaction.id,
      attempt,
      offscreen: true,
      submitGate,
      leaf: () =>
        dispatchGuardianPipeline(
          transaction.accountId,
          requestBytes,
          transaction.delegateTransaction,
          signCallback,
          stamp,
          undefined,
          submitGate.gate
        )
    });
  } else {
    result = await runInlineGuardianLeaf({
      txId: transaction.id,
      attemptId: attempt.attemptId,
      accountId: transaction.accountId,
      tr,
      delegateTransaction: transaction.delegateTransaction,
      stampStage: stageStampFor(transaction.id, attempt),
      tagUnopenedBeforeSubmit: isSepoliaBurn(transaction),
      options: {
        shortfallContext: { consumeNoteCount: 'not_applicable' }
      }
    });
  }

  await runLandedTail(transaction, result, async () => {
    // Same commit-wait as the proposal path: the new guardian must be seeded
    // with the POST-switch state, so registration only runs after inclusion.
    //
    // A DISCARD is the clean case: the node has ruled that the rotation provably
    // did not happen, so persisting the new endpoint and reporting "Guardian
    // switched" would be a lie the user acts on, and it would hand the account to
    // an operator with no on-chain authority over it. Fail the row and leave the
    // vault naming the guardian that still holds the account.
    //
    // An INDETERMINATE failure is the hard one, because BOTH answers are unsafe.
    // Skipping completion strands the vault on the operator this path exists
    // because it cannot reach, and the row is terminal (`switch-guardian` is
    // excluded from requeue and from Retry) so nothing retries. Completing anyway
    // risks pointing the vault at an operator the chain never installed - a state
    // with no symptom and no self-repair (see `didDirectSwitchLand`).
    //
    // So do not choose between them on a guess: ASK THE NODE whether it committed
    // or discarded this transaction. Only when the node has no verdict - still
    // pending, or no record at all - does this fall back to completing on no
    // evidence, which is the lesser of the two harms: it at least leaves a
    // reachable operator and a row whose audit fields say what happened. Note this
    // asks about the TRANSACTION, not the account: `apply()` has already written
    // the rotation into the local store, so an account read here would only ever
    // confirm the wallet's own optimistic write (see `didDirectSwitchLand`).
    const id = readTailTransactionId(transaction, result);
    const discardedMessage =
      `Direct guardian switch ${id} did not land: the node discarded it. ` +
      'Leaving the stored guardian endpoint untouched.';
    await stampPostSubmitStage(transaction.id, 'confirming');
    let commitConfirmed = true;
    try {
      await midenClientProxy.waitForTransactionCommit(id);
    } catch (waitError) {
      if (isTransactionDiscardedError(waitError)) {
        throw new GuardianWriteDiscardedError(discardedMessage, { cause: waitError });
      }
      commitConfirmed = false;
      console.warn(
        `Direct guardian switch ${id} was submitted but its commit wait failed without a verdict; ` +
          'asking the node whether the TRANSACTION committed or was discarded:',
        waitError
      );
    }

    // Distinct from `!commitConfirmed`: the commit WAIT failing is routine and is
    // very often resolved by the node read below. This is the residue - submitted,
    // and no evidence either way. It rides to the receipt so the success screen
    // stops asserting a confirmation nothing established.
    let commitUnconfirmed = false;
    if (!commitConfirmed) {
      // Asked after an evicted wait too (#1233): the wait's hold was its own, the submit already
      // resolved, the finalize holds this node anyway, and this is the only discard check. The
      // verdict's own sync reads nothing after a watchdog eviction of its sync (`syncBeforeVerdict`).
      const landed = await didDirectSwitchLand(id);
      if (landed === false) throw new GuardianWriteDiscardedError(discardedMessage);
      commitUnconfirmed = landed === undefined;
      console.warn(
        landed === true
          ? `Direct guardian switch ${id} is confirmed on chain despite the failed commit wait; finalizing.`
          : `Direct guardian switch ${id} could not be confirmed on chain either; finalizing anyway so the account ` +
              'is not stranded on the unreachable operator.'
      );
    }

    await completeSwitchGuardianTransaction(transaction, result, undefined, guardianProvider, commitUnconfirmed);
    await stampPostSubmitStage(transaction.id, 'complete');
  });
};

/**
 * `generateGuardianTransaction`, rebuilding a replace-hot-key rotation once when the
 * node refused it for a superseded initial account commitment (#904). One rebuild: a
 * first refusal comes from state adopted before the old device's last transaction
 * settled, or from that transaction settling between a build's state read and its
 * proposal; a second means the guardian itself is behind the chain, which no rebuild
 * fixes. The refusal is an admission verdict, the submit catch has already abandoned
 * the refused candidate (its 409 is then waited out by the rebuild's own proposal
 * retry), and the rebuild proposes the key the first run persisted
 * (`resolveRotationHotKey`), so even a misread refusal of a rotation that did land
 * rebuilds to the same signer set. The Guardian's `commitment_mismatch` on the push is
 * the same verdict one step earlier and shares the one rebuild: it refuses before writing
 * a candidate, and the push runs only after the key is persisted and stamped on the row.
 */
/** How a failed swap step is recorded, read from the error on the device; none of its text is sent. */
const swapStepOutcome = (error: unknown): DiagnosticStepOutcome => {
  if (isLockedError(error)) return 'locked';
  if (isKilledPipeline(error)) return 'aborted';
  return classifyError(error) === 'timeout' ? 'timeout' : 'failed';
};

const swapStep = <T>(step: DiagnosticStep, run: () => Promise<T>): Promise<T> =>
  withOperationStep('swap', step, run, swapStepOutcome);

// When this attempt's swap proposal was created, so the steps after it are recorded as one when the attempt ends.
const swapProposalCreatedAt = new WeakMap<ITransaction, number>();

const endSwapAttempt = (transaction: ITransaction, error?: unknown): void => {
  if (transaction.type !== 'swap') return;
  const createdAt = swapProposalCreatedAt.get(transaction);
  swapProposalCreatedAt.delete(transaction);
  if (createdAt !== undefined) {
    const outcome = error === undefined ? 'ok' : swapStepOutcome(error);
    logOperationStep('swap', 'proposal_execute', outcome, performance.now() - createdAt);
  }
};

const generateGuardianTransactionOnFreshState = async (
  transaction: ITransaction,
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  guardianProvider: GuardianAccountProvider
): Promise<void> => {
  const claimPacketSlots = transaction.type === 'consume' ? claimPacketSlotsOf(transaction) : undefined;
  if (claimPacketSlots && claimPacketSlots.length > 0) {
    const isReclaim = claimPacketSlots.every(slot => slot.isReclaim === true);
    if (!isReclaim && transaction.delegateTransaction === true) {
      throw new ClaimPacketDelegationForbiddenError();
    }
    let cachedService: MultisigService | undefined;
    try {
      await runWithClaimPacketSlotRetry(
        transaction,
        claimPacketSlots,
        isReclaim,
        (currentSlots, secretBytes32) =>
          generateGuardianTransaction(transaction, signCallback, guardianProvider, {
            slots: currentSlots,
            secretBytes32,
            cachedService,
            onServiceResolved: resolved => {
              cachedService = resolved;
            }
          }),
        () => clearClaimPacketRequestBytesIfNeeded(transaction)
      );
    } finally {
      clearClaimPacketRequestBytesIfNeeded(transaction);
    }
    return;
  }
  try {
    await generateGuardianTransaction(transaction, signCallback, guardianProvider);
    endSwapAttempt(transaction);
  } catch (error) {
    endSwapAttempt(transaction, error);
    const guardianRefused = isGuardianCommitmentMismatch(error);
    if (transaction.type !== 'replace-hot-key' || !(isStaleInitialCommitmentError(error) || guardianRefused)) {
      throw error;
    }
    console.warn(
      `[Guardian] replace-hot-key refused by the ${guardianRefused ? 'Guardian' : 'node'} as built on superseded ` +
        `account state; rebuilding on fresh state with the same key: ${describeError(error)}`
    );
    await generateGuardianTransaction(transaction, signCallback, guardianProvider);
  }
};

/**
 * The hot key a replace-hot-key row installs. Minted on the row's first run and, once
 * persisted, read back from `extraInputs.newHotPublicKey` by any later run of the same
 * row (a stale-state rebuild, or the requeue that follows a sign refused by a locked
 * vault), so a run that starts after the persist never mints a second hardware key.
 * `mintedKey` is set only when this call minted; the caller persists it once its
 * proposal exists.
 */
const resolveRotationHotKey = async (
  rTx: ReplaceHotKeyTransaction,
  scheme: 'ecdsa' | 'falcon'
): Promise<{ commitmentHex: string; mintedKey?: GeneratedHotKey }> => {
  const persisted = rTx.extraInputs?.newHotPublicKey;
  if (persisted) {
    return {
      commitmentHex:
        scheme === 'falcon'
          ? await commitmentFromPublicKeyHex(persisted, scheme)
          : await commitmentFromPublicKeyHex(persisted)
    };
  }
  const mintedKey = scheme === 'falcon' ? await generateHotKey(scheme) : await generateHotKey();
  return { commitmentHex: mintedKey.commitmentHex, mintedKey };
};

/** The longest time the landed-add check waits for the node's commitment of the account. */
const OWN_ADD_COMMITMENT_READ_MS = 15_000;

/**
 * True when the committed state of the account holds the key that an earlier run of this add row saved
 * (`extraInputs.newHotPublicKey`) as a signer: the add landed, and only its completion did not run (for example, the
 * browser closed during the post-commit re-register, and the row ran again after the restart).
 *
 * Only an add row with a saved key qualifies. A key that this run mints cannot be on chain, and a replace or a revoke
 * row is not changed. Membership is by commitment, never by slot. The local copy can hold a transaction that the node
 * did not commit yet, so the local copy proves nothing alone: its commitment must be the node's commitment for the
 * account, which binds every storage slot and so the signer set. When the node does not answer, the answer is false,
 * and the row proposes as before.
 *
 * The account read and the commitment are in one hold, with the ownership check after the read. The node read takes
 * no lock. No catch is added: a trap or a kill leaves as itself, so the lock retires the client.
 */
const ownAddLanded = async (rTx: ReplaceHotKeyTransaction, accountPublicKey: string): Promise<boolean> => {
  const savedKey = rTx.extraInputs?.newHotPublicKey;
  if (rTx.extraInputs?.mode !== 'add' || rTx.extraInputs.revokedSignerCommitment || !savedKey) return false;
  const commitmentHex = await commitmentFromPublicKeyHex(savedKey);
  const localCommitment = await withWasmClientLock(
    async hold => {
      const account = await midenClientProxy.getAccount(accountPublicKey);
      assertWasmHoldCurrent(hold, 'add-hot-key landed check: after the account read');
      if (!account || !hasSignerCommitment(account, commitmentHex)) return undefined;
      return account.to_commitment().toHex();
    },
    { label: 'add-hot-key-landed-read' }
  );
  if (localCommitment === undefined) return false;
  const chainCommitment = await readChainAccountCommitment(accountPublicKey, OWN_ADD_COMMITMENT_READ_MS);
  return chainCommitment !== undefined && sameCommitment(chainCommitment, localCommitment);
};

const completeOwnLandedAddIfConfirmed = async (
  rTx: ReplaceHotKeyTransaction,
  accountPublicKey: string,
  guardianProvider: GuardianAccountProvider
): Promise<boolean> => {
  if (!(await ownAddLanded(rTx, accountPublicKey))) return false;
  console.warn(`[Guardian] add-hot-key ${rTx.id}: its key is already a committed signer; completing the landed add`);
  await completeReplaceHotKeyTransaction(rTx, undefined, guardianProvider);
  return true;
};

/**
 * How long after its proposal a candidate's abandon may still be retried (#1317): one Guardian hold less one request
 * timeout. A retried abandon is keyed only by nonce, so it must not reach the Guardian after the Guardian released the
 * candidate it targets, and a request sent before this ends is cut off by the fetch boundary before the hold does,
 * unless a freeze crosses it: that deadline is running time (#2060) and the Guardian's hold is not, so on mobile a
 * request the platform delivers on resume can still land after the release.
 */
const ABANDON_RETRY_WINDOW_MS = GUARDIAN_CANDIDATE_HOLD_MS - GUARDIAN_REQUEST_TIMEOUT_MS;

/** The two clocks' readings for the proposal that creates a candidate, as its record carries them (#1317). */
type ProposalStamps = Pick<GuardianCandidate, 'proposedAt' | 'proposedAtMono'>;

/**
 * A candidate's age (#1317): the larger of its two clocks' elapsed times since the proposal, so neither a wall clock
 * set back (the monotonic one keeps counting) nor device sleep (the wall clock keeps counting) can shrink it.
 */
const proposalAgeMs = (stamps: ProposalStamps): number =>
  Math.max(Date.now() - stamps.proposedAt, monotonicNowMs() - stamps.proposedAtMono);

/**
 * Retry, before the account's next proposal, the abandon a failed Guardian write could not get through (#1317): until
 * the Guardian takes it, that write's candidate holds the account for the Guardian's whole hold, about eighteen minutes.
 * Taken, the record turns plain, so the settlement gate (or a structural write's 409 retry) waits out the Guardian's
 * quarantine; refused for any reason, it stays for the next attempt and the proposal goes ahead. A record from another
 * Guardian (a switch since) is dropped unasked. A mark whose candidate is ABANDON_RETRY_WINDOW_MS old turns plain
 * unretried: the Guardian has released that candidate itself, or will before an abandon sent now could arrive, and an
 * abandon at its nonce could only reach another device's live candidate on the account. The age is the larger of the
 * two clocks' elapsed times since the proposal: a wall clock set back cannot shrink it, since the monotonic one keeps
 * counting, and neither can device sleep, since the wall clock keeps counting. Never throws: a cleanup must not fail
 * the write it precedes. Bounded at PRIOR_CANDIDATE_CHECK_TIMEOUT_MS, since it runs inside the FIFO loop's Web Lock:
 * the bound cancels nothing and the next proposal retries idempotently, so a shorter one than the outgoing deadline
 * loses nothing and shortens each stall against a silent Guardian.
 */
const releaseUnabandonedCandidate = async (transaction: ITransaction, service: MultisigService): Promise<void> => {
  const accountId = canonicalWalletAccountId(transaction.accountId);
  const prior = getGuardianCandidate(accountId);
  const gen = getGuardianCandidateGen(accountId);
  if (prior === undefined) {
    recordCandidateAbandonOutcome(transaction, 'no_prior_candidate', gen);
    return;
  }
  if (prior.abandon !== true) {
    recordCandidateAbandonOutcome(transaction, 'abandon_not_marked', gen);
    return;
  }
  if (!sameGuardianEndpoint(prior.endpoint, service.guardianEndpoint)) {
    recordCandidateAbandonOutcome(transaction, 'other_endpoint', gen);
    clearGuardianCandidate(accountId, prior.nonce);
    return;
  }
  const plain: GuardianCandidate = {
    endpoint: prior.endpoint,
    nonce: prior.nonce,
    ...(prior.proposalId === undefined ? {} : { proposalId: prior.proposalId }),
    proposedAt: prior.proposedAt,
    proposedAtMono: prior.proposedAtMono
  };
  const age = proposalAgeMs(prior);
  if (age >= ABANDON_RETRY_WINDOW_MS) {
    recordGuardianCandidate(accountId, plain, { sameCandidate: true });
    recordCandidateAbandonOutcome(transaction, 'abandon_window_expired', gen);
    return;
  }
  try {
    await withTimeout(
      service.abandonCandidate(prior.nonce, prior.proposalId),
      PRIOR_CANDIDATE_CHECK_TIMEOUT_MS,
      'retrying the abandon of a failed write on its guardian'
    );
  } catch (abandonError) {
    recordCandidateAbandonOutcome(transaction, 'abandon_failed', gen);
    console.warn(`[Guardian] could not abandon candidate ${prior.nonce} yet; proposing anyway:`, abandonError);
    return;
  }
  recordCandidateAbandonOutcome(transaction, 'abandon_succeeded', gen);
  console.warn(`[Guardian] abandoned candidate ${prior.nonce}, which a failed write had left on its Guardian`);
  // A later write may have recorded its own candidate meanwhile, and that one stands.
  if (getGuardianCandidate(accountId) === prior) {
    recordGuardianCandidate(accountId, plain, { sameCandidate: true });
  }
};

/**
 * The settlement gate (#312). This realm's lock on the account ends at submit, not when the Guardian settles the
 * delta, so the next proposal usually met a pending-delta 409. Before a value-moving proposal, ask the Guardian about
 * the candidate the last write here left: still a candidate throws GuardianBackpressureError, which requeues the row
 * before any proposal work; settled forgets it; no answer lets the POST and its 409 decide, and keeps the record so
 * the next attempt asks again. A record from another Guardian (a switch since) is dropped unasked.
 */
const assertPriorCandidateSettled = async (transaction: ITransaction, service: MultisigService): Promise<void> => {
  const accountId = canonicalWalletAccountId(transaction.accountId);
  const prior = getGuardianCandidate(accountId);
  if (prior === undefined) return;
  if (!sameGuardianEndpoint(prior.endpoint, service.guardianEndpoint)) {
    clearGuardianCandidate(accountId, prior.nonce);
    return;
  }
  const state = await service.priorCandidateState(prior.nonce);
  if (state === 'candidate') throw new GuardianBackpressureError(accountId, prior.nonce);
  if (state === 'settled') clearGuardianCandidate(accountId, prior.nonce);
};

/**
 * Settle a claim that failed at its proposal because another device of the account has the note (multi-device).
 * Returns true when the row is settled here: removed, or put back in the queue to ask again. False leaves the row
 * to the arms after this one, with its own error.
 *
 * Two failures arrive here:
 *
 * - `ClaimStartedElsewhereError`: the gate saw the pending claim of another device. The row is removed.
 * - The multisig client's `ConsumeNoteNotAuthenticatedError` or the SDK's `request_note_consumed` error: the note is
 *   already consumed. The local store does not say who consumed it (a sender can take a note back), so the row is
 *   removed only when the Guardian's canonical history names every such note as an input of this account, which shows
 *   that the account holds the assets. The Guardian makes a delta canonical some seconds after its transaction lands,
 *   so a claim with no such evidence waits in the queue until `claimedElsewhereCheckUntil` and then fails with its
 *   own error.
 *
 * Every read here can fail, and a failed read settles nothing.
 */
const settleClaimMadeElsewhere = async (
  transaction: ITransaction,
  error: unknown,
  currentRow: ITransaction | undefined,
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  guardianProvider: GuardianAccountProvider,
  candidateAbandon?: CandidateAbandonState
): Promise<boolean> => {
  if (!isClaimRowEligibleForElsewhere(currentRow, transaction.attemptId)) {
    try {
      if (transaction.type === 'consume' && !(error instanceof ClaimStartedElsewhereError)) {
        const family = classifyProposalCreateRejection(error);
        if (family === 'consume_note_authentication' || family === 'request_note_consumed') {
          annotateClaimElsewhereDiagnostics(error, { claimElsewhereExit: 'ineligible_row' });
        }
      }
    } catch {}
    return false;
  }
  if (error instanceof ClaimStartedElsewhereError) {
    const removed = await removeClaimMadeElsewhere(transaction.id, transaction.attemptId);
    if (removed) console.warn(`[Guardian] removed claim ${transaction.id}: another device started it`);
    return removed;
  }
  if (classifyProposalCreateRejection(error) !== 'consume_note_authentication' && !isRequestNoteConsumedError(error)) {
    return false;
  }
  let evidence: 'none' | 'claimed' | 'not-named-yet' = 'none';
  let noteState: ClaimElsewhereNoteState = 'unavailable';
  let historyState: ClaimElsewhereHistoryState = 'unavailable';
  let hasNoteIds = false;
  try {
    const noteIds = claimNoteIdsOf(currentRow);
    hasNoteIds = noteIds.length > 0;
    const consumed = await notesConsumedOutsideClient(noteIds, observed => {
      noteState = observed;
    });
    if (consumed.length > 0) {
      const service = await getOrCreateMultisigService(transaction.accountId, guardianProvider);
      let historyRead: ClaimedNotesHistoryRead | undefined;
      const claimed = await service.notesClaimedByAccount(observed => {
        historyRead = observed;
      });
      const missingHistoryStates: Record<ClaimedNotesHistoryRead, ClaimElsewhereHistoryState> = {
        read_timeout: 'read_timeout',
        read_error: 'read_error',
        decode_warning: 'read_error',
        page_truncated: 'read_error',
        complete: 'read_error'
      };
      const unlistedHistoryStates: Record<ClaimedNotesHistoryRead, ClaimElsewhereHistoryState> = {
        read_timeout: 'unavailable',
        read_error: 'unavailable',
        decode_warning: 'decode_warning_unlisted',
        page_truncated: 'page_truncated_unlisted',
        complete: 'complete_unlisted'
      };
      if (claimed === undefined) {
        historyState = historyRead === undefined ? 'read_error' : missingHistoryStates[historyRead];
      } else {
        historyState = historyRead === undefined ? 'unavailable' : unlistedHistoryStates[historyRead];
      }
      const named = claimed !== undefined && [...claimNoteKeys(consumed)].every(noteKey => claimed.has(noteKey));
      evidence = named ? 'claimed' : 'not-named-yet';
    }
  } catch (readError) {
    // The lock retired a trap in the note read before it came here. Nothing below calls the client again.
    console.warn(`[Guardian] could not check whether another device made claim ${transaction.id}`, readError);
    annotateClaimElsewhereDiagnostics(error, { claimElsewhereExit: 'read_error' });
    return false;
  }
  switch (evidence) {
    case 'none':
      annotateClaimElsewhereDiagnostics(
        error,
        hasNoteIds
          ? { claimElsewhereExit: 'not_consumed_external', claimElsewhereNoteState: noteState }
          : { claimElsewhereExit: 'no_note_ids' }
      );
      return false;
    case 'claimed': {
      const removed = await removeClaimMadeElsewhere(transaction.id, transaction.attemptId);
      if (removed) console.warn(`[Guardian] removed claim ${transaction.id}: another device claimed its notes`);
      else annotateClaimElsewhereDiagnostics(error, { claimElsewhereExit: 'remove_lost_race' });
      return removed;
    }
    case 'not-named-yet': {
      const requeueOutcome: { exit: 'requeue_lost_race' | 'deadline_exhausted' | 'unavailable' } = {
        exit: 'unavailable'
      };
      const requeued = await Repo.db.transaction('rw', Repo.transactions, async () => {
        const latest = await Repo.transactions.get(transaction.id);
        if (!isClaimRowEligibleForElsewhere(latest, transaction.attemptId)) {
          requeueOutcome.exit = 'requeue_lost_race';
          return undefined;
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const deadline = latest.claimedElsewhereCheckUntil ?? nowSec + CLAIMED_ELSEWHERE_CHECK_SEC;
        // Room for the next attempt to run before the deadline, as the unauthorized arm requires.
        if (nowSec + PENDING_CONFLICT_REQUEUE_COOLDOWN_SEC >= deadline) {
          requeueOutcome.exit = 'deadline_exhausted';
          return undefined;
        }
        console.warn(
          `[Guardian] the notes of claim ${transaction.id} are consumed and the Guardian's history does not name ` +
            `them yet - asking again in ${PENDING_CONFLICT_REQUEUE_COOLDOWN_SEC}s`
        );
        return requeueTransactionForRetry(
          transaction.id,
          transaction.type,
          'creating-proposal',
          PENDING_CONFLICT_REQUEUE_COOLDOWN_SEC,
          'guardian_backpressure',
          {
            claimedElsewhereCheckUntil: deadline,
            guardianBusy: true,
            backpressureReason: 'claim_history_pending',
            ...candidateAbandonExtra(candidateAbandon)
          }
        );
      });
      if (requeued === undefined) {
        annotateClaimElsewhereDiagnostics(
          error,
          requeueOutcome.exit === 'deadline_exhausted'
            ? { claimElsewhereExit: 'deadline_exhausted', claimElsewhereHistoryState: historyState }
            : { claimElsewhereExit: requeueOutcome.exit }
        );
        return false;
      }
      scheduleRequeueWake(
        transaction.id,
        requeueWakeDelayMs(requeued, Date.now() + MAX_REQUEUE_WAKE_LIFETIME_MS),
        signCallback,
        guardianProvider
      );
      return true;
    }
  }
};

/**
 * Remember the candidate a Guardian write left on its Guardian, for the next proposal's settlement gate (#312): one
 * whose submit resolved, or one the leaf kept for the node's verdict, whose release reads these stamps (#1081). Every
 * Guardian write whose submit resolved records, structural ones included, so a send after a rotation waits for the
 * rotation's delta too. `proposalStamps` are the caller's, taken before its proposal (#1317). Only the keep passes
 * `attemptId`, the keeping attempt's, which the release must find on the record before it abandons that nonce.
 */
const recordLeftCandidate = (
  transaction: ITransaction,
  service: MultisigService,
  proposal: Proposal,
  proposalStamps: ProposalStamps,
  attemptId?: string
): void =>
  recordGuardianCandidate(canonicalWalletAccountId(transaction.accountId), {
    endpoint: service.guardianEndpoint,
    nonce: proposal.nonce,
    proposalId: proposal.id,
    ...proposalStamps,
    ...(attemptId === undefined ? {} : { attemptId })
  });

/**
 * Keep the candidate this attempt's proposal leaves on its Guardian on the row too (#1666), for the startup sweep:
 * the record that would abandon it after a failure lives in this process, and a process killed before its submit left
 * the account held for the Guardian's whole hold. Best-effort like a stage stamp: a lost write only waits that out.
 */
const persistGuardianCandidate = async (
  transaction: ITransaction,
  service: MultisigService,
  proposal: Proposal,
  proposalStamps: ProposalStamps
): Promise<void> => {
  const attemptId = transaction.attemptId;
  if (attemptId === undefined) return;
  const candidate = {
    endpoint: service.guardianEndpoint,
    nonce: proposal.nonce,
    proposalId: proposal.id,
    proposedAt: proposalStamps.proposedAt,
    attemptId
  };
  try {
    await Repo.transactions.where({ id: transaction.id }).modify(tx => {
      tx.guardianCandidate = candidate;
    });
  } catch (error) {
    console.warn(`[Guardian] could not keep candidate ${proposal.nonce} on transaction ${transaction.id}:`, error);
  }
};

/**
 * Drop the candidate this attempt kept on its row before its abandon goes out (#1666): once the Guardian takes it, a
 * later process's startup sweep must not send it again, since that nonce may by then be another write's. A death
 * between the two only waits the hold out.
 */
const forgetPersistedCandidate = async (transaction: ITransaction, nonce: number): Promise<void> => {
  const attemptId = transaction.attemptId;
  try {
    await Repo.transactions.where({ id: transaction.id }).modify(tx => {
      const kept = tx.guardianCandidate;
      if (kept !== undefined && kept.attemptId === attemptId && kept.nonce === nonce) delete tx.guardianCandidate;
    });
  } catch (error) {
    console.warn(`[Guardian] could not drop candidate ${nonce} from transaction ${transaction.id}:`, error);
  }
};

/**
 * Remember a candidate whose transaction never landed and whose best-effort abandon failed, so the account's next
 * proposal retries the abandon (#1317) instead of meeting that candidate until its Guardian's hold expires. Stamped
 * with the caller's `proposalStamps`, not the failure's time: the hold began at the proposal.
 */
const recordUnabandonedCandidate = (
  accountId: string,
  service: MultisigService,
  proposal: Pick<Proposal, 'id' | 'nonce'>,
  proposalStamps: ProposalStamps
): void =>
  recordGuardianCandidate(canonicalWalletAccountId(accountId), {
    endpoint: service.guardianEndpoint,
    nonce: proposal.nonce,
    proposalId: proposal.id,
    ...proposalStamps,
    abandon: true
  });

/**
 * The signing-time effect check (#2147), on the summary the hot key would sign. The candidate is already on the row,
 * written at `creating-proposal` before this check, so a process death during the fee lookup or the summary lock
 * leaves it for the startup sweep. On any failure that candidate is forgotten and then abandoned under the outgoing
 * deadline, as after a pre-submit failure, and flagged for the next proposal's retry when that abandon fails (#1317).
 * The check's error is rethrown as it is.
 */
const assertProposalEffectBeforeSigning = async (
  transaction: ITransaction,
  service: MultisigService,
  proposal: Proposal,
  proposalStamps: ProposalStamps
): Promise<void> => {
  try {
    await assertProposalEffectApproved(transaction, proposal.txSummary);
  } catch (error) {
    try {
      // Forgotten before the abandon goes out, as on a failed submission: once the Guardian takes the nonce, a
      // later process's startup sweep must not send it again.
      await forgetPersistedCandidate(transaction, proposal.nonce);
      await withOutgoingGuardianDeadline(
        () => service.abandonCandidate(proposal.nonce, proposal.id),
        'abandoning a guardian candidate whose effect was refused'
      );
    } catch (abandonError) {
      console.error('Failed to abandon a refused Guardian candidate', { nonce: proposal.nonce, error: abandonError });
      recordUnabandonedCandidate(transaction.accountId, service, proposal, proposalStamps);
    }
    throw error;
  }
};

const runProposeRebased = (
  service: MultisigService,
  transaction: ITransaction,
  requestBytes: Uint8Array,
  proposalType: string,
  approvalExpirationDelta?: number
): Promise<Proposal> => {
  const proposalStamps: ProposalStamps = { proposedAt: Date.now(), proposedAtMono: monotonicNowMs() };
  return proposeRebased(service, transaction, requestBytes, proposalType, approvalExpirationDelta, async proposal => {
    try {
      await withOutgoingGuardianDeadline(
        () => service.abandonCandidate(proposal.nonce, proposal.id),
        'abandoning a rebased guardian candidate whose request could not be persisted'
      );
    } catch (abandonError) {
      console.error('Failed to abandon a rebased Guardian candidate', { nonce: proposal.nonce, error: abandonError });
      recordUnabandonedCandidate(transaction.accountId, service, proposal, proposalStamps);
    }
  });
};

/**
 * Flag the record of a candidate whose abandon failed or could not even be attempted, so the account's next
 * proposal retries it (#1317). Only the record of that nonce: a later write's record is kept. The record keeps
 * its proposal's stamps, so the retry window still closes where the Guardian's hold does.
 */
const flagCandidateForAbandon = (accountId: string, nonce: number): void => {
  const key = canonicalWalletAccountId(accountId);
  const recorded = getGuardianCandidate(key);
  if (recorded?.nonce === nonce) recordGuardianCandidate(key, { ...recorded, abandon: true });
};

/**
 * The reconciler's release of a candidate the Guardian leaf kept for the node's verdict (#1081): a cold service, which
 * needs no hot key, built under the outgoing-guardian deadline as `requireLandedCommit` builds its abandon, then the
 * abandon under the same deadline. The poll reads the same service, so it asks the Guardian that took the abandon, and
 * cuts each read off at the caller's time left or the outgoing deadline, whichever comes first.
 *
 * It only reads the record and never writes it, so not `abandonDiscardedCandidate`, whose failure flags the record at
 * the nonce. While the release checks and sends, the kept candidate still holds its nonce at the Guardian, so no write
 * can have taken it; the hazard is a write after the abandon. This runs from the sync lap, outside the account's
 * Guardian lock, and when the Guardian took the abandon but the answer was lost or cut off, a write that skips the
 * settlement gate (a structural type, a bridged send) can propose at the freed nonce while the old record stands and
 * end without recording its own (a poison eviction, #1317's mark gate after a crossing). Any mark, even on the very
 * record this release checked, would then have #1317's retry abandon that write's live candidate. So a failed abandon
 * returns no poll and leaves the record and the entry's `candidateKept` as they were: the record's settlement gate and
 * Retry's hold wait out the Guardian's own discard, which the abandon window already bounds.
 *
 * An abandon is keyed only by nonce, so it is sent only while this realm's record is still the one the entry's
 * attempt kept, at that nonce, and younger than ABANDON_RETRY_WINDOW_MS: past that the Guardian has released it, or
 * will before the abandon arrives, and a later write may hold the nonce. The record's identity, not its time, tells it
 * from a later write's at the same nonce: an attempt can outlive the Guardian's own discard while it proves and be kept
 * after the nonce was freed, and the next write can propose that nonce within the same second. With no such record
 * (another realm, a restart that found the row already ended, another write's record) nothing is sent, and Retry's
 * hold, counted from `capturedAt`, outlasts the Guardian's own discard. The startup sweep restores the record of a
 * crossed attempt it ends (`handBackInterruptedCandidate`), so a relaunch can release that one (#2060).
 */
export const guardianCandidateRelease = (guardianProvider: GuardianAccountProvider): CandidateRelease => {
  const releasable = (accountId: string, nonce: number, attemptId: string): GuardianCandidate | undefined => {
    const record = getGuardianCandidate(canonicalWalletAccountId(accountId));
    if (record?.nonce !== nonce || record.attemptId !== attemptId) return undefined;
    return proposalAgeMs(record) < ABANDON_RETRY_WINDOW_MS ? record : undefined;
  };
  return {
    abandon: async (accountId, nonce, attemptId) => {
      if (releasable(accountId, nonce, attemptId) === undefined) {
        console.warn(`[Guardian] not releasing kept candidate ${nonce}: no record of its keep inside its window`);
        return undefined;
      }
      let service: MultisigService;
      try {
        service = await withOutgoingGuardianDeadline(
          () => buildColdServiceForAccount(accountId, guardianProvider),
          'loading the cold service to release a kept candidate'
        );
      } catch (buildError) {
        console.warn(
          `[Guardian] could not build the cold service to release the kept candidate at nonce ${nonce}:`,
          buildError
        );
        return undefined;
      }
      // Checked again as the abandon leaves: the build can take the whole outgoing deadline, and a switch since the
      // keep leaves the candidate on another Guardian than the one this service reaches.
      const record = releasable(accountId, nonce, attemptId);
      if (record === undefined || !sameGuardianEndpoint(record.endpoint, service.guardianEndpoint)) return undefined;
      let ticket: AbandonTicket;
      try {
        ticket = await withOutgoingGuardianDeadline(
          () => service.abandonCandidate(nonce, record.proposalId),
          'abandoning a kept candidate on its guardian'
        );
      } catch (abandonError) {
        // No mark, not even on this record: the Guardian may have taken the abandon, and a write may since have
        // proposed at the freed nonce without recording it, whose live candidate #1317's retry would then abandon.
        console.warn(
          `[Guardian] could not abandon the kept candidate at nonce ${nonce}; leaving it to its Guardian's discard:`,
          abandonError
        );
        return undefined;
      }
      return {
        status: timeoutMs =>
          withTimeout(
            service.abandonStatus(nonce, ticket),
            Math.min(timeoutMs, OUTGOING_GUARDIAN_DEADLINE_MS),
            'reading the release of a kept candidate'
          )
      };
    }
  };
};

/**
 * Generate a transaction for a Guardian account using the MultisigService.
 * Routes the transaction through MultisigService proposal methods.
 */
const generateGuardianTransaction = async (
  transaction: ITransaction,
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  guardianProvider: GuardianAccountProvider,
  claimPacketAttempt?: {
    slots: readonly IConsumeClaimPacketLink[];
    secretBytes32: Uint8Array | undefined;
    cachedService?: MultisigService;
    onServiceResolved?: (service: MultisigService) => void;
  }
): Promise<void> => {
  // Gate ordinary guardian-signed ops while the stored endpoint is untrustworthy.
  // 'switch-guardian' is exempt: it's the deliberate, user-initiated provider
  // change (GuardianSettings) and must stay available as a manual recovery path.
  // The primary recovery mechanisms - resolveGuardianDrift's auto-resolution and
  // applyUserGuardianEndpoint's verified-URL apply - reconcile the vault directly
  // and never route through this function, so exempting switch-guardian here only
  // affects the deliberate Settings-driven switch flow, not account recovery.
  if (transaction.type !== 'switch-guardian') {
    const walletAccount = (await withProposalStep('service_select', () => guardianProvider.getAccounts())).find(a =>
      sameWalletAccountId(a.publicKey, transaction.accountId)
    );
    if (walletAccount) {
      try {
        assertGuardianInSync(walletAccount);
      } catch (error) {
        annotateCrash(error, { proposalStep: 'service_select', proposalGuard: 'guardian_out_of_sync' });
        throw error;
      }
    }
  }

  // Set the stage eagerly - `getOrCreateMultisigService` and the subsequent
  // `createXxxProposal` call can both hit the guardian over the network,
  // so surfacing "Creating proposal" immediately is more honest than
  // leaving the label stuck on "Sending transaction".
  await setTransactionStage(transaction.id, 'creating-proposal');
  // Before any proposal, so never later than the Guardian's candidate exists: the record of the candidate this
  // write leaves measures its retry window from here (#1317).
  const proposalStamps: ProposalStamps = { proposedAt: Date.now(), proposedAtMono: monotonicNowMs() };
  let proposalResult: Proposal;
  let switchProposalExport: string | undefined;
  // The service that creates the proposal AND issues the final
  // signAndCreateTransactionRequest. Hot-bound for routine ops; cold-bound for
  // structural ops (replace-hot-key / update-procedure-threshold) and, per
  // `consumeServiceFor` (#805), for a flagged consume while the account is still
  // rotation-pending. The hot-bound path is the only one cached by
  // guardian-manager; cold services here are transient.
  //
  // Value-moving types (REQUEUEABLE_ON_PENDING_CONFLICT) ask `assertPriorCandidateSettled` first and propose once:
  // Guardian backpressure requeues the row at once (#312). The structural types and a bridged-send, on both bridge
  // providers, keep `withGuardianConflictRetry`, which waits out a transient 409 in process: a requeue of a structural
  // op could mint a second key or register a duplicate delta, and a bridged-send is not requeueable, so a gate refusal
  // or a 409 that reached the loop would fail it. It wraps proposal creation only; replace-hot-key resolves its key
  // outside it, so its retries propose the same key. Every type first runs `releaseUnabandonedCandidate` once its
  // service is resolved, so an abandon a failed write could not get through is retried before this proposal (#1317).
  let service: MultisigService;

  switch (transaction.type) {
    case 'send': {
      const sendTx = transaction as SendTransaction;
      service = await getOrCreateMultisigService(transaction.accountId, guardianProvider);
      await releaseUnabandonedCandidate(transaction, service);
      await assertPriorCandidateSettled(transaction, service);
      const { recallBlocks, calendarRecallTarget, claimPacket } = sendTx.extraInputs ?? {};
      if (claimPacket) {
        const claimPacketBytes = requireClaimPacketRecordedRequest(transaction);
        proposalResult = await runProposeRebased(
          service,
          transaction,
          claimPacketBytes,
          'claim_packet_send',
          GUARDIAN_EXPIRATION_DELTA_BLOCKS
        );
      } else if (recallBlocks || calendarRecallTarget !== undefined) {
        // TEMP WORKAROUND (OpenZeppelin/guardian#366): the multisig client's
        // P2ID send proposal has no reclaim support, so the expiration the
        // user picked used to be silently dropped on Guardian accounts -
        // every guardian send went out as a plain P2ID, never recallable.
        // Route recallable sends through a custom proposal built from a P2IDE
        // send request instead; once createP2idProposal grows
        // reclaimHeight/timelockHeight options, replace this branch with the
        // typed API. `recallBlocks` is a
        // RELATIVE blocks-until-recall offset; this is the guardian-path
        // counterpart of the relative→absolute conversion in
        // `MidenClientInterface.sendTransaction`.
        //
        const requestBytes = await ensureGuardianRecallableSendRequestBytes(
          transaction,
          sendTx.secondaryAccountId,
          sendTx.faucetId,
          BigInt(sendTx.amount),
          // Via `isPrivateNoteType` like every other send-path coercion, so
          // this path and the non-guardian one can't disagree about the same
          // row. Note the direction change: the former `=== Public ? Public :
          // Private` mapped an unrecognized value to Private (safe but silent)
          // and a MISSING one to Private too, where this resolves missing to
          // Public like the SDK. That is only sound because a missing noteType
          // can no longer reach here - the dApp send boundary rejects it with
          // InvalidParams before the user is prompted, and the wallet's own
          // send screens always set it.
          isPrivateNoteType(sendTx.noteType) ? NoteType.Private : NoteType.Public,
          recallBlocks,
          GUARDIAN_EXPIRATION_DELTA_BLOCKS,
          calendarRecallTarget
        );
        proposalResult = await runProposeRebased(
          service,
          transaction,
          requestBytes,
          'recallable_send',
          GUARDIAN_EXPIRATION_DELTA_BLOCKS
        );
      } else {
        // Same coercion as the recallable branch above. This used to be
        // hardcoded Private, which broke a Public guardian send two ways at
        // once: the note went out private although the review screen (and a
        // dApp's preview) said Public, and because the ROW still said 'public',
        // `completeSendTransaction` skipped the private-note relay - so the
        // recipient was never handed the note file and could not see or consume
        // it, on a plain P2ID with no reclaim window for the sender either.
        const noteType = isPrivateNoteType(sendTx.noteType) ? NoteType.Private : NoteType.Public;
        proposalResult =
          transaction.delegateTransaction === false || nearIntentsSendTrackingOf(transaction) !== undefined
            ? await service.createSendProposal(
                sendTx.secondaryAccountId,
                sendTx.faucetId,
                BigInt(sendTx.amount),
                noteType,
                { selfExecuted: true }
              )
            : await service.createSendProposal(
                sendTx.secondaryAccountId,
                sendTx.faucetId,
                BigInt(sendTx.amount),
                noteType
              );
      }
      break;
    }
    case 'consume': {
      const consumeTx = transaction as ConsumeTransaction;
      if (claimPacketAttempt) {
        service =
          claimPacketAttempt.cachedService ??
          (await getOrCreateMultisigService(transaction.accountId, guardianProvider));
        claimPacketAttempt.onServiceResolved?.(service);
        await releaseUnabandonedCandidate(transaction, service);
        await assertPriorCandidateSettled(transaction, service);
        proposalResult = await service.createClaimPacketConsumeProposal(
          claimPacketAttempt.slots,
          claimPacketAttempt.secretBytes32,
          bytes => {
            // Keep secret-bearing request bytes strictly in RAM for co-signing; never persist to Dexie.
            transaction.requestBytes = bytes;
          }
        );
        break;
      }
      const gcPurchase = gcPurchaseOf(transaction);
      if (gcPurchase) {
        service = await getOrCreateMultisigService(transaction.accountId, guardianProvider);
        await releaseUnabandonedCandidate(transaction, service);
        await assertPriorCandidateSettled(transaction, service);
        // The sale note is the seller's, read on the node inside the proposal's hold, and the request is rebuilt
        // there on every attempt, never rebased (that rebuild drops the note it consumes). A late approval is
        // harmless: once another buyer spends the note, the fill fails execution and nothing is paid.
        proposalResult = await service.createPswapConsumeProposal(
          gcPurchase,
          async requestBytes => {
            transaction.requestBytes = requestBytes;
            await Repo.transactions.where({ id: transaction.id }).modify(t => {
              t.requestBytes = requestBytes;
            });
          },
          gcPurchaseShortfallTarget(consumeTx)
        );
      } else if (preparedPswapReclaimBytes(transaction)) {
        service = await getOrCreateMultisigService(transaction.accountId, guardianProvider);
        await releaseUnabandonedCandidate(transaction, service);
        await assertPriorCandidateSettled(transaction, service);
        // Settlement's bytes are bound to the block it built them at, so the cancel is rebuilt in the proposal's hold,
        // never rebased (that rebuild drops the tip it consumes). It gets no GUARDIAN_EXPIRATION_DELTA_BLOCKS bound:
        // the SDK's PSWAP cancel builder takes no builder options. A late approval is harmless, since it only takes
        // back the creator's own note, and once that tip is consumed the cancel fails execution.
        // Only a Guardian-recovered order's tip is a note this client never tracked, read on the node (#1487).
        const swapOrderTxId = transaction.extraInputs?.swapOrderTxId;
        const swapOrder = swapOrderTxId ? await Repo.transactions.where({ id: swapOrderTxId }).first() : undefined;
        // The order's own copy of its note, for a store that has no record of it. A private order note has no body on
        // the node, so the build never reads it there. The builder checks that the bytes rebuild the tip's id.
        const orderNoteBytes = swapOrder?.type === 'swap' ? swapOrder.extraInputs?.orderNoteBytes : undefined;
        proposalResult = await service.createPswapCancelProposal(
          consumeTx.noteId,
          async requestBytes => {
            transaction.requestBytes = requestBytes;
            await Repo.transactions.where({ id: transaction.id }).modify(t => {
              t.requestBytes = requestBytes;
            });
          },
          {
            allowNodeNote: swapOrder !== undefined && isRecoveredReturnOrder(swapOrder),
            ...(orderNoteBytes instanceof Uint8Array ? { orderNoteBytes } : {})
          }
        );
      } else {
        const consumeNoteIds = consumeTx.noteIds?.length > 0 ? consumeTx.noteIds : [consumeTx.noteId];
        service = await consumeServiceFor(transaction, consumeNoteIds, guardianProvider);
        await releaseUnabandonedCandidate(transaction, service);
        await assertPriorCandidateSettled(transaction, service);
        // A claim that may be removed asks the Guardian first whether another device of the account already has it
        // (multi-device). The loop's catch removes the row on the gate's refusal (`settleClaimMadeElsewhere`).
        const liveRow = isRemovableClaim(transaction)
          ? await Repo.transactions.where({ id: transaction.id }).first()
          : undefined;
        const selfExecutedOptions = transaction.delegateTransaction === false ? { selfExecuted: true } : undefined;
        proposalResult = isClaimRowEligibleForElsewhere(liveRow, transaction.attemptId)
          ? selfExecutedOptions
            ? await service.createConsumeNotesProposal(
                consumeNoteIds,
                { stopIfStartedElsewhere: true },
                selfExecutedOptions
              )
            : await service.createConsumeNotesProposal(consumeNoteIds, { stopIfStartedElsewhere: true })
          : selfExecutedOptions
            ? await service.createConsumeNotesProposal(consumeNoteIds, undefined, selfExecutedOptions)
            : await service.createConsumeNotesProposal(consumeNoteIds);
      }
      break;
    }
    case 'switch-guardian': {
      const sgTx = transaction as SwitchGuardianTransaction;
      // WHICH guardian an unreachability verdict here implicates depends on
      // where in the block it failed, and this row's audit trail is the only
      // record of it. The service load touches the OUTGOING operator alone. The
      // proposal push does not: `createSwitchGuardianProposal` fetches the NEW
      // guardian's pubkey FIRST (`guardian/index.ts`), so a typo'd or down NEW
      // endpoint fails there - and reporting that as "outgoing guardian
      // unreachable" blames the wrong operator on the one path whose entire job
      // is saying which one is down. A rejection of the new guardian's own key
      // fetch is marked, so its origin is known and the subject is 'new guardian'.
      // An unmarked rejection of the proposal push has either origin, so the
      // subject stays 'outgoing or new guardian' and does not guess.
      let unreachableSubject = 'outgoing guardian';
      let syncPhase: ProposalSyncPhase | undefined;
      try {
        service = await withOutgoingGuardianDeadline(
          () => getOrCreateMultisigService(transaction.accountId, guardianProvider),
          'loading the outgoing guardian service'
        );
        await releaseUnabandonedCandidate(transaction, service);
        unreachableSubject = 'outgoing or new guardian';
        const { proposal, exportedProposal } = await withGuardianConflictRetry(() => {
          const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
          syncPhase = phase;
          return withOutgoingGuardianDeadline(
            () => service.createSwitchGuardianProposal(sgTx.extraInputs.newGuardianEndpoint, phase),
            'pushing the switch-guardian proposal'
          );
        });
        proposalResult = proposal;
        switchProposalExport = exportedProposal;
      } catch (error) {
        // The arm awaits this attempt no longer, whatever rejected it, so its hold must push nothing in any phase.
        if (syncPhase) syncPhase.abandoned = true;
        // A deadline or an eviction can reject mid-sync. A kill is never the node's answer, so it keeps its own name;
        // anything else there is the node keeping the attempt waiting, not the Guardian.
        if (syncPhase?.syncing) {
          if (isKilledPipeline(error)) throw error;
          const failed = new ProposalChainSyncError(error);
          annotateCrash(failed, { proposalStep: 'chain_sync' });
          if (syncPhase.chainSyncTimeoutOwner !== undefined && isChainSyncTimeoutError(error)) {
            annotateChainSyncTimeout(failed, { chainSyncTimeoutOwner: syncPhase.chainSyncTimeoutOwner });
          }
          throw failed;
        }
        // The node failed, not the Guardian: a direct switch would replace a coordinated proposal against a
        // possibly healthy Guardian with a fresh on-chain write.
        if (isProposalChainSyncError(error)) throw error;
        // When the guardian side is unreachable (down operator, DNS, proxy 5xx),
        // fall back to the direct on-chain switch - the whole point of
        // switch-guardian as a recovery path is escaping a dead guardian.
        //
        // "It answered, and it cannot co-sign for this account" is the second
        // condition that has to route here, and leaving it out closed the escape
        // route on the users who needed it most. Two answers carry it. A rotation
        // whose registration never landed (`registerFailed`, then three exhausted
        // self-heal attempts → `unrepairable`) leaves the chain naming an operator
        // that holds NOTHING for this account, and it answers `account_not_found`.
        // A rotation that landed on chain while the wallet's record of it did not
        // (`endpointPersistFailed`, or a failed `apply()`) leaves the vault naming
        // an operator the chain no longer does, and that one answers
        // `account_released` - a 409, so not a 5xx either. In both states Settings
        // shows "Needs attention" and offers exactly one action, Rotate Guardian,
        // and that action died at the FIRST step because loading the outgoing
        // service calls the guardian's `getState`. The row then failed terminally
        // with the user's only offered recovery unable to run. Neither operator
        // can co-sign a proposal for the account, so for the purpose of rotating
        // AWAY both are exactly as unusable as one that is down, and the direct
        // path needs nothing from either: it signs locally with hot + cold and
        // submits on chain.
        //
        // A refusal (any HTTP 4xx: a 401, a 403, a 409 that did not clear, a 429)
        // is the third condition. The user asked to leave this operator, so its
        // refusal of the proposal must not block the switch. A refusal is the
        // OUTGOING Guardian's answer: a 4xx from the NEW Guardian's key fetch is
        // marked in `createSwitchGuardianProposal`, is not a refusal, and fails the
        // row with the Guardian's own error, which gives the status and the reason
        // and does not name the endpoint. An error that is not a Guardian answer
        // (a local failure, a rejected signature prompt) has no trigger and fails
        // the row.
        const trigger = directSwitchTriggerFor(error);
        if (trigger === undefined) throw error;
        // Attributed by PHASE and by MARKER, not hardcoded. Only the service load
        // is account-scoped to the outgoing operator alone. A user-typed new URL
        // that answers its key fetch with `404 data_unavailable` is marked and has
        // no trigger. A marked error that reaches here is an unreachable verdict of
        // the new Guardian, so its subject is 'new guardian'. Only the outgoing
        // push can give an account-scoped code after the service loaded.
        //
        // Known limit: the multisig client fetches the new Guardian's key again
        // inside the proposal push (`buildSwitchGuardianSummary` and
        // `verifyGuardianEndpointCommitment` in `@openzeppelin/miden-multisig-client`,
        // `multisig.js` lines 1295-1323 and 268-281). Its error carries no URL and
        // is not marked, so a 4xx from that second fetch looks like an outgoing
        // refusal and starts the direct switch. The direct switch gives the switch
        // the user asked for. A fix needs the multisig client to mark or expose the
        // origin of that fetch. This is why an unmarked push refusal keeps the
        // subject 'outgoing or new guardian'.
        const subject = isNewGuardianAnswer(error) ? 'new guardian' : unreachableSubject;
        const directSwitchTrigger = `${subject} ${trigger}`;
        console.warn(`[Guardian] ${directSwitchTrigger} - switching directly on-chain:`, error);
        await generateDirectSwitchGuardianTransaction(
          sgTx,
          signCallback,
          guardianProvider,
          `${directSwitchTrigger} before the proposal was pushed: ${describeError(error)}`
        );
        return;
      }
      break;
    }
    case 'switch-signature-scheme': {
      const action = getRecoveryAction(transaction);
      if (action.type !== 'switch-signature-scheme' || !action.newHotCommitment || !action.newColdCommitment) {
        throw new Error('Replacement Wallet keys are unavailable');
      }
      const { newHotCommitment } = action;
      service = await buildColdServiceForAccount(transaction.accountId, guardianProvider, { forProposal: true });
      await releaseUnabandonedCandidate(transaction, service);
      const sdkAccount = await withWasmClientLock(async () => midenClientProxy.getAccount(transaction.accountId));
      if (!sdkAccount) throw new Error('The account is unavailable');
      proposalResult = await withGuardianConflictRetry(() =>
        service.createReplaceHotKeyProposal(sdkAccount, newHotCommitment, action)
      );
      break;
    }
    case 'replace-hot-key': {
      const walletAccount = (await withProposalStep('service_select', () => guardianProvider.getAccounts())).find(a =>
        sameWalletAccountId(a.publicKey, transaction.accountId)
      );
      if (!walletAccount) {
        throw atProposalStep(new Error(`Guardian account ${transaction.accountId} not found in provider`), true, {
          proposalStep: 'service_select',
          proposalGuard: 'account_not_guardian'
        });
      }
      const rTx = transaction as ReplaceHotKeyTransaction;
      const rotationRequest = rTx.extraInputs?.rotationRequest;
      const isActivation = !rTx.extraInputs?.revokedSignerCommitment;
      if (isActivation && !isCurrentRotationRequest(rotationRequest, walletAccount)) {
        throw new Error(getMessage('recoveryActionUnavailable'));
      }
      // An earlier run of this add row landed on chain, and its completion did not run. A new proposal would be
      // refused (`HotKeyAlreadySignerError`), so the row runs the completion of a landed rotation instead: the Guardian
      // re-register, the key swap and the Completed write. Nothing is proposed, signed or submitted.
      if (await completeOwnLandedAddIfConfirmed(rTx, walletAccount.publicKey, guardianProvider)) {
        return;
      }
      const sdkAccount = await withProposalStep(
        'service_account_read',
        () => withWasmClientLock(async () => midenClientProxy.getAccount(walletAccount.publicKey)),
        undefined,
        recordServiceAccountReadError
      );
      if (!sdkAccount) {
        throw atProposalStep(new Error(`Guardian account ${transaction.accountId} not found in local client`), true, {
          proposalStep: 'service_account_read',
          serviceAccountReadOutcome: 'missing_local'
        });
      }
      service = await withProposalStep('service_load', () =>
        MultisigService.buildColdMultisigService(
          sdkAccount,
          walletAccount,
          isActivation
            ? (publicKey, wordHex) => guardianProvider.signWord(publicKey, wordHex, rTx.id, true)
            : guardianProvider.signWord
        )
      );
      // Stamp the guardian this rotation runs under before anything below can fail: a switch that
      // completed after initiation moved the account's endpoint, and the row must name this one.
      rTx.extraInputs = { ...(rTx.extraInputs ?? {}), guardianEndpoint: service.guardianEndpoint };
      await Repo.transactions.where({ id: transaction.id }).modify(t => {
        t.extraInputs = rTx.extraInputs;
      });
      await releaseUnabandonedCandidate(transaction, service);
      // The key is resolved once, outside the retried call, so every attempt proposes
      // the same one. After a seed recovery the 409 this waits out is usually the old
      // device's last transaction still settling (#904).
      if (rTx.extraInputs.revokedSignerCommitment) {
        const target = rTx.extraInputs.revokedSignerCommitment;
        if (!walletAccount.hotPublicKey || !walletAccount.coldPublicKey) {
          throw new Error('Device and recovery public keys are required');
        }
        const hotPublicKey = walletAccount.hotPublicKey;
        const coldPublicKey = walletAccount.coldPublicKey;
        proposalResult = await withGuardianConflictRetry(() =>
          service.createRevokeDeviceProposal(target, hotPublicKey, coldPublicKey)
        );
        break;
      }
      const { commitmentHex, mintedKey } = await resolveRotationHotKey(
        rTx,
        walletAccount.guardianWalletAuthScheme ?? 'ecdsa'
      );
      // The mode selects the target signer set. A row without a mode is from before
      // the field existed, and it is a replace.
      try {
        proposalResult = await withGuardianConflictRetry(() => {
          switch (rTx.extraInputs?.mode) {
            case 'add':
              return service.createAddHotKeyProposal(sdkAccount, commitmentHex);
            default:
              return service.createReplaceHotKeyProposal(sdkAccount, commitmentHex);
          }
        });
      } catch (error) {
        // `createAddHotKeyProposal` syncs the local account first (`syncBeforeRotationBuild`), so an add whose local
        // copy was pre-apply or lagged behind the chain at entry only surfaces here as `HotKeyAlreadySignerError`.
        // Re-check node confirmation when the row already carried its persisted key; newly minted keys, uncommitted
        // local state, and unreachable node commitments still fail with the refusal.
        if (
          rTx.extraInputs?.mode === 'add' &&
          mintedKey === undefined &&
          error instanceof Error &&
          error.name === 'HotKeyAlreadySignerError' &&
          (await completeOwnLandedAddIfConfirmed(rTx, walletAccount.publicKey, guardianProvider))
        ) {
          return;
        }
        throw error;
      }
      // An earlier run of this row already persisted and stamped the key.
      if (mintedKey === undefined) break;
      if (!guardianProvider.persistNewHotKey) {
        throw new Error('persistNewHotKey not implemented in this provider');
      }
      // Persist the new hot ciphertext BEFORE submitting. Old hot stays valid
      // until the on-chain rotation lands so this is idempotent. If the app
      // dies between submit and complete, the new ciphertext is on disk and
      // complete reconciles against the on-chain state.
      // KNOWN LEAK: if this rotation terminally fails (submit error → tx
      // cancelled, never reconciled) and the user re-initiates, a fresh hardware
      // key is minted while this one's SE/Keystore entry + ciphertext blob are
      // left orphaned (inert). A blind delete-on-failure here is unsafe - the
      // persist-before-submit design relies on this blob surviving for the
      // reconcile path - so reaping orphaned pending keys belongs in a dedicated
      // cleanup, not this hot path. Every run that starts before the key is
      // persisted mints, so any of them can orphan a key: by failing outright
      // (a non-409 proposal error, a 429, an adopt 503, a poison eviction, an
      // exhausted retry budget), or by requeueing on a locked vault while the
      // proposal call above is still retrying a pending delta - 12 attempts,
      // 5 s apart, each re-syncing the chain, re-adopting the guardian state,
      // and re-executing the summary before its POST: a minute or more before
      // the locked-vault requeue runs, still ahead of any persist, so the next
      // run of the row mints again. A stale-state rebuild, or any run after
      // the persist, reads the persisted key back instead.
      await guardianProvider.persistNewHotKey(mintedKey.publicKeyHex, mintedKey.ciphertext);
      // Stash the new pubkey on the in-memory transaction AND in dexie so
      // complete (which may run after a process restart) can find it.
      rTx.extraInputs = { ...(rTx.extraInputs ?? {}), newHotPublicKey: mintedKey.publicKeyHex };
      await Repo.transactions.where({ id: transaction.id }).modify(t => {
        t.extraInputs = rTx.extraInputs;
      });
      break;
    }
    case 'bridged-send': {
      try {
        await assertOwnedNativeBridgeSource(transaction);
      } catch (error) {
        throw markErrorBeforeSubmit(error);
      }
      const bridgeTx = transaction as BridgedSendTransaction;
      const bridgeProvider = bridgeTx.extraInputs?.provider;
      // The recorded request and its one note, before the service load, which can reach the guardian. The note id
      // recorded at initiate stays the one signing is bound to after `proposeRebased` overwrites `requestBytes`.
      const requestBytes =
        bridgeProvider === 'near-intents' ? undefined : requireBridgedSendRecordedRequest(transaction);
      service = await getOrCreateMultisigService(transaction.accountId, guardianProvider);
      await releaseUnabandonedCandidate(transaction, service);
      if (bridgeProvider === 'near-intents') {
        // NEAR Intents: a public P2ID note to the 1Click deposit address, with no recall window, as the
        // ordinary send's non-recallable branch builds it. A bridged-send is not requeueable, so a transient
        // 409 is waited out in process, as on the other bridge routes.
        const depositAddress = bridgeTx.secondaryAccountId;
        if (!depositAddress) throw new Error('The NEAR Intents send has no 1Click deposit address.');
        proposalResult = await withGuardianConflictRetry(() =>
          service.createSendProposal(depositAddress, bridgeTx.faucetId, BigInt(bridgeTx.amount), NoteType.Public, {
            selfExecuted: true
          })
        );
      } else if (bridgeProvider === 'epoch') {
        proposalResult = await withGuardianConflictRetry(() =>
          runProposeRebased(service, transaction, requestBytes!, 'bridged_send', GUARDIAN_EXPIRATION_DELTA_BLOCKS)
        );
      } else {
        proposalResult = await withGuardianConflictRetry(() =>
          runProposeRebased(
            service,
            transaction,
            requestBytes!,
            'agglayer_bridged_send',
            GUARDIAN_EXPIRATION_DELTA_BLOCKS
          )
        );
      }
      break;
    }
    case 'earn-deposit': {
      // Guardian earn deposit: the Epoch mandate requires a P2IDE collateral note
      // with a reclaim height and the mandate-binding attachment, which the
      // multisig client's P2ID proposal cannot express, so it is proposed as a
      // custom proposal (see OpenZeppelin/guardian#366). `recallBlocks` (set on the
      // row from the Epoch SDK's mint callback: allocator minimum + SDK drift
      // buffer) fixed the note's absolute reclaim height when the request was
      // built. The Epoch allocator validates the REMAINING reclaim window against
      // its own (later) chain head, not an exact height, so the extra guardian
      // propose/sign/submit delay is absorbed by the ~1000-block buffer the SDK
      // bakes into `recallBlocks`.
      //
      // If openEarnPosition already abandoned this deposit, bail out rather than
      // submit a collateral note the allocator has no live intent for. A guardian
      // requeue can keep this row live long past the caller's wait (up to
      // MAX_QUEUED_AGE). The throw is terminal (→ cancelTransaction below) and a
      // Failed row is never re-picked. Rows queued by `createEarnP2IDENote` carry
      // the pre-built P2IDE collateral request (own output note with the
      // mandate-binding attachment, smallocator PR #38) in `requestBytes`, and they
      // are proposed as they are, with the fee conversion salt declared when they
      // were built. An Earn deposit without its bytes or without that one note is refused here, before
      // `getOrCreateMultisigService`, which can reach the guardian.
      const requestBytes = await requireEarnDepositRequestBytes(transaction);
      service = await getOrCreateMultisigService(transaction.accountId, guardianProvider);
      await releaseUnabandonedCandidate(transaction, service);
      await assertPriorCandidateSettled(transaction, service);
      proposalResult = await runProposeRebased(service, transaction, requestBytes, 'earn_deposit');
      break;
    }
    case 'register-name': {
      // Keep the registration note and add the v17 Guardian auth advice.
      // Build the auth args at the proposal's sync height, then store those
      // request bytes so signing and execution use the same request.
      const registerBytes = requireRegisterNameRecordedRequest(transaction);
      await assertMidenNameRegistrationLive(transaction);
      service = await getOrCreateMultisigService(transaction.accountId, guardianProvider);
      await releaseUnabandonedCandidate(transaction, service);
      await assertPriorCandidateSettled(transaction, service);
      proposalResult = await runProposeRebased(service, transaction, registerBytes, 'register_name');
      break;
    }
    case 'swap': {
      const swapService = await swapStep('service_prepare', async () => {
        const prepared = await getOrCreateMultisigService(transaction.accountId, guardianProvider);
        await releaseUnabandonedCandidate(transaction, prepared);
        await assertPriorCandidateSettled(transaction, prepared);
        return prepared;
      });
      service = swapService;
      const swapTx = transaction as SwapTransaction;
      if (!transaction.mayHaveSubmitted) {
        await assertSwapVaultBalance(
          swapTx.accountId,
          swapTx.faucetId,
          BigInt(swapTx.amount),
          swapTx.extraInputs.balanceScope
        );
      }
      // PSWAP notes carry a randomly-generated serial number, so the request
      // must be built ONCE and the exact same bytes reused for BOTH
      // `createCustomProposal` and `signAndCreateTransactionRequest` below (the
      // latter rebuilds the final tx from these bytes + the proposal's advice
      // map, and throws if they're missing). Persist them so a retry after a
      // process restart reuses the same request instead of registering a
      // second, divergent proposal.
      // Read before any build: a value that is not a note type fails the row before a proposal exists.
      const privateOrder = isPrivateNoteType(swapTx.noteType);
      if (!transaction.requestBytes) {
        const built = await swapStep('request_build', () =>
          withProposalStep('swap_request_build', async () => {
            // Resolved BEFORE the lock: the reads drive their own RpcClient through the
            // WASM module and re-entering it under the client lock traps.
            const swapFeeContext = await readSwapFeeContext(swapTx.extraInputs.balanceScope);
            const swapFeeSalt = randomFeeSalt();
            return withWasmClientLock(async hold => {
              // The offered asset has to carry the vault key of the slot it is
              // actually held in - the callback flag is part of that key, and the
              // PSWAP builder always produces the Disabled variant. Read the vault
              // through the proxy, like every other path that does this, so under the
              // offscreen client the key comes from the realm that will EXECUTE the
              // request. The proxy read is unlocked by design and this scope already
              // holds the client lock, which is what that contract requires.
              const creatorAccount = await midenClientProxy.getAccount(
                walletAccountIdToSdk(swapTx.accountId).toString()
              );
              // An eviction during the read ABANDONS this callback without stopping
              // it: the creator Account is a borrow of a client a successor now
              // owns, and reaching for the realm's reader below would queue this dead
              // flow on the reader its successor uses. Pre-proposal throughout, so
              // stopping costs one retry.
              assertWasmHoldCurrent(hold, 'PSWAP request build: after the creator account read');
              assertSwapAccountBalance(
                creatorAccount,
                swapTx.accountId,
                swapTx.faucetId,
                swapTx.amount,
                swapFeeContext,
                swapTx.extraInputs.balanceScope ?? swapFeeContext.scope
              );
              // The realm's reader client (see `getRealmReaderClient`), not a per-call
              // client: 0.16 can release neither, so a client per swap build leaked.
              // Its first build is the long parking await here (a genesis fetch on a
              // fresh store), hence the re-check after it.
              const client = await getRealmReaderClient();
              assertWasmHoldCurrent(hold, 'PSWAP request build: after the reader build');
              const tr = await client.newPswapCreateTransactionRequest(
                walletAccountIdToSdk(swapTx.accountId),
                accountRefToSdk(swapTx.faucetId),
                swapTx.amount,
                accountRefToSdk(swapTx.extraInputs.requestedFaucetId),
                swapTx.extraInputs.requestedAmount,
                // The order note and its payback take the row's type. The solver delivers no payback body, and it
                // needs none: the SDK rebuilds a private payback from the stored order note and the attachment.
                privateOrder ? NoteType.Private : NoteType.Public,
                privateOrder ? NoteType.Private : NoteType.Public
              );
              // `buildPswapCreateRequest` reads the creator Account - the SHARED
              // client's borrow, not the reader's - so the request build needs its
              // own re-check after the await above.
              assertWasmHoldCurrent(hold, 'PSWAP request build: after the request build');
              const baseBuilder = await feeAwareRequestBuilder(
                (await getMidenClient()).client,
                walletAccountIdToSdk(swapTx.accountId).toString(),
                swapFeeSalt
              );
              assertWasmHoldCurrent(hold, 'PSWAP request build: after the fee-aware builder');
              // Built once and rewritten once, in the same scope: each builder call
              // draws a fresh serial number, which IS the order id. See
              // `buildPswapCreateRequest`.
              const request = buildPswapCreateRequest(
                creatorAccount ?? undefined,
                tr,
                swapTx.faucetId,
                BigInt(swapTx.amount),
                GUARDIAN_EXPIRATION_DELTA_BLOCKS,
                baseBuilder
              );
              // Off the built request, never the reference note, which moved by value into its NoteArray. One read
              // of its own notes serves both readers, each inside its own catch.
              let ownNotes: Note[] | undefined;
              const readOwnNotes = (): Note[] => (ownNotes ??= request.expectedOutputOwnNotes());
              const orderNoteBytes = orderNoteBytesOf(readOwnNotes);
              // A private order with no bytes, or with more than the solver takes, can never be posted. It stops
              // here, inside the build step and the hold, before any bytes are stored or any proposal exists.
              const unpostable = unpostablePrivateOrderError(privateOrder, orderNoteBytes);
              if (unpostable !== undefined) throw unpostable;
              return {
                bytes: request.serialize(),
                order: requestOrderOf(readOwnNotes, { includePrivate: privateOrder }),
                orderNoteBytes
              };
            });
          })
        );
        const { bytes: requestBytes, order, orderNoteBytes } = built;
        // The order note is written with the request bytes, before any proposal exists: for a private order the
        // solver can get the order only from these bytes. A rebase keeps the same note, so it keeps them too.
        const withOrderNote = (extraInputs: ISwapExtraInputs | undefined): ISwapExtraInputs | undefined => {
          const recorded = withRequestOrder(extraInputs, order);
          return recorded === undefined || orderNoteBytes === undefined ? recorded : { ...recorded, orderNoteBytes };
        };
        transaction.requestBytes = requestBytes;
        transaction.extraInputs = withOrderNote(transaction.extraInputs);
        await swapStep('request_persist', () =>
          withProposalStep('swap_request_persist', () =>
            Repo.transactions.where({ id: transaction.id }).modify(t => {
              t.requestBytes = requestBytes;
              t.extraInputs = withOrderNote(t.extraInputs);
            })
          )
        );
      }
      // OUTSIDE the build branch, unlike everything else in it. The five other annotation sites
      // run on whatever bytes they are about to use; this one used to sit inside the `if`, so a
      // row that ALREADY had bytes -- a second generation attempt, a process restart, or a swap
      // queued before the annotation existed -- was proposed unannotated and died at
      // `creating-proposal` on a fee-charging chain. Swap is also the one path that cannot heal
      // itself: the PSWAP serial number IS the order id, so `requeueFailedTransaction` is
      // forbidden from clearing these bytes and every retry re-proposed the same unannotated
      // request. Annotate BEFORE the proposal and persist, because the commitment carries a
      // fresh salt and `prepareCustomExecution` re-derives it from whatever bytes it is given,
      // so proposal creation and execution must see the identical request.
      const swapBytes = transaction.requestBytes!;
      if (swapBytes !== transaction.requestBytes) {
        transaction.requestBytes = swapBytes;
        await Repo.transactions.where({ id: transaction.id }).modify(t => {
          t.requestBytes = swapBytes;
        });
      }
      proposalResult = await swapStep('proposal_create', () =>
        runProposeRebased(swapService, transaction, swapBytes, 'swap', GUARDIAN_EXPIRATION_DELTA_BLOCKS)
      );
      swapProposalCreatedAt.set(transaction, performance.now());
      break;
    }
    case 'update-procedure-threshold': {
      // Cold-routed structural change (same class as switch-guardian /
      // replace-hot-key): cold + guardian satisfies it on-chain.
      const uptTx = transaction as UpdateProcedureThresholdTransaction;
      service = await buildColdServiceForAccount(transaction.accountId, guardianProvider, { forProposal: true });
      await releaseUnabandonedCandidate(transaction, service);
      proposalResult = await withGuardianConflictRetry(() =>
        service.createUpdateProcedureThresholdProposal(uptTx.extraInputs.procedure, uptTx.extraInputs.threshold)
      );
      break;
    }
    case 'execute':
    default: {
      // For custom transactions, build a custom proposal from the serialized
      // request bytes. Hot-routed (threshold-1). A custom proposal that embeds a
      // structural op (e.g. update_guardian / add_signer) cannot bypass the
      // hardening: the on-chain `procedureThresholds` map enforces per-procedure
      // thresholds (update_guardian = 2 → needs cold + guardian) during proof
      // verification regardless of which key signed the proposal here.
      const requestBytes = transaction.requestBytes;
      if (!requestBytes) {
        throw new Error('Request Bytes not available for custom transaction');
      }
      service = await getOrCreateMultisigService(transaction.accountId, guardianProvider);
      await releaseUnabandonedCandidate(transaction, service);
      await assertPriorCandidateSettled(transaction, service);
      // The dry run below and the proposal summary both tell a kernel fee note from a user note by the cached chain
      // fee, so a note within FEE_RESERVE_MULTIPLE of that fee is the fee. Read it before the dry run, and so before
      // a proposal takes a nonce. A null while the read failed is not an answer: refuse here, outside the
      // post-proposal try, so nothing is proposed and no nonce is abandoned. A number, 0 included, and a null the
      // probe found absent, both continue; both decodes refuse as an unknown fee if the cache empties or the
      // endpoint moves after this read. The signing check still refreshes after the candidate exists, and a fresh
      // read returns this same cache.
      let feeScope: string | undefined;
      if (transaction.type === 'execute' && transaction.approvedEffects !== undefined) {
        const chainFee = await refreshVerificationBaseFee();
        feeScope = cacheScope();
        if (chainFee === null && !isVerificationBaseFeeKnownAbsent()) {
          throw new ProposalFeeUnknownError(getMessage('chainFeeUnknown'));
        }
      }
      let preparedBytes: Uint8Array;
      let observedDiagnostics: ITransaction['failureDiagnostics'];
      const attemptId = transaction.attemptId;
      try {
        preparedBytes = await withWasmClientLock(async hold => {
          const client = await getMidenClient();
          assertWasmHoldCurrent(hold, 'after the custom request client build');
          const prepared = await prepareCustomRequestBytes(
            client.client,
            transaction.accountId,
            requestBytes,
            hold,
            diagnostics => {
              observedDiagnostics = diagnostics;
              transaction.failureDiagnostics = diagnostics;
            }
          );
          assertWasmHoldCurrent(hold, 'after custom request preparation');
          // The wallet proposes only the effects that the user approved. A dry run of the prepared bytes must give
          // the approved effects, and its spends must be the row's `spentAssetTotals`; else this throws
          // `CustomTransactionEffectsChangedError` and nothing is proposed. See `custom-effects.ts` for the cases
          // that fail by design.
          await verifyPreparedCustomRequest(
            customEffectsCheckAccess(client.client, transaction.accountId, prepared, hold),
            transaction.approvedEffects,
            transaction.spentAssetTotals,
            feeScope
          );
          assertWasmHoldCurrent(hold, 'after the custom request effects check');
          return prepared;
        });
      } finally {
        if (observedDiagnostics !== undefined) {
          try {
            await Repo.transactions.where({ id: transaction.id }).modify(t => {
              if (t.attemptId !== attemptId) return false;
              t.failureDiagnostics = observedDiagnostics;
              return undefined;
            });
          } catch {
            // A diagnostic write must not fail a transaction or hide its original error.
          }
        }
      }
      if (preparedBytes !== requestBytes) {
        // Signing and retries must reuse the salt and bound block the proposal executes with.
        await Repo.transactions.where({ id: transaction.id }).modify(t => {
          t.requestBytes = preparedBytes;
        });
        transaction.requestBytes = preparedBytes;
      }
      proposalResult = await service.createCustomProposal(preparedBytes);
      // The proposal summary is the execution that will be signed. It has to be the effects the user
      // approved. No other proposal type is a dApp execution. A mismatch abandons this nonce before
      // it is kept or signed; a failed abandon is recorded so the account's next proposal retries it.
      if (transaction.type === 'execute' && transaction.approvedEffects !== undefined) {
        try {
          assertCustomEffectsApproved(
            transaction.approvedEffects,
            { summaryBytes: proposalResult.txSummary },
            transaction.spentAssetTotals,
            false,
            feeScope
          );
        } catch (effectsError) {
          // No hold covers this decode, so a trap retires through `retireWasmClientForUnheldTrap` and leaves the row
          // id open for that row's later landed readers. Any other refusal is rethrown with no retire.
          if (effectsError instanceof WebAssembly.RuntimeError) {
            retireWasmClientForUnheldTrap(effectsError);
          }
          try {
            await withOutgoingGuardianDeadline(
              () => service.abandonCandidate(proposalResult.nonce, proposalResult.id),
              'abandoning a custom proposal whose summary differs from the approved effects'
            );
          } catch (abandonError) {
            console.error('Failed to request Guardian candidate abandonment', {
              nonce: proposalResult.nonce,
              error: abandonError
            });
            recordUnabandonedCandidate(transaction.accountId, service, proposalResult, proposalStamps);
          }
          throw effectsError;
        }
      }
      break;
    }
  }

  // Kept while the row is still at `creating-proposal`, before the effect check: a process death during the
  // fee lookup or the summary lock leaves the candidate where the startup sweep can hand it back.
  await persistGuardianCandidate(transaction, service, proposalResult, proposalStamps);
  await assertProposalEffectBeforeSigning(transaction, service, proposalResult, proposalStamps);

  // Sign and execute the proposal. The proposal already exists if this write fails.
  await withProposalStep('signing_stage_write', () => setTransactionStage(transaction.id, 'signing-proposal'));

  // switch_guardian is on-chain threshold-2 (set at create time via
  // procedureThresholds). Hot's signAndCreateTransactionRequest below
  // contributes one sig; we add the cold sig here. Sigs accumulate on the
  // Guardian server keyed by proposal id so order doesn't matter, and the
  // transient cold service is dropped at scope exit.
  if (transaction.type === 'switch-guardian') {
    const walletAccount = (await guardianProvider.getAccounts()).find(a =>
      sameWalletAccountId(a.publicKey, transaction.accountId)
    );
    if (!walletAccount) {
      throw new Error(`Guardian account ${transaction.accountId} not found in provider`);
    }
    const sdkAccount = await withWasmClientLock(async () => midenClientProxy.getAccount(walletAccount.publicKey));
    if (!sdkAccount) {
      throw new Error(`Guardian account ${transaction.accountId} not found in local client`);
    }
    try {
      // Bounded for the same reason as the two arms above: this loads state from
      // the OUTGOING guardian, and a silent operator here would otherwise hold the
      // lock until the fetch boundary's cut-off before reaching the fallback below.
      const coldService = await withOutgoingGuardianDeadline(
        () =>
          MultisigService.buildColdMultisigService(
            sdkAccount,
            walletAccount,
            guardianProvider.signWord,
            outgoingGuardianHold('switch-guardian cold service load')
          ),
        'loading the cold co-signing service from the outgoing guardian'
      );
      // Wait out a transient 409 ConflictPendingDelta on the cold co-sign too -
      // otherwise a prior delta mid-canonicalization fails the whole switch even
      // though the hot proposal already landed.
      await withGuardianConflictRetry(() => {
        const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
        return withOutgoingGuardianDeadline(
          // The cold service imports the export captured under the hot creation hold and signs the imported
          // id. Without that export the SDK reads the outgoing guardian's full pending list, and one pending
          // proposal that does not parse fails that read (#2225).
          () =>
            coldService.signProposal(
              proposalResult.id,
              outgoingGuardianHold('switch-guardian cold co-sign'),
              switchProposalExport,
              phase
            ),
          'cold co-signing the switch-guardian proposal'
        ).catch((error: unknown) => {
          phase.abandoned = true;
          if (phase.syncing && !isKilledPipeline(error)) throw new ProposalChainSyncError(error);
          throw error;
        });
      });
    } catch (error) {
      if (error instanceof ColdProposalAdoptionError) throw error.cause;
      if (isProposalChainSyncError(error)) throw error;
      // Connectivity to the outgoing guardian dropped between proposal push and
      // cold co-sign, or the operator stopped being able to co-sign for this
      // account in that window: fall back to the direct on-chain switch.
      //
      // F-166 deliberately left the account-unusable verdicts off THIS catch, on
      // the reasoning that a pushed proposal proves the operator knows the
      // account. It does - at push time. What it does not prove is that the
      // operator still holds it at co-sign time, and there is no exit from the
      // gap: `switch-guardian` is in neither requeue set and has no user Retry, so
      // the row fails terminally, and a fresh rotation attempt reaches an operator
      // whose `getState` still answers, takes the coordinated path again, and dies
      // at the same step. That is a loop, not an escape. Nothing about the
      // verdict's timing changes what it means for the direct path, which asks the
      // outgoing operator for nothing; the pushed delta is retracted best-effort
      // just below, exactly as it is for an unreachable operator.
      //
      // A refusal of the cold co-sign (any HTTP 4xx) goes to the direct path too.
      const coldCoSignTrigger = directSwitchTriggerFor(error);
      if (coldCoSignTrigger === undefined) throw error;
      console.warn(
        `[Guardian] outgoing guardian ${coldCoSignTrigger} at cold co-sign - switching directly on-chain:`,
        error
      );
      // Try to retract the pushed delta first, best-effort and swallowed - the
      // same idiom the submission failure path below uses. It will usually fail
      // (it needs the operator we just failed to reach), but "the call may fail"
      // is not a reason to skip it: the guardian may have been down only for the
      // co-sign window, and a delta left pending outlives this switch. Because
      // `switch-guardian` is in neither `REQUEUEABLE_ON_PENDING_CONFLICT` nor the
      // Retry set, a later coordinated switch that meets that stale delta gets a
      // 409 it cannot requeue through and is cancelled - so the leftover is not
      // harmless whenever the operator comes back.
      //
      // Safe to retract here, unlike the poison case further down: no chain
      // submission has happened on this path yet (the proposal is only a delta on
      // the guardian, and the direct switch submits its own transaction), so
      // there is no co-signature the chain may be about to consume.
      //
      // Deadline-bounded like the calls above it, and for a sharper reason: one
      // of the three verdicts that reach here (unreachable, cannot co-sign and
      // refused) is that this operator is unreachable, and the shape that most
      // often produces that verdict is one that accepts the connection and never
      // replies. Left to the fetch boundary's minute per
      // request, a best-effort call against it holds the row at `signing-proposal`
      // ahead of the fallback, and `switch-guardian` has no requeue and no Retry.
      // A cleanup step must not be able to cost more than the thing it cleans up.
      try {
        await forgetPersistedCandidate(transaction, proposalResult.nonce);
        await withOutgoingGuardianDeadline(
          () => service.abandonCandidate(proposalResult.nonce, proposalResult.id),
          'abandoning the pending delta on the outgoing guardian'
        );
      } catch (abandonError) {
        console.warn('[Guardian] could not abandon the pending delta before the direct switch (non-fatal)', {
          nonce: proposalResult.nonce,
          error: abandonError
        });
        recordUnabandonedCandidate(transaction.accountId, service, proposalResult, proposalStamps);
      }
      await generateDirectSwitchGuardianTransaction(
        transaction as SwitchGuardianTransaction,
        signCallback,
        guardianProvider,
        `outgoing guardian ${coldCoSignTrigger} at cold co-sign, after the proposal was pushed: ${describeError(error)}`
      );
      return;
    }
  }

  const canDelegateToGuardian =
    transaction.delegateTransaction !== false &&
    nearIntentsSendTrackingOf(transaction) === undefined &&
    (transaction.type === 'send' || transaction.type === 'consume') &&
    typeof service.canExecuteViaGuardian === 'function' &&
    service.canExecuteViaGuardian(proposalResult);
  if (canDelegateToGuardian) {
    let executionCommitted = false;
    let committedTxId: string | undefined;
    try {
      await assertOwnedNativeBridgeSource(transaction);
      const executed = await service.executeViaGuardian(proposalResult, {
        onRequestingExecution: () => setTransactionStage(transaction.id, 'proving'),
        onBeforeExecute: evidence =>
          stageStampFor(
            transaction.id,
            transaction.attemptId === undefined ? undefined : attemptContextOf(transaction, proposalResult.nonce)
          )('submitting', { evidence }),
        onExecuteNotSubmitted:
          transaction.attemptId === undefined
            ? undefined
            : () => retractSubmitCrossing(transaction.id, transaction.attemptId!, 'proving')
      });
      executionCommitted = true;
      committedTxId = executed.pendingTransactionId ?? undefined;
      clearConnectivityIssue('prover');
      await stampPostSubmitStage(transaction.id, 'guardian-syncing');
      await stampPostSubmitStage(transaction.id, 'guardian-synced');
      const txId = committedTxId;
      const feeFields =
        executed.feeAmount !== undefined && executed.feeFaucetId !== undefined
          ? { feeAmount: executed.feeAmount, feeFaucetId: executed.feeFaucetId }
          : {};
      if (transaction.type === 'send') {
        const sendTx = transaction as SendTransaction;
        const isPrivateSend = isPrivateNoteType(sendTx.noteType);
        let fallbackNote: { noteId: string; noteB64: string } | undefined;
        let legacyFallbackB64: string | undefined;
        try {
          if (typeof service.exportP2idNoteFallback === 'function') {
            fallbackNote = service.exportP2idNoteFallback(proposalResult);
          } else if (typeof service.exportP2idNoteFallbackB64 === 'function') {
            legacyFallbackB64 = service.exportP2idNoteFallbackB64(proposalResult);
          }
        } catch (error) {
          retireTrapForCurrentContext(error);
          console.warn('Could not derive delegated P2ID fallback note', { txId: sendTx.id, error });
        }
        const initialFallbackB64 = fallbackNote?.noteB64 ?? legacyFallbackB64;
        let noteId =
          fallbackNote?.noteId ?? (executed.outputNoteIds.length === 1 ? executed.outputNoteIds[0] : undefined);
        let noteDelivery: INoteDeliveryState | undefined;
        let noteFileBytes: Uint8Array | undefined;
        let authenticatedNoteFileBytes: Uint8Array | undefined;
        let noteExportError: unknown;
        let hasNoteExportError = false;
        let delegatedOutputNotes: string[] | undefined =
          initialFallbackB64 !== undefined ? [initialFallbackB64] : undefined;
        const effectiveOutputNoteIds = () =>
          executed.outputNoteIds.length > 0 ? executed.outputNoteIds : noteId ? [noteId] : [];
        const relayScopeFields = () =>
          noteId && executed.outputNoteIds.length !== 1
            ? { relayNoteIds: [noteId], relayRecipientId: sendTx.secondaryAccountId }
            : {};
        if (isPrivateSend && (noteId || delegatedOutputNotes !== undefined)) {
          try {
            await recordNoteDelivery(sendTx.id, 'pending', {
              ...(txId ? { transactionId: txId } : {}),
              outputNoteIds: effectiveOutputNoteIds(),
              ...relayScopeFields(),
              ...(delegatedOutputNotes !== undefined ? { delegatedOutputNotes } : {})
            });
          } catch (error) {
            console.warn('Could not record pending Guardian note delivery', { txId: sendTx.id, noteId, error });
          }
        }
        if ((noteId || executed.outputNoteIds.length > 0) && typeof service.exportP2idNoteToBytes === 'function') {
          try {
            noteFileBytes = isPrivateSend
              ? await service.exportP2idNoteToBytes(proposalResult)
              : await service.exportP2idNoteToBytes(proposalResult, { maxAttempts: 1 });
            const inspected = inspectNoteFileBytes(noteFileBytes);
            if (!noteId && inspected.noteId !== undefined) {
              noteId = inspected.noteId;
            }
            if (inspected.noteB64 !== undefined) {
              delegatedOutputNotes = [inspected.noteB64];
            }
            if (inspected.authenticated) {
              authenticatedNoteFileBytes = noteFileBytes;
            }
          } catch (error) {
            rethrowTrapOrKill(error);
            noteExportError = error;
            hasNoteExportError = true;
            if (!isPrivateSend) {
              console.warn('Could not export Guardian-delegated output note bytes', {
                txId: sendTx.id,
                noteId,
                error
              });
            }
          }
        }
        if (!noteId && executed.outputNoteIds.length === 1) {
          noteId = executed.outputNoteIds[0];
        }
        if (isPrivateSend) {
          await stampPostSubmitStage(transaction.id, 'delivering');
          if (noteId) {
            try {
              await recordNoteDelivery(sendTx.id, 'pending', {
                ...(txId ? { transactionId: txId } : {}),
                outputNoteIds: effectiveOutputNoteIds(),
                ...relayScopeFields(),
                ...(delegatedOutputNotes !== undefined ? { delegatedOutputNotes } : {}),
                ...(authenticatedNoteFileBytes !== undefined
                  ? { delegatedNoteFileBytes: authenticatedNoteFileBytes }
                  : {})
              });
            } catch (error) {
              console.warn('Could not record pending Guardian note delivery', { txId: sendTx.id, noteId, error });
            }
            try {
              if (
                typeof service.exportP2idNoteToBytes === 'function' &&
                typeof midenClientProxy.relayPrivateNoteFileBytes === 'function'
              ) {
                if (hasNoteExportError) throw noteExportError;
                if (!authenticatedNoteFileBytes) {
                  throw new Error('Cannot relay private note: NoteFile is missing an inclusion proof');
                }
                await midenClientProxy.relayPrivateNoteFileBytes(authenticatedNoteFileBytes, sendTx.secondaryAccountId);
              } else {
                await midenClientProxy.relayPrivateNoteById(noteId, sendTx.secondaryAccountId);
              }
              noteDelivery = 'relayed';
            } catch (error) {
              console.error('Private-note relay failed after Guardian execution; note may be undelivered', {
                txId: sendTx.id,
                noteId,
                error
              });
              noteDelivery = 'undelivered';
            }
            try {
              await recordNoteDelivery(
                sendTx.id,
                noteDelivery,
                { ackedNoteIds: noteDelivery === 'relayed' ? [noteId] : [] },
                [noteId]
              );
            } catch (error) {
              console.warn('Could not record Guardian note delivery outcome', { txId: sendTx.id, noteId, error });
            }
          } else {
            noteDelivery = 'undelivered';
          }
        }
        await updateTransactionStatus(sendTx.id, ITransactionStatus.Completed, {
          ...feeFields,
          ...(delegatedOutputNotes !== undefined ? { delegatedOutputNotes } : {}),
          ...(isPrivateSend && authenticatedNoteFileBytes !== undefined
            ? { delegatedNoteFileBytes: authenticatedNoteFileBytes }
            : {}),
          ...relayScopeFields(),
          displayMessage: noteDelivery === 'undelivered' ? undeliveredDisplayMessage('Sent') : 'Sent',
          ...(txId ? { transactionId: txId } : {}),
          outputNoteIds: effectiveOutputNoteIds(),
          noteDelivery,
          completedAt: Math.floor(Date.now() / 1000)
        });
      } else {
        const dbTransaction = await Repo.transactions.where({ id: transaction.id }).first();
        const consumedNotes = dbTransaction?.consumedNotes;
        const proposalMetadata =
          proposalResult.metadata.proposalType === 'consume_notes' &&
          'notes' in proposalResult.metadata &&
          Array.isArray(proposalResult.metadata.notes)
            ? extractConsumeMetadataFromProposalNotes(proposalResult.metadata.notes)
            : {};
        const sender =
          dbTransaction?.secondaryAccountId || proposalMetadata.sender || consumedNotes?.[0]?.senderAddress || '';
        const reclaimed = Boolean(
          sender && compareAccountIds(dbTransaction?.accountId ?? transaction.accountId, sender)
        );
        const midenNameClaims = midenNameClaimLinksOf(dbTransaction?.extraInputs);
        let displayMessage = reclaimed ? 'Reclaimed' : 'Received';
        if (midenNameClaims.length > 0) displayMessage = 'Name received';
        const noteMetadata: Partial<Pick<ITransaction, 'faucetId' | 'amount' | 'assetTotals' | 'noteType'>> = {};
        if (!dbTransaction?.faucetId) {
          if (proposalMetadata.faucetId) {
            noteMetadata.faucetId = proposalMetadata.faucetId;
          } else if (consumedNotes && consumedNotes.length > 0 && consumedNotes[0]!.faucetId) {
            noteMetadata.faucetId = consumedNotes[0]!.faucetId;
          }
        }
        if (dbTransaction?.amount === undefined) {
          if (proposalMetadata.amount !== undefined) {
            noteMetadata.amount = proposalMetadata.amount;
          } else if (consumedNotes?.length === 1 && consumedNotes[0]!.amount !== undefined) {
            noteMetadata.amount = consumedNotes[0]!.amount;
          }
        }
        if (!dbTransaction?.assetTotals?.length && proposalMetadata.assetTotals?.length) {
          noteMetadata.assetTotals = proposalMetadata.assetTotals;
        }
        if (!dbTransaction?.noteType && proposalMetadata.noteType) {
          noteMetadata.noteType = proposalMetadata.noteType;
        }
        await updateTransactionStatus(transaction.id, ITransactionStatus.Completed, {
          ...feeFields,
          ...noteMetadata,
          delegatedOutputNotes: [],
          displayMessage,
          ...(reclaimed ? { secondaryAccountId: undefined } : sender ? { secondaryAccountId: sender } : {}),
          ...(txId ? { transactionId: txId } : {}),
          completedAt: Math.floor(Date.now() / 1000)
        });
        try {
          if (proposalMetadata.adoptableNotes?.length) {
            await adoptBridgeDeliveries(transaction.id, proposalMetadata.adoptableNotes);
          } else {
            await adoptLandedConsume(transaction.id);
          }
        } catch (adoptError) {
          console.warn('[Guardian] Could not adopt delegated consume deliveries before side effects', {
            txId: transaction.id,
            error: adoptError
          });
        }
        await finishConsumeSideEffects(transaction.id, dbTransaction, midenNameClaims);
      }
      await stampPostSubmitStage(transaction.id, 'complete');
      clearInMemoryClaimPacketSecretIfNeeded(transaction);
      return;
    } catch (error) {
      if (executionCommitted) {
        console.warn('[Guardian] Post-commit handling failed after Guardian execution committed', {
          txId: transaction.id,
          proposalId: proposalResult.id,
          error
        });
        recordLeftCandidate(transaction, service, proposalResult, proposalStamps, transaction.attemptId);
        clearInMemoryClaimPacketSecretIfNeeded(transaction);
        throw new LandedTailError(error, { transactionId: committedTxId });
      }
      if (isGuardianExecutionInDoubt(error)) {
        recordLeftCandidate(transaction, service, proposalResult, proposalStamps, transaction.attemptId);
        if (transaction.attemptId !== undefined) {
          await recordKeptCandidate(
            transaction.id,
            attemptContextOf(transaction, proposalResult.nonce),
            isKilledPipeline(error) ? 'kill' : 'error-text'
          );
        }
      } else if (error instanceof GuardianExecutionFailedError) {
        if (!error.rolledBack) {
          recordLeftCandidate(transaction, service, proposalResult, proposalStamps, transaction.attemptId);
          if (transaction.attemptId !== undefined) {
            await recordKeptCandidate(
              transaction.id,
              attemptContextOf(transaction, proposalResult.nonce),
              isKilledPipeline(error) ? 'kill' : 'error-text'
            );
          }
        } else {
          try {
            await forgetPersistedCandidate(transaction, proposalResult.nonce);
          } catch (abandonError) {
            console.warn('[Guardian] Could not forget candidate after failed Guardian execution', abandonError);
          }
        }
      } else {
        try {
          await forgetPersistedCandidate(transaction, proposalResult.nonce);
          await withOutgoingGuardianDeadline(
            () => service.abandonCandidate(proposalResult.nonce, proposalResult.id),
            'abandoning the guardian candidate after failed Guardian execution'
          );
        } catch (abandonError) {
          console.warn('[Guardian] Could not abandon candidate after failed Guardian execution', abandonError);
          recordUnabandonedCandidate(transaction.accountId, service, proposalResult, proposalStamps);
        }
      }
      clearInMemoryClaimPacketSecretIfNeeded(transaction);
      throw error;
    }
  } else if (transaction.type === 'send' || transaction.type === 'consume') {
    console.log(
      `[Guardian] Executing proposal ${proposalResult.id} via wallet-side proving (type=${transaction.type}, executionMode=${service.executionMode})`
    );
  }

  let result: TransactionResult;
  // Did the outgoing guardian's co-signature come back? This is the exact
  // boundary between "no chain write has been attempted" and "one may be in
  // flight", and the direct-switch escape below is gated on it.
  //
  // It has to be a flag rather than a reading of the error, because the try
  // spans both sides of that boundary: the co-sign is guardian HTTP, but
  // everything after it is the leaf, which executes, proves, and SUBMITS. A
  // submit-time transport failure ("failed to fetch", a timeout) is
  // indistinguishable by message from the outgoing operator going silent -
  // `isGuardianUnreachableError` falls through to a substring match on the
  // message - so classifying the error alone would let a rotation that is
  // already in the mempool trigger a SECOND, unilateral `update_guardian`.
  let guardianCoSignReturned = false;
  // Did THIS attempt's inline leaf report 'submitting'? Set by the stamp only `runGuardianPipeline` is handed, once it
  // resolves: a failed crossing write stops that leaf before its submit. The leaf awaits the stamp in this realm before
  // its submit call, so a failure past the submit always finds this set, and a failed abandon below is marked for retry
  // only after a failure that provably preceded the submit (#1317). The offscreen leaf's stamps are fire-and-forget
  // OFFSCREEN_STAGE_EVENTs, droppable and able to arrive after its reply, so their absence proves nothing: an attempt
  // dispatched offscreen never marks. A failure before that dispatch (the co-sign, the bridge claim, the stage writes)
  // never left this realm, so it is pre-submit on either route. Not the row's `mayHaveSubmitted`: sticky across
  // attempts and stamped before dispatch on every row carrying request bytes, it would stop the retry for every
  // recallable send, swap, Earn deposit and custom execute.
  const offscreenLeaf = shouldRouteGuardianLeafOffscreen(transaction.type);
  let offscreenDispatched = false;
  let preDispatchPinWritten = false;
  let submitLeafEntered = false;
  let submitStageRecorded = false;
  let inlineSubmitNotReached = false;
  // Outside the try, so `attemptContextOf` must not throw here: a throw would skip the catch's abandon of the pushed
  // proposal. Guarded only for that reason: a row without an attempt id (none reaches here through pickup) fails at
  // the leaf's own `attemptContextOf` inside the try, where the abandon runs.
  const baseStampStage = stageStampFor(
    transaction.id,
    transaction.attemptId === undefined ? undefined : attemptContextOf(transaction, proposalResult.nonce)
  );
  const stampStage = isReviewedNativeBridge(transaction)
    ? ownedBridgeStageStamp(transaction, baseStampStage)
    : baseStampStage;
  const attemptId = transaction.attemptId;
  const submitGate = offscreenSubmitGate(stampStage, {
    reviewedBurn: isSepoliaBurn(transaction) ? transaction : undefined,
    retractCrossing:
      attemptId === undefined ? undefined : () => retractSubmitCrossing(transaction.id, attemptId, 'sending'),
    retireCrossing:
      attemptId === undefined ? undefined : () => markAttemptPreSubmitEndOrThrow(transaction.id, attemptId)
  });
  try {
    // The LAST outgoing-guardian round trip. The three calls above it carry the
    // 30s outgoing deadline precisely because a silent operator wedges the row at
    // `signing-proposal`, and this call reaches the same operator over the same
    // connection. Without it a rotation that survived the bounded calls would
    // wait here on the fetch boundary's GUARDIAN_REQUEST_TIMEOUT_MS per request,
    // which `switch-guardian` absorbs worst: it has no requeue and no Retry.
    //
    // Bounded for `switch-guardian` ONLY, deliberately. For a send the same
    // silence is a stall, not a trap: the fetch boundary cuts it off at a minute
    // and sends requeue and retry, while imposing a 30s ceiling there would fail
    // transactions on a merely slow-but-healthy operator that would otherwise
    // have completed. The asymmetry is the point: the deadline buys an escape
    // hatch for the type that has none, and buys the other types nothing but a
    // new way to fail.
    //
    // KNOWN IMPRECISION: this call is not purely a guardian round trip.
    // `signAndCreateTransactionRequest` holds `withWasmClientLock` across the
    // operator POST and the request build, because signing syncs and previews on
    // the shared client. A contended local lock - an AutoSync tick, someone else's
    // local prove - can therefore burn the 30s before the operator is asked, and
    // the escape then attributes local contention to the guardian. The cold
    // co-sign above is exposed the same way. Accepted rather than papered over:
    // the consequence is that a rotation the user explicitly asked for completes
    // unilaterally instead of coordinated, which is the same end state by a
    // worse-attributed route, and it costs a leftover pending delta on a healthy
    // operator (best-effort abandoned below). A silent operator is the case that
    // matters, and the hold's deadline ceiling evicts it at about 30s.
    await assertOwnedNativeBridgeSource(transaction);
    const approval = isSepoliaBurn(transaction)
      ? (await import('./sepolia-approval')).sepoliaApproval(transaction)
      : undefined;
    const guardedSigner = (key: string, inputs: string) => {
      approval?.assertCurrent();
      const sign: RawSigner = signCallback;
      return sign(key, inputs, approval?.assertCurrent);
    };
    const tr =
      transaction.type === 'switch-guardian'
        ? await withOutgoingGuardianDeadline(
            () =>
              service.signAndCreateTransactionRequest(
                proposalResult.id,
                transaction.requestBytes,
                outgoingGuardianHold('switch-guardian hot co-sign')
              ),
            'co-signing the switch-guardian request with the outgoing guardian'
          )
        : approval
          ? await service.signAndCreateTransactionRequest(
              proposalResult.id,
              transaction.requestBytes,
              undefined,
              approval.assertCurrent
            )
          : await service.signAndCreateTransactionRequest(proposalResult.id, transaction.requestBytes);
    // Past the guardian round trip. Everything below can reach the chain, so the
    // direct-switch escape in the catch is closed from here on.
    guardianCoSignReturned = true;
    approval?.assertCurrent();

    const chainAnchorB64 = proposalResult.metadata?.chainAnchor;
    // A NEAR Intents send (a `bridged-send` row, or a `send` row of an older build) must not submit past its deadline.
    const oneClick = nearIntentsSendTrackingOf(transaction);
    const oneClickDeadline = oneClick
      ? assertOneClickFundingDeadlineMatches(
          oneClick.fundingDeadline,
          oneClick.request.deadline,
          oneClick.quote.quote.deadline
        )
      : undefined;
    const oneClickRequired = oneClick !== undefined;

    await requireBridgeSubmitClaim(transaction);
    const testAuthorizationKind = await authorizeTestGuardianRequest(transaction, tr, async noteId => {
      const client = await getMidenClient();
      return withWasmClientLock(async hold => {
        const record = await client.getInputNote(noteId);
        assertStillHoldingLock(hold, 'after reading the exact authorized consume note');
        return record?.toNote() ?? null;
      });
    });
    await setTransactionStage(transaction.id, 'sending');
    const attempt = attemptContextOf(transaction, proposalResult.nonce);
    if (offscreenLeaf) {
      // Offscreen leaf (issue #260, slice 6a). The fully-signed, guardian-co-
      // signed request crosses as bytes: its extended advice map - where the hot
      // / cold / guardian co-signatures live - is preserved by
      // `TransactionRequest.serialize()` (Rust `Serializable for TransactionRequest`
      // writes `advice_map.write_into(target)`; §4.0), so the offscreen realm
      // executes the identical request. execute→prove→submit→apply runs whole-op
      // in the offscreen doc as ONE killable op; the executeRequest keystore sign
      // reaches the SW-resident vault via the EXISTING OFFSCREEN_SIGN_REQUEST
      // reverse channel (no new IPC). On a deadline/close kill the offscreen op
      // rejects with a retryable OperationAbortedError, and the SW catch below
      // treats it as the inline path treats a kill: a row that can await a verdict
      // keeps its candidate for the node's verdict (#1081), and only a row that
      // cannot await one runs `abandonCandidate`.
      //
      // The per-step stage stamps (PR #524) cross too: the offscreen leaf stamps the
      // SAME three boundaries `runGuardianPipeline` does (executing / proving /
      // submitting) and posts each as an OFFSCREEN_STAGE_EVENT, which the proxy
      // replays through this callback. Guardian is the wallet's DEFAULT account type
      // and the SW build defaults the flag ON, so a flag-ON-only gap here would blank
      // the step durations on the primary send flow of the primary platform.
      //
      // The submit crossing rides that same channel - 'submitting' arrives like
      // any other stage and `stageStampFor` records it - but a replayed stamp is
      // not a substitute for pinning the guard here, because the failure this
      // guards against is precisely the one that eats the replay: a realm killed
      // between `submit()` and the event reaching the SW leaves the row looking
      // never-broadcast. So pin it before dispatch and accept the
      // over-approximation, which errs the safe way (a needless rebuild rather
      // than a second payment).
      //
      // Only where there ARE bytes to pin, which is what makes the
      // over-approximation affordable. The flag is sticky and vetoes the cached-
      // request clear in `requeueTransactionForRetry`, so stamping a row that
      // caches nothing would assert a crossing on a row with neither bytes nor a
      // captured id - the exact shape `requeueFailedTransaction` refuses - and
      // brick every non-recallable guardian send on its FIRST failure, the
      // vault-slot rejection included. A guardian send with no recall window
      // takes `createSendProposal` and caches nothing, so it is left alone.
      // Serialized before the pin and the flag: a request that cannot serialize never reached the leaf.
      const requestBytes = await withProposalStep('submit_serialize', async () => tr.serialize());
      if (transaction.requestBytes !== undefined) {
        preDispatchPinWritten = true;
        const pinned = await withProposalStep('submit_pin', () => pinGuardianCrossing(transaction.id, attempt));
        if (pinned === false) {
          preDispatchPinWritten = false;
          const mismatch = new Error(
            `Attempt ${attempt.attemptId} is no longer current for transaction ${transaction.id}`
          );
          markSubmitGateRecordFailure(mismatch, 'crossing_write_failed');
          const unrecorded = new SubmitCrossingUnrecordedError(transaction.id, mismatch, 'crossing_write_failed');
          markSubmitCrossingState(unrecorded, 'unwritten');
          throw markErrorBeforeSubmit(unrecorded);
        }
      }
      offscreenDispatched = true;
      submitLeafEntered = true;
      result = await runGatedWriteLeaf({
        txId: transaction.id,
        attempt,
        offscreen: true,
        submitGate,
        deferPreSubmitKillMark: preDispatchPinWritten,
        leaf: () =>
          dispatchGuardianPipeline(
            transaction.accountId,
            requestBytes,
            transaction.delegateTransaction,
            approval ? guardedSigner : signCallback,
            stampStage,
            chainAnchorB64,
            submitGate.gate,
            oneClickDeadline,
            oneClickRequired,
            testAuthorizationKind,
            ...(approval ? [approval.expiresAt] : [])
          )
      });
    } else {
      submitLeafEntered = true;
      result = await runInlineGuardianLeaf({
        txId: transaction.id,
        attemptId,
        accountId: transaction.accountId,
        tr,
        delegateTransaction: transaction.delegateTransaction,
        stampStage,
        tagUnopenedBeforeSubmit: isSepoliaBurn(transaction),
        options: {
          oneClickDeadline,
          oneClickRequired,
          ...(approval
            ? {
                burnApproval: { ...approval, signer: guardedSigner },
                recheckBeforeSubmit: () => assertOwnedNativeBridgeSource(transaction)
              }
            : {}),
          testAuthorizationKind,
          shortfallContext: (() => {
            const consumeTx = transaction.type === 'consume' ? (transaction as ConsumeTransaction) : undefined;
            return {
              outgoing: shortfallTargetOf(transaction) ?? gcPurchaseShortfallTarget(consumeTx),
              consumeNoteCount: consumeTx ? consumeNoteCountOf(consumeTx) : 'not_applicable'
            };
          })()
        },
        onSubmittingStageRecorded: () => {
          submitStageRecorded = true;
        },
        onSubmittingStageRetracted: () => {
          submitStageRecorded = false;
        },
        onPreSubmitFailure: () => {
          inlineSubmitNotReached = true;
        }
      });
    }
  } catch (error) {
    submitGate.settle();
    await submitGate.drain();
    // The message goes in the FORMAT STRING, not only in the object. Chrome
    // truncates strings nested inside a logged object's preview (~100 chars),
    // and a guardian write's whole diagnostic value is the executor's reason,
    // which sits at the END of a long chain: "Offscreen call 'guardianPipeline'
    // failed: failed to execute transaction: transaction execution failed:
    // <reason>". Logged only as `{ error }` it is cut mid-prefix - a CI failure
    // here reported nothing past "transaction executi…", which is the part every
    // guardian failure shares. The object stays for the stack.
    console.error(
      `Error during Guardian transaction submission or execution: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { error }
    );
    // The leaf proved this attempt ended before its submit (#1081): retire its pin, so the locked-sign and
    // unauthorized requeues and the Failed tail all inherit it and it blocks no other row's notes. When
    // `pinGuardianCrossing` already wrote `mayHaveSubmitted = true`, retirement must use the throwing check and
    // finish before `gateShut` or `markKilledBeforeSubmit` takes effect (#2325).
    const rawGateShut = offscreenDispatched && !submitGate.opened();
    const preSubmitConfirmed =
      (hasErrorBeforeSubmit(error) &&
        (offscreenDispatched ||
          (!isPostStampBridgeVeto(error) && !(submitStageRecorded && isSubmitCrossingUnrecorded(error))))) ||
      rawGateShut ||
      inlineSubmitNotReached ||
      isKilledBeforeSubmit(error) ||
      (!submitLeafEntered && isConfirmedKill(error));
    let preDispatchPinRetired = !preDispatchPinWritten;
    if (preSubmitConfirmed) {
      if (preDispatchPinWritten) {
        if (transaction.attemptId === undefined) {
          preDispatchPinRetired = false;
        } else {
          try {
            await markAttemptPreSubmitEndOrThrow(transaction.id, transaction.attemptId);
            preDispatchPinRetired = true;
          } catch (retireError) {
            console.warn(
              `[submit-evidence] could not retire the pre-dispatch pin of attempt ${transaction.attemptId} on ${transaction.id}`,
              retireError
            );
            preDispatchPinRetired = false;
          }
        }
      } else if (transaction.attemptId !== undefined) {
        await markAttemptPreSubmitEnd(transaction.id, transaction.attemptId);
      }
    }
    const gateShut = rawGateShut && preDispatchPinRetired;
    let rethrownError: unknown = error;
    if (!preDispatchPinRetired) {
      markInsideSubmitLeaf(error);
    } else if (isKilledPipeline(error) && (gateShut || (!submitLeafEntered && isConfirmedKill(error)))) {
      markKilledBeforeSubmit(error);
    } else if (isSepoliaBurn(transaction) && !isKilledPipeline(error) && (preSubmitConfirmed || !submitLeafEntered)) {
      rethrownError = markErrorBeforeSubmit(error);
    }
    // Kept for the node's verdict on a row that can await one (#1081): after a kill, whose pipeline may still submit,
    // or once this attempt may have crossed its submit, abandoning would retract a co-signature the chain may be about
    // to consume. The crossing is this attempt's own, as for the mark below: the inline leaf awaits its 'submitting'
    // stamp before it submits, and the offscreen leaf tags every error it raises before its submit call. Never the
    // row's `mayHaveSubmitted`, which an earlier attempt or the pre-dispatch pin may have raised: it would keep a
    // candidate that can never land, and the entry recorded for it would keep the row from ever being proven safe. A
    // refusal after the crossing is kept too, since no classifier tells it from a lost response; a resolved submit is
    // the landed path's.
    const keptForVerdict =
      (canAwaitVerdict(transaction) || transaction.type === 'switch-signature-scheme') &&
      !isApplyAfterSubmitError(error) &&
      !gateShut &&
      !inlineSubmitNotReached &&
      !isKilledBeforeSubmit(error) &&
      (isKilledPipeline(error) ||
        (submitStageRecorded &&
          (!hasErrorBeforeSubmit(error) || isPostStampBridgeVeto(error) || isSubmitCrossingUnrecorded(error))) ||
        (offscreenDispatched && !hasErrorBeforeSubmit(error)));
    if (keptForVerdict) {
      // Recorded plain with its proposal's stamps and this attempt's id: the next proposal's settlement gate waits on
      // it, and the release dates it and abandons its nonce only while the record is still this attempt's
      // (`guardianCandidateRelease`).
      recordLeftCandidate(transaction, service, proposalResult, proposalStamps, transaction.attemptId);
      if (transaction.attemptId !== undefined) {
        const source = isKilledPipeline(error) ? 'kill' : isIndefiniteSubmitOutcomeError(error) ? 'error-text' : 'end';
        await recordKeptCandidate(transaction.id, attemptContextOf(transaction, proposalResult.nonce), source);
      }
      if (transaction.type === 'switch-signature-scheme') {
        await parkSignatureSwitch(transaction);
        return;
      }
    }
    if (isPoisonedPipeline(error) && !inlineSubmitNotReached && !gateShut && !isKilledBeforeSubmit(error)) {
      // A lock-recovery eviction ABANDONED this pipeline; its transaction may
      // still land. Abandoning the candidate would retract a co-signature the
      // chain may be about to consume. Let the next cycle's 409 pending-conflict
      // path reconcile instead (issue #775). An inline leaf that never called
      // submit is the exception: its candidate can be abandoned safely below.
      throw error;
    }
    // The landed shape proves the submit resolved (#1233): the node has the write, so this
    // candidate WILL land. Abandoning it anyway asks the guardian to discard a delta the chain is
    // about to consume; on slow inclusion the guardian finalizes that, drops the landed delta and
    // releases the account onto stale state for up to a minute. A failure that cannot show the
    // submit resolved abandons unless the candidate was kept above: after a poison kill on any
    // row, and on a row that awaits a verdict after any kill or once the attempt may have crossed
    // its submit (#1081). Both leaves wrap every post-submit failure as the apply-after-submit
    // error.
    const submitResolved = isApplyAfterSubmitError(error);
    // The node has the write, so its candidate is on the Guardian now: the next proposal's gate asks about it (#312).
    if (submitResolved) recordLeftCandidate(transaction, service, proposalResult, proposalStamps);
    // The same hand-over as the success path below, for a switch whose submit resolved and whose
    // local apply then failed (#1233); never after a kill or a pre-submit failure, whose delta the
    // chain may never see.
    if (submitResolved && transaction.type === 'switch-guardian') {
      await pushSwitchDeltaToOutgoingGuardian(transaction, service, proposalResult);
    }
    // In memory too: the landed reconcile runs in this call stack and abandons this nonce's candidate
    // when the node discards the write.
    if (
      submitResolved &&
      (transaction.type === 'replace-hot-key' ||
        transaction.type === 'switch-signature-scheme' ||
        transaction.type === 'update-procedure-threshold')
    ) {
      transaction.extraInputs = {
        ...transaction.extraInputs,
        proposalNonce: proposalResult.nonce,
        proposalId: proposalResult.id
      };
    }
    // Observe commitments immediately on state_conflict before abandonCandidate can block up to 30s or mutate state.
    if (
      guardianCoSignReturned &&
      !isApplyAfterSubmitError(error) &&
      submitRejectedNodeError(error) === 'state_conflict' &&
      typeof service.observeAccountCommitmentRelation === 'function'
    ) {
      try {
        const accountCommitmentRelation = await service.observeAccountCommitmentRelation();
        annotateStateConflictReport(error, {
          ...snapshotStateConflictReport(error),
          accountCommitmentRelation
        });
      } catch {
        // Diagnostic observation must never mask the transaction error.
      }
    }
    // A Guardian `commitment_mismatch` refused the push before it wrote a candidate, so there is nothing to abandon.
    if (!submitResolved && !keptForVerdict && !isGuardianCommitmentMismatch(error)) {
      try {
        // DEADLINE-BOUNDED, like the identical cleanup on the cold co-sign path.
        // This call reaches the same operator, over the same transport, that the
        // failure above may have been its silence - so unbounded it does not delay
        // the failure, it replaces it with a hang, and moves the wedge fifteen
        // lines rather than closing it. Worse than the row itself: this runs inside
        // the FIFO loop's Web Lock, so a hang here stops EVERY account's sends,
        // claims and swaps, and takes `cancelStuckTransactions` (which lives inside
        // the same loop) down with it, so the row is not even reaped.
        await forgetPersistedCandidate(transaction, proposalResult.nonce);
        await withOutgoingGuardianDeadline(
          () => service.abandonCandidate(proposalResult.nonce, proposalResult.id),
          'abandoning the guardian candidate after a failed submission'
        );
      } catch (abandonError) {
        // Cleanup must never mask the transaction failure. The abandonment call
        // is idempotent, so the account's next proposal retries it (#1317), but
        // only after a failure that provably preceded the submit: an inline
        // attempt whose ordered stamp never reported 'submitting', or an
        // offscreen-routed one whose request never reached its leaf. A kill may
        // have submitted (a realm killed between submit and its stamp reaching
        // here surfaces as one), and so may an inline attempt that reported
        // 'submitting'; each keeps this one abandon and leaves no mark. The
        // offscreen leaf's stamps can be lost, so an attempt dispatched offscreen
        // marks only when its submit gate never opened (#1644), and the retry never
        // adds an abandon to a write the chain may still consume.
        console.error('Failed to request Guardian candidate abandonment', {
          nonce: proposalResult.nonce,
          error: abandonError
        });
        if (
          (hasErrorBeforeSubmit(error) &&
            (offscreenDispatched ||
              (!isPostStampBridgeVeto(error) && !(submitStageRecorded && isSubmitCrossingUnrecorded(error))))) ||
          gateShut ||
          inlineSubmitNotReached ||
          isKilledBeforeSubmit(error) ||
          (!offscreenDispatched && !isKilledPipeline(error) && !submitStageRecorded)
        ) {
          recordUnabandonedCandidate(transaction.accountId, service, proposalResult, proposalStamps);
        }
      }
    }
    // The FOURTH and last outgoing-guardian failure point, behaving like the
    // other three. A `switch-guardian` that reaches here because the operator is
    // unreachable, cannot co-sign or refuses has no requeue and no user-facing Retry, so
    // rethrowing ends it Failed and leaves the user pointed at the very guardian
    // they were trying to escape - the exact dead end this feature exists to
    // remove.
    //
    // `guardianCoSignReturned` is what makes it safe, and it is NOT redundant
    // with the error classifier. Unlike the other three sites, this catch also
    // covers the leaf - execute, prove, submit, apply - so a node-side transport
    // failure at submit arrives here worded exactly like a silent guardian and
    // classifies as unreachable. Diverting on the classifier alone would build
    // and submit a second `update_guardian` while the first was in the mempool:
    // at best a wasted on-chain write, at worst a row that ends Failed while the
    // rotation landed, leaving the vault naming the old operator with no
    // completion to fix it. Only a failure BEFORE the co-signature came back is
    // provably pre-submit. Post-co-sign failures rethrow, which is what keeps
    // the outer catch's `isApplyAfterSubmitError` reconcile path reachable.
    //
    // The poison case above is deliberately excluded and still rethrows - an
    // evicted pipeline is abandoned rather than stopped, and may yet submit.
    //
    // A refusal of the final co-sign (any HTTP 4xx) goes to the direct path too,
    // under the same `guardianCoSignReturned` condition.
    const finalCoSignTrigger =
      transaction.type === 'switch-guardian' && !guardianCoSignReturned ? directSwitchTriggerFor(error) : undefined;
    if (finalCoSignTrigger !== undefined) {
      console.warn(
        `[Guardian] outgoing guardian ${finalCoSignTrigger} at the final co-sign - switching directly on-chain:`,
        error
      );
      await generateDirectSwitchGuardianTransaction(
        transaction as SwitchGuardianTransaction,
        signCallback,
        guardianProvider,
        `outgoing guardian ${finalCoSignTrigger} at the final co-sign, after the proposal was pushed: ${describeError(
          error
        )}`
      );
      return;
    }
    throw rethrownError;
  } finally {
    clearClaimPacketRequestBytesIfNeeded(transaction);
  }

  // From the landing on, so a client replaced by the commit wait or the Guardian sync is not retired for this result.
  await runLandedTail(transaction, result, async () => {
    recordLeftCandidate(transaction, service, proposalResult, proposalStamps);

    // Clears the WORKER's copy of a prover outage, and only ever that one. Each
    // realm holds its own `connectivity-state` module state, so this cannot reach
    // the offscreen document's - which is why the offscreen leaf marks and clears
    // its own, right where the prove happens.
    //
    // What this clears is the worker-realm mark from the inline leaf's delegated
    // prove, on a build with the offscreen route off. The requeue path above
    // (`index.ts`, gated on the row's stage being `proving`) is a third case and
    // one that only the inline leaf can reach at all, since the offscreen leaf
    // reports no stages and leaves the row at `sending`. Unconditional here rather
    // than gated on which leaf ran: clearing a flag that was never set is a no-op,
    // and the alternative is a condition that has to be kept in step with the
    // routing predicate.
    clearConnectivityIssue('prover');

    // Before the commit wait, so the outgoing guardian can canonicalize the switch as soon as the
    // block lands (#1233), and before the id read, so a switch whose id cannot be read reconciles on
    // the same facts as one whose apply failed.
    if (transaction.type === 'switch-guardian') {
      await pushSwitchDeltaToOutgoingGuardian(transaction, service, proposalResult);
    }

    // For switch-guardian, the new guardian must be seeded with the POST-switch
    // account state. submit() returns after submission, not after inclusion, so
    // without this wait finalizeGuardianSwitch would serialize the pre-switch
    // account and register that stale state with the new guardian.
    // For replace-hot-key, we wait so the WalletAccount.hotPublicKey swap in
    // complete only happens once the on-chain rotation is final - otherwise a
    // resync could race with stale on-chain state and pick the wrong canonical
    // hot pubkey.
    // For update-procedure-threshold, we wait so the post-completion guardian
    // re-registration serializes the COMMITTED post-threshold state - otherwise it
    // could push a pre-threshold blob and leave the guardian diverged again.
    if (STRUCTURAL_GUARDIAN_TYPES.includes(transaction.type)) {
      await stampPostSubmitStage(transaction.id, 'confirming');
      // The tx id, re-derived from the (possibly offscreen-round-tripped) result
      // rather than a separate handle: the offscreen pipeline returns only the
      // serialized TransactionResult, and `executedTransaction()` survives that
      // round-trip (slice 5b). Only this wait uses it, so a value row never reads it.
      const id = readTailTransactionId(transaction, result);
      // Route the commit-wait through the proxy so it polls the SAME client that
      // applied the tx: the offscreen realm flag-on (which ran the whole leaf), the
      // SW client flag-off. A raw `getMidenClient().waitForTransactionCommit(id)` here
      // would, flag-on, poll the dormant/unsynced SW client, time out at ~60s, fall
      // through the guardian catch to cancelTransaction → Failed, and SKIP the
      // structural completion below (e.g. leaving replace-hot-key's chain rotation done
      // but the local hot-key pointer stale). Flag-off, the proxy runs the exact same
      // `withWasmClientLock(getMidenClient().waitForTransactionCommit)` block as before.
      await waitForStructuralCommit(id, service, proposalResult, transaction.type, transaction.accountId);
    }

    // Sync the cached hot service so the next consumer sees post-tx state.
    //
    // Skipped for the structural ops (replace-hot-key / update-procedure-threshold
    // / switch-guardian): each runs on a transient/cold service and invalidates
    // the cached hot service in its completion handler (clearGuardianServiceFor),
    // so there's nothing useful to sync here. For switch-guardian specifically a
    // sync here would also be MIS-ORDERED: completeSwitchGuardianTransaction must
    // run finalizeGuardianSwitch (register on the new guardian) "before anything
    // else touches the local cache or storage", and this runs before the
    // completion switch below.
    //
    // The landed row's bookkeeping, before its completion writes it Completed: the on-chain submit succeeded, so a sync
    // failure here must NOT propagate (it would fail a landed transaction). The next sync tick reconciles. The tail
    // read what the completion reads before this sync, which can replace the client.
    if (!STRUCTURAL_GUARDIAN_TYPES.includes(transaction.type)) {
      await stampPostSubmitStage(transaction.id, 'guardian-syncing');
      let synced = false;
      try {
        if (transaction.type === 'send') {
          await service.sync({ postSubmit: true });
        } else {
          await service.sync();
        }
        synced = true;
      } catch (error) {
        console.warn('[Guardian] post-completion sync failed; will reconcile on next tick', error);
      }
      if (synced) await stampPostSubmitStage(transaction.id, 'guardian-synced');
    }

    switch (transaction.type) {
      case 'send':
        await completeSendTransaction(transaction as SendTransaction, result);
        break;
      case 'consume':
        await completeConsumeTransaction(transaction.id, result);
        break;
      case 'switch-guardian':
        await completeSwitchGuardianTransaction(
          transaction as SwitchGuardianTransaction,
          result,
          service,
          guardianProvider
        );
        break;
      case 'replace-hot-key':
        await completeReplaceHotKeyTransaction(transaction as ReplaceHotKeyTransaction, result, guardianProvider);
        break;
      case 'switch-signature-scheme':
        await completeSignatureSwitch(transaction, guardianProvider, readTailTransactionId(transaction, result));
        break;
      case 'update-procedure-threshold':
        await completeUpdateProcedureThresholdTransaction(
          transaction as UpdateProcedureThresholdTransaction,
          result,
          service
        );
        break;
      case 'swap':
        await completeSwapTransaction(transaction as SwapTransaction, result);
        break;
      case 'bridged-send':
        await completeBridgedSendTransaction(transaction as BridgedSendTransaction, result);
        break;
      case 'earn-deposit':
        // Same completion as the non-Guardian path: extract the committed P2IDE
        // collateral note id and mark the row Deposited. `createEarnP2IDENote` reads
        // `outputNoteIds[0]` off this row to hand the note back to the Epoch SDK, so
        // routing this to the generic custom-tx completion would strand the deposit.
        await completeEarnDepositTransaction(transaction as EarnDepositTransaction, result);
        break;
      case 'register-name':
        await completeRegisterNameTransaction(transaction, result);
        break;
      case 'execute':
      default:
        await completeCustomTransaction(transaction, result);
        break;
    }

    await stampPostSubmitStage(transaction.id, 'complete');
  });
  clearInMemoryClaimPacketSecretIfNeeded(transaction);
};

let lastLapOutcome: QueueLoopIdleReason = 'no_prior_lap';
const recordLastLapOutcome = (reason: QueueLoopIdleReason): void => {
  lastLapOutcome = reason;
  recordQueueLoopIdleReason(reason);
};

export const generateTransactionsLoop = async (
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  useWorker: boolean = true,
  guardianProvider: GuardianAccountProvider,
  priorLoopIdleReason: QueueLoopIdleReason = lastLapOutcome
): Promise<boolean | 'requeued' | void> => {
  const canFinalizeSignatureSwitch = guardianProvider.finalizeSignatureSwitch !== undefined;
  await cancelStuckTransactions('tx_loop');
  let admissionMembers: readonly QueueAdmissionMember[] = [];
  await cancelStaleQueuedTransactions(
    rows => {
      admissionMembers = rows;
      pruneQueueAdmission(rows);
    },
    priorLoopIdleReason,
    row => restoreUnconfirmedBurn(row.id)
  );

  // Import any notes needed for queued transactions.
  //
  // Isolated from the rest of the lap by its OWN try/catch, which is the point.
  // Unguarded - and it runs ahead of the lap's own try - a throw here aborted the
  // whole lap into the caller's bare catch: no queued transaction picked up, no row
  // failed, nothing but a log line, for as long as the import kept failing. Every
  // driver funnels through this one loop, so that is the whole pipeline: no send,
  // no swap, no claim, in any realm.
  //
  // Continuing costs the dependent row instead, and that trade is deliberate.
  // `queueNoteImport` is followed by a consume of that note, so a lap that
  // proceeds picks it up, cannot find the note, and marks it Failed. But a Failed
  // consume is recoverable - the note stays claimable and a later auto-consume
  // re-initiates it, with no double-payment risk, because nothing was ever
  // submitted - whereas a skipped lap blocks money movement wallet-wide AND
  // reaps that same consume anyway once `cancelStaleQueuedTransactions` reaches
  // MAX_QUEUED_AGE, half an hour later, under a message that points nowhere near
  // the note queue.
  //
  // Skipping was tried (round 7 of the review on #777) and is strictly worse for
  // a second reason: an eviction ABANDONS the import hold mid-loop, so before the
  // banking fix in `importAllNotes` no attempt was spent and the next lap's queue
  // was byte-identical - the skip had no exit condition at all.
  try {
    await importAllNotes();
  } catch (e) {
    logger.warning('Failed to import queued notes; continuing with the transaction lap', e);
  }

  // Wait for other in progress transactions
  const inProgressTransactions = await getTransactionsInProgress();
  if (inProgressTransactions.length > 0) {
    const blocker = inProgressTransactions[0] ? headOfLineBlockerOf(inProgressTransactions[0]) : undefined;
    const sightingUpdates: QueueSightingUpdate[] = [];
    for (const member of admissionMembers) {
      recordQueueAdmission(member, 'in_progress_gate');
      sightingUpdates.push({ row: member, observation: 'in_progress_gate', blocker });
    }
    persistQueueSightings(sightingUpdates);
    retainQueueSightings(admissionMembers);
    recordLastLapOutcome('in_progress_gate');
    return;
  }

  // Find transactions waiting to process
  const queued = await readTransactionIndexChunks(
    Repo.transactions,
    statusIndexSpecs([ITransactionStatus.Queued]),
    () => true
  );
  const queuedTransactions: ITransaction[] = [];
  for (const row of queued) {
    if (queuedUncertainBurn(row)) await restoreUnconfirmedBurn(row.id);
    else queuedTransactions.push(row);
  }
  // `initiatedAt` is whole SECONDS, so rows queued in the same second tie -- and a
  // stable sort then preserves whatever order Dexie handed back, which is primary-key
  // order over random `uuid()`s. FIFO was approximate and a deliberate enqueue order
  // was silently randomized: Claim All queues the native-asset group first precisely
  // so the claim that funds the vault runs before the claims that must pay a fee out
  // of it, and that intent was being discarded here. `queuedSeq` breaks the tie
  // monotonically; rows predating it sort as 0, i.e. ahead, which is true of them.
  queuedTransactions.sort(compareQueuedOrder);
  if (queuedTransactions.length === 0) {
    pruneQueueAdmission([]);
    recordLastLapOutcome('queue_empty');
    return;
  }

  // Process the oldest ELIGIBLE transaction. A tx requeued after a transient
  // guardian pending-delta 409 carries a `nextEligibleAt` cooldown; skip it while
  // that is in the future so it doesn't monopolize the loop as the oldest row and
  // starve another account's queued tx. A tx with no `nextEligibleAt` is always
  // eligible (backward compatible). If every queued tx is still cooling down there
  // is nothing to do this cycle; MAX_QUEUED_AGE remains the terminal cap.
  const now = Math.floor(Date.now() / 1000);
  const examined: QueueAdmissionMember[] = [];
  const examinedIds = new Set<string>();
  const sightingUpdates: QueueSightingUpdate[] = [];
  const nextTransaction = queuedTransactions.find(tx => {
    const ready = isQueuedRowEligible(tx, now, canFinalizeSignatureSwitch);
    examined.push(tx);
    examinedIds.add(tx.id);
    const observation = ready ? 'selected' : 'row_ineligible';
    recordQueueAdmission(tx, observation);
    sightingUpdates.push({ row: tx, observation });
    return ready;
  });
  pruneQueueAdmission(examined);
  const selectedBlocker = nextTransaction ? headOfLineBlockerOf(nextTransaction) : undefined;
  for (const tx of queuedTransactions) {
    if (examinedIds.has(tx.id)) continue;
    noteQueueSighting(tx, 'not_reached');
    sightingUpdates.push({ row: tx, observation: 'not_reached', blocker: selectedBlocker });
  }
  persistQueueSightings(sightingUpdates);
  retainQueueSightings(queuedTransactions);
  if (!nextTransaction) {
    recordLastLapOutcome('no_eligible_row');
    return;
  }
  recordLastLapOutcome('lap_selected');

  // Call safely to cancel transaction and unlock records if something goes wrong
  beginAttemptInThisRealm(nextTransaction.id);
  // Held through the catch arm too: its writes are how a failure reaches the row.
  const endBackgroundExecution = beginBackgroundExecution();
  preflightSyncThrewByAttempt.delete(nextTransaction);
  candidateAbandonOutcomeByAttempt.delete(nextTransaction);
  try {
    await generateTransaction(nextTransaction, signCallback, useWorker, guardianProvider);
    preflightSyncThrewByAttempt.delete(nextTransaction);
    candidateAbandonOutcomeByAttempt.delete(nextTransaction);
    // After the row's completion and outside every hold, so the vault it reads already holds this transaction.
    await recordPositionEvents(nextTransaction.id);
  } catch (e) {
    const preflightSyncThrew = preflightSyncThrewByAttempt.get(nextTransaction) === true;
    preflightSyncThrewByAttempt.delete(nextTransaction);
    const lockedCandidateAbandon = candidateAbandonOutcomeByAttempt.get(nextTransaction);
    candidateAbandonOutcomeByAttempt.delete(nextTransaction);
    logger.warning('Failed to generate transaction', e);
    // A throw after the leaf resolved is a landed row (PR #2183). It is settled before the pre-send sync, locked and kill
    // arms below, each of which would requeue or fail a write the node already holds, and a Failed row's Retry would
    // submit it again.
    if (isLandedTailError(e)) {
      await settleLandedValueRow(nextTransaction.id, e, nextTransaction.attemptId);
      await recordPositionEvents(nextTransaction.id, { anchor: landedFactsOf(e).applied === true });
      return false;
    }
    // A stable code string, when the SDK attaches one (web-sdk sets `code`; the
    // offscreen bus re-attaches a forwarded code as `errorCode`). web-sdk 0.16
    // maps only a couple of account-tracking variants, so most failures arrive
    // code-less and are classified by text instead - see `isApplyAfterSubmitError`.
    const errorCode = extractSdkErrorCode(e);

    // If the failure was caused by the wallet being locked mid-sign,
    // leave the tx Queued rather than marking it Failed - the next
    // auto-consume cycle (after the wallet unlocks) will retry it.
    // This prevents the note-loss scenario the 1000-op stress run
    // surfaced: lock during executeTransaction → tx cancelled → next
    // cycle starts fresh but some races can leave the note stuck.
    // One locked signal, `isLockedError(e)`: an explicit `reason:'locked'` tag
    // (thrown by the guardian provider when the vault is null, or attached to the
    // write's own rejection) or a message the SDK built from the sign callback's
    // error. It defers the tx for retry after unlock rather than marking it Failed.
    // The tag rides on `e` itself, for both paths: the offscreen write
    // tags its error from an op-keyed record, and `withWasmClientLock` tags an
    // inline hold's rejection from the record keyed by that hold (the proxy's
    // writes and the guardian execute alike). Nothing ambient is read here: a
    // realm-wide slot let a dry run's or an earlier write's locked sign requeue an
    // unrelated failure, including one already on chain (#878 review).
    //
    // The abandonment exclusion sits on the WHOLE locked condition, not just inside
    // `isLockedError` (issue #775): an evicted write's error can carry a locked tag
    // recorded before the eviction, and the locked branch requeues the row as a
    // fresh write while the abandoned pipeline can still submit, turning one send
    // into two payments. The requeue's "strictly pre-submit" justification below
    // is exactly what an abandonment breaks. `abandoned` covers three kill shapes at any
    // depth of the cause chain (#1313): an eviction, an offscreen deadline kill
    // (`OperationAbortedError`, from the identical point) and a terminated client. Only
    // the eviction and the abort may still be running (`isRunningPipelineKill`; `cancel.ts`
    // treats the two as one class). The indefinite outcome proves the submit call was
    // reached, which breaks both arms' strictly-pre-submit premise (#1081).
    const abandoned = isAbandonedWriteError(e);

    // The initial sync is the only pipeline step that runs while the committed
    // row is still Queued at `syncing`. An ordinary failure at that boundary is
    // strictly pre-build for every transaction type, so defer it instead of
    // turning a transient RPC error into a terminal failure. Re-read the row:
    // `nextTransaction` predates the stage stamp, and a concurrent user cancel
    // must win over this retry. The boundary skips the requeue only for a running kill,
    // which may still be running after its caller rejects, an indefinite submit outcome,
    // a lock or a permanent rejection. So a failure whose only kill is a terminated client
    // is deferred: the SDK refused the call or stopped the worker running it. The outcome
    // is read off the text even under a terminated client, since it proves the submit was reached.
    // A permanent rejection cannot succeed on retry, so deferring it only spends the 30-minute
    // MAX_QUEUED_AGE budget on ~60 lock-held syncs and then reports the generic expiry instead of
    // the node's own answer. `notes.ts` already carves the same predicate out of its transient set
    // for the same reason, after a permanent 400 burned ~288 retries there.
    // Only requeue when `syncUnderBoundedLock()` itself threw before returning; post-sync
    // `assertOwnedNativeBridgeSource` and pickup-time validation refusals can share
    // `status === Queued && stage === 'syncing'` and must fail immediately.
    const currentRow = await Repo.transactions.where({ id: nextTransaction.id }).first();
    if (
      preflightSyncThrew &&
      !isRunningPipelineKill(e) &&
      !carriesIndefiniteSubmitOutcome(e) &&
      !isLockedError(e) &&
      !isPermanentHttpRejection(e) &&
      currentRow?.status === ITransactionStatus.Queued &&
      currentRow.stage === 'syncing'
    ) {
      logger.warning('Pre-send sync failed; requeueing transaction for a later cycle');
      try {
        await requeueTransactionForRetry(
          nextTransaction.id,
          nextTransaction.type,
          'syncing',
          SYNC_FAILURE_REQUEUE_COOLDOWN_SEC,
          'preflight_sync_failed'
        );
      } catch (requeueError) {
        logger.warning('Failed to requeue transaction after pre-send sync failure', requeueError);
      }
      return false;
    }

    // Exclude Sepolia burns (unlock rotates `unlockId`) and Epoch reviewed bridges.
    // Never requeue an attempt that already crossed submit, kept a Guardian candidate,
    // or a row that carries `mayHaveSubmitted`.
    if (
      !abandoned &&
      (nextTransaction.attemptId === undefined || currentRow?.attemptId === nextTransaction.attemptId) &&
      !attemptHasCrossedOrKeptCandidate(currentRow, nextTransaction.attemptId) &&
      currentRow?.mayHaveSubmitted !== true &&
      !isSepoliaBurn(nextTransaction) &&
      !hasEpochReviewedOutput(nextTransaction) &&
      isLockedError(e)
    ) {
      logger.warning('Wallet locked during tx generation; requeueing tx for retry after unlock');
      // Genuinely RE-QUEUE it. `generateTransaction` already advanced the row to
      // `GeneratingTransaction` (before any signing), and that status is exactly
      // what `getTransactionsInProgress()` selects - so a bare `return` would pin
      // the FIFO for every account until the stuck reaper Failed this row half an
      // hour later. Nothing reached the chain: the failure is a locked vault at
      // sign time, or at the crossing's recovery copy. Both are strictly pre-submit,
      // so requeueing cannot double-spend.
      // Wrapped: `updateTransactionStatus` throws on an already-terminal row (a
      // concurrent cancel), and that throw must not escape the loop's catch.
      try {
        await requeueTransactionForRetry(
          nextTransaction.id,
          nextTransaction.type,
          'syncing',
          LOCKED_REQUEUE_COOLDOWN_SEC,
          'wallet_locked',
          candidateAbandonExtra(lockedCandidateAbandon),
          nextTransaction.attemptId
        );
      } catch (requeueError) {
        logger.warning('Failed to requeue locked transaction', requeueError);
      }
      return false;
    }

    // Submit succeeded but apply failed: the tx IS live on chain. Mark
    // as Completed (not Failed) so the activity tab shows the right
    // outcome; the next sync will reconcile note states via
    // ConsumedExternal. Retrying would hit the node's nullifier check
    // and produce a misleading "already consumed" error.
    if (isApplyAfterSubmitError(e)) {
      await settleLandedValueRow(nextTransaction.id, e, nextTransaction.attemptId);
      await recordPositionEvents(nextTransaction.id, { anchor: landedFactsOf(e).applied === true });
      return false;
    }

    // Diagnostic only. If the input note was already consumed on chain, the
    // pre-flight nullifier check transitioned it to ConsumedExternal; the tx is
    // then marked Failed below (it never reached chain) while the note stays
    // reconciled, so subsequent cycles won't retry it. This branch logs that
    // case when the SDK labels it - web-sdk 0.16 does not emit an
    // `InputNoteAlreadyConsumedOnChain` code, so it is currently only reachable
    // from a code explicitly attached by a caller or a future SDK. It changes no
    // behaviour either way; the funds-critical classification is
    // `isApplyAfterSubmitError` above.
    if (errorCode === 'InputNoteAlreadyConsumedOnChain') {
      logger.warning('Input note already consumed on chain; tx unnecessary');
    }

    // #260 follow-up #3a: node-verify a deadline-killed CONSUME (mirrors the
    // guardian catch in generateTransaction). An OperationAbortedError on a
    // consume whose note the node reports as consumed BY THIS CLIENT'S OWN tx
    // ('landed-local') → mark Completed (the note WAS claimed), no requeue;
    // 'processing' → leave the row in progress for the stuck reaper; otherwise
    // (incl. 'landed-external' - consumed but not provably mine) fall through to
    // the funds-safe Failed path below. Send/swap/execute are untouched
    // (deferred #3b).
    if (await tryCompleteKilledConsume(nextTransaction, e)) {
      await recordPositionEvents(nextTransaction.id, { anchor: false });
      return false;
    }

    // Cancel the transaction if it hasn't already been cancelled
    const tx = await Repo.transactions.where({ id: nextTransaction.id }).first();
    if (tx && !hasLeftQueue(tx)) {
      await cancelGeneratedTransaction(tx, e, nextTransaction.attemptId, guardianProvider);
    } else if (
      tx?.status === ITransactionStatus.Failed &&
      (isIndefiniteSubmitOutcomeError(e) ||
        isGuardianExecutionInDoubt(e) ||
        (e instanceof GuardianExecutionFailedError && !e.rolledBack)) &&
      canAwaitVerdict(tx)
    ) {
      // A row a user cancel already failed still takes the Unconfirmed write's terminal-row branch, as the Guardian
      // catch's does: the pipeline has stopped, so the cancel's in-flight window ends and the attempt gains its entry.
      await cancelTransactionAfterPipelineStopped(tx, e, nextTransaction.attemptId);
    }
    return false;
  } finally {
    endAttemptInThisRealm(nextTransaction.id);
    endBackgroundExecution();
  }

  // Every requeue arm leaves its row Queued with a cooldown of at least 15 s, while a row parked for its recovery seed
  // keeps the due `nextEligibleAt` the pick took it at. Read outside the try: a failed read must reject the pass, not
  // run the pipeline-failure arms against a row that finished.
  const ran = await Repo.transactions.where({ id: nextTransaction.id }).first();
  const turnedAway =
    ran?.status === ITransactionStatus.Queued &&
    ran.nextEligibleAt !== undefined &&
    ran.nextEligibleAt > Math.floor(Date.now() / 1000);
  return turnedAway ? 'requeued' : true;
};

export const safeGenerateTransactionsLoop = async (
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  useWorker: boolean = true,
  guardianProvider: GuardianAccountProvider
): Promise<TransactionsLoopOutcome> => {
  return navigator.locks
    .request<Promise<TransactionsLoopOutcome>>(`generate-transactions-loop`, { ifAvailable: true }, async lock => {
      if (!lock) {
        recordQueueLoopIdleReason('lock_held');
        return 'idle';
      }
      const priorIdleReason = peekQueueLoopIdleReason();
      const { getWalletStorageFailure } = await import('../storage-health');
      if (await getWalletStorageFailure()) {
        recordLastLapOutcome('storage_unavailable');
        return 'idle';
      }

      const result = await generateTransactionsLoop(signCallback, useWorker, guardianProvider, priorIdleReason);
      if (peekQueueLoopIdleReason() === 'lock_held') recordQueueLoopIdleReason(lastLapOutcome);
      if (result === true) return 'processed';
      if (result === 'requeued') return 'requeued';
      return result === false ? 'failed' : 'idle';
    })
    .catch((e): TransactionsLoopOutcome => {
      recordLastLapOutcome('loop_error');
      logger.error('Error in safe generate transactions loop', e);
      return 'failed';
    });
};

/**
 * Start background transaction processing for dApp transactions.
 * This runs the transaction loop without any UI, using the backend's signTransaction directly.
 * Polls every 5 seconds until all queued transactions are processed.
 */
export const startBackgroundTransactionProcessing = (
  signCallback: (publicKey: string, signingInputs: string) => Promise<Uint8Array>,
  useWorker: boolean = false,
  guardianProvider: GuardianAccountProvider
) => {
  // Process transactions in a loop until none are left
  const processLoop = async () => {
    let hasMore = true;
    let attempts = 0;
    // Cap the number of loop passes, not wall-clock time. Each pass now runs one
    // full generate cycle whose guardian ops can spend up to the conflict-retry
    // budget (~60s) before returning, so 60 passes is NOT "5 minutes" - it's a
    // pass ceiling that, together with the 5s inter-pass wait, just bounds how
    // long this background driver keeps polling. Terminal per-tx caps live
    // elsewhere: MAX_QUEUED_AGE (queued) and MAX_WAIT_BEFORE_CANCEL (in-flight).
    const maxAttempts = 60;

    while (hasMore && attempts < maxAttempts) {
      attempts++;
      await safeGenerateTransactionsLoop(signCallback, useWorker, guardianProvider);

      // Check if there are more transactions to process
      const remaining = await getAllUncompletedTransactions();
      hasMore = remaining.length > 0;

      if (hasMore) {
        // Wait before next attempt
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
    }
  };

  // Run in background (don't await)
  processLoop().catch(e => {
    console.error('[BackgroundTxProcessor] Error:', e);
  });
};
