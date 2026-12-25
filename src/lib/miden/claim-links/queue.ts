import Dexie from 'dexie';
import { v4 as uuid } from 'uuid';

import { requestSWTransactionProcessing } from 'lib/miden/activity';
import {
  ConsumeTransaction,
  isLiveTransaction,
  type ITransaction,
  ITransactionStatus,
  SendTransaction
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { sameSpendingLimitIdentity } from 'lib/miden/spending-limits/identity';
import { admitOutgoingTransaction, hasSpendingLimits, resolveOutgoingSpendUsd } from 'lib/miden/spending-limits/queue';
import { spendingLimitAssessmentFromError, type SpendingLimitAuthorization } from 'lib/miden/spending-limits/types';
import {
  listPendingRedPacketReclaimPackIds,
  pendingRedPacketReclaims,
  reclaimPacketId
} from 'lib/miden/transaction/claim-packet-settlement';
import { holdsNotes } from 'lib/miden/transaction/verdict-rules';
import { NoteTypeEnum } from 'lib/miden/types';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';
import { isExtension } from 'lib/platform';
import { withRequestTimeout } from 'lib/remote-json';
import { u8ToB64 } from 'lib/shared/helpers';
import {
  type QueueClaimPacketCreateRequest,
  WalletMessageType,
  type WalletResponse,
  WalletStatus
} from 'lib/shared/types';
import { getIntercom } from 'lib/store';

import { computePackId, limbsToBytes32 } from './crypto';
import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketExpiredError,
  ClaimPacketPayloadError,
  ClaimPacketSpentError,
  ClaimPacketStatusUnavailableError
} from './errors';
import { type BuiltCreateRedPacketResult, selectCandidateSlotOrder, toClaimPacketBackupHeader } from './lifecycle';
import { MAX_RED_PACKET_SLOTS } from './note-script-roots';
import { sanitizeClaimMemo } from './payload';
import { markClaimPacketSlotsObservedSpent, reconcileStoredClaimPackets } from './recovery';
import {
  checkPacketSlotStatuses,
  type ReconstructedPacketSlot,
  reconstructPacketSlotFromPayload,
  withClaimRpcClient
} from './transport';
import { isReclaimablePacketSlot } from './types';
import type {
  BuildClaimPacketCreateInput,
  ClaimPacketDistribution,
  ClaimPacketMode,
  ClaimPacketNetwork,
  IClaimPacketRecord,
  IClaimPacketSlotRecord,
  IConsumeClaimPacketLink,
  ParsedClaimLinkPayload,
  QueuedClaimPacketCreateResult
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
    const response = await withRequestTimeout<WalletResponse>(
      5_000,
      signal =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          void getIntercom()
            .request({ type: WalletMessageType.GetClaimPacketSyncHeightRequest }, { rejectOnDisconnect: true, signal })
            .then(resolve, reject);
        })
    );
    if (response.type === WalletMessageType.GetClaimPacketSyncHeightResponse) {
      return response.syncHeight;
    }
  } catch {
    // Non-fatal fallback when unlocked SW / offscreen client is unavailable.
  }
  return 0;
}

async function hasActiveOrCompletedLocalClaim(
  existingPack: IClaimPacketRecord | undefined,
  packId: string,
  noteIds: readonly string[]
): Promise<boolean> {
  const claimedSlot = existingPack?.slots.find(slot => slot.index === existingPack.claimedSlotIndex);
  if (claimedSlot?.status === 'claimed' && (existingPack?.role === 'claimed' || claimedSlot.txId !== undefined)) {
    return true;
  }
  for (const slot of existingPack?.slots ?? []) {
    if (slot.status === 'pending' && slot.txId) {
      const txRow = await Repo.transactions.get(slot.txId);
      if (txRow && (isLiveTransaction(txRow) || txRow.status === ITransactionStatus.Completed || holdsNotes(txRow))) {
        return true;
      }
    }
  }

  const packetNoteIds = new Set(noteIds.map(noteId => noteId.toLowerCase()));
  const receipt = await Repo.transactions
    .where('noteIds')
    .anyOfIgnoreCase([...packetNoteIds])
    .filter(row => {
      if (row.type !== 'consume' || row.status !== ITransactionStatus.Completed || row.restoredOutcomeUnconfirmed) {
        return false;
      }
      const claim = row.extraInputs?.claimPacketClaim;
      if (claim?.isReclaim) return false;
      const claimedPackId = claim?.packId ?? row.extraInputs?.claimPacketClaimedPackId;
      if (claimedPackId ? claimedPackId !== packId : row.displayMessage !== 'Red Packet claimed') return false;
      return (row.inputNoteIds ?? row.noteIds)?.some(noteId => packetNoteIds.has(noteId.toLowerCase())) ?? false;
    })
    .first();
  return receipt !== undefined;
}

async function resolvePacketSlotAvailability(
  reconstructedSlots: readonly ReconstructedPacketSlot[],
  createdAtBlock: number,
  existingPack: IClaimPacketRecord | undefined
): Promise<{ availability: ClaimPacketAvailability; slotIndices: number[] }> {
  const totalSlots = reconstructedSlots.length;
  const unavailable: ClaimPacketAvailability = { state: 'unavailable', remainingSlots: 0, totalSlots };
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
    return undefined;
  });

  if (statuses === undefined && process.env.MIDEN_USE_MOCK_CLIENT === 'true') {
    return {
      availability: { state: 'available', remainingSlots: totalSlots, totalSlots },
      slotIndices: reconstructedSlots.map(slot => slot.slotIndex)
    };
  }
  if (!statuses || !reconstructedSlots.every(slot => statuses.has(slot.noteId.toLowerCase()))) {
    return { availability: unavailable, slotIndices: [] };
  }

  const unspent = reconstructedSlots.filter(slot => !statuses.get(slot.noteId.toLowerCase())?.isSpent);
  const slotIndices = unspent
    .filter(slot => statuses.get(slot.noteId.toLowerCase())?.isCommitted)
    .map(slot => slot.slotIndex);
  if (slotIndices.length > 0) {
    return { availability: { state: 'available', remainingSlots: slotIndices.length, totalSlots }, slotIndices };
  }
  if (unspent.length > 0) return { availability: unavailable, slotIndices };

  const reclaimed = existingPack?.slots.some(slot => slot.status === 'reclaimed');
  return {
    availability: { state: reclaimed ? 'expired' : 'all-claimed', remainingSlots: 0, totalSlots },
    slotIndices
  };
}

export async function inspectClaimPacketAvailability(
  payload: ParsedClaimLinkPayload
): Promise<ClaimPacketAvailability> {
  const reconstructedSlots: ReconstructedPacketSlot[] = [];
  for (let i = 0; i < payload.slotCount; i++) {
    reconstructedSlots.push(await reconstructPacketSlotFromPayload(payload, i));
  }
  const noteIds = reconstructedSlots.map(s => s.noteId);
  const packId = await computePackId(noteIds);

  const existingPack = await Repo.claimPackets.get(packId);
  if (await hasActiveOrCompletedLocalClaim(existingPack, packId, noteIds)) {
    return { state: 'already-claimed', remainingSlots: 0, totalSlots: payload.slotCount };
  }

  const { availability } = await resolvePacketSlotAvailability(
    reconstructedSlots,
    payload.createdAtBlock,
    existingPack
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

export async function queueCreateRedPacketTransaction(
  params: QueueCreateRedPacketParams
): Promise<QueuedClaimPacketCreateResult> {
  const authorization = params.spendingLimitAuthorization;
  const request: QueueClaimPacketCreateRequest = {
    type: WalletMessageType.QueueClaimPacketCreateRequest,
    options: {
      txId: uuid(),
      delegateTransaction: params.delegateTransaction,
      spendingLimitAuthorization:
        authorization?.kind === 'usd'
          ? { ...authorization, usdAmount: authorization.usdAmount.toString() }
          : authorization
    },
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
  };
  const intercom = getIntercom();
  let response: WalletResponse | undefined;
  try {
    response = await intercom.request(request, { rejectOnDisconnect: true });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'Extension connection closed') throw error;
    // The extension intercom reconnects after losing the port.
    await new Promise(resolve => setTimeout(resolve, 1_200));
    try {
      response = await withRequestTimeout(30_000, signal =>
        intercom.request(request, { rejectOnDisconnect: true, signal })
      );
    } catch (retryError) {
      if (spendingLimitAssessmentFromError(retryError)) throw retryError;
      throw new ClaimPacketPayloadError(
        'Check Red Packets history before sending again. This packet may have been queued.'
      );
    }
  }
  if (response?.type !== WalletMessageType.QueueClaimPacketCreateResponse) {
    throw new ClaimPacketPayloadError('Failed to queue Red Packet transaction');
  }
  await triggerRedPacketTransactionProcessing();
  return response.result;
}

export async function queueBuiltRedPacket(
  params: BuildClaimPacketCreateInput,
  built: Omit<BuiltCreateRedPacketResult, 'secretBundle'>,
  options: Pick<QueueCreateRedPacketParams, 'delegateTransaction' | 'spendingLimitAuthorization'> & { txId?: string },
  saveSecret: () => Promise<void>
): Promise<QueuedClaimPacketCreateResult> {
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
    options.delegateTransaction ?? true
  );
  if (options.txId) tx.id = options.txId;
  tx.displayMessage = 'Sending Red Packet';
  tx.requestBytes = built.requestBytes;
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
    await Repo.claimPackets.add(packetRecord);
    await Repo.transactions.add(row);
    await Dexie.waitFor(saveSecret());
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
      await insert(await admitOutgoingTransaction(tx, spends, price, options.spendingLimitAuthorization, now));
    });
  }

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
  if (await hasActiveOrCompletedLocalClaim(existingPack, packId, noteIds)) {
    throw new ClaimPacketAlreadyClaimedError();
  }

  const { availability, slotIndices } = await resolvePacketSlotAvailability(
    reconstructedSlots,
    params.payload.createdAtBlock,
    existingPack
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

  const candidates = selectCandidateSlotOrder(params.payload, slotIndices);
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
  const resolvedDisplaySymbol = sanitizeClaimMemo(params.displaySymbol);
  const resolvedDisplayDecimals = params.displayDecimals;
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

  const intercom = getIntercom();
  try {
    await intercom.request(
      {
        type: WalletMessageType.StageEphemeralClaimSecretRequest,
        txId,
        secretBase64,
        ...(fallbackCandidates.length > 0 ? { fallbackCandidates } : {})
      },
      { rejectOnDisconnect: true }
    );
    await Repo.db.transaction('rw', [Repo.claimPackets, Repo.transactions], async () => {
      const currentPack = await Repo.claimPackets.get(packId);
      if (await hasActiveOrCompletedLocalClaim(currentPack, packId, noteIds))
        throw new ClaimPacketAlreadyClaimedError();
      await Repo.claimPackets.put(packetWithClaim(currentPack));
      await Repo.transactions.add(tx);
    });
  } catch (error) {
    await withRequestTimeout(2_000, async signal => {
      const deleteSecret = () =>
        intercom.request(
          { type: WalletMessageType.DeleteEphemeralClaimSecretRequest, txId },
          { rejectOnDisconnect: true, signal }
        );
      try {
        await deleteSecret();
      } catch {
        if (!isExtension() || signal.aborted) return;
        // The background port normally reconnects after one second.
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 1_200);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        if (!signal.aborted) await deleteSecret();
      }
    }).catch(() => {});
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

export { listPendingRedPacketReclaimPackIds };

const activeReclaimReadEndpoints = new Set<string>();

const findPendingReclaim = (packId: string) =>
  pendingRedPacketReclaims()
    .filter(row => reclaimPacketId(row) === packId)
    .first();

const pendingReclaimReply = (existing: ITransaction) => ({
  txId: existing.id,
  noteIds: existing.noteIds ?? (existing.noteId ? [existing.noteId] : [])
});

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

  const existingBeforeRead = await findPendingReclaim(packet.packId);
  if (existingBeforeRead) return pendingReclaimReply(existingBeforeRead);

  await reconcileStoredClaimPackets();
  const activePacket = (await Repo.claimPackets.get(packet.packId)) ?? packet;
  if (activePacket.reclaimHeight <= 0 || currentBlockHeight < activePacket.reclaimHeight) {
    throw new ClaimPacketPayloadError('Red Packet is not eligible for sender reclaim yet');
  }

  const candidates = activePacket.slots.filter(isReclaimablePacketSlot).slice(0, MAX_RED_PACKET_SLOTS);

  if (candidates.length === 0) {
    throw new ClaimPacketSpentError('No unclaimed Red Packet slots left to reclaim');
  }

  const expectedNetwork = activePacket.network === 'local' ? 'localnet' : activePacket.network;
  let endpoint: string | undefined;
  let networkName: string | undefined;
  try {
    endpoint = getEffectiveRpcUrl();
    networkName = getEffectiveNetworkName();
  } catch {
    endpoint = undefined;
  }
  if (networkName !== undefined && networkName !== expectedNetwork) {
    throw new ClaimPacketStatusUnavailableError();
  }
  const isCurrentEndpoint = (packetNetwork: IClaimPacketRecord['network'] = activePacket.network): boolean => {
    const targetNetwork = packetNetwork === 'local' ? 'localnet' : packetNetwork;
    try {
      const currentNetwork = getEffectiveNetworkName();
      if (currentNetwork !== targetNetwork) return false;
      if (endpoint === undefined) return true;
      return currentNetwork === networkName && getEffectiveRpcUrl() === endpoint;
    } catch {
      return false;
    }
  };
  if (endpoint && activeReclaimReadEndpoints.has(endpoint)) {
    throw new ClaimPacketStatusUnavailableError();
  }
  if (endpoint) activeReclaimReadEndpoints.add(endpoint);
  const checkableCandidates = candidates.filter(s => Boolean(s.nullifier));
  const read = withClaimRpcClient(rpcClient => {
    if (!isCurrentEndpoint()) throw new ClaimPacketStatusUnavailableError();
    return rpcClient && checkableCandidates.length > 0
      ? checkPacketSlotStatuses({
          slots: checkableCandidates.map(s => ({ noteId: s.noteId, nullifierHex: s.nullifier })),
          createdAtBlock: activePacket.createdAtBlock,
          rpcClient
        })
      : Promise.resolve(undefined);
  }).finally(() => {
    if (endpoint) activeReclaimReadEndpoints.delete(endpoint);
  });
  const liveStatuses = await withRpcTimeout(() => read, 'red packet reclaim availability', { retries: 0 });
  if (!isCurrentEndpoint()) {
    throw new ClaimPacketStatusUnavailableError();
  }
  const spentNoteIds =
    liveStatuses && liveStatuses.size > 0
      ? candidates.filter(s => liveStatuses.get(s.noteId.toLowerCase())?.isSpent === true).map(s => s.noteId)
      : [];
  const eligible =
    liveStatuses && liveStatuses.size > 0
      ? candidates.filter(s => !liveStatuses.get(s.noteId.toLowerCase())?.isSpent)
      : candidates;

  const eligibleNoteIds = new Set(eligible.map(slot => slot.noteId.toLowerCase()));
  const buildReclaimTx = (targetPacket: IClaimPacketRecord, targetSlots: readonly IClaimPacketSlotRecord[]) => {
    const reclaimLinks: IConsumeClaimPacketLink[] = targetSlots.map(slot => ({
      packId: targetPacket.packId,
      slotIndex: slot.index,
      noteId: slot.noteId,
      faucetId: targetPacket.faucetId,
      amount: slot.amount,
      ...(targetPacket.feeDustFaucetId && slot.feeDustAmount
        ? { feeDustFaucetId: targetPacket.feeDustFaucetId, feeDustAmount: slot.feeDustAmount }
        : {}),
      senderAccountId: targetPacket.senderAccountId,
      serialHex: slot.serialHex,
      digestHex: slot.digestHex,
      tag: slot.tag,
      createdAtBlock: targetPacket.createdAtBlock,
      reclaimHeight: targetPacket.reclaimHeight,
      isReclaim: true
    }));

    const tx = new ConsumeTransaction(
      params.accountId,
      targetSlots.map(slot => ({
        id: slot.noteId,
        faucetId: targetPacket.faucetId,
        amount: slot.amount,
        senderAddress: targetPacket.senderAccountId,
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
    return tx;
  };

  const result = await Repo.db.transaction('rw', [Repo.claimPackets, Repo.transactions], async () => {
    const pending = await findPendingReclaim(activePacket.packId);
    if (pending) return { existing: pending, spent: false, reply: undefined };
    const latestPacket = (await Repo.claimPackets.get(activePacket.packId)) ?? activePacket;
    if (!isCurrentEndpoint(latestPacket.network)) {
      throw new ClaimPacketStatusUnavailableError();
    }
    if (spentNoteIds.length > 0) {
      await markClaimPacketSlotsObservedSpent(activePacket.packId, spentNoteIds, { skipActiveReclaimCheck: true });
    }
    const stillEligible = latestPacket.slots
      .filter(slot => isReclaimablePacketSlot(slot) && eligibleNoteIds.has(slot.noteId.toLowerCase()))
      .slice(0, MAX_RED_PACKET_SLOTS);
    if (stillEligible.length === 0) {
      return { existing: undefined, spent: true, reply: undefined };
    }
    const tx = buildReclaimTx(latestPacket, stillEligible);
    await Repo.transactions.add(tx);
    return { existing: undefined, spent: false, reply: { txId: tx.id, noteIds: stillEligible.map(s => s.noteId) } };
  });
  if (result.existing) return pendingReclaimReply(result.existing);
  if (result.spent || !result.reply) {
    throw new ClaimPacketSpentError('No unclaimed Red Packet slots left to reclaim');
  }
  await triggerRedPacketTransactionProcessing();

  return result.reply;
}
