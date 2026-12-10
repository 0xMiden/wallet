import { RpcClient } from '@miden-sdk/miden-sdk/lazy';

import { ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { checkPacketSlotStatuses } from './transport';
import type { IClaimPacketRecord, IClaimPacketSlotRecord } from './types';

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

    const restored: IClaimPacketRecord = {
      packId: header.packId,
      role: 'sent',
      mode: header.mode,
      network: (meta?.network as IClaimPacketRecord['network']) ?? 'testnet',
      senderAccountId: meta?.senderAccountId ?? tx.accountId,
      faucetId: header.faucetId,
      totalAmount: header.totalAmount,
      ...((meta?.feeDustFaucetId ?? header.feeDustFaucetId)
        ? { feeDustFaucetId: meta?.feeDustFaucetId ?? header.feeDustFaucetId }
        : {}),
      ...((meta?.feeDustPerSlot ?? header.feeDustPerSlot)
        ? { feeDustPerSlot: meta?.feeDustPerSlot ?? header.feeDustPerSlot }
        : {}),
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
        status: !s.status || s.status === 'pending' ? 'unclaimed' : s.status
      }))
    };

    await Repo.claimPackets.put(restored);
    existingPackIds.add(header.packId);
  }
}

/**
 * Reconciles pending / unclaimed Red Packet slot statuses against `Repo.transactions`
 * and optionally chain nullifier commitments via RPC.
 */
export async function syncClaimPacketStatuses(options?: {
  rpcClient?: RpcClient;
  currentBlockHeight?: number;
}): Promise<IClaimPacketRecord[]> {
  await restoreClaimPacketsFromHistoryTransactions();
  const packets = await Repo.claimPackets.orderBy('createdAt').reverse().toArray();
  if (packets.length === 0) return [];

  const updatedRecords: IClaimPacketRecord[] = [];
  const rpcClient = options?.rpcClient;
  const currentBlock = options?.currentBlockHeight ?? 0;

  for (const packet of packets) {
    let changed = false;
    let nextSlots: IClaimPacketSlotRecord[] = packet.slots;

    // 1. Check transaction lifecycle status for pending sent packets.
    if (packet.role === 'sent' && packet.txId) {
      const txRow = await Repo.transactions.where({ id: packet.txId }).first();
      if (txRow?.status === ITransactionStatus.Completed && packet.slots.some(s => s.status === 'pending')) {
        nextSlots = nextSlots.map(s => (s.status === 'pending' ? { ...s, status: 'unclaimed' } : s));
        changed = true;
      } else if (txRow?.status === ITransactionStatus.Failed && packet.slots.some(s => s.status === 'pending')) {
        nextSlots = nextSlots.map(s => (s.status === 'pending' ? { ...s, status: 'expired' } : s));
        changed = true;
      }
    }

    // 2. Check on-chain nullifier commitments when RPC client is available.
    const activeSlots = nextSlots.filter(s => s.status === 'unclaimed' || s.status === 'expired');
    if (rpcClient && activeSlots.length > 0) {
      const statuses = await checkPacketSlotStatuses({
        slots: activeSlots.map(s => ({ noteId: s.noteId, nullifierHex: s.nullifier })),
        createdAtBlock: packet.createdAtBlock,
        rpcClient
      });

      const reclaimRow =
        packet.role === 'sent'
          ? await Repo.transactions
              .filter(
                t =>
                  t.type === 'consume' &&
                  t.status === ITransactionStatus.Completed &&
                  t.extraInputs?.claimPacketClaim?.packId === packet.packId &&
                  t.extraInputs?.claimPacketClaim?.isReclaim === true
              )
              .first()
          : undefined;

      nextSlots = nextSlots.map(slot => {
        const check = statuses.get(slot.noteId.toLowerCase());
        if (check?.isSpent && slot.status !== 'claimed' && slot.status !== 'reclaimed') {
          changed = true;
          return {
            ...slot,
            status: reclaimRow ? 'reclaimed' : 'claimed',
            claimedAt: Date.now()
          };
        }
        if (
          !check?.isSpent &&
          slot.status === 'unclaimed' &&
          packet.reclaimHeight > 0 &&
          currentBlock >= packet.reclaimHeight
        ) {
          changed = true;
          return { ...slot, status: 'expired' };
        }
        return slot;
      });
    } else if (
      packet.reclaimHeight > 0 &&
      currentBlock >= packet.reclaimHeight &&
      nextSlots.some(s => s.status === 'unclaimed')
    ) {
      changed = true;
      nextSlots = nextSlots.map(s => (s.status === 'unclaimed' ? { ...s, status: 'expired' } : s));
    }

    if (changed) {
      const updated: IClaimPacketRecord = {
        ...packet,
        slots: nextSlots,
        updatedAt: Date.now()
      };
      await Repo.claimPackets.put(updated);
      updatedRecords.push(updated);
    } else {
      updatedRecords.push(packet);
    }
  }

  return updatedRecords;
}
