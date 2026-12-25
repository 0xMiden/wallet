import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { deleteEphemeralClaimSecret } from 'lib/miden/claim-links/ephemeral-secrets';
import type { IConsumeClaimPacketLink } from 'lib/miden/claim-links/types';
import {
  type IConsumeClaimPacketExtraInputs,
  isLiveTransaction,
  type ITransaction,
  ITransactionStatus
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { TERMINAL_STATUS_WRITE_ATTEMPTS, TERMINAL_STATUS_WRITE_BACKOFF_MS } from './terminal-write';
import { holdsNotes } from './verdict-rules';

export const claimPacketSlotsOf = (dbTransaction: ITransaction | undefined): IConsumeClaimPacketLink[] | undefined => {
  if (dbTransaction?.type !== 'consume') return undefined;
  const extra = dbTransaction.extraInputs;
  if (extra?.claimPacketReclaimSlots?.length) {
    return extra.claimPacketReclaimSlots;
  }
  if (extra?.claimPacketClaim) {
    return [extra.claimPacketClaim];
  }
  return undefined;
};

export function reclaimPacketId(row: ITransaction): string | undefined {
  const link =
    row.type === 'consume'
      ? (row.extraInputs?.claimPacketReclaimSlots?.[0] ?? row.extraInputs?.claimPacketClaim)
      : undefined;
  return link && 'isReclaim' in link && link.isReclaim ? link.packId : undefined;
}

export const pendingRedPacketReclaims = () =>
  Repo.transactions
    .where('[status+type]')
    .anyOf([
      [ITransactionStatus.Queued, 'consume'],
      [ITransactionStatus.GeneratingTransaction, 'consume'],
      [ITransactionStatus.Unconfirmed, 'consume'],
      [ITransactionStatus.Failed, 'consume']
    ])
    .filter(row => isLiveTransaction(row) || holdsNotes(row));

export async function listPendingRedPacketReclaimPackIds(): Promise<Set<string>> {
  return new Set((await pendingRedPacketReclaims().toArray()).flatMap(row => reclaimPacketId(row) ?? []));
}

/**
 * Returns an explicit `claimPacketReclaimSettlement` when recorded, or derives one for a
 * single-slot reclaim row. Multi-slot reclaims without executed note IDs stay unattributed
 * so RPC nullifier sync never misattributes recipient-claimed slots.
 */
export const reclaimSettlementOf = (
  row: ITransaction | undefined
): IConsumeClaimPacketExtraInputs['claimPacketReclaimSettlement'] => {
  if (row?.type !== 'consume') return undefined;
  if (row.extraInputs?.claimPacketReclaimSettlement !== undefined) {
    return row.extraInputs.claimPacketReclaimSettlement;
  }
  const slots = claimPacketSlotsOf(row);
  if (slots?.length === 1 && slots[0]!.isReclaim === true) {
    return { packId: slots[0]!.packId, noteIds: [slots[0]!.noteId.toLowerCase()] };
  }
  return undefined;
};

/**
 * Best-effort stamps `claimPacketReclaimSettlement` when missing on a non-restored consume row,
 * signaling backup if the row was already `Completed`.
 */
export const persistReclaimSettlementIfMissing = async (
  txId: string,
  settlement: NonNullable<IConsumeClaimPacketExtraInputs['claimPacketReclaimSettlement']>
): Promise<void> => {
  for (let attempt = 1; attempt <= TERMINAL_STATUS_WRITE_ATTEMPTS; attempt++) {
    try {
      let stamped = false;
      let alreadyCompleted = false;
      await Repo.transactions.where({ id: txId }).modify(row => {
        if (
          row.type !== 'consume' ||
          row.restoredFromBackup === true ||
          row.extraInputs?.claimPacketReclaimSettlement !== undefined
        ) {
          return false;
        }
        alreadyCompleted = row.status === ITransactionStatus.Completed;
        row.extraInputs = { ...row.extraInputs, claimPacketReclaimSettlement: settlement };
        stamped = true;
        return undefined;
      });
      if (stamped && alreadyCompleted) signalTransactionCompleted();
      return;
    } catch (stampErr) {
      console.warn(
        `[claim-packets] could not persist reclaim settlement (attempt ${attempt}/${TERMINAL_STATUS_WRITE_ATTEMPTS})`,
        { txId, stampErr }
      );
      if (attempt < TERMINAL_STATUS_WRITE_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, TERMINAL_STATUS_WRITE_BACKOFF_MS * attempt));
      }
    }
  }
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
      if (!matched) {
        if (!isReclaim && !isClaimRole && slot.status === 'pending' && slot.txId === localTxId) {
          return { ...slot, status: 'unclaimed' as const, txId: undefined };
        }
        return slot;
      }
      if (
        strict &&
        (slot.status === 'claimed' ||
          slot.status === 'reclaimed' ||
          (slot.status === 'pending' && slot.txId !== localTxId))
      ) {
        throw new Error('The fallback Red Packet slot already has a claim');
      }
      const nextNullifier = matched.nullifierHex && !slot.nullifier ? matched.nullifierHex : slot.nullifier;
      const nextAmount = matched.amount ? matched.amount : slot.amount;
      const nextFeeDust = matched.feeDustAmount !== undefined ? matched.feeDustAmount : slot.feeDustAmount;
      const nextClaimedAt =
        targetStatus === 'pending'
          ? slot.claimedAt
          : slot.status === targetStatus && slot.claimedAt !== undefined
            ? slot.claimedAt
            : now;
      if (
        slot.status === targetStatus &&
        slot.txId === recordedTxId &&
        slot.claimedAt === nextClaimedAt &&
        slot.nullifier === nextNullifier &&
        slot.amount === nextAmount &&
        slot.feeDustAmount === nextFeeDust
      ) {
        return slot;
      }
      return {
        ...slot,
        ...(nextNullifier !== slot.nullifier ? { nullifier: nextNullifier } : {}),
        ...(nextAmount !== slot.amount ? { amount: nextAmount } : {}),
        ...(nextFeeDust !== slot.feeDustAmount ? { feeDustAmount: nextFeeDust } : {}),
        status: targetStatus,
        ...(targetStatus === 'pending' ? {} : { claimedAt: nextClaimedAt }),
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

    const nextClaimedSlotIndex = !isReclaim ? firstSlot.slotIndex : packet.claimedSlotIndex;
    const nextTotalAmount = !isReclaim && isClaimRole ? firstSlot.amount : packet.totalAmount;
    const slotsChanged =
      updatedSlots.length !== packet.slots.length || updatedSlots.some((slot, index) => slot !== packet.slots[index]);
    if (!slotsChanged && nextClaimedSlotIndex === packet.claimedSlotIndex && nextTotalAmount === packet.totalAmount) {
      return;
    }

    await Repo.claimPackets.put({
      ...packet,
      updatedAt: now,
      ...(!isReclaim ? { claimedSlotIndex: nextClaimedSlotIndex } : {}),
      ...(!isReclaim && isClaimRole ? { totalAmount: nextTotalAmount } : {}),
      slots: updatedSlots
    });
  };
  try {
    await Repo.db.transaction('rw', Repo.claimPackets, syncSlots);
  } catch (error) {
    if (strict) throw error;
    console.warn('[claim-packets] slot sync failed (non-fatal)', { localTxId, targetStatus, error });
  }
};

/**
 * Non-fatal settlement sync for landed consume rows completed outside `completeConsumeTransaction`.
 * Single-slot reclaims stamp `claimPacketReclaimSettlement` when missing; multi-slot reclaims without
 * executed note IDs stay unattributed so RPC nullifier sync never misattributes recipient claims.
 */
export const settleLandedClaimPacketConsume = async (txId: string): Promise<void> => {
  try {
    const dbTransaction = await Repo.transactions.where({ id: txId }).first();
    if (
      !dbTransaction ||
      dbTransaction.type !== 'consume' ||
      dbTransaction.status !== ITransactionStatus.Completed ||
      dbTransaction.restoredFromBackup === true
    ) {
      return;
    }
    const claimPacketSlots = claimPacketSlotsOf(dbTransaction);
    if (!claimPacketSlots?.length) return;
    deleteEphemeralClaimSecret(txId);

    const recordedTxId = dbTransaction.transactionId ?? txId;
    const explicitSettlement: IConsumeClaimPacketExtraInputs['claimPacketReclaimSettlement'] =
      dbTransaction.extraInputs?.claimPacketReclaimSettlement;
    if (explicitSettlement) {
      const settledIds = new Set(explicitSettlement.noteIds.map(noteId => noteId.toLowerCase()));
      const settledSlots = claimPacketSlots.filter(
        slot => slot.packId === explicitSettlement.packId && settledIds.has(slot.noteId.toLowerCase())
      );
      if (settledSlots.length > 0) {
        await syncClaimPacketSlotRecords({
          localTxId: txId,
          claimPacketSlots: settledSlots,
          targetStatus: 'reclaimed',
          recordedTxId
        });
      }
      return;
    }

    const isReclaim = claimPacketSlots.every(slot => slot.isReclaim === true);
    if (!isReclaim) {
      await syncClaimPacketSlotRecords({
        localTxId: txId,
        claimPacketSlots,
        targetStatus: 'claimed',
        recordedTxId
      });
      return;
    }

    const derivedSettlement = reclaimSettlementOf(dbTransaction);
    if (derivedSettlement) {
      await persistReclaimSettlementIfMissing(txId, derivedSettlement);
      await syncClaimPacketSlotRecords({
        localTxId: txId,
        claimPacketSlots,
        targetStatus: 'reclaimed',
        recordedTxId
      });
    }
  } catch (err) {
    console.warn('[claim-packets] landed consume settlement failed (non-fatal)', { txId, err });
  }
};
