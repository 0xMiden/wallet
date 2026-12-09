import { RpcClient } from '@miden-sdk/miden-sdk/lazy';
import { v4 as uuid } from 'uuid';

import { requestSWTransactionProcessing } from 'lib/miden/activity';
import { ConsumeTransaction, SendTransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { getMidenClient } from 'lib/miden/sdk/miden-client';
import { NoteTypeEnum } from 'lib/miden/types';
import { getRpcEndpoint } from 'lib/miden-chain/constants';
import { WalletMessageType } from 'lib/shared/types';
import { getIntercom } from 'lib/store';

import { computePackId } from './crypto';
import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketDelegationForbiddenError,
  ClaimPacketPayloadError,
  ClaimPacketSpentError
} from './errors';
import {
  buildClaimPacketSlotRequest,
  buildCreateRedPacketRequest,
  selectCandidateSlotOrder,
  toClaimPacketBackupHeader
} from './lifecycle';
import { MAX_RED_PACKET_SLOTS } from './note-script-roots';
import { checkPacketSlotStatuses, reconstructPacketSlotFromPayload } from './transport';
import type {
  ClaimPacketDistribution,
  ClaimPacketMode,
  ClaimPacketNetwork,
  IClaimPacketRecord,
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
  baseUrl?: string;
  delegateTransaction?: boolean;
}

export async function queueCreateRedPacketTransaction(params: QueueCreateRedPacketParams): Promise<{
  txId: string;
  packetRecord: IClaimPacketRecord;
  shareUrls: string[];
}> {
  const clientWrapper = await getMidenClient();
  const createdAtBlock = await clientWrapper.client.getSyncHeight();
  const reclaimHeight = params.blocksUntilExpiry > 0 ? createdAtBlock + params.blocksUntilExpiry : 0;

  const built = await buildCreateRedPacketRequest({
    client: clientWrapper.client,
    senderAccountId: params.accountId,
    faucetId: params.faucetId,
    totalAmount: params.totalAmount,
    slotCount: params.slotCount,
    distribution: params.distribution,
    mode: params.mode,
    network: params.network,
    createdAtBlock,
    reclaimHeight,
    feeDustFaucetId: params.feeDustFaucetId,
    feeDustPerSlot: params.feeDustPerSlot,
    memo: params.memo,
    displaySymbol: params.displaySymbol,
    displayDecimals: params.displayDecimals,
    baseUrl: params.baseUrl
  });

  const tx = new SendTransaction(
    params.accountId,
    params.totalAmount,
    built.packetRecord.senderAccountId,
    built.packetRecord.faucetId,
    NoteTypeEnum.Private,
    params.blocksUntilExpiry > 0 ? params.blocksUntilExpiry : undefined,
    params.delegateTransaction ?? true
  );
  tx.displayMessage = 'Sending Red Packet';
  tx.requestBytes = built.requestBytes;
  tx.approvedOutputNoteIds = built.approvedOutputNoteIds;
  tx.extraInputs = {
    ...tx.extraInputs,
    claimPacket: toClaimPacketBackupHeader(built.packetRecord)
  };

  const packetRecord: IClaimPacketRecord = {
    ...built.packetRecord,
    txId: tx.id
  };

  // Persist encrypted secret bundle in Vault before committing tx & non-secret metadata.
  await getIntercom().request({
    type: WalletMessageType.SaveClaimPacketSecretRequest,
    bundle: built.secretBundle
  });

  await Repo.db.transaction('rw', [Repo.claimPackets, Repo.transactions], async () => {
    await Repo.claimPackets.put(packetRecord);
    await Repo.transactions.add(tx);
  });

  requestSWTransactionProcessing();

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
  delegateTransaction?: boolean;
}): Promise<{
  txId: string;
  packId: string;
  slotIndex: number;
  noteId: string;
  amount: bigint;
}> {
  if (params.delegateTransaction === true) {
    throw new ClaimPacketDelegationForbiddenError();
  }

  const reconstructedSlots = [];
  for (let i = 0; i < params.payload.slotCount; i++) {
    reconstructedSlots.push(await reconstructPacketSlotFromPayload(params.payload, i));
  }
  const noteIds = reconstructedSlots.map(s => s.noteId);
  const packId = await computePackId(noteIds);

  const existingPack = await Repo.claimPackets.get(packId);
  const alreadyClaimedHere =
    existingPack?.claimedSlotIndex !== undefined &&
    existingPack.slots.some(
      s => s.index === existingPack.claimedSlotIndex && s.status === 'claimed'
    );
  if (alreadyClaimedHere) {
    throw new ClaimPacketAlreadyClaimedError();
  }

  const clientWrapper = await getMidenClient();
  const rpcClient =
    clientWrapper.network !== 'mock' ? new RpcClient(getRpcEndpoint()) : undefined;

  const statuses = await checkPacketSlotStatuses({
    slots: reconstructedSlots.map(s => ({ noteId: s.noteId, nullifierHex: s.nullifierHex })),
    createdAtBlock: params.payload.createdAtBlock,
    rpcClient
  });

  const unclaimedIndices = reconstructedSlots
    .filter(s => !statuses.get(s.noteId.toLowerCase())?.isSpent)
    .map(s => s.slotIndex);

  if (unclaimedIndices.length === 0) {
    throw new ClaimPacketSpentError();
  }

  const candidates = selectCandidateSlotOrder(params.payload, unclaimedIndices);
  const txId = uuid();
  const built = await buildClaimPacketSlotRequest({
    payload: params.payload,
    candidateSlotIndices: candidates,
    alreadyClaimedPack: false,
    delegateTransaction: false,
    ephemeralTokenId: txId
  });

  const claimLink: IConsumeClaimPacketLink = {
    packId,
    slotIndex: built.slotIndex,
    noteId: built.noteId,
    faucetId: params.payload.faucetIdHex,
    amount: built.amount.toString(),
    ...(params.payload.feeDustFaucetIdHex && built.feeDustAmount !== undefined
      ? { feeDustFaucetId: params.payload.feeDustFaucetIdHex, feeDustAmount: built.feeDustAmount.toString() }
      : {}),
    senderAccountId: params.payload.senderAccountIdHex,
    serialHex: built.serialHex,
    digestHex: built.digestHex,
    tag: built.tag,
    createdAtBlock: params.payload.createdAtBlock,
    reclaimHeight: params.payload.reclaimHeight,
    isReclaim: false
  };

  const tx = new ConsumeTransaction(
    params.accountId,
    {
      id: built.noteId,
      faucetId: params.payload.faucetIdHex,
      amount: built.amount.toString(),
      senderAddress: params.payload.senderAccountIdHex,
      isBeingClaimed: true,
      type: 'private'
    },
    false
  );
  tx.id = txId;
  tx.delegateTransaction = false;
  tx.displayMessage = 'Claiming Red Packet';
  tx.amount = built.amount;
  tx.extraInputs = {
    claimPacketClaim: claimLink
  };

  const now = Date.now();
  const nextRecord: IClaimPacketRecord = existingPack
    ? {
        ...existingPack,
        updatedAt: now,
        claimedSlotIndex: built.slotIndex,
        slots: existingPack.slots.map(s =>
          s.index === built.slotIndex ? { ...s, status: 'pending', txId } : s
        )
      }
    : {
        packId,
        role: 'claimed',
        mode: params.payload.mode,
        network: params.payload.network,
        senderAccountId: params.payload.senderAccountIdHex,
        faucetId: params.payload.faucetIdHex,
        totalAmount: built.amount.toString(),
        ...(params.payload.feeDustFaucetIdHex && built.feeDustAmount !== undefined
          ? { feeDustFaucetId: params.payload.feeDustFaucetIdHex, feeDustPerSlot: built.feeDustAmount.toString() }
          : {}),
        slotCount: params.payload.slotCount,
        createdAtBlock: params.payload.createdAtBlock,
        reclaimHeight: params.payload.reclaimHeight,
        createdAt: now,
        updatedAt: now,
        ...(params.payload.memo ? { memo: params.payload.memo } : {}),
        ...(params.displaySymbol ? { displaySymbol: params.displaySymbol } : {}),
        ...(params.displayDecimals !== undefined ? { displayDecimals: params.displayDecimals } : {}),
        txId,
        claimedSlotIndex: built.slotIndex,
        slots: [
          {
            index: built.slotIndex,
            noteId: built.noteId,
            nullifier: built.nullifierHex,
            serialHex: built.serialHex,
            digestHex: built.digestHex,
            tag: built.tag,
            amount: built.amount.toString(),
            ...(built.feeDustAmount !== undefined ? { feeDustAmount: built.feeDustAmount.toString() } : {}),
            status: 'pending',
            txId
          }
        ]
      };

  await Repo.db.transaction('rw', [Repo.claimPackets, Repo.transactions], async () => {
    await Repo.claimPackets.put(nextRecord);
    await Repo.transactions.add(tx);
  });

  requestSWTransactionProcessing();

  return {
    txId,
    packId,
    slotIndex: built.slotIndex,
    noteId: built.noteId,
    amount: built.amount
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

  const eligible = packet.slots
    .filter(s => s.status === 'unclaimed' || s.status === 'expired' || s.status === 'pending')
    .slice(0, MAX_RED_PACKET_SLOTS);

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
      type: 'private'
    })),
    params.delegateTransaction ?? true
  );
  tx.displayMessage = 'Reclaiming Red Packet';
  tx.extraInputs = {
    claimPacketClaim: reclaimLinks[0],
    claimPacketReclaimSlots: reclaimLinks
  };

  await Repo.transactions.add(tx);
  requestSWTransactionProcessing();

  return {
    txId: tx.id,
    noteIds: eligible.map(s => s.noteId)
  };
}
