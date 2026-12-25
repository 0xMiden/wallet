import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import {
  claimPacketSlotsOf,
  listPendingRedPacketReclaimPackIds,
  reclaimSettlementOf
} from 'lib/miden/transaction/claim-packet-settlement';
import { readsAsNotConfirmed } from 'lib/miden/transaction/submission-feedback';
import { holdsNotes } from 'lib/miden/transaction/verdict-rules';

import type { ClaimHistorySpentLookup } from './transport';
import {
  type ClaimPacketNetwork,
  type IClaimPacketRecord,
  type IClaimPacketSlotRecord,
  isReclaimablePacketSlot
} from './types';

const HISTORY_RPC_BATCH_SIZE = 32;

function resolveRestoredSlotStatus(
  sendStatus: ITransactionStatus,
  slotStatus?: IClaimPacketSlotRecord['status'],
  sendUnconfirmed = false
): IClaimPacketSlotRecord['status'] {
  if (sendStatus === ITransactionStatus.Failed && !sendUnconfirmed) {
    return !slotStatus || slotStatus === 'pending' || slotStatus === 'unclaimed' ? 'expired' : slotStatus;
  }
  if (sendStatus === ITransactionStatus.Completed) {
    return !slotStatus || slotStatus === 'pending' ? 'unclaimed' : slotStatus;
  }
  return !slotStatus || slotStatus === 'pending' || slotStatus === 'unclaimed' ? 'pending' : slotStatus;
}

/**
 * Reconstructs missing non-secret `Repo.claimPackets` records from backed-up
 * `send` transactions carrying `claimPacketReclaimSlots` so expired unclaimed
 * private notes remain permissionlessly reclaimable after a DB wipe/restore.
 */
export async function restoreClaimPacketsFromHistoryTransactions(): Promise<void> {
  const sendTxs = await Repo.transactions.where({ type: 'send' }).toArray();
  if (sendTxs.length === 0) return;

  const existing = await Repo.claimPackets.toArray();
  const existingPackIds = new Set(existing.map(p => p.packId));

  for (const tx of sendTxs) {
    const header = tx.extraInputs?.claimPacket;
    const reclaimSlots = tx.extraInputs?.claimPacketReclaimSlots;
    const meta = tx.extraInputs?.claimPacketReclaimMeta;
    if (
      !header?.packId ||
      existingPackIds.has(header.packId) ||
      !Array.isArray(reclaimSlots) ||
      reclaimSlots.length === 0
    ) {
      continue;
    }

    const feeDustFaucetId = meta?.feeDustFaucetId ?? header.feeDustFaucetId;
    const feeDustPerSlot = meta?.feeDustPerSlot ?? header.feeDustPerSlot;

    const restored: IClaimPacketRecord = {
      packId: header.packId,
      role: 'sent',
      mode: header.mode,
      network: (meta?.network as IClaimPacketRecord['network']) ?? 'testnet',
      senderAccountId: meta?.senderAccountId ?? tx.accountId,
      faucetId: header.faucetId,
      totalAmount: header.totalAmount,
      ...(feeDustFaucetId ? { feeDustFaucetId } : {}),
      ...(feeDustPerSlot ? { feeDustPerSlot } : {}),
      slotCount: header.slotCount,
      createdAtBlock: meta?.createdAtBlock ?? 0,
      reclaimHeight: header.reclaimHeight,
      createdAt: tx.initiatedAt,
      updatedAt: tx.completedAt ?? tx.initiatedAt,
      ...(header.memo ? { memo: header.memo } : {}),
      txId: tx.id,
      slots: reclaimSlots.map(s => ({
        index: s.index,
        noteId: s.noteId,
        nullifier: s.nullifier,
        serialHex: s.serialHex,
        digestHex: s.digestHex,
        tag: s.tag,
        amount: s.amount,
        ...(s.feeDustAmount ? { feeDustAmount: s.feeDustAmount } : {}),
        status: resolveRestoredSlotStatus(tx.status, s.status, readsAsNotConfirmed(tx))
      }))
    };

    await Repo.db.transaction('rw', Repo.claimPackets, async () => {
      if (!(await Repo.claimPackets.get(restored.packId))) await Repo.claimPackets.add(restored);
    });
    existingPackIds.add(header.packId);
  }
}

export async function reconcileStoredClaimPackets(): Promise<IClaimPacketRecord[]> {
  await restoreClaimPacketsFromHistoryTransactions();
  const packets = await Repo.claimPackets.orderBy('createdAt').reverse().toArray();
  if (packets.length === 0) return [];

  const updatedRecords: IClaimPacketRecord[] = [];
  let reclaimTxs: ITransaction[] | undefined;

  for (const packet of packets) {
    let nextSlots: IClaimPacketSlotRecord[] = packet.slots;

    nextSlots = await Promise.all(
      nextSlots.map(async slot => {
        if (slot.status !== 'pending' || slot.txId === undefined) return slot;
        const claimRow = await Repo.transactions.get(slot.txId);
        if (!claimRow) return slot;
        if (claimRow.status === ITransactionStatus.Failed) {
          return packet.role === 'sent' && !holdsNotes(claimRow)
            ? { ...slot, status: 'unclaimed' as const, txId: undefined }
            : slot;
        }
        if (claimRow.status === ITransactionStatus.Completed && claimRow.type === 'consume') {
          const executedIds = claimRow.inputNoteIds?.length
            ? claimRow.inputNoteIds
            : claimRow.noteIds?.length
              ? claimRow.noteIds
              : (claimPacketSlotsOf(claimRow)?.map(s => s.noteId) ?? []);
          const touchedNoteIds = new Set(executedIds.map(id => id.toLowerCase()));
          if (!touchedNoteIds.has(slot.noteId.toLowerCase())) {
            return packet.role === 'sent' ? { ...slot, status: 'unclaimed' as const, txId: undefined } : slot;
          }
          const linkedSlots = claimPacketSlotsOf(claimRow);
          const isReclaimRow =
            reclaimSettlementOf(claimRow) !== undefined ||
            Boolean(linkedSlots?.length && linkedSlots.every(s => s.isReclaim === true));
          if (
            !isReclaimRow &&
            !claimRow.restoredFromBackup &&
            !claimRow.restoredOutcomeUnconfirmed &&
            linkedSlots?.length
          ) {
            return {
              ...slot,
              status: 'claimed' as const,
              txId: claimRow.transactionId ?? claimRow.id,
              claimedAt: claimRow.completedAt === undefined ? Date.now() : claimRow.completedAt * 1000
            };
          }
        }
        return slot;
      })
    );

    if (packet.role === 'sent' && packet.txId) {
      const txRow =
        (await Repo.transactions.where({ id: packet.txId }).first()) ??
        (await Repo.transactions.where({ transactionId: packet.txId }).first());
      if (
        txRow?.status === ITransactionStatus.Completed &&
        nextSlots.some(s => s.status === 'pending' && s.txId === undefined)
      ) {
        nextSlots = nextSlots.map(s =>
          s.status === 'pending' && s.txId === undefined ? { ...s, status: 'unclaimed' } : s
        );
      } else if (
        txRow?.status === ITransactionStatus.Failed &&
        !readsAsNotConfirmed(txRow) &&
        nextSlots.some(s => (s.status === 'pending' && s.txId === undefined) || s.status === 'unclaimed')
      ) {
        nextSlots = nextSlots.map(s =>
          (s.status === 'pending' && s.txId === undefined) || s.status === 'unclaimed' ? { ...s, status: 'expired' } : s
        );
      }
    }

    const reclaims = new Map<string, { txId: string; claimedAt: number }>();
    if (
      packet.role === 'sent' &&
      nextSlots.some(slot => slot.status !== 'reclaimed' && (slot.status !== 'claimed' || slot.txId === undefined))
    ) {
      reclaimTxs ??= await Repo.transactions
        .where('[status+type]')
        .equals([ITransactionStatus.Completed, 'consume'])
        .filter(row => reclaimSettlementOf(row) !== undefined)
        .toArray();
      for (const tx of reclaimTxs) {
        const settlement = reclaimSettlementOf(tx);
        if (!settlement || settlement.packId !== packet.packId) continue;
        const recordedTxId = tx.transactionId ?? tx.id;
        const claimedAt = tx.completedAt === undefined ? Date.now() : tx.completedAt * 1000;
        for (const noteId of settlement.noteIds) {
          reclaims.set(noteId.toLowerCase(), { txId: recordedTxId, claimedAt });
        }
      }
    }

    nextSlots = nextSlots.map(slot => {
      const noteId = slot.noteId.toLowerCase();
      const reclaim = reclaims.get(noteId);
      if (slot.status === 'reclaimed' || (slot.status === 'claimed' && slot.txId !== undefined)) return slot;
      if (reclaim) return { ...slot, ...reclaim, status: 'reclaimed' };
      return slot;
    });

    const refreshed = await persistClaimPacketSlots(packet, nextSlots);
    if (refreshed) updatedRecords.push(refreshed);
  }

  return updatedRecords;
}

async function persistClaimPacketSlots(
  packet: IClaimPacketRecord,
  nextSlots: readonly IClaimPacketSlotRecord[],
  options?: { blockObservedSpendIfActiveReclaim?: boolean }
): Promise<IClaimPacketRecord | undefined> {
  const originals = new Map(packet.slots.map(slot => [slot.noteId, slot]));
  const slotDiffs = nextSlots.filter(slot => originals.get(slot.noteId) !== slot);
  const reclaimReasserts = nextSlots.filter(
    slot =>
      originals.get(slot.noteId) === slot &&
      slot.status === 'reclaimed' &&
      slot.txId !== undefined &&
      slot.claimedAt !== undefined
  );
  if (slotDiffs.length === 0) {
    if (reclaimReasserts.length === 0) return Repo.claimPackets.get(packet.packId);
    const current = await Repo.claimPackets.get(packet.packId);
    const reassertIds = new Set(reclaimReasserts.map(slot => slot.noteId));
    if (
      !current?.slots.some(slot => reassertIds.has(slot.noteId) && slot.status === 'claimed' && slot.txId === undefined)
    ) {
      return current;
    }
  }
  const changes = new Map([...slotDiffs, ...reclaimReasserts].map(slot => [slot.noteId, slot]));
  const tables = options?.blockObservedSpendIfActiveReclaim
    ? [Repo.claimPackets, Repo.transactions]
    : [Repo.claimPackets];

  return Repo.db.transaction('rw', tables, async () => {
    const activeReclaimPackIds = options?.blockObservedSpendIfActiveReclaim
      ? await listPendingRedPacketReclaimPackIds()
      : undefined;
    const hasActiveReclaim = activeReclaimPackIds?.has(packet.packId) ?? false;
    const latest = await Repo.claimPackets.get(packet.packId);
    if (!latest || latest.role !== packet.role || latest.network !== packet.network) return latest;
    let clearClaimedSlotIndex = false;
    const slots = latest.slots.map(slot => {
      const original = originals.get(slot.noteId);
      const change = changes.get(slot.noteId);
      if (!original || !change) return slot;
      if (hasActiveReclaim && change.status === 'claimed' && change.txId === undefined) return slot;
      const agrees =
        slot.status === original.status && slot.txId === original.txId && slot.claimedAt === original.claimedAt;
      const confirmedReclaim = change.status === 'reclaimed' && slot.status === 'claimed' && slot.txId === undefined;
      if (!agrees && !confirmedReclaim) return slot;
      if (slot.status === change.status && slot.txId === change.txId && slot.claimedAt === change.claimedAt)
        return slot;
      if (
        latest.role === 'sent' &&
        latest.claimedSlotIndex === slot.index &&
        slot.status === 'pending' &&
        slot.txId !== undefined &&
        (change.status === 'unclaimed' || change.status === 'expired') &&
        change.txId === undefined
      ) {
        clearClaimedSlotIndex = true;
      }
      return { ...slot, status: change.status, claimedAt: change.claimedAt, txId: change.txId };
    });
    if (!clearClaimedSlotIndex && slots.every((slot, index) => slot === latest.slots[index])) return latest;
    const updated: IClaimPacketRecord = {
      ...latest,
      ...(clearClaimedSlotIndex ? { claimedSlotIndex: undefined } : {}),
      slots,
      updatedAt: Date.now()
    };
    await Repo.claimPackets.put(updated);
    return updated;
  });
}

export async function markClaimPacketSlotsObservedSpent(
  packId: string,
  spentNoteIds: readonly string[],
  options?: { skipActiveReclaimCheck?: boolean }
): Promise<void> {
  if (spentNoteIds.length === 0) return;
  const spentSet = new Set(spentNoteIds.map(noteId => noteId.toLowerCase()));
  const now = Date.now();
  const tables = options?.skipActiveReclaimCheck ? [Repo.claimPackets] : [Repo.claimPackets, Repo.transactions];
  await Repo.db.transaction('rw', tables, async () => {
    if (!options?.skipActiveReclaimCheck && (await listPendingRedPacketReclaimPackIds()).has(packId)) return;
    const latest = await Repo.claimPackets.get(packId);
    if (!latest || latest.role !== 'sent') return;
    let changed = false;
    const slots = latest.slots.map(slot => {
      if (!spentSet.has(slot.noteId.toLowerCase()) || !isReclaimablePacketSlot(slot)) {
        return slot;
      }
      changed = true;
      return { ...slot, status: 'claimed' as const, claimedAt: now, txId: undefined };
    });
    if (!changed) return;
    await Repo.claimPackets.put({ ...latest, slots, updatedAt: now });
  });
}

export async function syncClaimPacketStatuses(options?: {
  network?: ClaimPacketNetwork;
  lookupSpentNullifiers?: ClaimHistorySpentLookup;
  currentBlockHeight?: number;
  storedPackets?: IClaimPacketRecord[];
}): Promise<IClaimPacketRecord[]> {
  const packets = options?.storedPackets ?? (await reconcileStoredClaimPackets());
  const network = options?.network;
  if (network === undefined) return packets;

  const lookupSpentNullifiers = options?.lookupSpentNullifiers;
  const currentBlock = options?.currentBlockHeight ?? 0;
  const activeReclaimPackIds = await listPendingRedPacketReclaimPackIds();
  const spentSlots = new Set<IClaimPacketSlotRecord>();
  if (lookupSpentNullifiers) {
    const activeSlots = packets
      .filter(
        packet => packet.network === network && !(packet.role === 'sent' && activeReclaimPackIds.has(packet.packId))
      )
      .flatMap(packet =>
        packet.slots
          .filter(
            slot =>
              Boolean(slot.nullifier) &&
              (packet.role === 'sent'
                ? isReclaimablePacketSlot(slot)
                : slot.status === 'unclaimed' || slot.status === 'expired')
          )
          .map(slot => ({ slot, createdAtBlock: packet.createdAtBlock }))
      );
    for (let i = 0; i < activeSlots.length; i += HISTORY_RPC_BATCH_SIZE) {
      const batch = activeSlots.slice(i, i + HISTORY_RPC_BATCH_SIZE);
      try {
        const spent = await lookupSpentNullifiers(
          batch.map(({ slot }) => slot.nullifier),
          Math.min(...batch.map(item => item.createdAtBlock))
        );
        for (const { slot } of batch) {
          if (spent.has(slot.nullifier.toLowerCase())) spentSlots.add(slot);
        }
      } catch {
        // A failed batch must not hold up the rest of the stored history.
      }
    }
  }

  const updatedRecords: IClaimPacketRecord[] = [];
  for (const packet of packets) {
    const refreshed =
      packet.network === network
        ? await persistClaimPacketSlots(
            packet,
            packet.slots.map(slot => {
              if (spentSlots.has(slot)) return { ...slot, status: 'claimed', claimedAt: Date.now(), txId: undefined };
              if (slot.status === 'unclaimed' && packet.reclaimHeight > 0 && currentBlock >= packet.reclaimHeight) {
                return { ...slot, status: 'expired' };
              }
              return slot;
            }),
            { blockObservedSpendIfActiveReclaim: packet.role === 'sent' }
          )
        : packet;
    if (refreshed) updatedRecords.push(refreshed);
  }
  return updatedRecords;
}
