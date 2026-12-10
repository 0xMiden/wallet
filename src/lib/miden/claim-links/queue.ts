import { v4 as uuid } from 'uuid';

import { requestSWTransactionProcessing } from 'lib/miden/activity';
import { ConsumeTransaction, type ITransaction, ITransactionStatus, SendTransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { sameSpendingLimitIdentity } from 'lib/miden/spending-limits/identity';
import { admitOutgoingTransaction, hasSpendingLimits, resolveOutgoingSpendUsd } from 'lib/miden/spending-limits/queue';
import type { SpendingLimitAuthorization } from 'lib/miden/spending-limits/types';
import { NoteTypeEnum } from 'lib/miden/types';
import { isExtension } from 'lib/platform';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';
import { WalletMessageType, WalletStatus } from 'lib/shared/types';
import { getIntercom } from 'lib/store';

import { computePackId, limbsToBytes32 } from './crypto';
import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketExpiredError,
  ClaimPacketPayloadError,
  ClaimPacketSpentError,
  ClaimPacketStatusUnavailableError
} from './errors';
import { selectCandidateSlotOrder, toClaimPacketBackupHeader } from './lifecycle';
import { MAX_RED_PACKET_SLOTS } from './note-script-roots';
import { sanitizeClaimMemo } from './payload';
import {
  checkPacketSlotStatuses,
  type ReconstructedPacketSlot,
  reconstructPacketSlotFromPayload,
  type SlotStatusCheckResult,
  withClaimRpcClient
} from './transport';
import type {
  ClaimPacketDistribution,
  ClaimPacketMode,
  ClaimPacketNetwork,
  IClaimPacketRecord,
  IClaimPacketSlotRecord,
  IConsumeClaimPacketLink,
  ParsedClaimLinkPayload
} from './types';

export interface QueueCreateRedPacketParams {
  accountId: string;
  faucetId: string;
  totalAmount: bigint;
  slotCount: number;
  distribution: ClaimPacketDistribution;
  mode: ClaimPacketMode;
  network: ClaimPacketNetwork;
  blocksUntilExpiry: number;
  feeDustFaucetId?: string;
  feeDustPerSlot?: bigint;
  memo?: string;
  displaySymbol?: string;
  displayDecimals?: number;
  delegateTransaction?: boolean;
  spendingLimitAuthorization?: SpendingLimitAuthorization;
}

async function triggerRedPacketTransactionProcessing(): Promise<void> {
  if (isExtension()) {
    requestSWTransactionProcessing();
    return;
  }
  try {
    const [{ startBackgroundTransactionProcessing }, { zustandProvider }, { useWalletStore }] = await Promise.all([
      import('lib/miden/activity'),
      import('lib/miden/front/guardian-sync'),
      import('lib/store')
    ]);
    const walletState = useWalletStore.getState();
    if (walletState.status === WalletStatus.Ready && walletState.signTransaction) {
      startBackgroundTransactionProcessing(walletState.signTransaction, false, zustandProvider);
    }
  } catch (error) {
    console.warn('[red-packets] Failed to start background transaction processor:', error);
  }
}

export interface ClaimPacketAvailability {
  state: 'available' | 'already-claimed' | 'all-claimed' | 'expired' | 'unavailable';
  remainingSlots: number;
  totalSlots: number;
}

export async function getClaimPacketSyncHeight(): Promise<number> {
  try {
    const response = await getIntercom().request({
      type: WalletMessageType.GetClaimPacketSyncHeightRequest
    });
    if (response.type === WalletMessageType.GetClaimPacketSyncHeightResponse) {
      return response.syncHeight;
    }
  } catch {
    // Non-fatal fallback when unlocked SW / offscreen client is unavailable.
  }
  return 0;
}

async function hasActiveOrCompletedLocalClaim(existingPack: IClaimPacketRecord | undefined): Promise<boolean> {
  if (existingPack?.claimedSlotIndex === undefined) return false;
  const claimedSlot = existingPack.slots.find(s => s.index === existingPack.claimedSlotIndex);
  if (!claimedSlot) return false;
  if (claimedSlot.status === 'claimed') return true;
  if (claimedSlot.status !== 'pending' || !claimedSlot.txId) return false;
  const txRow = await Repo.transactions.where({ id: claimedSlot.txId }).first();
  return Boolean(txRow && txRow.status !== ITransactionStatus.Failed);
}

async function resolvePacketSlotAvailability(
  reconstructedSlots: readonly ReconstructedPacketSlot[],
  createdAtBlock: number,
  reclaimHeight: number
): Promise<{ availability: ClaimPacketAvailability; statuses: Map<string, SlotStatusCheckResult> | undefined }> {
  const totalSlots = reconstructedSlots.length;
  let lookupFailed = false;
  const statuses = await withClaimRpcClient(rpcClient =>
    rpcClient
      ? checkPacketSlotStatuses({
          slots: reconstructedSlots.map(s => ({ noteId: s.noteId, nullifierHex: s.nullifierHex })),
          createdAtBlock,
          rpcClient,
          requireNullifierStatus: true
        })
      : Promise.resolve(undefined)
  ).catch((error: unknown) => {
    if (!(error instanceof ClaimPacketStatusUnavailableError)) throw error;
    lookupFailed = true;
    return undefined;
  });

  if (statuses && statuses.size > 0) {
    const remainingSlots = reconstructedSlots.filter(s => !statuses.get(s.noteId.toLowerCase())?.isSpent).length;
    if (remainingSlots > 0) {
      // claim_packet.masm allows recipients to consume unspent notes even past reclaimHeight until reclaimed.
      return { availability: { state: 'available', remainingSlots, totalSlots }, statuses };
    }
    const allSpentBeforeExpiry =
      reclaimHeight > 0 &&
      reconstructedSlots.every(s => {
        const spentAt = statuses.get(s.noteId.toLowerCase())?.spentAtBlock;
        return typeof spentAt === 'number' && spentAt < reclaimHeight;
      });
    if (!allSpentBeforeExpiry && reclaimHeight > 0 && (await getClaimPacketSyncHeight()) >= reclaimHeight) {
      return { availability: { state: 'expired', remainingSlots: 0, totalSlots }, statuses };
    }
    return { availability: { state: 'all-claimed', remainingSlots: 0, totalSlots }, statuses };
  }

  if (reclaimHeight > 0 && (await getClaimPacketSyncHeight()) >= reclaimHeight) {
    return {
      availability: { state: lookupFailed ? 'unavailable' : 'expired', remainingSlots: 0, totalSlots },
      statuses
    };
  }

  return { availability: { state: 'available', remainingSlots: totalSlots, totalSlots }, statuses };
}

export async function inspectClaimPacketAvailability(
  payload: ParsedClaimLinkPayload
): Promise<ClaimPacketAvailability> {
  const reconstructedSlots: ReconstructedPacketSlot[] = [];
  for (let i = 0; i < payload.slotCount; i++) {
    reconstructedSlots.push(await reconstructPacketSlotFromPayload(payload, i));
  }
  const packId = await computePackId(reconstructedSlots.map(s => s.noteId));

  const existingPack = await Repo.claimPackets.get(packId);
  if (await hasActiveOrCompletedLocalClaim(existingPack)) {
    return { state: 'already-claimed', remainingSlots: 0, totalSlots: payload.slotCount };
  }

  const { availability } = await resolvePacketSlotAvailability(
    reconstructedSlots,
    payload.createdAtBlock,
    payload.reclaimHeight
  );
  return availability;
}

function toConsumeClaimLink(
  packId: string,
  payload: ParsedClaimLinkPayload,
  slot: {
    slotIndex: number;
    noteId: string;
    nullifierHex?: string;
    amount: bigint;
    feeDustAmount?: bigint;
    serialHex: string;
    digestHex: string;
    tag: number;
  }
): IConsumeClaimPacketLink {
  return {
    packId,
    slotIndex: slot.slotIndex,
    noteId: slot.noteId,
    ...(slot.nullifierHex ? { nullifierHex: slot.nullifierHex } : {}),
    faucetId: payload.faucetIdHex,
    amount: slot.amount.toString(),
    ...(payload.feeDustFaucetIdHex && slot.feeDustAmount !== undefined
      ? { feeDustFaucetId: payload.feeDustFaucetIdHex, feeDustAmount: slot.feeDustAmount.toString() }
      : {}),
    senderAccountId: payload.senderAccountIdHex,
    serialHex: slot.serialHex,
    digestHex: slot.digestHex,
    tag: slot.tag,
    createdAtBlock: payload.createdAtBlock,
    reclaimHeight: payload.reclaimHeight,
    isReclaim: false
  };
}

export async function queueCreateRedPacketTransaction(params: QueueCreateRedPacketParams): Promise<{
  txId: string;
  packetRecord: IClaimPacketRecord;
  shareUrls: string[];
}> {
  const response = await getIntercom().request({
    type: WalletMessageType.BuildClaimPacketCreateRequest,
    input: {
      accountId: params.accountId,
      faucetId: params.faucetId,
      totalAmount: params.totalAmount.toString(),
      slotCount: params.slotCount,
      distribution: params.distribution,
      mode: params.mode,
      network: params.network,
      blocksUntilExpiry: params.blocksUntilExpiry,
      ...(params.feeDustFaucetId ? { feeDustFaucetId: params.feeDustFaucetId } : {}),
      ...(params.feeDustPerSlot !== undefined ? { feeDustPerSlot: params.feeDustPerSlot.toString() } : {}),
      ...(params.memo !== undefined ? { memo: params.memo } : {}),
      ...(params.displaySymbol !== undefined ? { displaySymbol: params.displaySymbol } : {}),
      ...(params.displayDecimals !== undefined ? { displayDecimals: params.displayDecimals } : {})
    }
  });
  if (response.type !== WalletMessageType.BuildClaimPacketCreateResponse) {
    throw new ClaimPacketPayloadError('Failed to build Red Packet transaction');
  }
  const built = response.result;
  const requestBytes = b64ToU8(built.requestBytesB64);
  const { totalAmount, faucetId, feeDustFaucetId, feeDustPerSlot, slotCount } = built.packetRecord;
  const gift = { faucetId, amount: BigInt(totalAmount) };
  const spends = [gift];
  if (feeDustFaucetId && feeDustPerSlot) {
    const dust = BigInt(feeDustPerSlot) * BigInt(slotCount);
    if (dust > 0n) {
      if (sameSpendingLimitIdentity(feeDustFaucetId, faucetId)) {
        spends[0] = { faucetId, amount: gift.amount + dust };
      } else {
        spends.push({ faucetId: feeDustFaucetId, amount: dust });
      }
    }
  }

  const tx = new SendTransaction(
    params.accountId,
    gift.amount,
    built.packetRecord.senderAccountId,
    built.packetRecord.faucetId,
    NoteTypeEnum.Private,
    params.blocksUntilExpiry > 0 ? params.blocksUntilExpiry : undefined,
    params.delegateTransaction ?? true
  );
  tx.displayMessage = 'Sending Red Packet';
  tx.requestBytes = requestBytes;
  tx.approvedOutputNoteIds = built.approvedOutputNoteIds;
  tx.extraInputs = {
    ...tx.extraInputs,
    claimPacket: toClaimPacketBackupHeader(built.packetRecord),
    claimPacketReclaimMeta: {
      network: built.packetRecord.network,
      senderAccountId: built.packetRecord.senderAccountId,
      createdAtBlock: built.packetRecord.createdAtBlock,
      ...(built.packetRecord.feeDustFaucetId ? { feeDustFaucetId: built.packetRecord.feeDustFaucetId } : {}),
      ...(built.packetRecord.feeDustPerSlot ? { feeDustPerSlot: built.packetRecord.feeDustPerSlot } : {})
    },
    claimPacketReclaimSlots: built.packetRecord.slots
  };

  const packetRecord: IClaimPacketRecord = {
    ...built.packetRecord,
    txId: tx.id
  };

  const insert = async (row: ITransaction) => {
    await Repo.claimPackets.put(packetRecord);
    await Repo.transactions.add(row);
  };
  const tables = [Repo.spendingLimits, Repo.claimPackets, Repo.transactions];
  const insertedWithoutLimit =
    !(await hasSpendingLimits(tx.accountId)) &&
    (await Repo.db.transaction('rw', tables, async () => {
      if (await hasSpendingLimits(tx.accountId)) return false;
      await insert(tx);
      return true;
    }));
  if (!insertedWithoutLimit) {
    const now = Math.floor(Date.now() / 1000);
    const price = await resolveOutgoingSpendUsd(spends, now);
    await Repo.db.transaction('rw', tables, async () => {
      await insert(await admitOutgoingTransaction(tx, spends, price, params.spendingLimitAuthorization, now));
    });
  }

  await triggerRedPacketTransactionProcessing();

  return {
    txId: tx.id,
    packetRecord,
    shareUrls: built.shareUrls
  };
}

export async function queueClaimRedPacketTransaction(params: {
  accountId: string;
  payload: ParsedClaimLinkPayload;
  displaySymbol?: string;
  displayDecimals?: number;
}): Promise<{
  txId: string;
  packId: string;
  slotIndex: number;
  noteId: string;
  amount: bigint;
}> {
  const reconstructedSlots = [];
  for (let i = 0; i < params.payload.slotCount; i++) {
    reconstructedSlots.push(await reconstructPacketSlotFromPayload(params.payload, i));
  }
  const noteIds = reconstructedSlots.map(s => s.noteId);
  const packId = await computePackId(noteIds);

  const existingPack = await Repo.claimPackets.get(packId);
  if (await hasActiveOrCompletedLocalClaim(existingPack)) {
    throw new ClaimPacketAlreadyClaimedError();
  }

  const { availability, statuses } = await resolvePacketSlotAvailability(
    reconstructedSlots,
    params.payload.createdAtBlock,
    params.payload.reclaimHeight
  );
  if (availability.state === 'expired') {
    throw new ClaimPacketExpiredError();
  }
  if (availability.state === 'all-claimed') {
    throw new ClaimPacketSpentError();
  }
  if (availability.state === 'unavailable') {
    throw new ClaimPacketStatusUnavailableError();
  }

  const unclaimedIndices =
    statuses && statuses.size > 0
      ? reconstructedSlots.filter(s => !statuses.get(s.noteId.toLowerCase())?.isSpent).map(s => s.slotIndex)
      : reconstructedSlots.map(s => s.slotIndex);

  if (unclaimedIndices.length === 0) {
    throw new ClaimPacketSpentError();
  }

  const candidates = selectCandidateSlotOrder(params.payload, unclaimedIndices);
  const slotByIndex = new Map(reconstructedSlots.map(s => [s.slotIndex, s]));
  const primarySlot = candidates.map(idx => slotByIndex.get(idx)).find((s): s is ReconstructedPacketSlot => Boolean(s));
  if (!primarySlot) {
    throw new ClaimPacketSpentError();
  }
  const slotSecretBytes32 = (slot: ReconstructedPacketSlot): Uint8Array => {
    if (!slot.secretWord) {
      throw new ClaimPacketPayloadError('Derived slot material lacked secretWord');
    }
    const u64s = slot.secretWord.toU64s();
    return limbsToBytes32([u64s[0] ?? 0n, u64s[1] ?? 0n, u64s[2] ?? 0n, u64s[3] ?? 0n]);
  };
  const primarySecretBytes = slotSecretBytes32(primarySlot);
  const secretBase64 = u8ToB64(primarySecretBytes);
  primarySecretBytes.fill(0);

  const txId = uuid();
  const claimLink = toConsumeClaimLink(packId, params.payload, primarySlot);
  const fallbackCandidates: Array<{ link: IConsumeClaimPacketLink; secretBase64: string }> = [];
  if (params.payload.mode === 'group' && candidates.length > 1) {
    for (const candidateIdx of candidates) {
      if (candidateIdx === primarySlot.slotIndex) continue;
      const slot = slotByIndex.get(candidateIdx);
      if (!slot?.secretWord) continue;
      const fbSecretBytes = slotSecretBytes32(slot);
      fallbackCandidates.push({
        link: toConsumeClaimLink(packId, params.payload, slot),
        secretBase64: u8ToB64(fbSecretBytes)
      });
      fbSecretBytes.fill(0);
    }
  }

  const tx = new ConsumeTransaction(
    params.accountId,
    {
      id: primarySlot.noteId,
      faucetId: params.payload.faucetIdHex,
      amount: primarySlot.amount.toString(),
      senderAddress: params.payload.senderAccountIdHex,
      isBeingClaimed: true,
      type: NoteTypeEnum.Private
    },
    false
  );
  tx.id = txId;
  tx.delegateTransaction = false;
  tx.displayMessage = 'Claiming Red Packet';
  tx.amount = primarySlot.amount;
  tx.extraInputs = {
    claimPacketClaim: claimLink
  };

  const now = Date.now();
  const resolvedDisplaySymbol =
    sanitizeClaimMemo(params.displaySymbol) ?? sanitizeClaimMemo(params.payload.previewSymbol);
  const resolvedDisplayDecimals = params.displayDecimals ?? params.payload.previewDecimals;
  const claimedSlotRecord: IClaimPacketSlotRecord = {
    index: primarySlot.slotIndex,
    noteId: primarySlot.noteId,
    nullifier: primarySlot.nullifierHex,
    serialHex: primarySlot.serialHex,
    digestHex: primarySlot.digestHex,
    tag: primarySlot.tag,
    amount: primarySlot.amount.toString(),
    ...(primarySlot.feeDustAmount !== undefined ? { feeDustAmount: primarySlot.feeDustAmount.toString() } : {}),
    status: 'pending',
    txId
  };
  const packetWithClaim = (existingPack: IClaimPacketRecord | undefined): IClaimPacketRecord =>
    existingPack
      ? {
          ...existingPack,
          updatedAt: now,
          ...(!existingPack.displaySymbol && resolvedDisplaySymbol ? { displaySymbol: resolvedDisplaySymbol } : {}),
          ...(existingPack.displayDecimals === undefined && resolvedDisplayDecimals !== undefined
            ? { displayDecimals: resolvedDisplayDecimals }
            : {}),
          claimedSlotIndex: primarySlot.slotIndex,
          slots: existingPack.slots.some(s => s.index === primarySlot.slotIndex)
            ? existingPack.slots.map(s => (s.index === primarySlot.slotIndex ? { ...s, ...claimedSlotRecord } : s))
            : [...existingPack.slots, claimedSlotRecord]
        }
      : {
          packId,
          role: 'claimed',
          mode: params.payload.mode,
          network: params.payload.network,
          senderAccountId: params.payload.senderAccountIdHex,
          faucetId: params.payload.faucetIdHex,
          totalAmount: primarySlot.amount.toString(),
          ...(params.payload.feeDustFaucetIdHex && primarySlot.feeDustAmount !== undefined
            ? {
                feeDustFaucetId: params.payload.feeDustFaucetIdHex,
                feeDustPerSlot: primarySlot.feeDustAmount.toString()
              }
            : {}),
          slotCount: params.payload.slotCount,
          createdAtBlock: params.payload.createdAtBlock,
          reclaimHeight: params.payload.reclaimHeight,
          createdAt: now,
          updatedAt: now,
          ...(params.payload.memo ? { memo: params.payload.memo } : {}),
          ...(resolvedDisplaySymbol ? { displaySymbol: resolvedDisplaySymbol } : {}),
          ...(resolvedDisplayDecimals !== undefined ? { displayDecimals: resolvedDisplayDecimals } : {}),
          txId,
          claimedSlotIndex: primarySlot.slotIndex,
          slots: [claimedSlotRecord]
        };

  await getIntercom().request({
    type: WalletMessageType.StageEphemeralClaimSecretRequest,
    txId,
    secretBase64,
    ...(fallbackCandidates.length > 0 ? { fallbackCandidates } : {})
  });

  try {
    await Repo.db.transaction('rw', [Repo.claimPackets, Repo.transactions], async () => {
      const currentPack = await Repo.claimPackets.get(packId);
      if (await hasActiveOrCompletedLocalClaim(currentPack)) throw new ClaimPacketAlreadyClaimedError();
      await Repo.claimPackets.put(packetWithClaim(currentPack));
      await Repo.transactions.add(tx);
    });
  } catch (error) {
    await getIntercom()
      .request({
        type: WalletMessageType.DeleteEphemeralClaimSecretRequest,
        txId
      })
      .catch(() => {});
    throw error;
  }

  await triggerRedPacketTransactionProcessing();

  return {
    txId,
    packId,
    slotIndex: primarySlot.slotIndex,
    noteId: primarySlot.noteId,
    amount: primarySlot.amount
  };
}

export async function queueReclaimRedPacketTransaction(params: {
  accountId: string;
  packet: IClaimPacketRecord;
  currentBlockHeight: number;
  delegateTransaction?: boolean;
}): Promise<{ txId: string; noteIds: string[] }> {
  const { packet, currentBlockHeight } = params;
  if (packet.reclaimHeight <= 0 || currentBlockHeight < packet.reclaimHeight) {
    throw new ClaimPacketPayloadError('Red Packet is not eligible for sender reclaim yet');
  }

  const candidates = packet.slots
    .filter(s => s.status === 'unclaimed' || s.status === 'expired' || s.status === 'pending')
    .slice(0, MAX_RED_PACKET_SLOTS);

  if (candidates.length === 0) {
    throw new ClaimPacketSpentError('No unclaimed Red Packet slots left to reclaim');
  }

  const liveStatuses = await withClaimRpcClient(rpcClient =>
    rpcClient
      ? checkPacketSlotStatuses({
          slots: candidates.map(s => ({ noteId: s.noteId, nullifierHex: s.nullifier })),
          createdAtBlock: packet.createdAtBlock,
          rpcClient
        })
      : Promise.resolve(undefined)
  );
  const eligible =
    liveStatuses && liveStatuses.size > 0
      ? candidates.filter(s => !liveStatuses.get(s.noteId.toLowerCase())?.isSpent)
      : candidates;

  if (eligible.length === 0) {
    throw new ClaimPacketSpentError('No unclaimed Red Packet slots left to reclaim');
  }

  const reclaimLinks: IConsumeClaimPacketLink[] = eligible.map(slot => ({
    packId: packet.packId,
    slotIndex: slot.index,
    noteId: slot.noteId,
    faucetId: packet.faucetId,
    amount: slot.amount,
    ...(packet.feeDustFaucetId && slot.feeDustAmount
      ? { feeDustFaucetId: packet.feeDustFaucetId, feeDustAmount: slot.feeDustAmount }
      : {}),
    senderAccountId: packet.senderAccountId,
    serialHex: slot.serialHex,
    digestHex: slot.digestHex,
    tag: slot.tag,
    createdAtBlock: packet.createdAtBlock,
    reclaimHeight: packet.reclaimHeight,
    isReclaim: true
  }));

  const tx = new ConsumeTransaction(
    params.accountId,
    eligible.map(slot => ({
      id: slot.noteId,
      faucetId: packet.faucetId,
      amount: slot.amount,
      senderAddress: packet.senderAccountId,
      isBeingClaimed: true,
      type: NoteTypeEnum.Private
    })),
    params.delegateTransaction ?? true
  );
  tx.displayMessage = 'Reclaiming Red Packet';
  tx.extraInputs = {
    claimPacketClaim: reclaimLinks[0],
    claimPacketReclaimSlots: reclaimLinks
  };

  await Repo.transactions.add(tx);
  await triggerRedPacketTransactionProcessing();

  return {
    txId: tx.id,
    noteIds: eligible.map(s => s.noteId)
  };
}
