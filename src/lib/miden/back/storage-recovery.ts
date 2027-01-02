import { Account, getWasmOrThrow, NoteFile } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';

import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { commitmentFromPublicKeyHex, sameCommitment } from 'lib/secure-hot-key/commitment';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';
import type { WalletAccount, WalletStorageRecoveryResult } from 'lib/shared/types';
import { safeOwnDiagnosticData } from 'lib/telemetry/closed-root-diagnostics';
import { markSubmitGateRecordFailure } from 'lib/telemetry/offscreen-guardian-diagnostics';
import {
  reportWalletStorageRecoveryFailed,
  type WalletStorageRecoveryCause,
  type WalletStorageRecoveryJournalStep,
  type WalletStorageRecoveryStage
} from 'lib/telemetry/storage-recovery-diagnostics';
import { WalletType } from 'screens/onboarding/types';

import { midenClientProxy, reloadOffscreenEndpointOverrides, runsWasmInThisRealm } from './miden-client-proxy';
import { errorNameOf } from './offscreen-codec';
import {
  getStorageJournalMaxBytes,
  recoverySnapshotByteLength,
  recoverySnapshotByteLengthUpperBound,
  type RecoveryAccount,
  type RecoveryData
} from './storage-journal';
import { withUnlocked, store } from './store';
import type { Vault } from './vault';
import {
  ITransactionStatus,
  STRUCTURAL_GUARDIAN_TYPES,
  type IBridgedSendExtraInputs,
  type IConsumeExtraInputs,
  type IEarnDepositExtraInputs,
  type IRegisterNameExtraInputs,
  type ISendExtraInputs,
  type ISubmitEvidence,
  type ISwitchGuardianExtraInputs,
  type ITransaction
} from '../db/types';
import { inStorageTurn } from '../front/storage';
import { resolveGuardianEndpoint } from '../guardian/account';
import { registerGuardianOrigin } from '../guardian/native-http';
import { readAccountChainStates, type AccountChainState } from '../guardian/recovery-verification';
import { isGuardianRequestTimeout } from '../guardian/serialize';
import { WalletSigner } from '../guardian/signer';
import { getQuarantinedNoteCommitments, getQuarantinedNoteIds } from '../note-quarantine';
import * as Repo from '../repo';
import { canonicalWalletAccountId } from '../sdk/helpers';
import { assertWasmHoldCurrent, resetMidenClient, withWasmClientLock } from '../sdk/miden-client';
import { normalizedCommitment } from '../sdk/note-details-commitment';
import { ID_ONLY_NOTE_TYPE, isPublicAccountUnavailableError } from '../sdk/storage-recovery-ops';
import { chooseSdkRecoveryStore } from '../sdk/store-name';
import { isWasmTrap, readWasmHandle } from '../sdk/wasm-handle';
import { MAX_AUTHORIZATION_LIFETIME_SECONDS, MAX_WINDOW_SECONDS } from '../spending-limits/policy';
import type { PersistedSpendingLimit } from '../spending-limits/types';
import {
  clearVerifiedStorageFailure,
  getWalletStorageFailure,
  markWalletStorageUnavailable,
  observeWalletStorageError,
  WalletStorageUnavailableError
} from '../storage-health';
import { isPrivateSwapOrder, SOLVER_ORDER_MAX_BYTES } from '../swap/order-note-type';
import { hasUnresolvedAttempt, isUnconfirmedFailure } from '../transaction/constants';
import { orderFromSavedRequest, swapOpensOrderFromRead } from '../transaction/pinned-replay-check';
import { judgeSubmitEvidence } from '../transaction/reconcile-judge';
import { createNodeReads, observedCadenceMs, RPC_READ_TIMEOUT_MS } from '../transaction/reconcile-reads';
import { readsAsNotConfirmed } from '../transaction/submission-feedback';
import { COMPLETED_HOLD_GRACE_SEC } from '../transaction/verdict-rules';

const PROOF_NOTE_TYPE = 'NoteWithProof';

async function withInlineWasmLock<T>(run: (assertHold: (where: string) => void) => Promise<T>): Promise<T> {
  if (!runsWasmInThisRealm()) return run(() => {});
  return withWasmClientLock(hold => run(where => assertWasmHoldCurrent(hold, where)));
}

type ParsedRecoveryNote = {
  identity: string | undefined;
  idOnly: boolean;
  proof: boolean;
};

function parseRecoveryNote(bytes: string): ParsedRecoveryNote {
  const file = NoteFile.deserialize(b64ToU8(bytes)) as NoteFile & { detailsCommitment?(): string | undefined };
  return readWasmHandle(file, parsed => {
    const noteType = parsed.noteType();
    if (noteType === ID_ONLY_NOTE_TYPE) return { identity: undefined, idOnly: true, proof: false };
    const commitment = parsed.detailsCommitment?.();
    const rawIdentity = commitment ?? parsed.noteId()?.toString();
    return {
      identity: rawIdentity === undefined ? undefined : normalizedCommitment(rawIdentity),
      idOnly: false,
      proof: noteType === PROOF_NOTE_TYPE
    };
  });
}

function recoveryNoteIdentity(bytes: string): string | undefined {
  return parseRecoveryNote(bytes).identity;
}

async function readExistingNoteFiles(
  retained: ReadonlySet<string | undefined>,
  quarantinedIds: ReadonlySet<string>,
  quarantinedCommitments: ReadonlySet<string>,
  assertCurrent: () => void,
  setCause?: (cause: WalletStorageRecoveryCause) => void
): Promise<{ files: string[]; consumed: Map<string, string> }> {
  const files: string[] = [];
  const consumed = new Map<string, string>();
  const retainedIdentities = [...retained].filter((id): id is string => id !== undefined);
  const quarantinedIdList = [...quarantinedIds];
  const quarantinedCommitmentList = [...quarantinedCommitments];
  let after: string | undefined;
  for (;;) {
    assertCurrent();
    const page = await midenClientProxy.listRecoveryNoteFilesPage(
      {
        after: after ?? null,
        retainedIdentities,
        quarantinedIds: quarantinedIdList,
        quarantinedCommitments: quarantinedCommitmentList
      },
      assertCurrent
    );
    assertCurrent();
    files.push(...page.files);
    for (const [key, nullifier] of page.consumed) consumed.set(key, nullifier);
    if (page.nextCursor === null) return { files, consumed };
    if (after !== undefined && page.nextCursor <= after) {
      setCause?.('storage_error');
      throw new WalletStorageUnavailableError();
    }
    after = page.nextCursor;
  }
}

async function confirmConsumedNotes(candidates: ReadonlyMap<string, string>): Promise<Set<string>> {
  if (!candidates.size) return new Set();
  const node = await createNodeReads();
  const entries = [...candidates];
  const confirmed = new Set<string>();
  for (let i = 0; i < entries.length; i += 8) {
    const batch = await Promise.all(
      entries.slice(i, i + 8).map(async ([identity, nullifier]) => {
        const spentAt = await node.nullifierHeight(nullifier, 0, RPC_READ_TIMEOUT_MS);
        return typeof spentAt === 'number' ? identity : undefined;
      })
    );
    for (const id of batch) {
      if (id !== undefined) confirmed.add(normalizedCommitment(id));
    }
  }
  return confirmed;
}

function hasSerializedOrderNoteBytes(row: object, isRaw = false): boolean {
  const extraInputs: unknown = Reflect.get(row, 'extraInputs');
  if (!extraInputs || typeof extraInputs !== 'object') return false;
  const bytes: unknown = Reflect.get(extraInputs, 'orderNoteBytes');
  if (bytes instanceof Uint8Array) return bytes.byteLength > 0;
  if (Array.isArray(bytes)) return bytes.length > 0;
  return (
    isRaw && typeof bytes === 'object' && bytes !== null && Repo.isV2RecoveryTransfer(row) && Repo.isTaggedBytes(bytes)
  );
}

function hasRedPacketReclaim(row: object): boolean {
  const extraInputs: unknown = Reflect.get(row, 'extraInputs');
  if (!extraInputs || typeof extraInputs !== 'object') return false;
  const slots: unknown = Reflect.get(extraInputs, 'claimPacketReclaimSlots');
  return (
    Reflect.get(extraInputs, 'claimPacket') !== undefined ||
    Reflect.get(extraInputs, 'claimPacketReclaimMeta') !== undefined ||
    Reflect.get(extraInputs, 'claimPacketReclaimSettlement') !== undefined ||
    (Array.isArray(slots) && slots.length > 0)
  );
}

function hasUnexpiredSpendingLimitAuth(row: object, authSince: number): boolean {
  const authId: unknown = Reflect.get(row, 'spendingLimitAuthorizationId');
  if (typeof authId !== 'string' || authId.length === 0) return false;
  const initiatedAt: unknown = Reflect.get(row, 'initiatedAt');
  return (
    typeof initiatedAt !== 'number' || !Number.isSafeInteger(initiatedAt) || initiatedAt < 0 || initiatedAt >= authSince
  );
}

function hasActiveHeldNotes(row: object, nowSec: number): boolean {
  const heldNoteIds: unknown = Reflect.get(row, 'heldNoteIds');
  if (!Array.isArray(heldNoteIds) || heldNoteIds.length === 0) return false;
  if (Reflect.get(row, 'status') !== ITransactionStatus.Completed) return false;
  const completedAt: unknown = Reflect.get(row, 'completedAt');
  return (
    typeof completedAt === 'number' &&
    Number.isSafeInteger(completedAt) &&
    nowSec - completedAt < COMPLETED_HOLD_GRACE_SEC
  );
}

function isOutcomeSensitiveFailure(row: ITransaction, nowSec: number): boolean {
  return (
    row.status === ITransactionStatus.Failed &&
    (isUnconfirmedFailure(row) || hasUnresolvedAttempt(row) || readsAsNotConfirmed(row, nowSec))
  );
}

function shouldKeepHeldNotes(row: ITransaction, nowSec: number): boolean {
  return (
    row.heldNoteIds !== undefined &&
    (hasActiveHeldNotes(row, nowSec) ||
      ((row.type === 'execute' || row.type === 'consume') && isOutcomeSensitiveFailure(row, nowSec)))
  );
}

function compactBridgeOperationSafetyShell(op: unknown): Record<string, unknown> | undefined {
  if (!op || typeof op !== 'object') return undefined;
  const version: unknown = Reflect.get(op, 'version');
  const owner: unknown = Reflect.get(op, 'owner');
  const operationId: unknown = Reflect.get(op, 'operationId');
  const revision: unknown = Reflect.get(op, 'revision');
  if (version !== 1 || owner !== 'wallet' || typeof operationId !== 'string' || typeof revision !== 'string') {
    return undefined;
  }
  const sepoliaBurn: unknown = Reflect.get(op, 'sepoliaBurn');
  const walletScope: unknown = Reflect.get(op, 'walletScope');
  const walletScopeNetwork: unknown =
    walletScope && typeof walletScope === 'object' ? Reflect.get(walletScope, 'network') : undefined;
  const review: unknown = Reflect.get(op, 'review');
  const route: unknown = review && typeof review === 'object' ? Reflect.get(review, 'route') : undefined;
  const recovery: unknown = route && typeof route === 'object' ? Reflect.get(route, 'recovery') : undefined;
  const recoveryNetwork: unknown =
    recovery && typeof recovery === 'object' ? Reflect.get(recovery, 'network') : undefined;
  if (sepoliaBurn === undefined && walletScopeNetwork !== 'testnet' && recoveryNetwork !== 'testnet') {
    return undefined;
  }
  return {
    version: 1,
    owner: 'wallet',
    operationId,
    revision,
    review: recoveryNetwork !== undefined ? { route: { recovery: { network: recoveryNetwork } } } : {},
    ...(sepoliaBurn !== undefined && { sepoliaBurn }),
    ...(walletScopeNetwork !== undefined && { walletScope: { network: walletScopeNetwork } })
  };
}

function compactFailedSafetyExtras(row: ITransaction): Record<string, unknown> | undefined {
  if (!row.extraInputs || typeof row.extraInputs !== 'object') return undefined;
  const kept: Record<string, unknown> = {};
  if (row.type === 'bridged-send') {
    const provider: unknown = Reflect.get(row.extraInputs, 'provider');
    const epochStatus: unknown = Reflect.get(row.extraInputs, 'epochStatus');
    const marketDeposit: unknown = Reflect.get(row.extraInputs, 'marketDeposit');
    const destinationNetwork: unknown = Reflect.get(row.extraInputs, 'destinationNetwork');
    const oneClick: unknown = Reflect.get(row.extraInputs, 'oneClick');
    const usdcxBurn: unknown = Reflect.get(row.extraInputs, 'usdcxBurn');
    const sourceNetwork: unknown =
      usdcxBurn && typeof usdcxBurn === 'object' ? Reflect.get(usdcxBurn, 'sourceNetwork') : undefined;
    const bridgeOperation = compactBridgeOperationSafetyShell(Reflect.get(row.extraInputs, 'bridgeOperation'));
    if (provider !== undefined) kept.provider = provider;
    if (epochStatus === 'failed') kept.epochStatus = epochStatus;
    if (marketDeposit !== undefined) kept.marketDeposit = marketDeposit;
    if (destinationNetwork !== undefined) kept.destinationNetwork = destinationNetwork;
    if (oneClick !== undefined) kept.oneClick = oneClick;
    if (sourceNetwork !== undefined) kept.usdcxBurn = { sourceNetwork };
    if (bridgeOperation !== undefined) kept.bridgeOperation = bridgeOperation;
  } else if (row.type === 'send') {
    const oneClick: unknown = Reflect.get(row.extraInputs, 'oneClick');
    if (oneClick !== undefined) kept.oneClick = oneClick;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

function hasInvalidSpendingTimestamp(row: object): boolean {
  if (Reflect.get(row, 'spentUsd') === undefined) return false;
  if (Reflect.get(row, 'restoredFromBackup') === true && Reflect.get(row, 'retainedRecoverySpend') !== true) {
    return false;
  }
  const initiatedAt: unknown = Reflect.get(row, 'initiatedAt');
  return typeof initiatedAt !== 'number' || !Number.isSafeInteger(initiatedAt) || initiatedAt < 0;
}

const textEncoder = new TextEncoder();

function jsonStringByteLength(value: string): number {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}

const SWAP_PRESERVED_EXTRA_FIELDS = [
  'balanceScope',
  'orderId',
  'landedOrder',
  'requestOrder',
  'requestedFaucetId',
  'requestedAmount',
  'expirySeconds',
  'expiresAt',
  'autoConsume',
  'slippageBps',
  'settledAt',
  'reclaimedAt',
  'expiryTriggeredAt',
  'lineageClosedAt',
  'orderNoteSpentAt',
  'recoveredTip',
  'recoveredCheckpoint',
  'solverPost',
  'paybackVerification',
  'recoveredPaybacks'
] as const;

const BRIDGED_SEND_PRESERVED_EXTRA_FIELDS: readonly Exclude<
  keyof IBridgedSendExtraInputs,
  'epochCollateralRequestBytes'
>[] = [
  'epochReviewedOutput',
  'bridgeOperation',
  'agglayerRoute',
  'epochAllocatorUrl',
  'provider',
  'usdcxBurn',
  'marketDeposit',
  'destinationAddress',
  'destinationNetwork',
  'destinationChain',
  'oneClick',
  'sourceFaucetId',
  'claimStatus',
  'depositReady',
  'claimTxHash',
  'agglayerExitTxHash',
  'agglayerExitTxHashUnavailable',
  'agglayerExitUnfiled',
  'agglayerDepositCnt',
  'evmTxHash',
  'recallBlocks',
  'reclaimHeight',
  'reclaimNoteId',
  'submitClaimed',
  'intentNonce',
  'outputAmount',
  'outputSymbol',
  'fillTxHash',
  'shieldFunding',
  'fillChainId',
  'epochStatus'
];

const SEND_PRESERVED_EXTRA_FIELDS: readonly (keyof ISendExtraInputs)[] = [
  'recallBlocks',
  'calendarRecallTarget',
  'oneClick',
  'claimPacket',
  'claimPacketReclaimMeta',
  'claimPacketReclaimSlots'
];

const EARN_DEPOSIT_PRESERVED_EXTRA_FIELDS: readonly (keyof IEarnDepositExtraInputs)[] = [
  'epochAllocatorUrl',
  'evmRecipient',
  'marketUid',
  'sourceFaucetId',
  'recallBlocks',
  'intentNonce',
  'evmTxHash',
  'outputAmount',
  'outputSymbol',
  'epochStatus',
  'protocol',
  'chainId'
];

const REGISTER_NAME_PRESERVED_EXTRA_FIELDS: readonly (keyof IRegisterNameExtraInputs)[] = [
  'label',
  'network',
  'registrationNoteId',
  'reclaimHeight',
  'builtAtBlock',
  'priceBaseUnits',
  'networkFeeBaseUnits',
  'phase',
  'failure',
  'lastError',
  'deliveryNoteId',
  'claimTxId',
  'claimAttempts',
  'deliveryScanFrom',
  'phaseUpdatedAt'
];

const CONSUME_PRESERVED_EXTRA_FIELDS: readonly Exclude<keyof IConsumeExtraInputs, 'gcPurchase'>[] = [
  'bridgeIn',
  'swapOrderTxId',
  'swapSettleKind',
  'swapSettlePartial',
  'swapPaybackDepths',
  'swapPaybackAmounts',
  'midenNameClaim',
  'midenNameClaims',
  'claimPacketClaim',
  'claimPacketClaimedPackId',
  'claimPacketReclaimSlots',
  'claimPacketReclaimSettlement'
];

const SWITCH_GUARDIAN_PRESERVED_EXTRA_FIELDS: readonly (keyof ISwitchGuardianExtraInputs)[] = [
  'previousGuardianEndpoint',
  'newGuardianEndpoint',
  'registerFailed',
  'endpointPersistFailed',
  'switchedDirectly',
  'directSwitchReason',
  'commitUnconfirmed',
  'localStateNotSaved',
  'localStateUnrecoverable',
  'switchProposalId',
  'switchDeltaPushed',
  'switchProposalNonce',
  'nodeDiscarded'
];

function copyPreservedExtras(source: object, keys: readonly string[], target: Record<string, unknown>): void {
  for (const key of keys) {
    const value: unknown = Reflect.get(source, key);
    if (value !== undefined) target[key] = value;
  }
}

type CompactionCandidate = {
  id: string;
  compacted: string;
  savings: number;
};

function compactSpendingBase(row: ITransaction): ITransaction {
  const gcPurchase: unknown =
    row.type === 'consume' && row.extraInputs && typeof row.extraInputs === 'object'
      ? Reflect.get(row.extraInputs, 'gcPurchase')
      : undefined;
  return {
    id: row.id,
    type: row.type,
    accountId: row.accountId,
    status: row.status,
    initiatedAt: row.initiatedAt,
    displayIcon: row.displayIcon,
    ...(row.completedAt !== undefined && { completedAt: row.completedAt }),
    ...(row.amount !== undefined && { amount: row.amount }),
    ...(row.spentUsd !== undefined && { spentUsd: row.spentUsd }),
    ...(row.restoredFromBackup !== undefined && { restoredFromBackup: row.restoredFromBackup }),
    ...(row.retainedRecoverySpend !== undefined && { retainedRecoverySpend: row.retainedRecoverySpend }),
    ...(row.mayHaveSubmitted !== undefined && { mayHaveSubmitted: row.mayHaveSubmitted }),
    ...(row.neverCommittedAt !== undefined && { neverCommittedAt: row.neverCommittedAt }),
    ...(gcPurchase !== undefined && { extraInputs: { gcPurchase } })
  };
}

function compactRowPass3a(row: ITransaction, nowSec: number): ITransaction {
  const base = compactSpendingBase(row);
  let extraInputs: Record<string, unknown> | undefined =
    base.extraInputs && typeof base.extraInputs === 'object' ? { ...base.extraInputs } : undefined;
  if (row.extraInputs && typeof row.extraInputs === 'object') {
    const keptExtras: Record<string, unknown> = extraInputs ?? {};
    if (row.type === 'swap') {
      const orderNoteBytes: unknown = Reflect.get(row.extraInputs, 'orderNoteBytes');
      if (
        orderNoteBytes instanceof Uint8Array &&
        orderNoteBytes.byteLength > 0 &&
        orderNoteBytes.byteLength <= SOLVER_ORDER_MAX_BYTES
      ) {
        keptExtras.orderNoteBytes = orderNoteBytes;
      }
      copyPreservedExtras(row.extraInputs, SWAP_PRESERVED_EXTRA_FIELDS, keptExtras);
    } else if (row.type === 'bridged-send') {
      copyPreservedExtras(row.extraInputs, BRIDGED_SEND_PRESERVED_EXTRA_FIELDS, keptExtras);
    } else if (row.type === 'send') {
      copyPreservedExtras(row.extraInputs, SEND_PRESERVED_EXTRA_FIELDS, keptExtras);
    } else if (row.type === 'earn-deposit') {
      copyPreservedExtras(row.extraInputs, EARN_DEPOSIT_PRESERVED_EXTRA_FIELDS, keptExtras);
    } else if (row.type === 'register-name') {
      copyPreservedExtras(row.extraInputs, REGISTER_NAME_PRESERVED_EXTRA_FIELDS, keptExtras);
    } else if (row.type === 'consume') {
      copyPreservedExtras(row.extraInputs, CONSUME_PRESERVED_EXTRA_FIELDS, keptExtras);
    } else if (row.type === 'switch-guardian') {
      copyPreservedExtras(row.extraInputs, SWITCH_GUARDIAN_PRESERVED_EXTRA_FIELDS, keptExtras);
    } else if (row.type === 'replace-hot-key') {
      copyPreservedExtras(row.extraInputs, ['nodeDiscarded', 'mode', 'revokedSignerCommitment'], keptExtras);
    } else if (STRUCTURAL_GUARDIAN_TYPES.includes(row.type)) {
      copyPreservedExtras(row.extraInputs, ['nodeDiscarded'], keptExtras);
    }
    if (Object.keys(keptExtras).length > 0) extraInputs = keptExtras;
  }
  const hasActiveDelivery = Repo.hasActiveNoteDelivery(row, nowSec);
  const hasActiveSendDelegated = row.type === 'send' && hasActiveDelivery;
  const keepHeldNotes = shouldKeepHeldNotes(row, nowSec);
  return {
    ...base,
    ...(row.transactionId !== undefined && { transactionId: row.transactionId }),
    ...(row.faucetId !== undefined && { faucetId: row.faucetId }),
    ...(row.secondaryAccountId !== undefined && { secondaryAccountId: row.secondaryAccountId }),
    ...(row.finalAccountCommitment !== undefined && { finalAccountCommitment: row.finalAccountCommitment }),
    ...(row.spendingLimitAuthorizationId !== undefined && {
      spendingLimitAuthorizationId: row.spendingLimitAuthorizationId
    }),
    ...(row.submitEvidence !== undefined && { submitEvidence: row.submitEvidence }),
    ...(row.outputNoteIds !== undefined && { outputNoteIds: row.outputNoteIds }),
    ...(keepHeldNotes && { heldNoteIds: row.heldNoteIds }),
    ...((row.type === 'consume' || row.status === ITransactionStatus.Failed) && {
      ...(row.noteId !== undefined && { noteId: row.noteId }),
      ...(row.noteIds !== undefined && { noteIds: row.noteIds }),
      ...(row.consumeEntryPoint !== undefined && { consumeEntryPoint: row.consumeEntryPoint }),
      ...(row.rotationFunding !== undefined && { rotationFunding: row.rotationFunding })
    }),
    ...(row.status === ITransactionStatus.Failed && {
      ...(row.error !== undefined && { error: row.error }),
      ...(row.rawError !== undefined && { rawError: row.rawError }),
      ...(row.processingStartedAt !== undefined && { processingStartedAt: row.processingStartedAt }),
      ...(row.stage !== undefined && { stage: row.stage }),
      ...(row.preSubmitStop !== undefined && { preSubmitStop: row.preSubmitStop }),
      ...(row.preSubmitKill !== undefined && { preSubmitKill: row.preSubmitKill }),
      ...(row.proposalEffectRefused !== undefined && { proposalEffectRefused: row.proposalEffectRefused }),
      ...(row.badgeNetwork !== undefined && { badgeNetwork: row.badgeNetwork }),
      ...(row.attemptId !== undefined && { attemptId: row.attemptId }),
      ...(row.guardianCandidate !== undefined && { guardianCandidate: row.guardianCandidate })
    }),
    ...(row.type === 'swap' && row.noteType !== undefined && { noteType: row.noteType }),
    ...(row.type === 'swap' && row.recovered !== undefined && { recovered: row.recovered }),
    ...(row.type === 'swap' && row.recovered === true && row.recovery !== undefined && { recovery: row.recovery }),
    ...(hasActiveDelivery && {
      noteDelivery: row.noteDelivery,
      ...(row.relayNoteIds !== undefined && { relayNoteIds: row.relayNoteIds }),
      ...(row.relayRecipientId !== undefined && { relayRecipientId: row.relayRecipientId }),
      ...(row.relayAckedNoteIds !== undefined && { relayAckedNoteIds: row.relayAckedNoteIds }),
      ...(row.relayDeadNoteIds !== undefined && { relayDeadNoteIds: row.relayDeadNoteIds }),
      ...(row.relayVerifyPushes !== undefined && { relayVerifyPushes: row.relayVerifyPushes }),
      ...(row.relayRetriesStopped !== undefined && { relayRetriesStopped: row.relayRetriesStopped }),
      ...(row.relayAttempts !== undefined && { relayAttempts: row.relayAttempts }),
      ...(row.nextRelayAt !== undefined && { nextRelayAt: row.nextRelayAt }),
      ...(row.relayOutageDeferred !== undefined && { relayOutageDeferred: row.relayOutageDeferred })
    }),
    ...(hasActiveSendDelegated && {
      ...(row.delegatedNoteFileBytes !== undefined && { delegatedNoteFileBytes: row.delegatedNoteFileBytes }),
      ...(row.delegatedOutputNotes !== undefined && { delegatedOutputNotes: row.delegatedOutputNotes })
    }),
    ...(extraInputs !== undefined && { extraInputs })
  };
}

function applyCompactionCandidates(
  candidates: CompactionCandidate[],
  transfers: Record<string, string>,
  data: RecoveryData,
  network: string,
  maxBytes: number,
  currentExcess: number
): number {
  candidates.sort((a, b) => {
    if (b.savings !== a.savings) return b.savings - a.savings;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  let excess = currentExcess;
  for (const candidate of candidates) {
    if (excess <= 0) break;
    transfers[candidate.id] = candidate.compacted;
    excess -= candidate.savings;
    if (excess <= 0) {
      excess = recoverySnapshotByteLength({ ...data, transfers }, network) - maxBytes;
    }
  }
  return excess;
}

export function fitRecoveryDataToBudget(
  data: RecoveryData,
  network: string,
  options?: {
    requiredTransferIds?: ReadonlySet<string>;
    spentSince?: number;
    knownByteLength?: number;
  }
): RecoveryData {
  const maxBytes = getStorageJournalMaxBytes();
  const initialBytes = options?.knownByteLength ?? recoverySnapshotByteLength(data, network);
  if (initialBytes <= maxBytes) return data;
  if (Object.keys(data.transfers).length === 0) return data;

  const nowSec =
    options?.spentSince !== undefined ? options.spentSince + MAX_WINDOW_SECONDS : Math.floor(Date.now() / 1000);
  const spentSince = options?.spentSince ?? nowSec - MAX_WINDOW_SECONDS;
  const authSince = nowSec - MAX_AUTHORIZATION_LIFETIME_SECONDS;
  const required = options?.requiredTransferIds;
  const transfers: Record<string, string> = { ...data.transfers };
  const parsedMap = new Map<string, ITransaction>();

  // Step 1: Re-compact existing transfers in place to heal bloated pre-fix journals.
  for (const [id, raw] of Object.entries(transfers)) {
    let parsedRow: ITransaction | undefined;
    try {
      const parsed = Repo.deserializeRecoveryTransfers({ [id]: raw }, () => true);
      if (parsed[0]) {
        parsedRow = parsed[0];
        parsedMap.set(id, parsedRow);
      }
    } catch {
      // Keep raw entry untouched if deserialization fails.
    }
    if (parsedRow) {
      try {
        const compacted = Repo.serializeRecoveryTransfer(parsedRow, nowSec);
        if (jsonStringByteLength(compacted) < jsonStringByteLength(raw)) {
          transfers[id] = compacted;
          const refreshed = Repo.deserializeRecoveryTransfers({ [id]: compacted }, () => true);
          if (refreshed[0]) parsedMap.set(id, refreshed[0]);
        }
      } catch {
        // Keep raw entry untouched if compaction fails.
      }
    }
  }
  const afterCompact: RecoveryData = { ...data, transfers };
  const afterCompactBytes = recoverySnapshotByteLength(afterCompact, network);
  if (afterCompactBytes <= maxBytes) return afterCompact;

  // Step 2: Evict droppable terminal history oldest-first, preserving active note deliveries, Red Packet reclaims, and order notes longest.
  const droppable: Array<{
    id: string;
    hasActiveDelivery: boolean;
    hasRedPacketReclaim: boolean;
    hasOrderNote: boolean;
    initiatedAt: number;
  }> = [];
  for (const [id, raw] of Object.entries(transfers)) {
    const parsedRow = parsedMap.get(id);
    let row: Record<string, unknown> | undefined = parsedRow as unknown as Record<string, unknown> | undefined;
    if (!row) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') row = parsed as Record<string, unknown>;
      } catch {
        row = undefined;
      }
    }
    if (!row || typeof row !== 'object' || required?.has(id) === true) continue;
    const notBackup = row.restoredFromBackup !== true;
    const isProtected =
      Repo.isUnresolvedRecoveryCrossing(row) ||
      (notBackup &&
        ((row.status !== ITransactionStatus.Completed && row.status !== ITransactionStatus.Failed) ||
          hasUnexpiredSpendingLimitAuth(row, authSince) ||
          hasActiveHeldNotes(row, nowSec) ||
          (parsedRow !== undefined && isOutcomeSensitiveFailure(parsedRow, nowSec)))) ||
      (row.spentUsd !== undefined &&
        (notBackup || row.retainedRecoverySpend === true) &&
        (typeof row.initiatedAt !== 'number' ||
          !Number.isSafeInteger(row.initiatedAt) ||
          row.initiatedAt < 0 ||
          row.initiatedAt > spentSince));
    if (isProtected) continue;
    droppable.push({
      id,
      hasActiveDelivery: parsedRow !== undefined && Repo.hasActiveNoteDelivery(parsedRow, nowSec),
      hasRedPacketReclaim: hasRedPacketReclaim(row),
      hasOrderNote: hasSerializedOrderNoteBytes(row, parsedRow === undefined),
      initiatedAt: typeof row.initiatedAt === 'number' && Number.isFinite(row.initiatedAt) ? row.initiatedAt : 0
    });
  }
  droppable.sort((a, b) => {
    if (a.hasOrderNote !== b.hasOrderNote) return a.hasOrderNote ? 1 : -1;
    if (a.initiatedAt !== b.initiatedAt) return a.initiatedAt - b.initiatedAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const droppablePlain = droppable.filter(
    entry => !entry.hasActiveDelivery && !entry.hasRedPacketReclaim && !entry.hasOrderNote
  );
  const droppableActiveDelivery = droppable.filter(
    entry => entry.hasActiveDelivery && !entry.hasRedPacketReclaim && !entry.hasOrderNote
  );
  const droppableRedPacketReclaim = droppable.filter(entry => entry.hasRedPacketReclaim && !entry.hasOrderNote);
  const droppableWithOrderNote = droppable.filter(entry => entry.hasOrderNote);

  let excess = afterCompactBytes - maxBytes;
  const evictDroppable = (list: typeof droppable): number => {
    let evicted = 0;
    let idx = 0;
    while (excess > 0 && idx < list.length) {
      while (excess > 0 && idx < list.length) {
        const entry = list[idx++]!;
        const raw = transfers[entry.id];
        if (raw === undefined) continue;
        delete transfers[entry.id];
        evicted++;
        excess -= jsonStringByteLength(entry.id) + jsonStringByteLength(raw) + 2;
      }
      if (excess <= 0) {
        excess = recoverySnapshotByteLength({ ...data, transfers }, network) - maxBytes;
      }
    }
    return evicted;
  };

  // Step 2a: Evict plain droppable terminal rows (no active note delivery, no order note) first.
  evictDroppable(droppablePlain);
  if (excess <= 0) return { ...data, transfers };

  // Step 3: Compact protected and deferred terminal resolved rows only if still over budget.
  const buildEligible = () => {
    const list: Array<{ id: string; row: ITransaction }> = [];
    for (const id of Object.keys(transfers)) {
      if (required?.has(id)) continue;
      const row = parsedMap.get(id);
      if (!row) continue;
      const terminalResolved =
        row.status === ITransactionStatus.Completed ||
        (row.status === ITransactionStatus.Failed &&
          (row.neverCommittedAt !== undefined || row.mayHaveSubmitted !== true));
      if (!terminalResolved) continue;
      list.push({ id, row });
    }
    return list;
  };

  // Pass 3a: Strip disposable bloat largest JSON-escaped UTF-8 savings first BEFORE stripping delegated bytes or evicting deferred rows.
  const pass3aEligible = buildEligible();
  const pass3aRows = new Map<string, ITransaction>();
  const pass3aCandidates: CompactionCandidate[] = [];
  for (const { id, row } of pass3aEligible) {
    const raw = transfers[id]!;
    const pass3a = compactRowPass3a(row, nowSec);
    try {
      const compacted = Repo.serializeRecoveryTransfer(pass3a, nowSec);
      pass3aRows.set(id, pass3a);
      const savings = jsonStringByteLength(raw) - jsonStringByteLength(compacted);
      if (savings > 0) pass3aCandidates.push({ id, compacted, savings });
    } catch {
      // Keep existing entry untouched if compaction fails.
    }
  }
  excess = applyCompactionCandidates(pass3aCandidates, transfers, data, network, maxBytes, excess);
  if (excess <= 0) return { ...data, transfers };

  // Pass 3b-1: Strip delegated delivery bytes before evicting active delivery shells or older order-note swaps.
  const delegatedCandidates: CompactionCandidate[] = [];
  for (const { id } of pass3aEligible) {
    const pass3a = pass3aRows.get(id);
    if (!pass3a || (pass3a.delegatedNoteFileBytes === undefined && pass3a.delegatedOutputNotes === undefined)) {
      continue;
    }
    const raw = transfers[id]!;
    const { delegatedNoteFileBytes: _bytes, delegatedOutputNotes: _notes, ...withoutDelegated } = pass3a;
    try {
      const compacted = Repo.serializeRecoveryTransfer(withoutDelegated, nowSec);
      const savings = jsonStringByteLength(raw) - jsonStringByteLength(compacted);
      if (savings > 0) delegatedCandidates.push({ id, compacted, savings });
    } catch {
      // Keep existing entry untouched if compaction fails.
    }
  }
  excess = applyCompactionCandidates(delegatedCandidates, transfers, data, network, maxBytes, excess);
  if (excess <= 0) return { ...data, transfers };

  // Step 2b: Only if still over budget after stripping disposable bloat and delegated bytes, evict active delivery
  // shells first, then rows that lost order notes in Pass 3a, then remaining order-note swap rows oldest-first.
  const liveOrderNote: typeof droppable = [];
  const lostOrderNote: typeof droppable = [];
  for (const entry of droppableWithOrderNote) {
    if (transfers[entry.id] === undefined) continue;
    const liveRow = pass3aRows.get(entry.id) ?? parsedMap.get(entry.id);
    const stillHasOrder =
      liveRow !== undefined
        ? hasSerializedOrderNoteBytes(liveRow as unknown as Record<string, unknown>, false)
        : entry.hasOrderNote;
    (stillHasOrder ? liveOrderNote : lostOrderNote).push(entry);
  }
  evictDroppable(droppableActiveDelivery);
  if (excess <= 0) return { ...data, transfers };
  evictDroppable(droppableRedPacketReclaim);
  if (excess <= 0) return { ...data, transfers };
  evictDroppable(lostOrderNote);
  if (excess <= 0) return { ...data, transfers };
  evictDroppable(liveOrderNote);
  if (excess <= 0) return { ...data, transfers };

  const eligible = buildEligible();

  // Pass 3b-2: Strip swap order metadata (including orderNoteBytes) and non-spending tracking fields.
  const baseCandidates: CompactionCandidate[] = [];
  for (const { id, row } of eligible) {
    const raw = transfers[id]!;
    const keepAuthId = row.spendingLimitAuthorizationId !== undefined && hasUnexpiredSpendingLimitAuth(row, authSince);
    const keepHeldNotes = shouldKeepHeldNotes(row, nowSec);
    const isFailed = row.status === ITransactionStatus.Failed;
    const keepUnconfirmed = isOutcomeSensitiveFailure(row, nowSec);
    const failedExtras = isFailed ? compactFailedSafetyExtras(row) : undefined;
    const base: ITransaction = {
      ...compactSpendingBase(row),
      ...(keepAuthId && { spendingLimitAuthorizationId: row.spendingLimitAuthorizationId }),
      ...(keepHeldNotes && { heldNoteIds: row.heldNoteIds }),
      ...(isFailed && {
        ...(row.preSubmitStop !== undefined && { preSubmitStop: row.preSubmitStop }),
        ...(row.preSubmitKill !== undefined && { preSubmitKill: row.preSubmitKill }),
        ...(row.proposalEffectRefused !== undefined && { proposalEffectRefused: row.proposalEffectRefused }),
        ...(failedExtras !== undefined && { extraInputs: failedExtras as ITransaction['extraInputs'] })
      }),
      ...(keepUnconfirmed && {
        ...(row.error !== undefined && { error: row.error }),
        ...(row.rawError !== undefined && { rawError: row.rawError }),
        ...(row.processingStartedAt !== undefined && { processingStartedAt: row.processingStartedAt }),
        ...(row.stage !== undefined && { stage: row.stage }),
        ...(row.badgeNetwork !== undefined && { badgeNetwork: row.badgeNetwork }),
        ...(row.submitEvidence !== undefined && { submitEvidence: row.submitEvidence }),
        ...(row.rotationFunding !== undefined && { rotationFunding: row.rotationFunding }),
        ...(row.attemptId !== undefined && { attemptId: row.attemptId }),
        ...(row.guardianCandidate !== undefined && { guardianCandidate: row.guardianCandidate }),
        ...(row.type === 'consume' && {
          ...(row.noteId !== undefined && { noteId: row.noteId }),
          ...(row.noteIds !== undefined && { noteIds: row.noteIds }),
          ...(row.consumeEntryPoint !== undefined && { consumeEntryPoint: row.consumeEntryPoint })
        })
      })
    };
    try {
      const compacted = Repo.serializeRecoveryTransfer(base, nowSec);
      const savings = jsonStringByteLength(raw) - jsonStringByteLength(compacted);
      if (savings > 0) baseCandidates.push({ id, compacted, savings });
    } catch {
      // Keep existing entry untouched if compaction fails.
    }
  }
  applyCompactionCandidates(baseCandidates, transfers, data, network, maxBytes, excess);
  return { ...data, transfers };
}

const EVIDENCE_IGNORED_KEYS = new Set([
  'raisedFlag',
  'initialSeenAtBlock',
  'landingSeenAtBlock',
  'landingSeenBy',
  'neverCommittedBy',
  'otherNetworkSince'
]);

function sameEvidenceContext(journalVal: unknown, liveVal: unknown): boolean {
  if (
    typeof journalVal !== 'object' ||
    journalVal === null ||
    Array.isArray(journalVal) ||
    typeof liveVal !== 'object' ||
    liveVal === null ||
    Array.isArray(liveVal)
  ) {
    return false;
  }
  const journalKeys = Object.keys(journalVal).filter(k => Reflect.get(journalVal, k) !== undefined);
  const liveKeys = Object.keys(liveVal).filter(k => Reflect.get(liveVal, k) !== undefined);
  if (journalKeys.length !== liveKeys.length) return false;
  return journalKeys.every(k => Reflect.get(journalVal, k) === Reflect.get(liveVal, k));
}

function sameEvidenceField(key: string, journalVal: unknown, liveVal: unknown): boolean {
  if (key === 'submitContext') return sameEvidenceContext(journalVal, liveVal);
  if (Array.isArray(journalVal)) {
    return (
      Array.isArray(liveVal) &&
      journalVal.length === liveVal.length &&
      journalVal.every((entry, idx) => typeof entry === 'string' && entry === liveVal[idx])
    );
  }
  return journalVal === liveVal;
}

function containsNormalizedEvidence(
  liveEvidence: ITransaction['submitEvidence'],
  journalEvidence: ITransaction['submitEvidence'],
  rowResolvedNeverCommitted: boolean
): boolean {
  if (!journalEvidence?.length) return true;
  if (!liveEvidence?.length) return false;
  const liveByAttempt = new Map<string, ISubmitEvidence>();
  for (const entry of liveEvidence) {
    if (typeof entry.attemptId !== 'string' || liveByAttempt.has(entry.attemptId)) return false;
    liveByAttempt.set(entry.attemptId, entry);
  }
  const seenJournal = new Set<string>();
  for (const journalEntry of journalEvidence) {
    if (typeof journalEntry.attemptId !== 'string' || seenJournal.has(journalEntry.attemptId)) return false;
    seenJournal.add(journalEntry.attemptId);
    const liveEntry = liveByAttempt.get(journalEntry.attemptId);
    if (!liveEntry) return false;
    for (const key of Object.keys(journalEntry)) {
      if (EVIDENCE_IGNORED_KEYS.has(key)) continue;
      const journalVal: unknown = Reflect.get(journalEntry, key);
      if (journalVal === undefined || journalVal === null) continue;
      const liveVal: unknown = Reflect.get(liveEntry, key);
      if (key === 'candidateKept') {
        if (liveVal === journalVal) continue;
        const canRelease =
          journalVal === true &&
          liveVal === undefined &&
          (liveEntry.preSubmitEnd === true ||
            liveEntry.verdict === 'never-committed' ||
            (rowResolvedNeverCommitted && liveEntry.guardianProposalNonce !== undefined));
        if (!canRelease) return false;
        continue;
      }
      if (!sameEvidenceField(key, journalVal, liveVal)) return false;
    }
  }
  return true;
}

async function refreshStaleResolvedCrossings(
  data: RecoveryData,
  network: string,
  assertCurrent: () => void,
  excludeIds?: ReadonlySet<string>
): Promise<{ data: RecoveryData; knownByteLength?: number }> {
  const maxBytes = getStorageJournalMaxBytes();
  const upperBound = recoverySnapshotByteLengthUpperBound(data, network);
  if (upperBound <= maxBytes) return { data, knownByteLength: upperBound };
  const initialBytes = recoverySnapshotByteLength(data, network);
  if (initialBytes <= maxBytes) return { data, knownByteLength: initialBytes };

  const candidateIds: string[] = [];
  for (const [otherId, raw] of Object.entries(data.transfers)) {
    if (excludeIds?.has(otherId)) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && Repo.isUnresolvedRecoveryCrossing(parsed)) {
        candidateIds.push(otherId);
      }
    } catch {
      // Keep unparseable entries untouched so they fail closed.
    }
  }
  if (candidateIds.length === 0) return { data, knownByteLength: initialBytes };

  let storedGeneration: string | undefined;
  let generationReadOk = false;
  try {
    storedGeneration = await Repo.readWalletStoreGeneration();
    generationReadOk = true;
  } catch {
    generationReadOk = false;
  }
  assertCurrent();
  if (!generationReadOk || !data.walletStoreGeneration || storedGeneration !== data.walletStoreGeneration) {
    return { data, knownByteLength: initialBytes };
  }

  let liveRows: Array<ITransaction | undefined> | undefined;
  try {
    liveRows = await Repo.transactions.bulkGet(candidateIds);
  } catch {
    liveRows = undefined;
  }
  assertCurrent();
  if (!liveRows) return { data, knownByteLength: initialBytes };

  const refreshedTransfers: Record<string, string> = { ...data.transfers };
  let refreshedAny = false;
  for (let i = 0; i < candidateIds.length; i++) {
    const cid = candidateIds[i]!;
    const liveRow = liveRows[i];
    if (liveRow === undefined || liveRow.id !== cid || liveRow.restoredFromBackup === true) continue;
    const rowResolvedNeverCommitted =
      liveRow.status === ITransactionStatus.Failed &&
      typeof liveRow.neverCommittedAt === 'number' &&
      Number.isSafeInteger(liveRow.neverCommittedAt) &&
      liveRow.neverCommittedAt >= 0;
    const isTerminalResolved = liveRow.status === ITransactionStatus.Completed || rowResolvedNeverCommitted;
    if (!isTerminalResolved) continue;
    let journalRow: ITransaction | undefined;
    try {
      const parsed = Repo.deserializeRecoveryTransfers({ [cid]: refreshedTransfers[cid]! }, () => true);
      journalRow = parsed[0];
    } catch {
      continue;
    }
    if (!journalRow || Repo.hasDifferentRecoveryIdentity(liveRow, journalRow)) continue;
    if (liveRow.status === ITransactionStatus.Failed && liveRow.attemptId !== journalRow.attemptId) continue;
    if (!containsNormalizedEvidence(liveRow.submitEvidence, journalRow.submitEvidence, rowResolvedNeverCommitted))
      continue;
    try {
      const updated = Repo.serializeRecoveryTransfer(liveRow);
      if (updated !== refreshedTransfers[cid]) {
        refreshedTransfers[cid] = updated;
        refreshedAny = true;
      }
    } catch {
      // Fail closed by keeping the existing journal entry untouched.
    }
  }
  if (!refreshedAny) return { data, knownByteLength: initialBytes };
  const nextData: RecoveryData = { ...data, transfers: refreshedTransfers };
  return { data: nextData, knownByteLength: recoverySnapshotByteLength(nextData, network) };
}

export async function retainWalletNotes(notes: readonly string[], rpc: string, expectedVault?: Vault): Promise<void> {
  return withUnlocked(async ({ vault }) => {
    const assertCurrent = () => {
      if (
        (expectedVault !== undefined && vault !== expectedVault) ||
        store.getState().vault !== vault ||
        getEffectiveRpcUrl() !== rpc
      ) {
        throw new WalletStorageUnavailableError();
      }
    };
    assertCurrent();
    await getWasmOrThrow();
    assertCurrent();
    const durableNotes = notes
      .map(bytes => ({ bytes, parsed: parseRecoveryNote(bytes) }))
      .filter(entry => !entry.parsed.idOnly);
    if (!durableNotes.length) return;
    const network = getEffectiveNetworkName();
    await vault.storageJournal.retain(async data => {
      const nextData: RecoveryData = {
        ...data,
        notes: mergeRecoveredNotes(data.notes, durableNotes, EMPTY_CONFIRMED_CONSUMED, true)
      };
      const refreshed = await refreshStaleResolvedCrossings(nextData, network, assertCurrent);
      return fitRecoveryDataToBudget(refreshed.data, network, {
        ...(refreshed.knownByteLength !== undefined ? { knownByteLength: refreshed.knownByteLength } : {})
      });
    }, assertCurrent);
  });
}

function journaledTransfer(previous: string | undefined): ITransaction | undefined {
  if (previous === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(previous);
    return parsed && typeof parsed === 'object' ? (parsed as ITransaction) : undefined;
  } catch {
    return undefined;
  }
}

function serializeCapturedTransfer(priorRaw: string | undefined, row: ITransaction): string {
  const prior = journaledTransfer(priorRaw);
  const preserveCrossing =
    row.status !== ITransactionStatus.Completed &&
    row.mayHaveSubmitted !== true &&
    prior?.mayHaveSubmitted === true &&
    prior.status !== ITransactionStatus.Completed &&
    prior.accountId === row.accountId;
  return Repo.serializeRecoveryTransfer(
    preserveCrossing ? { ...row, mayHaveSubmitted: true, submitEvidence: prior.submitEvidence } : row
  );
}

export async function retainWalletTransfer(id: string): Promise<void> {
  let entered = false;
  try {
    return await withUnlocked(async ({ vault }) => {
      entered = true;
      const rpc = getEffectiveRpcUrl();
      const network = getEffectiveNetworkName();
      const assertCurrent = () => {
        const currentVault = store.getState().vault;
        if (currentVault === null) {
          const err = new WalletStorageUnavailableError();
          markSubmitGateRecordFailure(err, 'wallet_locked');
          throw err;
        }
        if (currentVault !== vault) {
          const err = new WalletStorageUnavailableError();
          markSubmitGateRecordFailure(err, 'storage_unavailable');
          throw err;
        }
        if (getEffectiveNetworkName() !== network) {
          const err = new WalletStorageUnavailableError();
          markSubmitGateRecordFailure(err, 'retain_network_changed');
          throw err;
        }
        if (getEffectiveRpcUrl() !== rpc) {
          const err = new WalletStorageUnavailableError();
          markSubmitGateRecordFailure(err, 'storage_unavailable');
          throw err;
        }
      };
      try {
        await vault.storageJournal.retain(async data => {
          let row: ITransaction | undefined;
          let limits: PersistedSpendingLimit[];
          try {
            [row, limits] = await Promise.all([Repo.transactions.get(id), Repo.spendingLimits.toArray()]);
          } catch (err) {
            markSubmitGateRecordFailure(err, 'retain_dexie_read');
            throw err;
          }
          if (!row || row.mayHaveSubmitted !== true) {
            const err = new WalletStorageUnavailableError();
            markSubmitGateRecordFailure(err, 'retain_row_unmarked');
            throw err;
          }
          let serialized: string;
          try {
            serialized = Repo.serializeRecoveryTransfer(row);
          } catch (err) {
            markSubmitGateRecordFailure(err, 'retain_serialize');
            throw err;
          }
          const nextData: RecoveryData = { ...data, limits, transfers: { ...data.transfers, [id]: serialized } };
          const refreshed = await refreshStaleResolvedCrossings(nextData, network, assertCurrent, new Set([id]));
          return fitRecoveryDataToBudget(refreshed.data, network, {
            requiredTransferIds: new Set([id]),
            ...(refreshed.knownByteLength !== undefined ? { knownByteLength: refreshed.knownByteLength } : {})
          });
        }, assertCurrent);
      } catch (err) {
        markSubmitGateRecordFailure(err, 'retain_failed');
        throw err;
      }
    });
  } catch (err) {
    if (!entered && safeOwnDiagnosticData(err, 'reason') === 'locked') {
      markSubmitGateRecordFailure(err, 'wallet_locked');
    }
    throw err;
  }
}

export async function retainSpendingLimits(): Promise<void> {
  await withUnlocked(async ({ vault }) => {
    const rpc = getEffectiveRpcUrl();
    const network = getEffectiveNetworkName();
    const assertCurrent = () => {
      if (store.getState().vault !== vault || getEffectiveRpcUrl() !== rpc) throw new WalletStorageUnavailableError();
    };
    await vault.storageJournal.retain(async data => {
      const nextData: RecoveryData = { ...data, limits: await Repo.spendingLimits.toArray() };
      const refreshed = await refreshStaleResolvedCrossings(nextData, network, assertCurrent);
      return fitRecoveryDataToBudget(refreshed.data, network, {
        ...(refreshed.knownByteLength !== undefined ? { knownByteLength: refreshed.knownByteLength } : {})
      });
    }, assertCurrent);
  });
}

const EMPTY_CONFIRMED_CONSUMED: ReadonlySet<string> = new Set();

function mergeRecoveredNotes(
  previousNotes: readonly string[],
  liveNotes: readonly (string | { bytes: string; parsed: ParsedRecoveryNote })[],
  confirmedConsumed: ReadonlySet<string>,
  skipExistingIfVerbatim = false
): string[] {
  if (skipExistingIfVerbatim && confirmedConsumed.size === 0) {
    const existing = new Set(previousNotes);
    if (liveNotes.every(entry => existing.has(typeof entry === 'string' ? entry : entry.bytes))) {
      return [...previousNotes];
    }
  }
  const notes = new Map<string, { bytes: string; proof: boolean }>();
  const addEntry = (bytes: string, parsed: ParsedRecoveryNote) => {
    if (parsed.idOnly) return;
    if (parsed.identity && confirmedConsumed.has(parsed.identity)) return;
    const key = parsed.identity ?? bytes;
    const current = notes.get(key);
    if (current?.proof && !parsed.proof) return;
    notes.set(key, { bytes, proof: parsed.proof });
  };
  for (const bytes of previousNotes) addEntry(bytes, parseRecoveryNote(bytes));
  for (const entry of liveNotes) {
    if (typeof entry === 'string') {
      addEntry(entry, parseRecoveryNote(entry));
    } else {
      addEntry(entry.bytes, entry.parsed);
    }
  }
  return [...notes.values()].map(note => note.bytes);
}

async function retainCapturedSnapshot(
  vault: Vault,
  walletStoreGeneration: string,
  capturedAccounts: RecoveryAccount[],
  capturedNotes: readonly string[],
  confirmedConsumed: ReadonlySet<string>,
  assertCurrent: () => void,
  setCause?: (cause: WalletStorageRecoveryCause) => void,
  setJournalStep?: (step: WalletStorageRecoveryJournalStep) => void
): Promise<number> {
  const accountIds = new Set(capturedAccounts.map(entry => entry.id));
  const nowSec = Math.floor(Date.now() / 1000);
  const spentSince = nowSec - MAX_WINDOW_SECONDS;
  const authSince = nowSec - MAX_AUTHORIZATION_LIFETIME_SECONDS;
  const network = getEffectiveNetworkName();
  let savedNoteCount = 0;
  await vault.storageJournal.retain(
    async (previous: RecoveryData) => {
      if (previous.walletStoreGeneration !== undefined && previous.walletStoreGeneration !== walletStoreGeneration) {
        await markWalletStorageUnavailable('generation_mismatch', undefined, {
          site: 'retain_generation_check',
          generationMismatchKind: 'journal_changed_during_retain'
        });
        setCause?.('storage_error');
        setJournalStep?.('generation_mismatch');
        throw new WalletStorageUnavailableError();
      }
      setJournalStep?.('dexie_read');
      const [recent, spending, limits] = await Promise.all([
        Repo.transactions.orderBy('initiatedAt').reverse().limit(64).toArray(),
        Repo.transactions
          .where('initiatedAt')
          .aboveOrEqual(spentSince)
          .filter(row => row.spentUsd !== undefined && accountIds.has(canonicalWalletAccountId(row.accountId)))
          .toArray(),
        Repo.spendingLimits.toArray()
      ]);
      setJournalStep?.('serialize');
      const recentById = Object.fromEntries(
        [...recent, ...spending]
          .filter(row => accountIds.has(canonicalWalletAccountId(row.accountId)))
          .map(row => [row.id, serializeCapturedTransfer(previous.transfers[row.id], row)])
      );
      const unresolved = Object.entries(previous.transfers).filter(([, value]) => {
        try {
          const transaction: unknown = JSON.parse(value);
          if (!transaction || typeof transaction !== 'object') return true;
          const txAccountId: unknown = Reflect.get(transaction, 'accountId');
          if (typeof txAccountId !== 'string' || !accountIds.has(canonicalWalletAccountId(txAccountId))) {
            return false;
          }
          const txStatus: unknown = Reflect.get(transaction, 'status');
          const notBackup = Reflect.get(transaction, 'restoredFromBackup') !== true;
          const isNonTerminal =
            notBackup && txStatus !== ITransactionStatus.Completed && txStatus !== ITransactionStatus.Failed;
          const hasNoteDelivery =
            Reflect.get(transaction, 'noteDelivery') !== undefined &&
            Repo.hasActiveNoteDelivery(transaction as ITransaction, nowSec);
          return (
            Repo.isUnresolvedRecoveryCrossing(transaction) ||
            isNonTerminal ||
            hasInvalidSpendingTimestamp(transaction) ||
            (notBackup &&
              (hasUnexpiredSpendingLimitAuth(transaction, authSince) ||
                hasActiveHeldNotes(transaction, nowSec) ||
                isOutcomeSensitiveFailure(transaction as ITransaction, nowSec) ||
                hasNoteDelivery ||
                hasRedPacketReclaim(transaction) ||
                hasSerializedOrderNoteBytes(transaction, true)))
          );
        } catch {
          return true;
        }
      });
      setJournalStep?.('note_parse');
      const notes = mergeRecoveredNotes(previous.notes, capturedNotes, confirmedConsumed);
      const nextData: RecoveryData = {
        ...previous,
        walletStoreGeneration,
        limits,
        accounts: capturedAccounts,
        notes,
        transfers: { ...Object.fromEntries(unresolved), ...recentById }
      };
      const refreshed = await refreshStaleResolvedCrossings(
        nextData,
        network,
        assertCurrent,
        new Set(Object.keys(recentById))
      );
      const fitted = fitRecoveryDataToBudget(refreshed.data, network, {
        spentSince,
        ...(refreshed.knownByteLength !== undefined ? { knownByteLength: refreshed.knownByteLength } : {})
      });
      setJournalStep?.('unknown');
      savedNoteCount = notes.length;
      return fitted;
    },
    assertCurrent,
    setJournalStep
  );
  return savedNoteCount;
}

async function readQuarantinedNoteSets(): Promise<{
  quarantinedIds: Set<string>;
  quarantinedCommitments: ReadonlySet<string>;
}> {
  const [rawQuarantinedIds, quarantinedCommitments] = await Promise.all([
    getQuarantinedNoteIds(),
    getQuarantinedNoteCommitments()
  ]);
  return {
    quarantinedIds: new Set([...rawQuarantinedIds].map(id => id.toLowerCase())),
    quarantinedCommitments
  };
}

export async function captureWalletAccounts(
  vault: Vault,
  accounts: readonly WalletAccount[],
  assertCurrent: () => void
): Promise<void> {
  assertCurrent();
  let retained = await vault.storageJournal.read();
  const storedGeneration = await Repo.readWalletStoreGeneration();
  assertCurrent();
  if (retained?.walletStoreGeneration !== undefined && retained.walletStoreGeneration !== storedGeneration) {
    await markWalletStorageUnavailable('generation_mismatch', undefined, {
      site: 'capture_generation_check',
      generationMismatchKind:
        storedGeneration === undefined || storedGeneration === '' ? 'stored_missing' : 'stored_diverged'
    });
    return;
  }
  await getWasmOrThrow();
  assertCurrent();
  const states = await withInlineWasmLock(async assertHold => {
    try {
      const entries: RecoveryAccount[] = [];
      for (const account of accounts) {
        assertCurrent();
        const state = await midenClientProxy.getAccount(account.publicKey);
        assertHold('reading account recovery data');
        if (!state) return undefined;
        entries.push({
          id: canonicalWalletAccountId(account.publicKey),
          state: readWasmHandle(state, accountState => u8ToB64(accountState.serialize()))
        });
      }
      const { quarantinedIds, quarantinedCommitments } = await readQuarantinedNoteSets();
      const retainedNotes = new Set(retained?.notes.map(recoveryNoteIdentity));
      retained = undefined;
      const notes = await readExistingNoteFiles(retainedNotes, quarantinedIds, quarantinedCommitments, () => {
        assertCurrent();
        assertHold('reading note recovery data');
      });
      return { accounts: entries, notes };
    } catch (error) {
      observeWalletStorageError(error, 'sdk_indexeddb_failure', { site: 'recovery_capture' });
      throw error;
    }
  });
  assertCurrent();
  if (!states) {
    await markWalletStorageUnavailable('account_missing_in_store');
    return;
  }
  const confirmedConsumed = await confirmConsumedNotes(states.notes.consumed);
  assertCurrent();
  const walletStoreGeneration = storedGeneration ?? crypto.randomUUID();
  await Repo.writeWalletStoreGeneration(walletStoreGeneration);
  await retainCapturedSnapshot(
    vault,
    walletStoreGeneration,
    states.accounts,
    states.notes.files,
    confirmedConsumed,
    assertCurrent
  );
}

function matchesChain(state: Account, accountId: string, chain: AccountChainState | undefined, locallySaved: boolean) {
  if (state.id().toString() !== accountId) return false;
  if (chain?.kind === 'deployed') return sameCommitment(chain.commitment, state.to_commitment().toHex());
  return locallySaved && chain?.kind === 'absent' && state.isNew();
}

function normalizeKeyHex(key: string): string {
  return key.replace(/^0x/i, '').toLowerCase();
}

function guardianCandidateKeys(account: WalletAccount, seedStored: boolean): string[] {
  const raw = seedStored ? [account.coldPublicKey, account.hotPublicKey] : [account.hotPublicKey];
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const key of raw) {
    if (typeof key !== 'string') continue;
    const trimmed = key.trim();
    if (!trimmed) continue;
    const normalized = normalizeKeyHex(trimmed);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push(normalized);
  }
  return candidates;
}

function guardianHttpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || errorNameOf(error) !== 'GuardianHttpError') return undefined;
  if (!('status' in error)) return undefined;
  return typeof error.status === 'number' && Number.isFinite(error.status) ? error.status : undefined;
}

function classifyRpcFetchError(error: unknown): WalletStorageRecoveryCause {
  if (isWasmTrap(error)) return 'wasm_error';
  if (isPublicAccountUnavailableError(error)) return 'public_account_unavailable';
  if (error instanceof WalletStorageUnavailableError) return 'storage_error';
  if (errorNameOf(error) === 'RpcTimeoutError') return 'rpc_timeout';
  return 'rpc_error';
}

function classifyGuardianFetchError(
  error: unknown,
  status: number | undefined,
  signingFailed: boolean
): WalletStorageRecoveryCause {
  if (isGuardianRequestTimeout(error)) return 'guardian_timeout';
  if (status === 401 || status === 403) return 'guardian_denied';
  if (status === 404) return 'guardian_not_found';
  if (status === 429) return 'guardian_rate_limited';
  if (status !== undefined) return 'guardian_http';
  return signingFailed ? 'unknown' : 'guardian_network';
}

async function fetchCurrentAccountState(
  account: WalletAccount,
  vault: Vault,
  assertCurrent: () => void,
  setCause: (cause: WalletStorageRecoveryCause) => void
) {
  if (account.type === WalletType.OnChain && account.isPublic) {
    assertCurrent();
    try {
      const stateB64 = await midenClientProxy.importPublicAccountBytes(
        canonicalWalletAccountId(account.publicKey),
        assertCurrent
      );
      assertCurrent();
      return stateB64;
    } catch (error) {
      assertCurrent();
      setCause(classifyRpcFetchError(error));
      throw error;
    }
  }
  const hasColdKey = typeof account.coldPublicKey === 'string' && account.coldPublicKey.trim().length > 0;
  let seedStored = false;
  if (hasColdKey) {
    try {
      seedStored = (await vault.fetchSeedPhraseStatus()) === 'stored';
    } catch (error) {
      assertCurrent();
      setCause(isWasmTrap(error) ? 'wasm_error' : 'storage_error');
      throw error;
    }
    assertCurrent();
  }
  const candidates = guardianCandidateKeys(account, seedStored);
  if (!candidates.length) {
    setCause('no_guardian_key');
    throw new WalletStorageUnavailableError();
  }
  const endpoint = resolveGuardianEndpoint(account);
  registerGuardianOrigin(endpoint);
  const targetId = canonicalWalletAccountId(account.publicKey);
  let firstDenied: { error: unknown } | undefined;
  for (let index = 0; index < candidates.length; index++) {
    const key = candidates[index]!;
    let signingFailed = false;
    assertCurrent();
    try {
      const guardian = new GuardianHttpClient(endpoint);
      let commitment: string;
      try {
        commitment = await commitmentFromPublicKeyHex(key);
      } catch (error) {
        signingFailed = true;
        throw error;
      }
      assertCurrent();
      guardian.setSigner(
        new WalletSigner(key, commitment, async (pubkey, word) => {
          assertCurrent();
          try {
            const signature = await vault.signWord(pubkey, word);
            assertCurrent();
            return signature;
          } catch (error) {
            signingFailed = true;
            throw error;
          }
        })
      );
      const response = await guardian.getState(targetId);
      assertCurrent();
      return response.stateJson.data;
    } catch (error) {
      assertCurrent();
      if (isWasmTrap(error)) {
        setCause('wasm_error');
        throw error;
      }
      if (error instanceof WalletStorageUnavailableError) {
        setCause('storage_error');
        throw error;
      }
      if (firstDenied !== undefined && signingFailed) {
        setCause('guardian_denied');
        throw firstDenied.error;
      }
      const status = guardianHttpStatus(error);
      const canFallback = index < candidates.length - 1 && (signingFailed || status === 401 || status === 403);
      if (canFallback) {
        if (status === 401 || status === 403) firstDenied ??= { error };
        continue;
      }
      setCause(classifyGuardianFetchError(error, status, signingFailed));
      throw error;
    }
  }
  throw new WalletStorageUnavailableError();
}

async function fetchAndVerifyAccount(
  account: WalletAccount,
  id: string,
  floor: AccountChainState,
  vault: Vault,
  assertCurrent: () => void,
  setStage: (stage: WalletStorageRecoveryStage) => void,
  setCause: (cause: WalletStorageRecoveryCause) => void
): Promise<string> {
  // Precedence: matchesChain(..., false) can never accept an absent floor, so short-circuit before remote fetches
  // (taking precedence over no_guardian_key, guardian_*, and rpc_*).
  if (floor.kind === 'absent') {
    setStage('account_verify');
    setCause('account_absent');
    throw new WalletStorageUnavailableError();
  }
  setStage('account_fetch');
  const data = await fetchCurrentAccountState(account, vault, assertCurrent, setCause);
  assertCurrent();
  setStage('account_verify');
  const decoded = Account.deserialize(b64ToU8(data));
  return readWasmHandle(decoded, accountState => {
    if (!matchesChain(accountState, id, floor, false)) {
      setCause('chain_mismatch');
      throw new WalletStorageUnavailableError();
    }
    return data;
  });
}

async function verifyRetainedTransfers(
  rows: ITransaction[],
  assertCurrent: () => void,
  setCause: (cause: WalletStorageRecoveryCause) => void
): Promise<Map<string, Repo.RecoveryLanding | undefined>> {
  const pending = rows.filter(row => Repo.isUnresolvedRecoveryCrossing(row));
  const verified = new Map<string, Repo.RecoveryLanding | undefined>();
  if (!pending.length) return verified;
  const node = await createNodeReads();
  const nowSec = Math.floor(Date.now() / 1000);
  for (const row of pending) {
    assertCurrent();
    const verdict = await judgeSubmitEvidence(row, { node, accountRows: rows, nowSec, cadenceMs: observedCadenceMs() });
    const { landed } = verdict;
    if (!landed && !verdict.allDead) throw new WalletStorageUnavailableError();
    let savedOrder =
      landed && swapOpensOrderFromRead(row)
        ? await orderFromSavedRequest(row.requestBytes, { includePrivate: isPrivateSwapOrder(row) })
        : undefined;
    if (landed && savedOrder) {
      const entry = verdict.judgedEntries.find(entry => entry.attemptId === landed.attemptId);
      const noteIds = [...(entry?.outputNoteIds ?? [])];
      if (landed.proof.kind === 'note') noteIds.push(landed.proof.noteId);
      const noteId = savedOrder.orderNoteId;
      if (
        !noteId ||
        (noteIds.length ? !noteIds.some(id => sameCommitment(id, noteId)) : landed.attemptId !== row.attemptId)
      ) {
        savedOrder = undefined;
      }
    }
    assertCurrent();
    for (const entry of verdict.judgedEntries) {
      if (entry.preSubmitEnd === true || entry.refBlock === undefined) continue;
      const commitment = await node.blockCommitment(entry.refBlock);
      if (commitment !== entry.refBlockCommitment) {
        setCause(commitment === undefined ? 'rpc_error' : 'chain_mismatch');
        throw new WalletStorageUnavailableError();
      }
      assertCurrent();
    }
    if (landed) {
      row.status = ITransactionStatus.Completed;
      row.completedAt ??= nowSec;
      row.transactionId = landed.boundTransactionId ?? row.transactionId;
    } else {
      row.status = ITransactionStatus.Failed;
      row.completedAt ??= nowSec;
      row.neverCommittedAt = nowSec;
    }
    verified.set(row.id, savedOrder && landed ? { ...landed, savedOrder } : landed);
  }
  return verified;
}

export async function rebuildWalletStorage(): Promise<WalletStorageRecoveryResult> {
  return inStorageTurn('miden-wallet-storage-rebuild', async () => {
    let stage: WalletStorageRecoveryStage = 'precheck';
    let cause: WalletStorageRecoveryCause = 'unknown';
    let journalStep: WalletStorageRecoveryJournalStep = 'unknown';
    const setJournalStep = (step: WalletStorageRecoveryJournalStep) => {
      journalStep = step;
    };
    let hasRetainedJournal = false;
    let reportFailure = false;
    try {
      return await withUnlocked(async ({ vault, accounts }) => {
        const rpc = getEffectiveRpcUrl();
        const assertCurrent = () => {
          if (store.getState().vault !== vault || getEffectiveRpcUrl() !== rpc) {
            reportFailure = false;
            throw new WalletStorageUnavailableError();
          }
        };
        const failure = await getWalletStorageFailure();
        assertCurrent();
        if (!failure) {
          throw new WalletStorageUnavailableError();
        }
        reportFailure = true;

        stage = 'journal_read';
        const observedGeneration = await Repo.readWalletStoreGeneration();
        const retained = await vault.storageJournal.read();
        hasRetainedJournal = retained !== undefined;
        assertCurrent();

        if (!accounts.length) {
          stage = 'account_verify';
          cause = 'storage_error';
          throw new WalletStorageUnavailableError();
        }

        // MV3 service workers run normal ops offscreen, so WASM must be initialized before canonicalizing account IDs
        // or deserializing account state. The closed WALLET_STORAGE_RECOVERY_STAGES enum has no wasm_init stage yet,
        // so early getWasmOrThrow() failures intentionally report account_verify (retained) or live_store_check (no
        // journal) before stage returns to journal_read for generation selection, canonicalWalletAccountId(),
        // canRestore creation, and Repo.deserializeRecoveryTransfers().
        stage = retained ? 'account_verify' : 'live_store_check';
        await getWasmOrThrow();
        assertCurrent();

        stage = 'journal_read';
        const generation = retained?.walletStoreGeneration ?? observedGeneration ?? crypto.randomUUID();
        const expected = accounts.map(account => canonicalWalletAccountId(account.publicKey));
        const canRestore = (id: string) => expected.includes(canonicalWalletAccountId(id));
        const spendingSince = Math.floor(Date.now() / 1000) - MAX_WINDOW_SECONDS;
        const targetGeneration = {
          observed: observedGeneration,
          verified: generation,
          spendingSince
        };
        const transfers = retained ? Repo.deserializeRecoveryTransfers(retained.transfers, canRestore) : [];

        stage = 'compatibility_check';
        if (retained) {
          await Repo.checkRecoveryStoreCompatibility(
            transfers,
            retained.limits,
            canRestore,
            assertCurrent,
            targetGeneration
          );
        } else if (observedGeneration !== undefined) {
          await Repo.checkRecoveryStoreCompatibility([], [], canRestore, assertCurrent, {
            observed: observedGeneration,
            verified: observedGeneration,
            spendingSince
          });
        }

        // A warm realm can still remember an erased store name and genesis commitment.
        stage = 'store_select';
        const usesCedarStore = await chooseSdkRecoveryStore(rpc);
        const recoveryStore = { rpcUrl: rpc, usesCedarStore };
        assertCurrent();
        stage = 'client_reset';
        await resetMidenClient(recoveryStore);
        assertCurrent();
        stage = 'offscreen_reload';
        await reloadOffscreenEndpointOverrides(recoveryStore);
        assertCurrent();
        stage = 'chain_read';
        const chain = await readAccountChainStates(expected);
        assertCurrent();

        const setStage = (next: WalletStorageRecoveryStage) => {
          stage = next;
          cause = 'unknown';
        };
        const setCause = (next: WalletStorageRecoveryCause) => {
          cause = next;
        };

        const floors = expected.map(id => {
          const floor = chain.get(id);
          if (floor === undefined || floor.kind === 'unknown') {
            stage = 'account_verify';
            cause = 'rpc_error';
            throw new WalletStorageUnavailableError();
          }
          return floor;
        });

        if (!retained) {
          stage = 'live_store_check';
          const liveScan = await withInlineWasmLock(async assertHold => {
            const liveByIndex: Array<RecoveryAccount | undefined> = [];
            for (const [index, account] of accounts.entries()) {
              assertCurrent();
              const id = expected[index]!;
              const state = await midenClientProxy.getAccount(account.publicKey);
              assertHold('verifying live account recovery data');
              if (!state) {
                liveByIndex.push(undefined);
                continue;
              }
              const verified = readWasmHandle(state, liveState =>
                matchesChain(liveState, id, floors[index], true) ? u8ToB64(liveState.serialize()) : undefined
              );
              liveByIndex.push(verified === undefined ? undefined : { id, state: verified });
            }
            const { quarantinedIds, quarantinedCommitments } = await readQuarantinedNoteSets();
            const notes = await readExistingNoteFiles(
              new Set(),
              quarantinedIds,
              quarantinedCommitments,
              () => {
                assertCurrent();
                assertHold('reading live note recovery data');
              },
              setCause
            );
            return { liveByIndex, notes: notes.files };
          });
          assertCurrent();

          const resolvedAccounts: RecoveryAccount[] = [];
          const fetchedOnly: string[] = [];
          for (const [index, account] of accounts.entries()) {
            const live = liveScan.liveByIndex[index];
            if (live) {
              resolvedAccounts.push(live);
              continue;
            }
            const data = await fetchAndVerifyAccount(
              account,
              expected[index]!,
              floors[index]!,
              vault,
              assertCurrent,
              setStage,
              setCause
            );
            fetchedOnly.push(data);
            resolvedAccounts.push({ id: expected[index]!, state: data });
          }

          if (fetchedOnly.length > 0) {
            assertCurrent();
            stage = 'store_restore';
            await withInlineWasmLock(async assertHold => {
              await midenClientProxy.restoreVerifiedRecoveryStore(
                { accountStatesB64: fetchedOnly, noteFilesB64: [] },
                () => {
                  assertCurrent();
                  assertHold('restoring verified account data');
                }
              );
            });
          }
          assertCurrent();
          stage = 'compatibility_check';
          if ((await Repo.readWalletStoreGeneration()) !== observedGeneration) {
            cause = 'storage_error';
            throw new WalletStorageUnavailableError();
          }
          await Repo.writeWalletStoreGeneration(generation);
          stage = 'journal_write';
          journalStep = 'unknown';
          const savedNoteCount = await retainCapturedSnapshot(
            vault,
            generation,
            resolvedAccounts,
            liveScan.notes,
            new Set(),
            assertCurrent,
            setCause,
            setJournalStep
          );
          assertCurrent();
          journalStep = 'unknown';
          stage = 'clear_failure';
          await clearVerifiedStorageFailure(failure, assertCurrent);
          return {
            verifiedAccounts: resolvedAccounts.length,
            expectedAccounts: accounts.length,
            verifiedNotes: savedNoteCount,
            expectedNotes: savedNoteCount
          };
        }

        const states: string[] = [];
        for (const [index, account] of accounts.entries()) {
          assertCurrent();
          stage = 'account_verify';
          const id = expected[index]!;
          const floor = floors[index]!;
          const saved = retained.accounts.find(entry => entry.id === id);
          let data = saved?.state;
          if (data) {
            const decoded = Account.deserialize(b64ToU8(data));
            const matches = readWasmHandle(decoded, accountState => matchesChain(accountState, id, floor, true));
            if (!matches) data = undefined;
          }
          if (data === undefined) {
            data = await fetchAndVerifyAccount(account, id, floor, vault, assertCurrent, setStage, setCause);
          }
          states.push(data);
        }

        stage = 'transfer_verify';
        const verifiedTransfers = await verifyRetainedTransfers(transfers, assertCurrent, setCause);
        assertCurrent();
        stage = 'store_restore';
        const { verifiedNotes } = await withInlineWasmLock(async assertHold => {
          return midenClientProxy.restoreVerifiedRecoveryStore(
            { accountStatesB64: states, noteFilesB64: retained.notes },
            () => {
              assertCurrent();
              assertHold('restoring verified recovery data');
            }
          );
        });
        assertCurrent();
        stage = 'transfer_restore';
        const restored = await Repo.restoreRecoveryTransfers(transfers, retained.limits, canRestore, assertCurrent, {
          ...targetGeneration,
          verifiedTransfers
        });
        stage = 'journal_write';
        journalStep = 'unknown';
        const network = getEffectiveNetworkName();
        await vault.storageJournal.retain(
          data => {
            journalStep = 'serialize';
            const transfers = Object.fromEntries(
              restored.transfers.map(row => [row.id, Repo.serializeRecoveryTransfer(row)])
            );
            const fitted = fitRecoveryDataToBudget(
              {
                ...data,
                walletStoreGeneration: generation,
                limits: restored.limits,
                transfers
              },
              network,
              { spentSince: spendingSince }
            );
            journalStep = 'unknown';
            return fitted;
          },
          assertCurrent,
          setJournalStep
        );
        assertCurrent();
        journalStep = 'unknown';
        stage = 'clear_failure';
        await clearVerifiedStorageFailure(failure, assertCurrent);
        return {
          verifiedAccounts: states.length,
          expectedAccounts: accounts.length,
          verifiedNotes,
          expectedNotes: verifiedNotes
        };
      });
    } catch (error) {
      if (reportFailure) {
        const finalCause: WalletStorageRecoveryCause =
          cause !== 'unknown' ? cause : isWasmTrap(error) ? 'wasm_error' : 'unknown';
        const isJournalWriteStage = (value: WalletStorageRecoveryStage): boolean => value === 'journal_write';
        if (isJournalWriteStage(stage)) {
          reportWalletStorageRecoveryFailed(stage, hasRetainedJournal, finalCause, journalStep);
        } else {
          reportWalletStorageRecoveryFailed(stage, hasRetainedJournal, finalCause);
        }
      }
      throw error;
    }
  });
}
