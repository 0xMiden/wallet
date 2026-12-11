import { type IConsumeClaimPacketExtraInputs, type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { checkPacketSlotStatuses } from './transport';
import type { ClaimPacketNetwork, IClaimPacketRecord, IClaimPacketSlotRecord } from './types';

const HISTORY_RPC_BATCH_SIZE = 32;

function resolveRestoredSlotStatus(
  sendStatus: ITransactionStatus,
  slotStatus?: IClaimPacketSlotRecord['status']
): IClaimPacketSlotRecord['status'] {
  if (sendStatus === ITransactionStatus.Failed) {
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
        status: resolveRestoredSlotStatus(tx.status, s.status)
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

    if (packet.role === 'sent' && packet.txId) {
      const txRow = await Repo.transactions.where({ id: packet.txId }).first();
      if (txRow?.status === ITransactionStatus.Completed && packet.slots.some(s => s.status === 'pending')) {
        nextSlots = nextSlots.map(s => (s.status === 'pending' ? { ...s, status: 'unclaimed' } : s));
      } else if (
        txRow?.status === ITransactionStatus.Failed &&
        packet.slots.some(s => s.status === 'pending' || s.status === 'unclaimed')
      ) {
        nextSlots = nextSlots.map(s =>
          s.status === 'pending' || s.status === 'unclaimed' ? { ...s, status: 'expired' } : s
        );
      }
    }

    const reclaims = new Map<string, { txId: string; claimedAt: number }>();
    if (
      packet.role === 'sent' &&
      nextSlots.some(slot => slot.status !== 'reclaimed' && (slot.status !== 'claimed' || slot.txId === undefined))
    ) {
      reclaimTxs ??= await Repo.transactions
        .where({ type: 'consume' })
        .filter(
          row =>
            row.status === ITransactionStatus.Completed && row.extraInputs?.claimPacketReclaimSettlement !== undefined
        )
        .toArray();
      for (const tx of reclaimTxs) {
        const settlement: IConsumeClaimPacketExtraInputs['claimPacketReclaimSettlement'] =
          tx.extraInputs?.claimPacketReclaimSettlement;
        if (settlement?.packId !== packet.packId) continue;
        for (const noteId of settlement.noteIds) {
          reclaims.set(noteId.toLowerCase(), {
            txId: tx.transactionId ?? tx.id,
            claimedAt: tx.completedAt === undefined ? Date.now() : tx.completedAt * 1000
          });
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
  nextSlots: readonly IClaimPacketSlotRecord[]
): Promise<IClaimPacketRecord | undefined> {
  const originals = new Map(packet.slots.map(slot => [slot.noteId, slot]));
  const changes = new Map(
    nextSlots
      .filter(
        slot =>
          originals.get(slot.noteId) !== slot ||
          // A confirmed local reclaim still wins if an RPC observation wrote an unattributed claim during this read.
          (slot.status === 'reclaimed' && slot.txId !== undefined && slot.claimedAt !== undefined)
      )
      .map(slot => [slot.noteId, slot])
  );
  if (changes.size === 0) return Repo.claimPackets.get(packet.packId);

  return Repo.db.transaction('rw', Repo.claimPackets, async () => {
    const latest = await Repo.claimPackets.get(packet.packId);
    if (!latest || latest.role !== packet.role || latest.network !== packet.network) return latest;
    const slots = latest.slots.map(slot => {
      const original = originals.get(slot.noteId);
      const change = changes.get(slot.noteId);
      if (!original || !change) return slot;
      const agrees =
        slot.status === original.status && slot.txId === original.txId && slot.claimedAt === original.claimedAt;
      const confirmedReclaim = change.status === 'reclaimed' && slot.status === 'claimed' && slot.txId === undefined;
      if (!agrees && !confirmedReclaim) return slot;
      if (slot.status === change.status && slot.txId === change.txId && slot.claimedAt === change.claimedAt)
        return slot;
      return { ...slot, status: change.status, claimedAt: change.claimedAt, txId: change.txId };
    });
    if (slots.every((slot, index) => slot === latest.slots[index])) return latest;
    const updated = { ...latest, slots, updatedAt: Date.now() };
    await Repo.claimPackets.put(updated);
    return updated;
  });
}

export async function syncClaimPacketStatuses(options?: {
  network?: ClaimPacketNetwork;
  rpcClient?: Parameters<typeof checkPacketSlotStatuses>[0]['rpcClient'];
  currentBlockHeight?: number;
  storedPackets?: IClaimPacketRecord[];
}): Promise<IClaimPacketRecord[]> {
  const packets = options?.storedPackets ?? (await reconcileStoredClaimPackets());
  const network = options?.network;
  if (network === undefined) return packets;

  const rpcClient = options?.rpcClient;
  const currentBlock = options?.currentBlockHeight ?? 0;
  const spentSlots = new Set<IClaimPacketSlotRecord>();
  if (rpcClient) {
    const activeSlots = packets
      .filter(packet => packet.network === network)
      .flatMap(packet =>
        packet.slots
          .filter(slot => slot.status === 'unclaimed' || slot.status === 'expired')
          .map(slot => ({ slot, createdAtBlock: packet.createdAtBlock }))
      );
    for (let i = 0; i < activeSlots.length; i += HISTORY_RPC_BATCH_SIZE) {
      const batch = activeSlots.slice(i, i + HISTORY_RPC_BATCH_SIZE);
      try {
        const statuses = await checkPacketSlotStatuses({
          slots: batch.map(({ slot }) => ({ noteId: slot.noteId, nullifierHex: slot.nullifier })),
          createdAtBlock: Math.min(...batch.map(item => item.createdAtBlock)),
          rpcClient
        });
        for (const { slot } of batch) {
          const status = statuses.get(slot.noteId.toLowerCase());
          if (status?.isSpent && status.nullifierHex === slot.nullifier.toLowerCase()) spentSlots.add(slot);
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
              if (spentSlots.has(slot)) return { ...slot, status: 'claimed', claimedAt: Date.now() };
              if (slot.status === 'unclaimed' && packet.reclaimHeight > 0 && currentBlock >= packet.reclaimHeight) {
                return { ...slot, status: 'expired' };
              }
              return slot;
            })
          )
        : packet;
    if (refreshed) updatedRecords.push(refreshed);
  }
  return updatedRecords;
}
