import { TransactionResult } from '@miden-sdk/miden-sdk/lazy';

import { sameTxHash } from 'lib/agglayer/status';
import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { earnWithdrawExecutionIdentity, validateEarnWithdrawPreparedExecution } from 'lib/epoch/earn-withdraw-policy';
import {
  matchesEarnDepositIntent,
  matchesEarnWithdrawIntent,
  type ExpectedEarnDepositIntent,
  type ExpectedEarnWithdrawIntent
} from 'lib/epoch/intent-key';
import { getMessage } from 'lib/i18n/core';
import { deleteEphemeralClaimSecret } from 'lib/miden/claim-links/ephemeral-secrets';
import type { IConsumeClaimPacketLink } from 'lib/miden/claim-links/types';
import { clearGuardianServiceFor, type GuardianAccountProvider } from 'lib/miden/front/guardian-manager';
import { MultisigService } from 'lib/miden/guardian';
import {
  didDirectSwitchLand,
  finalizeDirectGuardianSwitch,
  GuardianSwitchDiscardedError,
  isGuardianKeyMismatchRefusal,
  isGuardianSwitchDiscardedError
} from 'lib/miden/guardian/direct-switch';
import { withTimeout } from 'lib/miden/guardian/discover';
import {
  adoptPostSwitchState,
  type PostSwitchAdopter,
  type PostSwitchLocalState
} from 'lib/miden/guardian/post-switch-state';
import { rotationVerdict } from 'lib/miden/guardian/rotation-verdict';
import * as Repo from 'lib/miden/repo';
import { readRecordedBridgeSourceRoute, type BridgeReceiveFailureSource } from 'lib/telemetry/bridge-receive-failure';
import { classifyError } from 'lib/telemetry/classify';
import { withCompletionStep } from 'lib/telemetry/crash-diagnostics';
import { reportOperation } from 'lib/telemetry/report-operation';
import { reportTransactionFailure } from 'lib/telemetry/transaction-failure';
import { elapsedMsSince, operationOfType, stepOfStage } from 'lib/telemetry/transaction-operation';

import {
  applyVerifiedLanding,
  landedTransactionIdFields,
  type LandedWithoutResult,
  recordNoteDelivery,
  reportVerifiedLanding,
  setTransactionStage,
  stampPostSubmitStage,
  swapOrderExpiresAt,
  undeliveredDisplayMessage,
  updateTransactionStatus,
  verifiedLandingRowFields
} from './helper';
import { hotKeyActivationMessage } from './hot-key-rotation-residual';
import { ensureGuardianProcedureThresholds } from './initiate';
import {
  bridgedSendCompletionRead,
  consumeCompletionRead,
  customCompletionRead,
  earnDepositCompletionRead,
  keptOrThrow,
  sendCompletionRead,
  swapCompletionRead
} from './landed-completion-reads';
import { keptValue, landedFee, readLandedResultFields } from './landed-result-fields';
import { orderFromSavedRequest } from './pinned-replay-check';
import {
  TERMINAL_STATUS_WRITE_ATTEMPTS,
  TERMINAL_STATUS_WRITE_BACKOFF_MS,
  writeCommittedCompleted
} from './terminal-write';
import { adoptBridgeDeliveries } from '../activity/bridge-in';
import { splitLandedOutputNotes } from '../activity/fee-notes';
import { interpretTransactionResult } from '../activity/helpers';
import { compareAccountIds } from '../activity/utils';
import { midenClientProxy } from '../back/miden-client-proxy';
import {
  BridgedSendTransaction,
  EarnDepositTransaction,
  IBridgeClaimStatus,
  IBridgeProvider,
  IBridgedReceiveExtraInputs,
  IBridgedReceivePhase,
  IBridgedSendExtraInputs,
  IConsumeSwapSettleExtraInputs,
  IEarnDepositExtraInputs,
  IEarnWithdrawExtraInputs,
  IEarnWithdrawPhase,
  IEarnWithdrawPreparedExecution,
  IConsumeMidenNameExtraInputs,
  IMidenNameClaimLink,
  INoteDeliveryState,
  IRegisterNameExtraInputs,
  isOpenSettlementClaim,
  ITransaction,
  ITransactionStatus,
  MidenNamePhase,
  ReplaceHotKeyTransaction,
  SendTransaction,
  SwapTransaction,
  SwitchGuardianTransaction,
  UpdateProcedureThresholdTransaction
} from '../db/types';
import { bindMidenNameClaimRegistration } from '../name/registrations';
import { recordedSwapOrder, swapOrderOf } from '../sdk/apply-after-submit';
import { sameWalletAccountId } from '../sdk/helpers';
import { retireLandedTrap } from '../sdk/landed-trap-retirement';
import { assertWasmHoldCurrent, withWasmClientLock } from '../sdk/miden-client';
import { isPoisonedPipeline } from '../sdk/sdk-error-code';
import { isWasmClientPoisonedError } from '../sdk/wasm-client-poison';
import { isPrivateSwapOrder } from '../swap/order-note-type';
import { isRecoveredSwapOrder } from '../swap/recovered-order';

export const completeCustomTransaction = async (transaction: ITransaction, result: TransactionResult) => {
  // Read before the commit wait and the relays, any of which can replace the client: by the tail when it ran, else
  // here (`landed-completion-reads.ts`). The writes below use these values, and read the handle themselves only where
  // a read failed there.
  const read = keptOrThrow(customCompletionRead(transaction, result));
  const { executedTx, notesToRelay, relayNoteIds, relayDeadNoteIds, relayRecipientId, landed, interpreted } = read;
  // Counted across the conversion the read made and the relays below.
  let undeliveredNotes = read.undeliveredNotes;
  const landedId = () => keptValue(landed.transactionId) ?? executedTx.id().toHex();

  // What the sweep needs to re-push this row's notes if the pipeline stops before its
  // terminal write: which notes, to whom, and which of them no push can carry. Only values the read kept, so an id
  // that did not read leaves out the id alone.
  const relayEvidence = {
    transactionId: keptValue(landed.transactionId),
    relayNoteIds,
    relayRecipientId,
    deadNoteIds: relayDeadNoteIds
  };

  let noteDelivery: INoteDeliveryState | undefined;

  if (notesToRelay.length > 0) {
    // Record the debt before incurring it, for the same reason the send path does:
    // the SDK keeps no record of a relay it could not make, so this row is the only
    // durable trace that a note is owed, and what the delivery sweep retries from.
    try {
      await recordNoteDelivery(transaction.id, 'pending', relayEvidence);
    } catch (error) {
      console.warn('Could not record the pending note delivery', { txId: transaction.id, error });
    }

    // Wait for the commit ONCE, then relay every note.
    //
    // rc.5's transport verifies an inclusion proof. `sendPrivateOutput` reads the
    // proof sync stored once this client has synced past the commitment, and
    // throws when that proof is missing. Relaying first can no longer hand the
    // note over: the proof does not exist yet. One wait covers every note,
    // because they share the transaction id.
    //
    // The wait routes through `midenClientProxy` (issue #260, slice 7b), so under the
    // flag it runs on the offscreen client that applied the transaction. The relays
    // run on the SW client (see `midenClientProxy.sendPrivateNote`), whose store
    // holds the output notes the offscreen client applied.
    //
    // The stamps are display state, as on the send path: they let the screen name the wait and the relay (#1492),
    // and a failed one must not skip either.
    await stampPostSubmitStage(transaction.id, 'confirming');
    try {
      await midenClientProxy.waitForTransactionCommit(landedId());
    } catch (error) {
      retireLandedTrap(error, transaction.id, result);
      console.warn('Commit wait failed before relaying private notes; the relay may find no proof', {
        txId: transaction.id,
        error
      });
    }

    await stampPostSubmitStage(transaction.id, 'delivering');

    for (const { noteId, fullNote } of notesToRelay) {
      try {
        await midenClientProxy.sendPrivateNote(fullNote, transaction.secondaryAccountId!);
      } catch (error) {
        // One note's failure must not skip the others: each is separately owed.
        retireLandedTrap(error, transaction.id, result);
        console.error('Failed to send private note through the transport layer', {
          txId: transaction.id,
          secondaryAccountId: transaction.secondaryAccountId,
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage: error instanceof Error ? error.message : String(error)
        });
        undeliveredNotes++;
        continue;
      }
      // Persisted per relay: the terminal write below throws on a row Cancel or the
      // stuck-row reaper finalized while the relays ran.
      try {
        await recordNoteDelivery(transaction.id, 'pending', { ackedNoteIds: [noteId] });
      } catch (error) {
        console.warn('Could not record the note acknowledgement', { txId: transaction.id, noteId, error });
      }
    }

    // Pessimistic aggregate: one undelivered note among several still means value is
    // unreachable, so the row must not read as fully delivered.
    noteDelivery = undeliveredNotes > 0 ? 'undelivered' : 'relayed';

    try {
      await recordNoteDelivery(transaction.id, noteDelivery);
    } catch (error) {
      console.warn('Could not record the note delivery outcome', { txId: transaction.id, noteDelivery, error });
    }
  } else if (undeliveredNotes > 0) {
    // Private notes existed but none could be turned into a relayable note.
    noteDelivery = 'undelivered';
    try {
      await recordNoteDelivery(transaction.id, noteDelivery, relayEvidence);
    } catch (error) {
      console.warn('Could not record the note delivery outcome', { txId: transaction.id, error });
    }
  }

  const updatedTransaction = interpreted ?? interpretTransactionResult({ ...transaction }, result);
  updatedTransaction.completedAt = Math.floor(Date.now() / 1000); // seconds
  // `interpretTransactionResult` carries type/amount/notes but no fee fields, so this
  // route - the `execute` and default transaction types - was the one completion path
  // that recorded no fee, leaving its history row without the fee line every other
  // type shows.
  Object.assign(updatedTransaction, landedFee(landed));
  // Set explicitly AFTER interpretTransactionResult: that returns the whole
  // pick-time row, which predates every delivery write above and would otherwise
  // hand back the stale (absent) value.
  if (noteDelivery) {
    updatedTransaction.noteDelivery = noteDelivery;
    updatedTransaction.relayNoteIds = relayNoteIds;
    updatedTransaction.relayRecipientId = relayRecipientId;
  }

  if (undeliveredNotes > 0) {
    // Completed, not Failed: the transaction is on chain and the assets have left
    // the account, so failing the row would be untrue and would offer a Retry that
    // spends again. What is wrong is the DELIVERY, and the row is the only place
    // the user would ever learn about it - `error` is rendered for failed rows
    // only, so the label is what carries it.
    updatedTransaction.displayMessage = undeliveredDisplayMessage('Completed', undeliveredNotes);
  }

  await updateTransactionStatus(transaction.id, ITransactionStatus.Completed, updatedTransaction);
};

/**
 * Whether another claim of the same settlement kind for the same swap order is still open (`isOpenSettlementClaim`).
 * A whole settlement is one row, but notes that arrive later, or the retry of a failed chunk, can put a second row
 * beside one still in flight (#1644); the stamp waits for it.
 */
const otherSettlementClaimOpen = async (id: string, settle: IConsumeSwapSettleExtraInputs): Promise<boolean> => {
  const open = await Repo.transactions
    .where('extraInputs.swapOrderTxId')
    .equals(settle.swapOrderTxId)
    .filter(tx => tx.id !== id && isOpenSettlementClaim(tx, settle))
    .count();
  return open > 0;
};

/**
 * Whether the order has any payback claim. Its settledAt outranks a reclaimedAt (`swapSettlementOf`), and the repair
 * that writes it for a split settlement runs only while both stamps are absent, so a reclaim of such an order leaves
 * the stamp to the payback side (#1644).
 */
const orderHasSettleClaim = async (swapOrderTxId: string): Promise<boolean> =>
  (await Repo.transactions
    .where('extraInputs.swapOrderTxId')
    .equals(swapOrderTxId)
    .filter(tx => tx.type === 'consume' && tx.extraInputs?.swapSettleKind !== 'reclaim')
    .count()) > 0;

export const midenNameClaimLinksOf = (
  extraInputs: Partial<IConsumeMidenNameExtraInputs> | undefined
): IMidenNameClaimLink[] => {
  const byRegisterTxId = new Map<string, IMidenNameClaimLink>();
  if (extraInputs?.midenNameClaim) {
    byRegisterTxId.set(extraInputs.midenNameClaim.registerTxId, extraInputs.midenNameClaim);
  }
  if (extraInputs?.midenNameClaims) {
    for (const link of Object.values(extraInputs.midenNameClaims)) {
      byRegisterTxId.set(link.registerTxId, link);
    }
  }
  return [...byRegisterTxId.values()];
};

/**
 * Keeps Repo.claimPackets synchronized with active fallback or settled claim/reclaim slots so UI progress,
 * lucky-random amounts, and the post-restore one-claim-per-wallet guard never get stuck on abandoned slots.
 */
export const syncClaimPacketSlotRecords = async (params: {
  localTxId: string;
  claimPacketSlots: readonly IConsumeClaimPacketLink[];
  targetStatus: 'pending' | 'claimed' | 'reclaimed';
  recordedTxId: string;
  strict?: boolean;
}): Promise<void> => {
  const { localTxId, claimPacketSlots, targetStatus, recordedTxId, strict } = params;
  if (claimPacketSlots.length === 0) return;
  const syncSlots = async () => {
    const firstSlot = claimPacketSlots[0]!;
    const packet = await Repo.claimPackets.get(firstSlot.packId);
    if (strict && !packet?.slots.some(slot => slot.status === 'pending' && slot.txId === localTxId)) {
      throw new Error('The pending Red Packet claim changed before selecting a fallback');
    }
    if (!packet) return;

    const now = Date.now();
    const isClaimRole = packet.role === 'claimed';
    const isReclaim = targetStatus === 'reclaimed';
    const touchedNoteIds = new Set(claimPacketSlots.map(s => s.noteId.toLowerCase()));
    const byNoteId = new Map(claimPacketSlots.map(s => [s.noteId.toLowerCase(), s] as const));

    const retained = packet.slots.filter(
      slot =>
        !(
          !isReclaim &&
          isClaimRole &&
          slot.status === 'pending' &&
          slot.txId === localTxId &&
          !touchedNoteIds.has(slot.noteId.toLowerCase())
        )
    );
    const presentNoteIds = new Set(retained.map(s => s.noteId.toLowerCase()));
    if (strict && !isClaimRole && !presentNoteIds.has(firstSlot.noteId.toLowerCase())) {
      throw new Error('The fallback Red Packet slot is missing');
    }
    const updatedSlots = retained.map(slot => {
      const matched = byNoteId.get(slot.noteId.toLowerCase());
      if (!matched) return slot;
      if (
        strict &&
        (slot.status === 'claimed' ||
          slot.status === 'reclaimed' ||
          (slot.status === 'pending' && slot.txId !== localTxId))
      ) {
        throw new Error('The fallback Red Packet slot already has a claim');
      }
      return {
        ...slot,
        ...(matched.nullifierHex && !slot.nullifier ? { nullifier: matched.nullifierHex } : {}),
        ...(matched.amount ? { amount: matched.amount } : {}),
        ...(matched.feeDustAmount !== undefined ? { feeDustAmount: matched.feeDustAmount } : {}),
        status: targetStatus,
        ...(targetStatus === 'pending' ? {} : { claimedAt: now }),
        txId: recordedTxId
      };
    });

    if (!isReclaim && isClaimRole) {
      for (const link of claimPacketSlots) {
        if (presentNoteIds.has(link.noteId.toLowerCase())) continue;
        presentNoteIds.add(link.noteId.toLowerCase());
        updatedSlots.push({
          index: link.slotIndex,
          noteId: link.noteId,
          nullifier: link.nullifierHex ?? '',
          serialHex: link.serialHex,
          digestHex: link.digestHex,
          tag: link.tag,
          amount: link.amount,
          ...(link.feeDustAmount !== undefined ? { feeDustAmount: link.feeDustAmount } : {}),
          status: targetStatus,
          ...(targetStatus === 'pending' ? {} : { claimedAt: now }),
          txId: recordedTxId
        });
      }
    }

    await Repo.claimPackets.put({
      ...packet,
      updatedAt: now,
      ...(!isReclaim && isClaimRole
        ? {
            claimedSlotIndex: firstSlot.slotIndex,
            totalAmount: firstSlot.amount
          }
        : {}),
      slots: updatedSlots
    });
  };
  try {
    await Repo.db.transaction('rw', Repo.claimPackets, syncSlots);
  } catch (error) {
    if (strict) throw error;
    // Non-fatal UI sync update
  }
};

export const completeConsumeTransaction = async (id: string, result: TransactionResult) => {
  // The tail's read when it ran, else one now; each part rethrows in the step where it always surfaced.
  const read = consumeCompletionRead(id, result);
  const { bytes, sender, transactionId, faucetId, assetTotals, amount, uniformNoteType, fees } =
    await withCompletionStep('result_read', async () => keptOrThrow(read));

  const dbTransaction = await withCompletionStep('row_read', () => Repo.transactions.where({ id }).first());
  const reclaimed = compareAccountIds(dbTransaction?.accountId ?? '', sender);
  // A consume that claims one or more Miden Name delivery notes carries links
  // to their `register-name` rows. Those notes hold non-fungible assets only.
  const nameClaimInputs: Partial<IConsumeMidenNameExtraInputs> | undefined = dbTransaction?.extraInputs;
  const midenNameClaims = midenNameClaimLinksOf(nameClaimInputs);
  let displayMessage = reclaimed ? 'Reclaimed' : 'Received';
  if (midenNameClaims.length > 0) displayMessage = 'Name received';
  const claimPacketSlots: IConsumeClaimPacketLink[] | undefined =
    dbTransaction?.type === 'consume'
      ? ((dbTransaction.extraInputs?.claimPacketReclaimSlots as IConsumeClaimPacketLink[] | undefined) ??
        (dbTransaction.extraInputs?.claimPacketClaim
          ? [dbTransaction.extraInputs.claimPacketClaim as IConsumeClaimPacketLink]
          : undefined))
      : undefined;
  const packetReclaim = Boolean(claimPacketSlots?.length && claimPacketSlots.every(slot => slot.isReclaim === true));
  if (claimPacketSlots?.length) {
    displayMessage = packetReclaim ? 'Red Packet reclaimed' : 'Red Packet claimed';
  }
  const secondaryAccountId = reclaimed ? undefined : sender;
  const { resultBytes, deliveries } = await withCompletionStep('result_serialize', async () => keptOrThrow(bytes));
  const landedNoteIds = packetReclaim
    ? new Set(keptValue(deliveries)?.map(note => note.id.toLowerCase()) ?? [])
    : undefined;
  const settledPacketSlots = landedNoteIds
    ? claimPacketSlots?.filter(slot => landedNoteIds.has(slot.noteId.toLowerCase()))
    : claimPacketSlots;
  const reclaimedSlot = packetReclaim ? settledPacketSlots?.[0] : undefined;
  // A GC purchase consumed the whole sale note, but received only what its fill bought; the rest went back out as
  // the remainder note. The row keeps the amount the fill was quoted at, which the PSWAP script's arithmetic fixes.
  const gcPurchase = dbTransaction?.type === 'consume' ? dbTransaction.extraInputs?.gcPurchase : undefined;
  const received = gcPurchase
    ? {
        faucetId: gcPurchase.gcFaucetId,
        amount: BigInt(gcPurchase.expectedAmount),
        assetTotals: [{ faucetId: gcPurchase.gcFaucetId, amount: BigInt(gcPurchase.expectedAmount) }],
        secondaryAccountId: gcPurchase.sellerAccountId
      }
    : { faucetId, amount, assetTotals, secondaryAccountId };

  await withCompletionStep('status_write', () =>
    updateTransactionStatus(id, ITransactionStatus.Completed, {
      ...fees,
      displayMessage,
      transactionId,
      ...received,
      noteType: uniformNoteType,
      completedAt: Math.floor(Date.now() / 1000), // Convert to seconds.
      ...(reclaimedSlot && {
        extraInputs: {
          ...dbTransaction?.extraInputs,
          claimPacketReclaimSettlement: {
            packId: reclaimedSlot.packId,
            noteIds: [...new Set(settledPacketSlots?.map(slot => slot.noteId.toLowerCase()))]
          }
        }
      }),
      resultBytes
    })
  );

  // Sync ClaimPackets store and purge any ephemeral claim secret once settled.
  if (claimPacketSlots?.length) deleteEphemeralClaimSecret(id);
  if (settledPacketSlots?.length) {
    await syncClaimPacketSlotRecords({
      localTxId: id,
      claimPacketSlots: settledPacketSlots,
      targetStatus: packetReclaim ? 'reclaimed' : 'claimed',
      recordedTxId: transactionId
    });
  }

  // A note parked by an EVM→Miden intent, or minted for a tracked deposit, settles its bridge row. Must never fail the
  // consume itself.
  try {
    await adoptBridgeDeliveries(id, keptOrThrow(deliveries));
  } catch (err) {
    retireLandedTrap(err, id, result);
    console.warn('[bridge-in] consume tagging failed (non-fatal)', err);
  }

  await finishConsumeSideEffects(id, dbTransaction, midenNameClaims);
};

/**
 * Run post-completion bookkeeping for a landed consume transaction (swap settlement stamping
 * and Miden Name `register-name` ownership patching). Shared by `completeConsumeTransaction`
 * and Guardian-delegated consume completion so both keep linked records in sync.
 */
export const finishConsumeSideEffects = async (
  id: string,
  dbTransaction: ITransaction | undefined,
  midenNameClaims = midenNameClaimLinksOf(dbTransaction?.extraInputs)
): Promise<void> => {
  // Swap settlement: a consume queued by `reconcileSwapOrderNotes` carries a
  // link to its swap order. Stamp the settlement on the swap row so history
  // can flip the single swap row's chip (Pending → Confirmed / Reclaimed)
  // while the linked consume row itself stays suppressed. Must never fail the
  // consume itself.
  try {
    const settle: IConsumeSwapSettleExtraInputs | undefined =
      dbTransaction?.extraInputs?.swapOrderTxId != null ? dbTransaction.extraInputs : undefined;
    // One chunk of a split settlement covers only part of the order (#1644): a chunk the fee gate refused has no row
    // and a failed one is no longer open, so no sibling check can tell that notes are left. The settlement tick's
    // repair stamps such an order once none of its notes is left to claim.
    if (
      settle &&
      !settle.swapSettlePartial &&
      !(await otherSettlementClaimOpen(id, settle)) &&
      !(settle.swapSettleKind === 'reclaim' && (await orderHasSettleClaim(settle.swapOrderTxId)))
    ) {
      const stampedAt = Math.floor(Date.now() / 1000);
      await Repo.transactions.where({ id: settle.swapOrderTxId }).modify(tx => {
        // `false`, not a bare return - dexie re-puts the deep clone for any other value.
        if (tx.type !== 'swap' || isRecoveredSwapOrder(tx)) return false;
        tx.extraInputs = {
          ...(tx.extraInputs ?? {}),
          ...(settle.swapSettleKind === 'reclaim' ? { reclaimedAt: stampedAt } : { settledAt: stampedAt })
        };
        return undefined;
      });
    }
  } catch (err) {
    console.warn('[swap-settlement] consume stamping failed (non-fatal)', err);
  }

  // Miden Name claim: the name is now in the account, so move each linked
  // `register-name` row to `owned`. The tracker also gets `owned` from this
  // consume row, so a failure here must not fail the consume.
  for (const claim of midenNameClaims) {
    try {
      if (!(await patchRegisterNameExtraInputs(claim.registerTxId, { phase: 'owned' }))) {
        await bindMidenNameClaimRegistration(claim.registerTxId, id, 'completed');
      }
    } catch (err) {
      console.warn('[miden-name] owned patch failed (non-fatal)', err);
    }
  }
};

export const completeSwapTransaction = async (tx: SwapTransaction, result: TransactionResult) => {
  // In the swap's own order (the split and the order, then the fee, the id and the bytes), before the decode below.
  const { fromResult, feeFields, transactionId, resultBytes } = keptOrThrow(swapCompletionRead(tx, result));
  // The result named no order, so the saved request's one public PSWAP note does: the order recorded beside those
  // bytes, else, on a row that recorded none, a decode of them. Any order an earlier attempt's landing held is dropped
  // below, so it does not stand in. Decoded before the status write; this runs past submit, outside any hold.
  const recorded = fromResult === undefined ? recordedSwapOrder(tx.extraInputs) : undefined;
  const fromRequest =
    fromResult === undefined && recorded === undefined
      ? await orderFromSavedRequest(tx.requestBytes, { includePrivate: isPrivateSwapOrder(tx) })
      : undefined;
  const order = fromResult ?? recorded ?? fromRequest;

  // TODO: track the created PSWAP note + payback note for richer activity
  // display (offered/requested asset breakdown). For now record the tx as
  // Completed with the output note ids so the swap shows up in history.
  const completedAt = Math.floor(Date.now() / 1000); // seconds
  // An order an earlier attempt's landed failure held is not this attempt's; the result names the row's own.
  const { landedOrder: _earlierLanding, ...extraInputs } = tx.extraInputs;
  await updateTransactionStatus(tx.id, ITransactionStatus.Completed, {
    ...feeFields,
    displayMessage: 'Swapped',
    transactionId,
    completedAt,
    resultBytes,
    // Stamp the absolute expiry so `reconcileSwapOrderNotes` can expiry-reclaim
    // the unfilled remainder of a partial fill. This is load-bearing: the
    // reconcile gate requires an explicit `expiresAt` (no fallback since the
    // "explicit expiry" review change), and an earlier hot-key-rotation commit
    // accidentally reverted this stamp - leaving `expiresAt` undefined so active
    // orders were never reclaimed (swap-partial-fill lineage stuck `active`).
    // A result that names no single public PSWAP note still completes. The saved request names the order
    // when the row holds none; otherwise there is no order.
    ...(order === undefined
      ? { extraInputs }
      : {
          outputNoteIds: [order.orderNoteId],
          extraInputs: {
            ...extraInputs,
            orderId: BigInt(order.orderId),
            expiresAt: swapOrderExpiresAt(extraInputs, completedAt)
          }
        })
  });
};

/** Read the swap order again when its tail fails, without replacing the original failure if the result traps. */
export const landedSwapOrder = (
  landing: string,
  result: TransactionResult,
  /** The row's order note is private: open the private PSWAP note too. */
  includePrivate = false
): { orderId?: string; orderNoteId?: string } => {
  try {
    return swapOrderOf(splitLandedOutputNotes(result, landing), { includePrivate }) ?? {};
  } catch (error) {
    retireLandedTrap(error, landing, result);
    return {};
  }
};

/**
 * Attempts for the post-rotation guardian re-register, covering the WHOLE block
 * (provider read -> sync -> local account -> cold service -> push), not just the
 * final push which retries internally. A miss here leaves the freshly-rotated
 * hot key unauthorized, so every later guardian request 401s.
 */
const POST_ROTATION_REREGISTER_ATTEMPTS = 3;
/** Linear backoff base between those attempts. */
const POST_ROTATION_REREGISTER_BACKOFF_MS = 1_000;

/**
 * Ceiling on the post-commit endpoint write, which is a local vault write behind
 * (on the frontend) an intercom request that cannot time out on its own.
 *
 * Generous, because exceeding it books an audit flag rather than retrying: this
 * only has to be longer than any healthy round trip to a busy service worker,
 * and the cost of being wrong in the short direction is a false "may not have
 * persisted" on a write that did land.
 */
export const ENDPOINT_PERSIST_TIMEOUT_MS = 15_000;

/**
 * The stored WalletAccount id for a row queued under any spelling of it. The
 * vault matches account records with ===, so a write keyed on the queued id can
 * silently miss the account. Falls back to the queued id when nothing matches or
 * the lookup fails: a post-commit completion must still reach its terminal writes.
 */
const storedAccountIdFor = async (guardianProvider: GuardianAccountProvider, accountId: string): Promise<string> => {
  try {
    const accounts = await withTimeout(
      Promise.resolve(guardianProvider.getAccounts()),
      ENDPOINT_PERSIST_TIMEOUT_MS,
      'reading the stored guardian account'
    );
    return accounts.find(a => sameWalletAccountId(a.publicKey, accountId))?.publicKey ?? accountId;
  } catch (error) {
    console.warn('Could not resolve the stored guardian account id (using the queued id):', error);
    return accountId;
  }
};

export const completeReplaceHotKeyTransaction = async (
  tx: ReplaceHotKeyTransaction,
  result: TransactionResult | undefined,
  guardianProvider: GuardianAccountProvider,
  // Set only by the landed reconcile, where `result` is absent (#1233).
  landed?: LandedWithoutResult
) => {
  // Read once, with the fee, before the re-register and the swap: a trap here completes without the fields instead of
  // taking the catch's Failed write for a rotation already on chain.
  const resultFields = readTransactionResultFields(result, tx.id);
  let reRegisterFailed = false;
  let reRegisterEvicted = false;
  let storedAccountId = tx.accountId;
  try {
    const newHotPublicKey = tx.extraInputs?.newHotPublicKey;
    if (!newHotPublicKey && !tx.extraInputs.revokedSignerCommitment) {
      throw new Error('Replace-hot-key tx is missing newHotPublicKey in extraInputs');
    }

    if (!guardianProvider.swapHotKey && !tx.extraInputs.revokedSignerCommitment) {
      throw new Error('swapHotKey not implemented in this provider');
    }

    // Re-register on the guardian - REQUIRED, and it must carry the
    // POST-rotation signer set. The guardian's request-auth allowlist
    // (`auth.cosigner_commitments`) is written ONLY by `/configure`
    // (`configureGuardianAccount`); the delta pipeline canonicalizes the state blob
    // but never touches the allowlist, so without this push every request
    // signed by the NEW hot key 401s ("session expired") forever.
    // Without a fresh read the registration falls back to the service's in-memory
    // `signerCommitments`. `buildColdMultisigService` loads that field from the
    // guardian's stored blob (which can still be pre-rotation), so
    // `reRegisterCurrentStateOnGuardian` re-derives it from the freshly-synced
    // on-chain account (now [new-hot, cold] after a replace, or the earlier set
    // plus new-hot after an add) right before registering (#619 gap
    // 3) - otherwise this could re-push the OLD allowlist, the historical
    // permanent-401 bug. Runs BEFORE `swapHotKey` arms the ~3s hot-sync.
    // Best-effort: an on-chain-successful rotation must not be failed by a
    // guardian blip (`registerOnGuardianWithRetry` retries up to
    // GUARDIAN_RETRY_MAX_ATTEMPTS times, honouring Retry-After); a miss is
    // recorded as `reRegisterFailed` for observability and healed by the
    // guardian-sync 401 self-heal.
    // Retried as a WHOLE, not just at its last call. `registerOnGuardianWithRetry`
    // only covers the final push; everything that feeds it - reading the provider
    // accounts, the `syncState`, the local `getAccount`, building the cold service
    // - runs exactly once, and any of them throwing lands in the catch below with
    // the allowlist never written. That is not a theoretical gap: a guardian
    // recovery run rotated the key, missed the re-register, and then 401'd
    // ("session has expired") on every consume that followed, because nothing
    // re-attempts a miss on this path. The frontend self-heal does eventually
    // repair it, but only after SELF_HEAL_AUTH_FAILURE_THRESHOLD consecutive
    // 401s on SYNC ticks plus a 60s cooldown - so a wallet that rotates and
    // immediately transacts stays broken for the whole of that window.
    let reRegisterError: unknown;
    let reRegisterAttempts = 0;
    // The landed reconcile pushes nothing (#1233): the apply failed, so the local store still holds
    // the pre-rotation account and allowlist, and a push landing after canonicalization would put
    // the guardian back on them, so every hot-signed request 401s with no cold self-heal. The
    // guardian's canonicalization of the rotation re-derives both; a hot-signed request in the
    // seconds before it fails and is retried by its caller.
    const reRegisterAttemptBudget = landed ? 0 : POST_ROTATION_REREGISTER_ATTEMPTS;
    if (landed) storedAccountId = await storedAccountIdFor(guardianProvider, tx.accountId);
    for (let attempt = 1; attempt <= reRegisterAttemptBudget; attempt++) {
      reRegisterAttempts = attempt;
      try {
        const accounts = await guardianProvider.getAccounts();
        const walletAccount = accounts.find(a => sameWalletAccountId(a.publicKey, tx.accountId));
        if (!walletAccount) {
          throw new Error(`Guardian account ${tx.accountId} not found in provider`);
        }
        storedAccountId = walletAccount.publicKey;
        const sdkAccount = await withWasmClientLock(async hold => {
          await midenClientProxy.syncState();
          assertWasmHoldCurrent(hold, 'post-rotation re-register: after the state sync');
          return midenClientProxy.getAccount(walletAccount.publicKey);
        });
        if (!sdkAccount) {
          throw new Error(`Guardian account ${tx.accountId} not found in local client`);
        }
        const coldService = await MultisigService.buildColdMultisigService(
          sdkAccount,
          walletAccount,
          guardianProvider.signWord
        );
        await coldService.reRegisterCurrentStateOnGuardian();
        reRegisterError = undefined;
        break;
      } catch (e) {
        reRegisterError = e;
        // After an eviction, wrapped or not, the next attempt's sync would join the abandoned one and park again.
        if (isPoisonedPipeline(e)) break;
        if (attempt < POST_ROTATION_REREGISTER_ATTEMPTS) {
          console.warn(
            `Post-rotation guardian re-register attempt ${attempt}/${POST_ROTATION_REREGISTER_ATTEMPTS} failed; retrying:`,
            e
          );
          // Linear backoff. The common failures here are a not-yet-canonicalized
          // account read and a guardian still settling the rotation, both of
          // which clear in seconds - so waiting is what makes the retry useful.
          await new Promise(resolve => setTimeout(resolve, POST_ROTATION_REREGISTER_BACKOFF_MS * attempt));
        }
      }
    }
    reRegisterEvicted = isPoisonedPipeline(reRegisterError);
    if (reRegisterError) {
      reRegisterFailed = true;
      console.error(
        `Failed to re-register post-rotation signer set on guardian after ${reRegisterAttempts} attempt(s) - ` +
          'the new hot key stays unauthorized (401) until a re-register lands:',
        reRegisterError
      );
    }

    // Vault.swapHotKey resolves the previous hot pubkey from the persisted
    // WalletAccount and is idempotent: if the record already reflects
    // `newHotPublicKey` (retry), the cleanup branch is a no-op.
    // A revocation installs no new key, so it has nothing to swap.
    if (newHotPublicKey && guardianProvider.swapHotKey)
      await guardianProvider.swapHotKey(storedAccountId, newHotPublicKey);
  } catch (error) {
    retireLandedTrap(error, tx.id, result);
    console.error('Error completing replace-hot-key transaction:', error);
    await updateTransactionStatus(tx.id, ITransactionStatus.Failed, {
      displayMessage: 'Failed to rotate everyday key',
      completedAt: Math.floor(Date.now() / 1000),
      error: error instanceof Error ? error.message : String(error)
    });
    return;
  }

  // Past the swap the new key is installed and the old one deleted, so nothing below may end the row Failed.
  // Drop the cached MultisigService - its bound hot signer is now stale.
  try {
    clearGuardianServiceFor(storedAccountId);
  } catch (evictError) {
    console.warn('Could not evict the cached guardian service (non-fatal):', evictError);
  }

  await writeCommittedCompleted(
    tx.id,
    {
      // Kept from the read made before the re-register and the swap, which can replace the client.
      ...(result ? landedFee(readLandedResultFields(result, tx.id)) : {}),
      displayMessage: tx.extraInputs.revokedSignerCommitment
        ? getMessage('deviceRevoked')
        : hotKeyActivationMessage(tx.extraInputs.mode),
      completedAt: Math.floor(Date.now() / 1000),
      // Spread the whole record (updateTransactionStatus Object.assigns the whole extraInputs):
      // newHotPublicKey and the stamped guardianEndpoint both survive. Then record whether the
      // guardian re-register landed (#619 gap 1).
      extraInputs: { ...tx.extraInputs, reRegisterFailed },
      // `result` is absent on the landed reconcile path: the rotation is already on chain, and all
      // the reconcile has is the id its failure carried (#1233).
      ...(result ? (resultFields ?? {}) : landedTransactionIdFields(landed))
    },
    'everyday key rotation'
  );

  // The account now has its new hot signer and the cold signer on-chain (and,
  // after an add, the other devices' hot signers too), so bring it up to the same
  // hardening a freshly-created 3-key account has (update_guardian threshold
  // 2, which the update_signers rotation above can't carry). Best-effort and
  // idempotent; never affects the rotation's success. After an eviction during
  // re-register it is skipped rather than rebuilding the service against the
  // node that just parked: the next guardian sync lap re-runs the check,
  // because the swap above changed the hot key that sync's once-per-session
  // gate is keyed on.
  //
  // Scoped when it does run: `ensureGuardianProcedureThresholds` re-throws a
  // WASM client eviction, and the rotation is already on chain, so the eviction
  // is logged and the row stands.
  if (!reRegisterEvicted) {
    try {
      await ensureGuardianProcedureThresholds(storedAccountId, tx.delegateTransaction, guardianProvider);
    } catch (hardeningError) {
      console.warn(
        `[guardian] procedure-threshold hardening did not run after the hot-key rotation for ${tx.accountId}; ` +
          `the rotation itself is complete and the guardian sync re-attempts the hardening:`,
        hardeningError
      );
    }
  }
};

export const completeUpdateProcedureThresholdTransaction = async (
  tx: UpdateProcedureThresholdTransaction,
  result: TransactionResult,
  // The cold MultisigService used to drive the threshold change, so we can push
  // the new state to the guardian (the OZ lib doesn't re-register it).
  service?: MultisigService
) => {
  // The update is on chain, so a trap reading the result completes without its fields rather than escaping.
  const resultFields = readTransactionResultFields(result, tx.id);
  await writeCommittedCompleted(
    tx.id,
    {
      ...landedFee(readLandedResultFields(result, tx.id)),
      displayMessage: 'Account secured',
      completedAt: Math.floor(Date.now() / 1000),
      ...(resultFields ?? {})
    },
    'procedure threshold update'
  );
  // The cached service's procedureThresholds are now stale - drop it. The cache is
  // keyed canonically, so the queued id needs no account-list read first.
  clearGuardianServiceFor(tx.accountId);

  // Same gap as replace-hot-key: the OZ lib submitted `update_procedure_threshold`
  // on-chain but never re-registered the new state on the guardian. Push it so the
  // guardian's blob tracks the new threshold and the next sync doesn't diverge.
  // Best-effort; runSync self-heals if this slips.
  if (service) {
    try {
      await service.reRegisterCurrentStateOnGuardian();
    } catch (e) {
      console.warn('Failed to re-register state on guardian post-update-procedure-threshold (non-fatal):', e);
    }
  }
};

/**
 * Extract the persistable fields of a {@link TransactionResult} without letting
 * a WASM-handle failure propagate. Returns `undefined` when there is no result
 * (the apply-after-submit reconcile path) or when the handle can no longer be
 * read, so callers can spread it into a status payload unconditionally. The three
 * rotation completions (switch guardian, replace hot key, update procedure
 * threshold) read their result through it, so a committed rotation never fails on it.
 * The fields are the landed read's (`readLandedResultFields`), which the structural
 * tail makes before its commit wait, and which keeps the fee the rotation writes later.
 */
const readTransactionResultFields = (
  result: TransactionResult | undefined,
  landing: string
): { transactionId: string; resultBytes: Uint8Array } | undefined => {
  if (!result) return undefined;
  const { transactionId, resultBytes } = readLandedResultFields(result, landing);
  const unread = 'Could not read the transaction result for the rotation row (completing without it):';
  if ('error' in transactionId) {
    console.warn(unread, transactionId.error);
  } else if ('error' in resultBytes) {
    console.warn(unread, resultBytes.error);
  } else {
    return { transactionId: transactionId.value, resultBytes: resultBytes.value };
  }
  return undefined;
};

/**
 * Point a discarded switch's account back at its previous guardian (#1233), retried like the terminal
 * status write. The write needs an unlocked wallet, and one that stays locked outlasts the attempts,
 * so false (or no previous endpoint on the row) is what the Failed row then names.
 */
const restorePreviousGuardianEndpoint = async (
  guardianProvider: GuardianAccountProvider,
  storedAccountId: string,
  previousGuardianEndpoint: string | undefined
): Promise<boolean> => {
  if (!previousGuardianEndpoint) {
    console.error('The node discarded the guardian switch, and the row records no previous endpoint to restore');
    return false;
  }
  for (let attempt = 1; attempt <= TERMINAL_STATUS_WRITE_ATTEMPTS; attempt++) {
    try {
      await withTimeout(
        Promise.resolve(guardianProvider.setGuardianEndpoint?.(storedAccountId, previousGuardianEndpoint)),
        ENDPOINT_PERSIST_TIMEOUT_MS,
        'restoring the previous guardian endpoint'
      );
      return true;
    } catch (restoreError) {
      console.error(
        `Could not restore the previous guardian endpoint (attempt ${attempt}/${TERMINAL_STATUS_WRITE_ATTEMPTS}):`,
        restoreError
      );
      if (attempt < TERMINAL_STATUS_WRITE_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, TERMINAL_STATUS_WRITE_BACKOFF_MS * attempt));
      }
    }
  }
  return false;
};

export const completeSwitchGuardianTransaction = async (
  tx: SwitchGuardianTransaction,
  result: TransactionResult | undefined,
  // Undefined on the DIRECT-switch fallback (outgoing guardian unreachable):
  // no MultisigService exists - building one loads from the old guardian -
  // so registration on the new guardian runs standalone instead.
  multisigService: MultisigService | undefined,
  guardianProvider: GuardianAccountProvider,
  // True when the caller submitted but could never establish that the rotation
  // COMMITTED. Recorded on the row so the receipt can decline to claim a
  // confirmation the code never obtained.
  //
  // Two callers pass it: the direct path when `didDirectSwitchLand` answers
  // `undefined`, and `reconcileStructuralApplyFailure` always. It runs only on an
  // apply-after-submit failure, which no pre-submit step produces, so it knows the
  // node accepted the transaction and nothing beyond that.
  //
  // The default is `false` for the paths that WAITED for the commit and got it.
  // That is a claim about the commit wait, not about which path called: do not
  // read this default as "coordinated means confirmed" and add a caller without
  // checking which of the two it is.
  commitUnconfirmed = false,
  // Set only by the landed reconcile, where `result` is absent (#1233).
  landed?: LandedWithoutResult
) => {
  // Read the WASM-backed result fields ONCE, up front, before anything that can
  // select a terminal status depends on them.
  //
  // `executedTransaction()` and `serialize()` reach into a WASM handle that by
  // now has been idle across the commit wait, an optional node-state read, and
  // up to eight registration attempts with backoff - long enough for a #775
  // poison eviction to have replaced the client and disposed the module
  // underneath it. Read inline in the status payload, that throw landed INSIDE
  // the post-commit section, where it selected the Failed path for a rotation
  // that had already committed - the exact state the ordering below exists to
  // prevent. Worse, the catch's own payload called `serialize()` again, so it
  // threw a second time and escaped this function entirely, leaving the row with
  // no terminal status at all.
  const resultFields = readTransactionResultFields(result, tx.id);
  // Declared OUT here, not in the try, because the fallback write in the catch
  // needs them: they are the only record that a post-commit step did not land,
  // and `GuardianSwitchSuccess` renders its "setup incomplete" warning off
  // exactly these two. Scoped inside, the fallback wrote a row that claimed a
  // clean switch on the two states the user most needs told about.
  let endpointPersistFailed = false;
  let registerFailed = false;
  let localStateNotSaved = false;
  let localStateUnrecoverable = false;
  // The helper re-reads the stored row only for `hasLeftQueue`. The patch is this
  // in-memory row: it alone holds `switchDeltaPushed`, `switchProposalId`,
  // `switchProposalNonce` and a `switchedDirectly` stamp the direct path could
  // not persist, which `switch-guardian-residual.ts` then reads off the stored row.
  const writeGuardianSwitchCompleted = () =>
    writeCommittedCompleted(
      tx.id,
      {
        // Kept from the read made before the registration, which can replace the client; the fallback writes it too.
        ...(result ? landedFee(readLandedResultFields(result, tx.id)) : {}),
        // The Activity list renders this string as the row title, so it is a
        // claim about the chain, not a log line. "Guardian switched" is one the
        // unconfirmed path cannot make - and the receipt's recovery copy used to
        // send the user to Activity to check, where this asserted the opposite.
        displayMessage: commitUnconfirmed ? 'Guardian switch submitted' : 'Guardian switched',
        completedAt: Math.floor(Date.now() / 1000), // seconds
        // Preserve the audit fields (updateTransactionStatus Object.assigns the
        // whole extraInputs) and record which post-commit steps landed.
        extraInputs: {
          ...tx.extraInputs,
          registerFailed,
          endpointPersistFailed,
          commitUnconfirmed,
          localStateNotSaved,
          localStateUnrecoverable
        },
        // On the landed reconcile path there is no local TransactionResult, so the row takes the id
        // the failure carried, if any (#1233); the switch is on chain either way.
        ...(resultFields ?? landedTransactionIdFields(landed))
      },
      'guardian switch'
    );
  try {
    const { newGuardianEndpoint } = tx.extraInputs;
    const storedAccountId = await storedAccountIdFor(guardianProvider, tx.accountId);

    // Mirror upstream `multisig.executeProposal`'s post-submit block for
    // switch_guardian proposals: register on the new guardian with the updated
    // account state, so the new operator holds the post-switch blob.
    //
    // Best-effort, like `replace-hot-key`'s post-rotation re-register: by the
    // time this runs, `update_guardian` has COMMITTED, so the account's guardian
    // IS the new operator and a vault still naming the old one is simply wrong.
    // Aborting here used to leave exactly that state, and the comment claiming
    // "the user can retry" was not true - `switch-guardian` is in no requeue set
    // and `isRequeueableTransaction` excludes it, so the row was terminal.
    //
    // On the DIRECT path that stranding is unrecoverable rather than merely
    // untidy, because the direct path's whole premise is that the OLD operator is
    // unreachable: `syncGuardianAccounts` builds its service from the STORED
    // endpoint, so a vault pointing at the dead operator can never reach the new
    // one. Persisting the endpoint is what restores recoverability - the next
    // tick talks to the new operator, and an account it has no record of is
    // repaired by `guardian-sync`'s missing-registration self-heal.
    //
    // So the endpoint write goes FIRST, ahead of the registration it used to
    // follow. It is the load-bearing anti-stranding write and it is idempotent,
    // while registration is the step allowed to fail; ordering it second put the
    // only unguarded call after a multi-minute rotation, where an auto-lock makes
    // `setGuardianEndpoint` throw `Wallet is locked` - and the outer catch then
    // marked a COMMITTED rotation Failed with the dead operator still stored,
    // which is precisely the state this ordering exists to prevent. Both steps
    // now record their outcome instead of aborting the completion.
    //
    // The same reasoning extends to the BOOKKEEPING either side of them. Past the
    // commit, the rotation is a fact on chain, so the only honest terminal status
    // is Completed - and every remaining call here is incidental: a progress stamp
    // and a cache eviction. Leaving them unguarded meant a Dexie rejection on a
    // stage write, before the endpoint had been persisted, produced the identical
    // stranded-and-Failed state through a purely cosmetic call. Nothing between
    // here and the status write may select the Failed path.
    await setTransactionStage(tx.id, 'registering-guardian').catch(stageError => {
      console.warn(
        'Could not stamp the registering-guardian stage (non-fatal, the switch has already committed):',
        stageError
      );
    });

    // Persist the endpoint PER-ACCOUNT so other Guardian accounts on different
    // operators aren't clobbered. Backend providers implement setGuardianEndpoint;
    // the optional-call guard keeps a frontend provider without it from throwing.
    try {
      // BOUNDED, because a hang here is worse than a rejection. On the frontend
      // this provider method is an intercom request, and `request()` in
      // lib/intercom/client.ts has no timeout while its `onDisconnect` reconnects
      // the port WITHOUT settling anything in flight - so an MV3 worker recycle
      // at this moment strands the promise. Every other step in this sequence
      // records its outcome and moves on precisely so the row always reaches a
      // terminal status; an unbounded await defeats that from the inside, leaving
      // a committed rotation parked at GeneratingTransaction forever, with the
      // audit flags never written because the status write is never reached.
      //
      // A timeout is NOT evidence the write did not land, so it books the same
      // flag as a rejection: "may not have landed, reconcile it". If it did land,
      // the flag is a harmless false positive - drift reconciliation reads the
      // stored endpoint, finds it correct, and affirms in-sync.
      await withTimeout(
        Promise.resolve(guardianProvider.setGuardianEndpoint?.(storedAccountId, newGuardianEndpoint)),
        ENDPOINT_PERSIST_TIMEOUT_MS,
        'persisting the new guardian endpoint'
      );
    } catch (persistError) {
      endpointPersistFailed = true;
      console.error(
        'On-chain guardian switch committed but persisting the new endpoint failed - the vault still names the ' +
          'previous operator; guardian drift reconciliation is the remaining repair path:',
        persistError
      );
    }

    // A landed switch (#1233): the apply failed, so this device's copy may still be the pre-switch
    // account, whose guardian slot names the outgoing operator, and the new one refuses to register
    // that. Adopt the post-switch state from the outgoing guardian first (it holds it once it
    // canonicalizes the delta pushed after submit), and skip a registration that can only be refused.
    // A read that throws counts as unknown: nothing here may select the Failed path. A guardian the delta
    // did not reach in time is not polled: the background self-heal re-pushes it and adopts then.
    const outgoing = tx.extraInputs.switchDeltaPushed === true ? multisigService : undefined;
    const adopter: PostSwitchAdopter | undefined = outgoing
      ? { probe: () => outgoing.probeGuardianState(), adoptOnce: () => outgoing.adoptGuardianStateOnce() }
      : undefined;
    const localState: PostSwitchLocalState = landed
      ? await adoptPostSwitchState(adopter, storedAccountId, newGuardianEndpoint).catch(
          (adoptError: unknown): PostSwitchLocalState => {
            console.warn('Could not read the post-switch local state; registering as before:', adoptError);
            return 'unknown';
          }
        )
      : 'post-switch';
    // Pre-switch at the bound is also what a switch the node discarded leaves, since the outgoing
    // guardian then never holds a post-switch state, and an unknown copy may be either. A post-switch
    // copy can be the failed apply's own account write (the store's apply writes the record, then the
    // account, then notes and tags), which proves no commit; one an adopt produced can only meet a
    // commit or no verdict, so asking there costs one bounded verdict read and changes no outcome.
    // So ask the node about the transaction whatever the copy reads, as the direct path does: a discard
    // means the switch did not happen, so the endpoint persisted above goes back to the previous
    // guardian and the caller fails the row. No verdict keeps the flag.
    const askNodeAbout = landed?.transactionId;
    if (askNodeAbout !== undefined && (await didDirectSwitchLand(askNodeAbout)) === false) {
      const restored = await restorePreviousGuardianEndpoint(
        guardianProvider,
        storedAccountId,
        tx.extraInputs.previousGuardianEndpoint
      );
      throw new GuardianSwitchDiscardedError(askNodeAbout, restored ? undefined : newGuardianEndpoint);
    }
    // Only a coordinated row has a repair path: the self-heal adopts from the previous guardian, which
    // a direct switch fled before it ever received the delta.
    const switchedDirectly = tx.extraInputs.switchedDirectly === true;
    try {
      if (localState === 'pre-switch') {
        if (switchedDirectly) localStateUnrecoverable = true;
        else localStateNotSaved = true;
      } else if (multisigService) {
        await multisigService.finalizeGuardianSwitch(newGuardianEndpoint);
      } else {
        await finalizeDirectGuardianSwitch(storedAccountId, newGuardianEndpoint, guardianProvider);
      }
    } catch (registerError) {
      registerFailed = true;
      // Refused, maybe, for a copy nobody could show was post-switch: the self-heal that adopts
      // one has to know.
      // A direct switch has no repair path, and another key is the 'pre-switch' read, found by the registration.
      if (localState === 'unknown') {
        if (!switchedDirectly) localStateNotSaved = true;
        else if (isGuardianKeyMismatchRefusal(registerError)) localStateUnrecoverable = true;
      }
      console.error(
        'On-chain guardian switch committed but registering on the new guardian failed - the account stays ' +
          'unknown to the new operator until the guardian-sync self-heal lands a registration:',
        registerError
      );
    }

    try {
      clearGuardianServiceFor(storedAccountId);
    } catch (evictError) {
      console.warn('Could not evict the cached guardian service (non-fatal):', evictError);
    }

    await writeGuardianSwitchCompleted();
  } catch (error) {
    // Past the commit, Failed is not an honest terminal status: the rotation IS
    // on chain. Every step above records its own outcome instead of throwing, so
    // reaching here means something unexpected threw before the Completed write.
    // That write is `writeCommittedCompleted`, which re-reads each attempt,
    // returns once the row has left the queue, and never rejects, so a failed
    // attempt stays inside the helper. The fallback carries the same patch.
    //
    // Except the node's discard (#1233): that switch did not happen, so its caller fails the row.
    if (isGuardianSwitchDiscardedError(error)) throw error;
    console.error('Error completing switch guardian transaction (the switch itself has already committed):', error);
    await writeGuardianSwitchCompleted();
  }
};

export const completeSendTransaction = async (tx: SendTransaction, result: TransactionResult) => {
  // Read before the commit wait and the relay, either of which can replace the client: by the tail when it ran, else
  // here (`landed-completion-reads.ts`). Each write below uses these values, and reads the handle itself only where a
  // read failed there.
  const { executedTx, note, noteId, outputNoteIds, isPrivateSend, landed } = keptOrThrow(
    sendCompletionRead(tx, result)
  );
  const landedId = () => keptValue(landed.transactionId) ?? executedTx.id().toHex();

  // Delivery state for the terminal write below. `undefined` on a public send -
  // the chain carries the whole note, so there is nothing to deliver.
  let noteDelivery: INoteDeliveryState | undefined;

  if (isPrivateSend && note && noteId) {
    // Record that a relay is OWED before attempting it, together with the landed
    // transaction id and the note it produced.
    //
    // The ordering is the whole point. The SDK keeps no record of a relay it could
    // not make, so without this stamp nothing between submit and the terminal write
    // would say a note is owed to anyone, and an interrupted relay would read like a
    // delivered one. The worst case is a row left at `pending`, which the delivery
    // sweep (`note-delivery-sweep.ts`) picks up and retries. Only values the read kept, so an id that did not read
    // leaves out the id alone.
    try {
      await recordNoteDelivery(tx.id, 'pending', { transactionId: keptValue(landed.transactionId), outputNoteIds });
    } catch (error) {
      // Best-effort: a failed journal write must not stop the relay, which is the
      // thing that actually delivers the note.
      console.warn('Could not record the pending note delivery', { txId: tx.id, noteId, error });
    }

    // Display state, like the delivering stamp below: a failed stamp must not skip the wait.
    await stampPostSubmitStage(tx.id, 'confirming');

    try {
      // The proof rc.5's transport verifies exists only after this commit wait
      // syncs past the block. The wait routes through `midenClientProxy` (issue
      // #260, slice 7b) and runs on the client that applied the transaction; the
      // relay runs on the SW client, whose store holds that output note too.
      await midenClientProxy.waitForTransactionCommit(landedId());
    } catch (error) {
      retireLandedTrap(error, tx.id, result);
      console.warn('Commit wait failed during private send; the relay may find no proof', { txId: tx.id, error });
    }

    // After the wait, so 'confirming' covers the wait and 'delivering' only the relay, and the screen names the
    // one the user is waiting on (#1492). Display state only: a failed stamp must not cost the recipient the note.
    await stampPostSubmitStage(tx.id, 'delivering');

    try {
      await midenClientProxy.sendPrivateNote(note, tx.secondaryAccountId);
      noteDelivery = 'relayed';
    } catch (error) {
      // The SDK does not re-send a private note whose relay failed, whatever the
      // failure: a transport that is down or not configured, a realm torn down before
      // the op ran, or `sendPrivateOutput` not finding the note in this client's store
      // (`No output note found for the given id`). So the row says undelivered, and
      // the delivery sweep (`note-delivery-sweep.ts`) retries from it. Over-reporting
      // a note that arrives anyway costs a stale warning; under-reporting costs the
      // funds.
      retireLandedTrap(error, tx.id, result);
      console.error('Private-note relay failed; note may be undelivered', {
        txId: tx.id,
        noteId,
        secondaryAccountId: tx.secondaryAccountId,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error)
      });
      noteDelivery = 'undelivered';
    }

    // Persist the outcome immediately, not only via the terminal write below. If
    // this row was failed from outside its pipeline - Cancel, or the stuck-row
    // reaper - that terminal write throws on the finalized row and the relay's
    // outcome would be lost with it. This is the same reason `recordNoteDelivery`
    // carries no terminal guard. It is guarded on the note relayed instead, as every sweep write after an await is: a
    // landing can replace the delivery target while the relay runs (#1473), and this outcome is not the new note's.
    try {
      const ackedNoteIds = noteDelivery === 'relayed' ? [noteId] : [];
      await recordNoteDelivery(tx.id, noteDelivery, { ackedNoteIds }, [noteId]);
    } catch (error) {
      console.warn('Could not record the note delivery outcome', { txId: tx.id, noteId, noteDelivery, error });
    }
  } else if (isPrivateSend && (!note || !noteId)) {
    // The full note is what the relay sends. A Failed write here would finish the tail, so the landed arm would never
    // queue the note the submit stamp recorded. Throw and write nothing: that catch settles the row as applied and
    // records the stamp. A trap `extractFullNote` already turned into this missing note stays that result.
    console.error('Missing full note for private send', { txId: tx.id });
    throw new Error('Missing full note for private send');
  }

  await updateTransactionStatus(tx.id, ITransactionStatus.Completed, {
    ...landedFee(landed),
    // Completed is correct even when the relay failed: the assets have left the
    // account, so Failed would be untrue and would offer a Retry that spends a
    // second time. But it must not read as an unqualified success either.
    displayMessage: tx.extraInputs?.claimPacket
      ? 'Red Packet sent'
      : noteDelivery === 'undelivered'
        ? undeliveredDisplayMessage('Sent')
        : 'Sent',
    transactionId: landedId(),
    outputNoteIds,
    noteDelivery,
    completedAt: Math.floor(Date.now() / 1000), // seconds
    resultBytes: keptValue(landed.resultBytes) ?? result.serialize()
  });

  const packId = tx.extraInputs?.claimPacket?.packId;
  if (packId) {
    try {
      await Repo.db.transaction('rw', Repo.claimPackets, async () => {
        const packet = await Repo.claimPackets.get(packId);
        if (!packet) return;
        await Repo.claimPackets.put({
          ...packet,
          txId: landedId(),
          updatedAt: Date.now(),
          slots: packet.slots.map(slot => (slot.status === 'pending' ? { ...slot, status: 'unclaimed' } : slot))
        });
      });
    } catch {
      // Non-fatal UI sync update
    }
  }
};

/** The stored message of a landed bridged-send. A NEAR Intents send can go to a chain that is not EVM. */
const bridgedSendLandedMessage = (provider: IBridgeProvider | undefined): string => {
  switch (provider) {
    case 'usdcx':
      return 'USDCx burn submitted';
    case 'near-intents':
      return 'Sent through NEAR Intents';
    case 'private-usdcx':
      return 'Private bridge started';
    case 'epoch':
    case 'agglayer':
    case undefined:
      return 'Bridged to EVM';
  }
};

export const completeBridgedSendTransaction = async (tx: BridgedSendTransaction, result: TransactionResult) => {
  const { outputNoteIds, feeFields, transactionId, resultBytes } = keptOrThrow(bridgedSendCompletionRead(tx, result));

  await updateTransactionStatus(tx.id, ITransactionStatus.Completed, {
    ...feeFields,
    displayMessage: bridgedSendLandedMessage(tx.extraInputs?.provider),
    transactionId,
    outputNoteIds,
    completedAt: Math.floor(Date.now() / 1000), // seconds
    resultBytes
  });
};

/** Complete the Miden collateral-note leg of an Epoch Earn deposit. */
export const completeEarnDepositTransaction = async (tx: EarnDepositTransaction, result: TransactionResult) => {
  const { outputNoteIds, feeFields, transactionId, resultBytes } = keptOrThrow(earnDepositCompletionRead(tx, result));

  await updateTransactionStatus(tx.id, ITransactionStatus.Completed, {
    ...feeFields,
    displayMessage: 'Deposited to Earn',
    transactionId,
    outputNoteIds,
    completedAt: Math.floor(Date.now() / 1000), // seconds
    resultBytes
  });
};

/** Rank of each non-terminal phase. A patch can only keep or increase the rank. */
const MIDEN_NAME_PHASE_RANK: Record<Exclude<MidenNamePhase, 'failed'>, number> = {
  requested: 0,
  submitted: 1,
  issued: 2,
  claiming: 3,
  owned: 4
};

/**
 * Whether a row in phase `current` can go to phase `next`. Exported for tests.
 *
 * `failed` and `owned` are terminal: nothing moves them. A same-phase patch is
 * permitted, so that a caller can add fields (for example `deliveryScanFrom`).
 * `failed` is permitted from each non-terminal phase. The one move back is
 * `claiming → issued`: the tracker makes it when the claim consume failed, so
 * that it can queue a new claim.
 */
export const canMoveMidenNamePhase = (current: MidenNamePhase, next: MidenNamePhase): boolean => {
  if (current === next) return true;
  switch (current) {
    case 'failed':
    case 'owned':
      return false;
    case 'claiming':
      if (next === 'issued') return true;
      break;
    default:
      break;
  }
  if (next === 'failed') return true;
  return MIDEN_NAME_PHASE_RANK[next] >= MIDEN_NAME_PHASE_RANK[current];
};

export type RegisterNameExtraInputsPatch = Partial<
  Pick<
    IRegisterNameExtraInputs,
    'phase' | 'failure' | 'lastError' | 'deliveryNoteId' | 'claimTxId' | 'claimAttempts' | 'deliveryScanFrom'
  >
>;

const nextRegisterNameExtraInputs = (
  tx: ITransaction | undefined,
  patch: RegisterNameExtraInputsPatch,
  options: { expectPhase?: MidenNamePhase; defaultPhase?: (current: MidenNamePhase) => MidenNamePhase } = {}
): IRegisterNameExtraInputs | undefined => {
  if (!tx || tx.type !== 'register-name' || tx.restoredFromBackup === true) return undefined;
  const inputs: IRegisterNameExtraInputs | undefined = tx.extraInputs;
  if (!inputs) return undefined;
  if (options.expectPhase !== undefined && inputs.phase !== options.expectPhase) return undefined;
  const fallbackPhase = options.defaultPhase ? options.defaultPhase(inputs.phase) : inputs.phase;
  const nextPhase = patch.phase ?? fallbackPhase;
  if (!canMoveMidenNamePhase(inputs.phase, nextPhase)) return undefined;
  return {
    ...inputs,
    ...patch,
    phase: nextPhase,
    phaseUpdatedAt: nextPhase !== inputs.phase ? Date.now() : inputs.phaseUpdatedAt
  };
};

/**
 * Patch the `extraInputs` of a `register-name` row. Returns true when the patch
 * was written.
 *
 * Refuses (returns false) when the row is not a `register-name` row, is
 * restored from a backup, has a phase other than `expectPhase` (when given), or
 * when the phase move is not permitted (see `canMoveMidenNamePhase`).
 * `phaseUpdatedAt` changes only when the phase changes.
 */
export const patchRegisterNameExtraInputs = async (
  id: string,
  patch: RegisterNameExtraInputsPatch,
  options: { expectPhase?: MidenNamePhase } = {}
): Promise<boolean> => {
  let written = false;
  await Repo.transactions.where({ id }).modify(tx => {
    const next = nextRegisterNameExtraInputs(tx, patch, options);
    // `false`, not a bare return - dexie re-puts the deep clone for any other value.
    if (!next) return false;
    tx.extraInputs = next;
    written = true;
    return undefined;
  });
  return written;
};

/**
 * Promote a `Failed` or `Unconfirmed` `register-name` row whose registration
 * note is proven on chain to `Completed` atomically with advancing its phase (`requested` →
 * `submitted`, or the phase in `patch`). Returns the updated `extraInputs` when
 * written, or `undefined` when declined.
 */
export const promoteLandedRegisterNameRow = async (
  id: string,
  patch: RegisterNameExtraInputsPatch = {},
  options: { expectPhase?: MidenNamePhase } = {}
): Promise<IRegisterNameExtraInputs | undefined> => {
  let reconciled: ITransaction | undefined;
  let writtenInputs: IRegisterNameExtraInputs | undefined;
  await Repo.transactions.where({ id }).modify(tx => {
    if (tx.status !== ITransactionStatus.Failed && tx.status !== ITransactionStatus.Unconfirmed) return false;
    const next = nextRegisterNameExtraInputs(tx, patch, {
      ...options,
      defaultPhase: current => (current === 'requested' ? 'submitted' : current)
    });
    if (!next) return false;
    applyVerifiedLanding(tx, {
      ...verifiedLandingRowFields(tx),
      completedAt: tx.completedAt ?? Math.floor(Date.now() / 1000),
      extraInputs: next
    });
    reconciled = tx;
    writtenInputs = next;
    return undefined;
  });

  if (reconciled !== undefined) {
    reportVerifiedLanding(reconciled);
  }
  return writtenInputs;
};

/**
 * Complete a `register-name` row. Record the ids of the user output notes (the
 * register note and, when the kernel shows it as a user note, the sponsorship
 * note) and move the phase to `submitted`. The register note id comes first.
 */
export const completeRegisterNameTransaction = async (tx: ITransaction, result: TransactionResult) => {
  const executedTx = result.executedTransaction();
  // The transaction is on chain here. A failed read of the output notes must not
  // fail the row, so record no ids and continue. An eviction is the exception
  // (see `feePaidFromResult`): continue on that client is a double borrow.
  let noteIds: string[] = [];
  try {
    noteIds = splitLandedOutputNotes(result, tx.id).userNotes.map(note => note.id().toString());
  } catch (err) {
    if (isWasmClientPoisonedError(err)) throw err;
    console.warn('[miden-name] could not read the output notes of the register transaction', err);
  }
  const inputs: Partial<IRegisterNameExtraInputs> | undefined = tx.extraInputs;
  const expectedNoteId = inputs?.registrationNoteId;
  const hasExpectedNote = expectedNoteId !== undefined && noteIds.includes(expectedNoteId);
  const outputNoteIds = hasExpectedNote
    ? [expectedNoteId, ...noteIds.filter(noteId => noteId !== expectedNoteId)]
    : noteIds;
  if (!hasExpectedNote) {
    console.warn('[miden-name] the executed transaction has no output note with the registration note id', {
      txId: tx.id,
      expectedNoteId,
      outputNoteIds
    });
  }

  // The phase goes in the same write as the status, so that no crash can leave
  // a Completed row in phase `requested`. Read the row again: the in-memory copy
  // is from the time when the loop picked the row.
  const freshRow = await Repo.transactions.where({ id: tx.id }).first();
  const submittedInputs = nextRegisterNameExtraInputs(freshRow, { phase: 'submitted' });

  await updateTransactionStatus(tx.id, ITransactionStatus.Completed, {
    ...landedFee(readLandedResultFields(result, tx.id, tx)),
    displayMessage: 'Name requested',
    transactionId: executedTx.id().toHex(),
    outputNoteIds,
    ...(submittedInputs ? { extraInputs: submittedInputs } : {}),
    completedAt: Math.floor(Date.now() / 1000), // seconds
    resultBytes: result.serialize()
  });
};

/** Patch the allocator-side settlement state after the Miden note is finalized. */
export const updateEarnDepositStatus = async (
  id: string,
  epochStatus: NonNullable<IEarnDepositExtraInputs['epochStatus']>,
  extra?: Partial<Pick<IEarnDepositExtraInputs, 'evmTxHash' | 'intentNonce' | 'outputAmount' | 'outputSymbol'>>,
  expected?: ExpectedEarnDepositIntent
) => {
  await Repo.transactions.where({ id }).modify(tx => {
    if (
      expected &&
      (tx.restoredFromBackup ||
        tx.status !== ITransactionStatus.Completed ||
        !matchesEarnDepositIntent(tx, expected) ||
        tx.extraInputs?.epochStatus === 'confirmed' ||
        tx.extraInputs?.epochStatus === 'failed')
    )
      return;
    const inputs: IEarnDepositExtraInputs = tx.extraInputs;
    tx.extraInputs = { ...inputs, epochStatus, ...(extra ?? {}) };
  });
};

/**
 * Ordering of the `earn-withdraw` lifecycle. `received` and `failed` are both
 * terminal (equal rank): a delivered-and-consumed withdrawal is done, and a failed
 * intent is done. `redeeming` → `delivering` → terminal is the only legal direction.
 */
const EARN_WITHDRAW_PHASE_RANK: Record<IEarnWithdrawPhase, number> = {
  redeeming: 0,
  delivering: 1,
  received: 2,
  failed: 2
};

const EARN_WITHDRAW_TERMINAL_PHASES: ReadonlySet<IEarnWithdrawPhase> = new Set<IEarnWithdrawPhase>([
  'received',
  'failed'
]);

/**
 * Whether `next` is a legal move from `current`.
 *
 * Exported for tests. The load-bearing rule is that a TERMINAL phase never moves:
 * `pollEarnWithdrawDelivery` races the auto-consume path - `resolveBridgeInNoteId`
 * can flip a row to `received` while the poller is still about to write
 * `delivering`, which used to downgrade the row and strand it at "Delivering"
 * forever. Same-phase writes stay allowed so callers can idempotently patch extras
 * (note id, output amount, tx hash) onto an already-terminal row.
 */
export const canAdvanceEarnWithdrawPhase = (current: IEarnWithdrawPhase, next: IEarnWithdrawPhase): boolean => {
  if (current === next) return true;
  if (EARN_WITHDRAW_TERMINAL_PHASES.has(current)) return false;
  return EARN_WITHDRAW_PHASE_RANK[next] >= EARN_WITHDRAW_PHASE_RANK[current];
};

function currentEarnWithdrawExecution(
  tx: ITransaction,
  expected: ExpectedEarnWithdrawIntent,
  isCurrent: () => boolean
) {
  if (
    !isCurrent() ||
    tx.restoredFromBackup ||
    tx.status !== ITransactionStatus.Completed ||
    !matchesEarnWithdrawIntent(tx, expected)
  )
    return undefined;
  return earnWithdrawExecutionIdentity(tx);
}

function sameEarnWithdrawExecution(left: IEarnWithdrawPreparedExecution, right: IEarnWithdrawPreparedExecution) {
  return (
    left.attemptId === right.attemptId &&
    left.chainId === right.chainId &&
    left.delivery.allocationIndex === right.delivery.allocationIndex &&
    left.delivery.owner === right.delivery.owner &&
    left.delivery.nonce === right.delivery.nonce &&
    left.delivery.destinationChainId === right.delivery.destinationChainId &&
    left.delivery.recipientAccountId === right.delivery.recipientAccountId &&
    left.delivery.destinationFaucetId === right.delivery.destinationFaucetId &&
    left.allocations.length === right.allocations.length &&
    left.allocations.every((allocation, index) => {
      const other = right.allocations[index];
      return (
        other !== undefined &&
        allocation.sponsor === other.sponsor &&
        allocation.nonce === other.nonce &&
        allocation.expires === other.expires &&
        allocation.requestJson === other.requestJson
      );
    })
  );
}

export async function prepareEarnWithdrawExecution(
  id: string,
  preparedExecution: IEarnWithdrawPreparedExecution,
  expected: ExpectedEarnWithdrawIntent,
  isCurrent: () => boolean
): Promise<boolean> {
  let applied = false;
  const count = await Repo.transactions.where({ id }).modify(tx => {
    const identity = currentEarnWithdrawExecution(tx, expected, isCurrent);
    if (!identity) return;
    const inputs: IEarnWithdrawExtraInputs = tx.extraInputs;
    if (inputs.phase !== 'redeeming' && inputs.phase !== 'delivering') return;
    const validated = validateEarnWithdrawPreparedExecution(preparedExecution, identity);
    if (!validated || (expected.nonce !== undefined && expected.nonce !== preparedExecution.delivery.nonce)) return;
    if (inputs.submissionState === 'prepared' || inputs.submissionState === 'accepted') {
      const stored = validateEarnWithdrawPreparedExecution(inputs.preparedExecution, identity);
      if (
        !stored ||
        inputs.withdrawIntentNonce !== preparedExecution.delivery.nonce ||
        !sameEarnWithdrawExecution(stored.preparedExecution, preparedExecution)
      )
        return;
      applied = true;
      return;
    }
    if (
      inputs.submissionState !== 'preparing' ||
      inputs.withdrawIntentNonce !== undefined ||
      inputs.preparedExecution !== undefined
    )
      return;
    tx.extraInputs = {
      ...inputs,
      withdrawIntentNonce: preparedExecution.delivery.nonce,
      preparedExecution: validated.preparedExecution,
      submissionState: 'prepared'
    };
    applied = true;
  });
  return applied && count > 0;
}

export async function markEarnWithdrawNotSent(
  id: string,
  error: string,
  expected: ExpectedEarnWithdrawIntent,
  capturedExecution: IEarnWithdrawPreparedExecution | undefined,
  mayConfirmNotSent: () => boolean
): Promise<boolean> {
  let applied = false;
  const count = await Repo.transactions.where({ id }).modify(tx => {
    const identity = currentEarnWithdrawExecution(tx, expected, mayConfirmNotSent);
    if (!identity) return;
    const inputs: IEarnWithdrawExtraInputs = tx.extraInputs;
    if (
      (inputs.phase !== 'redeeming' && inputs.phase !== 'failed') ||
      inputs.evmTxHash !== undefined ||
      inputs.midenNoteId !== undefined ||
      inputs.outputAmount !== undefined ||
      inputs.outputSymbol !== undefined
    )
      return;
    if (inputs.submissionState === 'prepared') {
      const stored = validateEarnWithdrawPreparedExecution(inputs.preparedExecution, identity);
      const captured = validateEarnWithdrawPreparedExecution(capturedExecution, identity);
      if (
        !stored ||
        !captured ||
        inputs.withdrawIntentNonce !== captured.preparedExecution.delivery.nonce ||
        !sameEarnWithdrawExecution(stored.preparedExecution, captured.preparedExecution)
      )
        return;
    } else if (
      inputs.submissionState !== 'preparing' ||
      inputs.withdrawIntentNonce !== undefined ||
      inputs.preparedExecution !== undefined
    ) {
      return;
    }
    // Only the still-current callback can prove execution permission was never granted.
    tx.extraInputs = {
      ...inputs,
      withdrawIntentNonce: undefined,
      preparedExecution: undefined,
      submissionState: 'preparing',
      phase: 'failed',
      error
    };
    tx.error = error;
    applied = true;
  });
  return applied && count > 0;
}

export async function markEarnWithdrawAccepted(
  id: string,
  expected: ExpectedEarnWithdrawIntent,
  isCurrent: () => boolean
): Promise<boolean> {
  let applied = false;
  const count = await Repo.transactions.where({ id }).modify(tx => {
    const identity = currentEarnWithdrawExecution(tx, expected, isCurrent);
    if (!identity) return;
    const inputs: IEarnWithdrawExtraInputs = tx.extraInputs;
    if (inputs.submissionState !== 'prepared' && inputs.submissionState !== 'accepted') return;
    const stored = validateEarnWithdrawPreparedExecution(inputs.preparedExecution, identity);
    if (
      !stored ||
      !inputs.withdrawIntentNonce ||
      inputs.withdrawIntentNonce !== stored.preparedExecution.delivery.nonce
    )
      return;
    tx.extraInputs = { ...inputs, submissionState: 'accepted' };
    applied = true;
  });
  return applied && count > 0;
}

/**
 * Advance an `earn-withdraw` row's lifecycle. The row is finalized (`Completed`)
 * from birth, so this mutates ONLY `extraInputs` (via a direct `modify`) - never
 * `updateTransactionStatus`, which would reject the already-finalized row. On the
 * `failed` phase the failure reason is also mirrored onto `tx.error`.
 *
 * Transitions are MONOTONIC (`canAdvanceEarnWithdrawPhase`): a backwards or
 * out-of-terminal move is dropped whole - phase AND extras - so a late writer can't
 * resurrect a settled row. The one sanctioned way back out of `failed` is the
 * user-initiated retry in `resubmitEarnWithdrawal`, which resets the row with its
 * own `modify` and deliberately bypasses this guard.
 */
export const updateEarnWithdrawPhase = async (
  id: string,
  phase: IEarnWithdrawPhase,
  extra?: Partial<
    Pick<
      IEarnWithdrawExtraInputs,
      'withdrawIntentNonce' | 'evmTxHash' | 'midenNoteId' | 'outputAmount' | 'outputSymbol' | 'error'
    >
  >,
  // Actual delivered amount (base units), patched onto the row when the bridged
  // note is consumed so the history hero reflects what really landed.
  amount?: bigint,
  expected?: ExpectedEarnWithdrawIntent
) => {
  let settled: ITransaction | undefined;
  await Repo.transactions.where({ id }).modify(tx => {
    if (tx.restoredFromBackup) return false;
    if (expected && (tx.status !== ITransactionStatus.Completed || !matchesEarnWithdrawIntent(tx, expected)))
      return false;
    const inputs: IEarnWithdrawExtraInputs = tx.extraInputs;
    if (!canAdvanceEarnWithdrawPhase(inputs.phase, phase)) {
      console.warn(`[earn-withdraw] refusing phase downgrade ${inputs.phase} -> ${phase} on ${id}`);
      // `false`, not a bare return - dexie re-puts the deep clone for any other value.
      return false;
    }
    // Only the move INTO a terminal phase, so the idempotent same-phase patches
    // this function deliberately allows do not each report an outcome.
    if (!EARN_WITHDRAW_TERMINAL_PHASES.has(inputs.phase) && EARN_WITHDRAW_TERMINAL_PHASES.has(phase)) settled = tx;
    tx.extraInputs = { ...inputs, phase, ...(extra ?? {}) };
    if (amount !== undefined) tx.amount = amount;
    if (phase === 'failed' && extra?.error) tx.error = extra.error;
    return undefined;
  });

  if (settled !== undefined && !settled.restoredFromBackup) signalTransactionCompleted();

  if (settled !== undefined && phase === 'failed' && !settled.restoredFromBackup) {
    reportTransactionFailure({
      point: 'earn_settlement',
      type: settled.type,
      stage: settled.stage,
      delegateTransaction: settled.delegateTransaction,
      diagnostics: settled.failureDiagnostics,
      lastDeferral: settled.lastDeferral,
      error: extra?.error ?? settled.rawError ?? settled.error
    });
  }

  // Reported from here because there is nowhere else it could be. This row is
  // `Completed` in the database from birth and its real outcome lives in
  // `extraInputs.phase`, so it never makes a terminal write through
  // `updateTransactionStatus` and neither of the reporters wired to that function
  // can see it. Without this, a withdrawal that failed produced no event at all
  // - and neither did one that succeeded, so `tx_earn_settled` counted only
  // deposits. That is the same blind spot this whole feature exists to close,
  // left open for half of Earn.
  //
  // It matters more here than the shape of the row suggests: `earn-withdraw` is
  // excluded from `REQUEUEABLE_TYPES`, so a failed one cannot be retried through
  // the normal path and the user's funds simply appear stuck.
  if (settled !== undefined) {
    reportOperation({
      operation: operationOfType(settled.type),
      result: phase === 'failed' ? 'errored' : 'completed',
      durationMs: elapsedMsSince(settled.initiatedAt),
      ...(phase === 'failed' ? { errorKind: classifyError(extra?.error), step: 'submitting' } : {})
    });
  }
};

/** Advance a tracking-only EVM → Miden bridge row without touching its terminal DB status. */
const BRIDGED_RECEIVE_PHASE_ORDER: IBridgedReceivePhase[] = ['submitting', 'delivering', 'ready', 'received'];

/**
 * A bridged-receive phase only moves forward: `received` is final, and `failed`
 * gives way only to `received`, the funds having arrived after all. Writers read
 * the row, await the network or a wallet, then write, so a write can land after
 * the row moved on (a consume marking it `received` while a reconcile pass still
 * awaits the indexer); such a write is dropped whole.
 */
const canMoveBridgedReceivePhase = (from: IBridgedReceivePhase | undefined, to: IBridgedReceivePhase): boolean => {
  if (from === 'received') return false;
  if (from === 'failed') return to === 'received';
  if (from === undefined || to === 'failed') return true;
  return BRIDGED_RECEIVE_PHASE_ORDER.indexOf(to) >= BRIDGED_RECEIVE_PHASE_ORDER.indexOf(from);
};

export const updateBridgedReceivePhase = async (
  id: string,
  phase: IBridgedReceivePhase,
  extra?: Partial<
    Pick<
      IBridgedReceiveExtraInputs,
      | 'evmTxHash'
      | 'relayJob'
      | 'intentNonce'
      | 'midenNoteId'
      | 'outputAmount'
      | 'outputSymbol'
      | 'cctp'
      | 'error'
      | 'errorId'
      | 'usdcxRemoteRecipient'
      | 'epochAllocatorUrl'
      | 'epochLockedDeposit'
    >
  > & {
    /** What failed the row, read only by its crash report and never stored: a cause can carry addresses and amounts. */
    failure?: BridgeReceiveFailureSource;
  },
  received?: { amount: bigint; faucetId: string; transactionId?: string },
  // The reconciler's adoption of Circle's forward lands only on a leg with no execute hash, so it never replaces a
  // manual execute; the wallet's own execute always lands, and the reconciler reopens on whichever held hash reverts.
  {
    onlyIfNoExecuteHash = false,
    canUpdate
  }: { onlyIfNoExecuteHash?: boolean; canUpdate?: (row: ITransaction) => boolean } = {}
) => {
  const { failure: source, ...details }: NonNullable<typeof extra> = extra ?? {};
  let settled: ITransaction | undefined;
  let failed: ITransaction | undefined;
  let receiptChanged = false;
  await Repo.transactions.where({ id }).modify(tx => {
    if (tx.restoredFromBackup) return false;
    const inputs: IBridgedReceiveExtraInputs | undefined = tx.extraInputs;
    if (!canMoveBridgedReceivePhase(inputs?.phase, phase) || (canUpdate && !canUpdate(tx))) return false;
    // A reopen clears only the Arc execute it saw revert or stall: a newer execute saved meanwhile, with its proof,
    // stands.
    const reopened = extra?.cctp?.revertedExecuteTxHash ?? extra?.cctp?.stalledExecuteTxHash;
    if (reopened !== undefined && inputs?.cctp?.executeTxHash !== reopened) return false;
    if (onlyIfNoExecuteHash && inputs?.cctp?.executeTxHash !== undefined) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    // The CCTP leg is written a field at a time (the burn's domain, then the attestation, then the
    // execute hash), so a write merges into what the row holds instead of replacing it.
    const merged = extra?.cctp ? { ...inputs?.cctp, ...extra.cctp } : inputs?.cctp;
    const savedHash = extra?.cctp?.executeTxHash;
    const cctp = merged && {
      ...merged,
      // The stall window runs from when the current hash was saved.
      ...(savedHash !== undefined && savedHash !== inputs?.cctp?.executeTxHash ? { executeSavedAt: nowSec } : {}),
      // A revert drops the message that kept the leg from timing out, so its week runs from here.
      ...(extra?.cctp?.revertedExecuteTxHash === undefined ? {} : { revertedAt: nowSec })
    };
    // Unlike the earn-withdraw writer there is no monotonic guard here, so the
    // only thing keeping one bridge from reporting twice is comparing against
    // the phase already on the row. `ready` and `received` are both terminal -
    // the note exists and is claimable, then it is claimed - so a row can pass
    // through both and must report on the first.
    const fromPhase = inputs?.phase;
    if (phase === 'failed' && fromPhase !== 'failed') failed = tx;
    receiptChanged = fromPhase !== phase && BRIDGED_RECEIVE_SETTLED_PHASES.has(phase);
    if (
      (fromPhase === undefined || !BRIDGED_RECEIVE_SETTLED_PHASES.has(fromPhase)) &&
      BRIDGED_RECEIVE_SETTLED_PHASES.has(phase)
    ) {
      settled = tx;
    }
    // Once, so a row that later times out still says Circle attested it: only such a row takes a late mint. A row that
    // was ready before the stamp existed takes it as it moves on.
    const readyAt = inputs?.readyAt ?? (phase === 'ready' || fromPhase === 'ready' ? nowSec : undefined);
    tx.extraInputs = {
      ...inputs,
      phase,
      ...details,
      ...(cctp ? { cctp } : {}),
      ...(readyAt === undefined ? {} : { readyAt })
    };
    if (received) {
      tx.amount = received.amount;
      tx.faucetId = received.faucetId;
      if (received.transactionId) tx.transactionId = received.transactionId;
      tx.displayMessage = 'Bridged from EVM';
    }
    if (phase === 'failed' && extra?.error) tx.error = extra.error;
    return undefined;
  });

  if (receiptChanged) signalTransactionCompleted();

  if (failed !== undefined && !failed.restoredFromBackup) {
    const inputs: IBridgedReceiveExtraInputs | undefined = failed.extraInputs;
    const sourceRoute =
      source?.sourceRoute ??
      (inputs?.provider === 'usdcx' ? readRecordedBridgeSourceRoute(inputs.usdcxSource?.route) : undefined);
    reportTransactionFailure({
      point: 'bridge_receive_settlement',
      type: failed.type,
      stage: failed.stage,
      delegateTransaction: failed.delegateTransaction,
      diagnostics: failed.failureDiagnostics,
      lastDeferral: failed.lastDeferral,
      error: extra?.error ?? failed.rawError ?? failed.error,
      bridgeReceive: { ...source, route: inputs?.provider, ...(sourceRoute === undefined ? {} : { sourceRoute }) }
    });
  }

  // Same reason as the earn-withdraw writer above: this row is `Completed` from
  // birth and carries its real outcome in `extraInputs.phase`, so it never makes
  // a terminal write through `updateTransactionStatus` and reported nothing at
  // all. `tx_bridge_settled` counted only the outbound half, which made bridging
  // look like it had half the failure surface it has - and an inbound bridge that
  // fails is money the user cannot see.
  if (settled !== undefined) {
    reportOperation({
      operation: operationOfType(settled.type),
      result: phase === 'failed' ? 'errored' : 'completed',
      durationMs: elapsedMsSince(settled.initiatedAt),
      ...(phase === 'failed' ? { errorKind: classifyError(extra?.error), step: 'submitting' } : {})
    });
  }
};

/**
 * The phases at which an inbound bridge has finished, for reporting purposes.
 *
 * `ready` counts as well as `received`: at `ready` the bridge itself has done its
 * job and the note is on Miden waiting to be claimed, and whether the user then
 * claims it is a question about the user rather than about the bridge. Reporting
 * only `received` would make an unclaimed-but-delivered bridge look like a
 * bridge that never landed.
 */
const BRIDGED_RECEIVE_SETTLED_PHASES: ReadonlySet<IBridgedReceivePhase> = new Set<IBridgedReceivePhase>([
  'ready',
  'received',
  'failed'
]);

/**
 * The display fields a bridged-send row takes on the moment its landing is
 * proven - whether that proof arrives from a claim or fill write already in
 * progress (`updateBridgeClaimStatus`) or from evidence already stored on a
 * row nobody is actively polling (`reconcileBridgedSends`, #1250). One
 * function so the two sites can never drift on what "landed" looks like.
 */
export const bridgedSendLandedValues = (): Partial<ITransaction> => ({
  displayMessage: 'Bridged to EVM',
  displayIcon: 'SEND',
  completedAt: Math.floor(Date.now() / 1000)
});

/**
 * Patch the EVM-side claim status of a `bridged-send` row. The L1 claim happens
 * long after the Miden-side send has reached `Completed`, so this mutates
 * `extraInputs` directly rather than through `updateTransactionStatus` (which
 * would reject a Completed row as "already finalized"). Used by the
 * activity-detail claim flow and the background bridge poll.
 *
 * `boundDepositTxHash` is the bound deposit's `tx_hash`, passed by a caller that found the deposit
 * by THIS row's exit hash (`findAgglayerExitDeposit`). A deposit carrying the row's own
 * `agglayerExitTxHash` proves the bridge consumed this row's own note, so the row landed. When the
 * merged write proves that - the hashes match (`sameTxHash`), or the Epoch fill poll reports
 * `epochStatus: 'confirmed'` - a row that is Failed or Unconfirmed in the store is promoted to
 * Completed in that same write, via `applyVerifiedLanding` (#1250, #1081), so the evidence and the
 * status can never be stored apart. A write whose merged route status is itself 'failed' never
 * promotes.
 *
 * An Agglayer claim status only moves forward: `claimed` is final, and `ready` applies only over
 * `pending`. The claim flow and the background poll each write from a snapshot of the row, so
 * without this a stale `ready` could undo `claiming`, and a late `failed` could undo a claim the
 * bridge's auto-claimer already made (#1325).
 */
export const updateBridgeClaimStatus = async (
  id: string,
  claimStatus: IBridgeClaimStatus,
  extra?: Partial<
    Pick<
      IBridgedSendExtraInputs,
      | 'depositReady'
      | 'claimTxHash'
      | 'agglayerDepositCnt'
      | 'evmTxHash'
      | 'intentNonce'
      | 'outputAmount'
      | 'outputSymbol'
      | 'fillTxHash'
      | 'fillChainId'
      | 'epochStatus'
    >
  >,
  boundDepositTxHash?: string
) => {
  let landed: ITransaction | undefined;
  await Repo.transactions.where({ id }).modify(tx => {
    if (tx.restoredFromBackup) return false;
    const ei: IBridgedSendExtraInputs = tx.extraInputs ?? {};
    if (ei.provider === 'agglayer') {
      if (ei.claimStatus === 'claimed' && claimStatus !== 'claimed') return;
      if (claimStatus === 'ready' && ei.claimStatus !== undefined && ei.claimStatus !== 'pending') return;
    }
    const merged: IBridgedSendExtraInputs = { ...ei, claimStatus, ...(extra ?? {}) };
    tx.extraInputs = merged;

    const routeFailed = merged.claimStatus === 'failed' || merged.epochStatus === 'failed';
    const agglayerLanded =
      !routeFailed &&
      (claimStatus === 'ready' || claimStatus === 'claiming' || claimStatus === 'claimed') &&
      boundDepositTxHash !== undefined &&
      merged.agglayerExitTxHash !== undefined &&
      sameTxHash(boundDepositTxHash, merged.agglayerExitTxHash);
    const epochLanded = !routeFailed && merged.epochStatus === 'confirmed';
    const landingUnknown = tx.status === ITransactionStatus.Failed || tx.status === ITransactionStatus.Unconfirmed;
    if (landingUnknown && (agglayerLanded || epochLanded)) {
      applyVerifiedLanding(tx, bridgedSendLandedValues());
      landed = tx;
    }
    return undefined;
  });

  if (landed !== undefined) {
    reportVerifiedLanding(landed);
  }
};

/**
 * Completed switch-guardian rows whose commit was never confirmed - the
 * durable pending-rotation intents the recovery recheck works through. The
 * Dexie row itself is the intent: it survives realm churn and vault locks and
 * carries the on-chain transaction id and target endpoint, so no separate
 * marker store exists to drift from it. Read through the verdict module, never
 * the raw flags (the guardian claim fence).
 */
export const listUnconfirmedSwitchRows = async (accountId: string): Promise<SwitchGuardianTransaction[]> => {
  // Entered through the `type` index rather than `accountId`. BOTH are indexed (v1.7
  // added `type` for the bridge watcher), so the choice is which one narrows harder, and
  // it is not close: an account's history is every send, claim and swap it has ever made,
  // while `switch-guardian` rows are one per rotation. On a 3 s loop the old entry point
  // walked that whole history every lap for a result that is almost always empty.
  //
  // Still filtered during the cursor walk rather than after a `toArray()`: materializing
  // first also RETAINED each row, including the binary `requestBytes` / `resultBytes`
  // payloads, which is the difference between touching the history and keeping it.
  const rows = await Repo.transactions
    .where('type')
    .equals('switch-guardian')
    .filter(
      row =>
        !row.restoredFromBackup && row.accountId === accountId && rotationVerdict(row)?.kind === 'submitted-unconfirmed'
    )
    .toArray();
  return rows.filter((row): row is SwitchGuardianTransaction => row.type === 'switch-guardian');
};

/**
 * Settle a pending rotation once the node finally answered.
 *
 * `landed === true` upgrades the row to a confirmed rotation (the
 * receipt/Activity copy follows via `rotationVerdict`).
 *
 * `landed === false` demotes it to Failed.
 *
 * THIS CALL IS THE POINT OF NO RETURN, and the caller has to have finished the
 * vault side FIRST. Demoting sets `status = Failed`, and `rotationVerdict`
 * answers `'failed'` on a Failed row before it ever looks at
 * `commitUnconfirmed` - so the row drops out of `listUnconfirmedSwitchRows` the
 * instant this resolves and no later pass can re-derive the repair from it. The
 * completion persisted the NEW endpoint before it knew the commit was
 * unconfirmed (the anti-stranding write above), so on a discarded rotation the
 * vault names an operator with no on-chain authority; and drift reconciliation
 * cannot repair that, because its cheap path returns `in-sync` the moment the
 * stored commitment BASELINE equals the chain, and on a discarded rotation the
 * baseline was never advanced - baseline == chain == the old operator, and the
 * stored endpoint is never even read.
 *
 * So: roll the binding back, then call this. The reverse order buys a demoted
 * row and a silently-unusable account whenever the vault write fails, with the
 * only evidence of the repair already thrown away.
 */
export const resolveUnconfirmedSwitch = async (id: string, landed: boolean): Promise<void> => {
  if (landed) {
    await Repo.transactions.where({ id }).modify(tx => {
      if (tx.restoredFromBackup) return false;
      tx.displayMessage = 'Guardian switched';
      tx.extraInputs = { ...tx.extraInputs, commitUnconfirmed: false };
      return undefined;
    });
    return;
  }
  let failed: ITransaction | undefined;
  await Repo.transactions.where({ id }).modify(tx => {
    if (tx.restoredFromBackup || rotationVerdict(tx)?.kind !== 'submitted-unconfirmed') return false;
    tx.status = ITransactionStatus.Failed;
    tx.displayMessage = 'Guardian switch discarded';
    // Plain prose, like every other `tx.error` (the field carries thrown-error
    // text and is rendered verbatim on the failure card). It says only what THIS
    // function has established: that the node discarded THIS switch. Two earlier
    // versions overreached - one claimed the wallet had been pointed back at the
    // previous guardian, the next that the previous guardian was still active -
    // and both are claims about CURRENT account state this function never reads.
    // With two rotations unconfirmed at once (A to B discarded while B to C
    // commits, the case the rollback below is conditional for) the previous
    // guardian is not active, and the card said so anyway.
    tx.error = 'The node discarded this guardian switch after submission.';
    // Cleared for the same reason the landed path clears it: the flag means
    // "completed with no evidence either way", and the node has now answered.
    // The row's terminal status carries the outcome from here.
    tx.extraInputs = { ...tx.extraInputs, commitUnconfirmed: false };
    failed = { ...tx };
    return undefined;
  });
  if (failed !== undefined && !failed.restoredFromBackup) {
    reportTransactionFailure({
      point: 'guardian_node_verdict',
      type: failed.type,
      stage: failed.stage,
      delegateTransaction: failed.delegateTransaction,
      diagnostics: failed.failureDiagnostics,
      lastDeferral: failed.lastDeferral,
      reason: 'never_committed',
      error: failed.error
    });
  }
};

/**
 * Pin the Agglayer exit deposit the indexer reported for this row before it was ready, so the next
 * lookup is one GET. It writes only the pin, never `claimStatus`, so it cannot race a claim write.
 */
export const pinAgglayerDeposit = async (id: string, depositCnt: number) => {
  await Repo.transactions.where({ id }).modify(tx => {
    const ei: IBridgedSendExtraInputs = tx.extraInputs;
    tx.extraInputs = { ...ei, agglayerDepositCnt: depositCnt };
  });
};

/**
 * Record the exit hash back-filled for an Agglayer row built before the hash was stored at build
 * time, or mark the row unavailable when none of its bytes held its note (`undefined`). The first
 * answer stands: every surface that back-fills a row decodes the same bytes, so a later write has
 * nothing to add.
 */
export const recordAgglayerExitTxHash = async (id: string, exitTxHash: string | undefined) => {
  await Repo.transactions.where({ id }).modify(tx => {
    const ei: IBridgedSendExtraInputs | undefined = tx.extraInputs;
    if (ei === undefined || ei.agglayerExitTxHash !== undefined || ei.agglayerExitTxHashUnavailable) return;
    tx.extraInputs =
      exitTxHash === undefined
        ? { ...ei, agglayerExitTxHashUnavailable: true }
        : { ...ei, agglayerExitTxHash: exitTxHash };
  });
};

/**
 * Retire an Agglayer row whose exit a search of its address's whole history missed (`agglayerExitUnfiled`). Only an
 * unpinned row: a pin means the indexer filed its exit. The first mark stands.
 */
export const markAgglayerExitUnfiled = async (id: string) => {
  await Repo.transactions.where({ id }).modify(tx => {
    const ei: IBridgedSendExtraInputs | undefined = tx.extraInputs;
    if (ei?.provider !== 'agglayer' || ei.agglayerDepositCnt !== undefined || ei.agglayerExitUnfiled) return;
    tx.extraInputs = { ...ei, agglayerExitUnfiled: true };
  });
};

/**
 * A `bridged-send` (Epoch) row reaches Completed / 'Bridged to EVM' the instant
 * its P2IDE note commits - but the SDK submits the intent to the allocator AFTER
 * that, so a post-commit rejection (reclaim window, solver liquidity, quote
 * drift, allocator downtime) means the bridge did NOT succeed and the funds sit
 * in a recallable P2IDE note. Demote the false success to Failed and record it so
 * the activity view stops claiming success. Modifies the row directly because
 * `updateTransactionStatus` rejects re-finalizing a Completed tx. The row is
 * usually Completed here, but the 5-minute wait in `createBridgeP2IDENote` can
 * give up while it is still queued or in flight; that pipeline is then refused
 * at its submit claim (`claimBridgeSubmit`) unless it already made it, in which
 * case its `submitClaimed` says the note may exist.
 *
 * A row the note pipeline already failed for its own reason - its own status,
 * error and classification already stored - keeps that failure instead of this
 * one: the early return below leaves an already-Failed row untouched, since
 * that failure was already reported by `cancelTransaction` (#1250).
 */
export const markBridgedSendFailed = async (id: string, error: string) => {
  let demoted: ITransaction | undefined;
  let committed = false;
  await Repo.transactions.where({ id }).modify(tx => {
    // A row the note pipeline already failed keeps the pipeline's own Failed
    // write rather than this later one; `demoted` stays undefined, so nothing
    // is reported for a row nothing here actually changed (#1250).
    if (tx.status === ITransactionStatus.Failed) return false;
    const ei: IBridgedSendExtraInputs = tx.extraInputs ?? {};
    committed = tx.status === ITransactionStatus.Completed;
    const noteMayExist = committed || ei.submitClaimed === true;
    tx.status = ITransactionStatus.Failed;
    tx.displayMessage = noteMayExist ? 'Bridge failed - funds reclaimable' : 'Bridge failed';
    tx.extraInputs = { ...ei, claimStatus: 'failed', epochStatus: 'failed' };
    demoted = tx;
    return undefined;
  });
  if (demoted === undefined) return;
  if (!demoted.restoredFromBackup) {
    signalTransactionCompleted();
    reportTransactionFailure({
      point: 'bridge_send_settlement',
      type: demoted.type,
      stage: demoted.stage,
      delegateTransaction: demoted.delegateTransaction,
      diagnostics: demoted.failureDiagnostics,
      lastDeferral: demoted.lastDeferral,
      error
    });
  }

  console.error(
    committed
      ? '[epoch] bridged-send intent rejected after the P2IDE note committed; demoting row to Failed'
      : '[epoch] bridged-send abandoned before its P2IDE note was confirmed; demoting row to Failed',
    { id, error }
  );

  // The mirror of `completeVerifiedLandedTransaction`, and needed for the same
  // reason. A committed row already reported `completed` on its way through
  // `updateTransactionStatus`, because as far as the send pipeline was concerned
  // it succeeded. Without this the only settled event a rejected bridge ever
  // produces says it worked - which is worse than reporting nothing, since it
  // moves a failure into the denominator and makes the bridge look healthier the
  // more often it fails this way.
  //
  // `step: 'submitting'` rather than a mapped stage for a committed row: it is
  // stamped `complete` by now, and what failed is the intent the note was
  // submitted for. A row abandoned before completing reports where it stood,
  // since nothing else will report it: its own completion and cancel are refused
  // on the Failed row.
  reportOperation({
    operation: operationOfType(demoted.type),
    result: 'errored',
    durationMs: elapsedMsSince(demoted.initiatedAt),
    errorKind: classifyError(error),
    step: committed ? 'submitting' : stepOfStage(demoted.stage)
  });
};
