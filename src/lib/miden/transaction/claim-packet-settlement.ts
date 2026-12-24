import { deleteEphemeralClaimSecret } from 'lib/miden/claim-links/ephemeral-secrets';
import type { IConsumeClaimPacketLink } from 'lib/miden/claim-links/types';
import type { IConsumeClaimPacketExtraInputs, ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

export const claimPacketSlotsOf = (dbTransaction: ITransaction | undefined): IConsumeClaimPacketLink[] | undefined =>
  dbTransaction?.type === 'consume'
    ? ((dbTransaction.extraInputs?.claimPacketReclaimSlots as IConsumeClaimPacketLink[] | undefined) ??
      (dbTransaction.extraInputs?.claimPacketClaim
        ? [dbTransaction.extraInputs.claimPacketClaim as IConsumeClaimPacketLink]
        : undefined))
    : undefined;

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

/**
 * Non-fatal settlement sync for landed consume rows completed outside `completeConsumeTransaction`.
 * Single-slot reclaims stamp `claimPacketReclaimSettlement` when missing; multi-slot reclaims without
 * executed note IDs stay unattributed so RPC nullifier sync never misattributes recipient claims.
 */
export const settleLandedClaimPacketConsume = async (txId: string): Promise<void> => {
  try {
    const dbTransaction = await Repo.transactions.where({ id: txId }).first();
    const claimPacketSlots = claimPacketSlotsOf(dbTransaction);
    if (!dbTransaction || !claimPacketSlots?.length) return;
    deleteEphemeralClaimSecret(txId);

    const recordedTxId = dbTransaction.transactionId ?? txId;
    const settlement: IConsumeClaimPacketExtraInputs['claimPacketReclaimSettlement'] =
      dbTransaction.type === 'consume' ? dbTransaction.extraInputs?.claimPacketReclaimSettlement : undefined;
    if (settlement) {
      const settledIds = new Set(settlement.noteIds.map(noteId => noteId.toLowerCase()));
      const settledSlots = claimPacketSlots.filter(
        slot => slot.packId === settlement.packId && settledIds.has(slot.noteId.toLowerCase())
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

    if (claimPacketSlots.length === 1) {
      const single = claimPacketSlots[0]!;
      const nextSettlement = { packId: single.packId, noteIds: [single.noteId.toLowerCase()] };
      await Repo.transactions.where({ id: txId }).modify(row => {
        if (row.type !== 'consume' || row.extraInputs?.claimPacketReclaimSettlement !== undefined) return false;
        row.extraInputs = { ...row.extraInputs, claimPacketReclaimSettlement: nextSettlement };
        return undefined;
      });
      await syncClaimPacketSlotRecords({
        localTxId: txId,
        claimPacketSlots: [single],
        targetStatus: 'reclaimed',
        recordedTxId
      });
    }
  } catch (err) {
    console.warn('[claim-packets] landed consume settlement failed (non-fatal)', { txId, err });
  }
};
