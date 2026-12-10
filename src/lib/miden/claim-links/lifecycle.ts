import {
  MidenClient,
  NoteAndArgs,
  NoteAndArgsArray,
  NoteArray,
  TransactionRequestBuilder,
  Word
} from '@miden-sdk/miden-sdk/lazy';

import { accountRefToSdk, feeAwareRequestBuilder, randomFeeSalt, walletAccountIdToSdk } from 'lib/miden/sdk/helpers';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';

import {
  bytesToHex,
  computePackId,
  generateMasterKey,
  hexToBytes,
  limbsToBytes32,
  normalizeAccountHex15,
  splitPacketAmount
} from './crypto';
import { setEphemeralClaimSecret } from './ephemeral-secrets';
import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketDelegationForbiddenError,
  ClaimPacketPayloadError,
  ClaimPacketSpentError
} from './errors';
import { MAX_RED_PACKET_SLOTS } from './note-script-roots';
import { DEFAULT_CLAIM_LINK_BASE_URL, encodeClaimLinkUrl, sanitizeClaimMemo } from './payload';
import { loadClaimPacketScript } from './script';
import { hex32ToWord, reconstructPacketSlotForReclaim, reconstructPacketSlotFromPayload } from './transport';
import type {
  ClaimPacketDistribution,
  ClaimPacketMode,
  ClaimPacketNetwork,
  ClaimPacketSecretBundle,
  IClaimPacketBackupHeader,
  IClaimPacketRecord,
  IClaimPacketSlotRecord,
  IConsumeClaimPacketLink,
  ParsedClaimLinkPayload
} from './types';

export interface BuildCreateRedPacketParams {
  client: MidenClient;
  senderAccountId: string;
  faucetId: string;
  totalAmount: bigint;
  slotCount: number;
  distribution: ClaimPacketDistribution;
  mode: ClaimPacketMode;
  network: ClaimPacketNetwork;
  createdAtBlock: number;
  reclaimHeight: number;
  feeDustFaucetId?: string;
  feeDustPerSlot?: bigint;
  memo?: string;
  displaySymbol?: string;
  displayDecimals?: number;
  baseUrl?: string;
  rng?: () => number;
  assertLive?: (step?: string) => void;
}

export interface BuiltCreateRedPacketResult {
  requestBytes: Uint8Array;
  approvedOutputNoteIds: string[];
  packetRecord: IClaimPacketRecord;
  secretBundle: ClaimPacketSecretBundle;
  shareUrls: string[];
}

export async function buildCreateRedPacketRequest(
  params: BuildCreateRedPacketParams
): Promise<BuiltCreateRedPacketResult> {
  const {
    client,
    senderAccountId,
    faucetId,
    totalAmount,
    slotCount,
    distribution,
    mode,
    network,
    createdAtBlock,
    reclaimHeight,
    memo,
    displaySymbol,
    displayDecimals,
    baseUrl = DEFAULT_CLAIM_LINK_BASE_URL,
    rng,
    assertLive
  } = params;

  if (!Number.isInteger(slotCount) || slotCount < 1 || slotCount > MAX_RED_PACKET_SLOTS) {
    throw new ClaimPacketPayloadError(`Red Packet recipient count must be 1..${MAX_RED_PACKET_SLOTS}`);
  }
  if (reclaimHeight < 0 || reclaimHeight > 0xffff_ffff) {
    throw new ClaimPacketPayloadError(`Invalid reclaimHeight: ${reclaimHeight}`);
  }

  await ensureSdkWasmReady();

  const senderHex = normalizeAccountHex15(
    senderAccountId.startsWith('0x') ? senderAccountId : walletAccountIdToSdk(senderAccountId).toString()
  );
  const faucetHex = normalizeAccountHex15(faucetId.startsWith('0x') ? faucetId : accountRefToSdk(faucetId).toString());

  let feeDustFaucetHex: string | undefined;
  let effectiveFeeDustPerSlot = params.feeDustPerSlot;
  if (params.feeDustFaucetId && effectiveFeeDustPerSlot !== undefined && effectiveFeeDustPerSlot > 0n) {
    const normalizedDust = normalizeAccountHex15(
      params.feeDustFaucetId.startsWith('0x')
        ? params.feeDustFaucetId
        : accountRefToSdk(params.feeDustFaucetId).toString()
    );
    if (normalizedDust !== faucetHex) {
      feeDustFaucetHex = normalizedDust;
    } else {
      // Sending native token already funds recipient claim fees in its single asset.
      effectiveFeeDustPerSlot = undefined;
    }
  } else {
    effectiveFeeDustPerSlot = undefined;
  }

  const amounts = splitPacketAmount(totalAmount, slotCount, distribution, rng);
  const equalSplit = amounts.every(a => a === amounts[0]);
  const safeMemo = sanitizeClaimMemo(memo);
  const slotKeys =
    mode === 'individual' ? Array.from({ length: slotCount }, () => generateMasterKey()) : [generateMasterKey()];

  const script = await loadClaimPacketScript();
  const senderAccount = await client.accounts.get(senderHex);
  assertLive?.('after loading sender account');

  const slots = [];
  for (let i = 0; i < slotCount; i++) {
    const slotScript = i === 0 ? script : await loadClaimPacketScript();
    const slotPayload: ParsedClaimLinkPayload =
      mode === 'individual'
        ? {
            version: 1,
            mode: 'individual',
            network,
            equalSplit: true,
            slotCount: 1,
            slotIndex: 0,
            createdAtBlock,
            reclaimHeight,
            senderAccountIdHex: senderHex,
            faucetIdHex: faucetHex,
            feeDustFaucetIdHex: feeDustFaucetHex,
            feeDustPerSlot: effectiveFeeDustPerSlot,
            amounts: [amounts[i]!],
            keyBytes: slotKeys[i]!,
            memo: safeMemo,
            previewSymbol: displaySymbol,
            previewDecimals: displayDecimals
          }
        : {
            version: 1,
            mode: 'group',
            network,
            equalSplit,
            slotCount,
            slotIndex: 0,
            createdAtBlock,
            reclaimHeight,
            senderAccountIdHex: senderHex,
            faucetIdHex: faucetHex,
            feeDustFaucetIdHex: feeDustFaucetHex,
            feeDustPerSlot: effectiveFeeDustPerSlot,
            amounts,
            keyBytes: slotKeys[0]!,
            memo: safeMemo,
            previewSymbol: displaySymbol,
            previewDecimals: displayDecimals
          };

    const reconstructed = await reconstructPacketSlotFromPayload(slotPayload, mode === 'individual' ? 0 : i, {
      script: slotScript,
      senderAccount: senderAccount ?? undefined
    });
    slots.push({ ...reconstructed, slotIndex: i });
  }

  const approvedOutputNoteIds = slots.map(s => s.noteId);
  const packId = await computePackId(approvedOutputNoteIds);
  const feeSalt = randomFeeSalt();
  const baseBuilder = await feeAwareRequestBuilder(client, senderHex, feeSalt);
  assertLive?.('after fee-aware create request builder');
  const request = baseBuilder.withOwnOutputNotes(new NoteArray(slots.map(s => s.note))).build();
  const requestBytes = request.serialize();
  const now = Date.now();

  const slotRecords: IClaimPacketSlotRecord[] = slots.map(s => ({
    index: s.slotIndex,
    noteId: s.noteId,
    nullifier: s.nullifierHex,
    serialHex: s.serialHex,
    digestHex: s.digestHex,
    tag: s.tag,
    amount: s.amount.toString(),
    ...(s.feeDustAmount !== undefined ? { feeDustAmount: s.feeDustAmount.toString() } : {}),
    status: 'pending'
  }));

  const packetRecord: IClaimPacketRecord = {
    packId,
    role: 'sent',
    mode,
    network,
    senderAccountId: senderHex,
    faucetId: faucetHex,
    totalAmount: totalAmount.toString(),
    ...(feeDustFaucetHex && effectiveFeeDustPerSlot !== undefined
      ? { feeDustFaucetId: feeDustFaucetHex, feeDustPerSlot: effectiveFeeDustPerSlot.toString() }
      : {}),
    slotCount,
    createdAtBlock,
    reclaimHeight,
    createdAt: now,
    updatedAt: now,
    ...(safeMemo ? { memo: safeMemo } : {}),
    ...(displaySymbol ? { displaySymbol } : {}),
    ...(displayDecimals !== undefined ? { displayDecimals } : {}),
    slots: slotRecords
  };

  const secretBundle: ClaimPacketSecretBundle = {
    packId,
    mode,
    network,
    createdAtBlock,
    reclaimHeight,
    senderAccountIdHex: senderHex,
    faucetIdHex: faucetHex,
    ...(feeDustFaucetHex && effectiveFeeDustPerSlot !== undefined
      ? { feeDustFaucetIdHex: feeDustFaucetHex, feeDustPerSlot: effectiveFeeDustPerSlot.toString() }
      : {}),
    amounts: amounts.map(a => a.toString()),
    slotKeysHex: slotKeys.map(bytesToHex),
    ...(safeMemo ? { memo: safeMemo } : {}),
    ...(displaySymbol ? { displaySymbol } : {}),
    ...(displayDecimals !== undefined ? { displayDecimals } : {}),
    createdAt: now
  };

  const shareUrls = buildShareUrlsForSecretBundle(secretBundle, baseUrl);

  return {
    requestBytes,
    approvedOutputNoteIds,
    packetRecord,
    secretBundle,
    shareUrls
  };
}

export function buildShareUrlsForSecretBundle(
  bundle: ClaimPacketSecretBundle,
  baseUrl = DEFAULT_CLAIM_LINK_BASE_URL
): string[] {
  const amounts = bundle.amounts.map(a => BigInt(a));

  if (bundle.mode === 'individual') {
    if (bundle.slotKeysHex.length !== amounts.length) {
      throw new ClaimPacketPayloadError('Individual secret bundle slotKeysHex length must match amounts length');
    }
    return bundle.slotKeysHex.map((keyHex, i) =>
      encodeClaimLinkUrl(
        {
          mode: 'individual',
          network: bundle.network,
          slotCount: 1,
          slotIndex: 0,
          createdAtBlock: bundle.createdAtBlock,
          reclaimHeight: bundle.reclaimHeight,
          senderAccountIdHex: bundle.senderAccountIdHex,
          faucetIdHex: bundle.faucetIdHex,
          feeDustFaucetIdHex: bundle.feeDustFaucetIdHex,
          feeDustPerSlot: bundle.feeDustPerSlot ? BigInt(bundle.feeDustPerSlot) : undefined,
          amounts: [amounts[i]!],
          keyBytes: hexToBytes(keyHex),
          memo: bundle.memo,
          previewSymbol: bundle.displaySymbol,
          previewDecimals: bundle.displayDecimals
        },
        baseUrl
      )
    );
  }

  const groupKeyHex = bundle.slotKeysHex[0];
  if (!groupKeyHex) {
    throw new ClaimPacketPayloadError('Group secret bundle is missing slotKeysHex[0]');
  }
  return [
    encodeClaimLinkUrl(
      {
        mode: 'group',
        network: bundle.network,
        slotCount: amounts.length,
        slotIndex: 0,
        createdAtBlock: bundle.createdAtBlock,
        reclaimHeight: bundle.reclaimHeight,
        senderAccountIdHex: bundle.senderAccountIdHex,
        faucetIdHex: bundle.faucetIdHex,
        feeDustFaucetIdHex: bundle.feeDustFaucetIdHex,
        feeDustPerSlot: bundle.feeDustPerSlot ? BigInt(bundle.feeDustPerSlot) : undefined,
        amounts,
        keyBytes: hexToBytes(groupKeyHex),
        memo: bundle.memo,
        previewSymbol: bundle.displaySymbol,
        previewDecimals: bundle.displayDecimals
      },
      baseUrl
    )
  ];
}

export function selectCandidateSlotOrder(
  payload: ParsedClaimLinkPayload,
  unclaimedIndices: readonly number[],
  rng: () => number = Math.random
): number[] {
  if (payload.mode === 'individual') {
    return unclaimedIndices.includes(payload.slotIndex) ? [payload.slotIndex] : [];
  }
  // Fisher-Yates shuffle on unclaimed indices so concurrent group claimers spread across slots and retry cleanly.
  const pool = [...unclaimedIndices];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }
  return pool;
}

export interface BuildClaimPacketSlotRequestParams {
  payload: ParsedClaimLinkPayload;
  candidateSlotIndices: readonly number[];
  alreadyClaimedPack?: boolean;
  delegateTransaction?: boolean;
  ephemeralTokenId?: string;
  client?: MidenClient;
  accountId?: string;
}

/**
 * Picks an unclaimed slot, prepares `TransactionRequest` with `NOTE_ARG = secretWord`
 * (using `feeAwareRequestBuilder` when `client` & `accountId` are passed so Guardian
 * accounts work cleanly), enforces `delegateTransaction === false`, and optionally stages
 * the secret in memory.
 */
export async function buildClaimPacketSlotRequest(params: BuildClaimPacketSlotRequestParams): Promise<{
  slotIndex: number;
  noteId: string;
  nullifierHex: string;
  serialHex: string;
  digestHex: string;
  tag: number;
  amount: bigint;
  feeDustAmount?: bigint;
  requestBytes: Uint8Array;
  secretWordBytes32: Uint8Array;
}> {
  if (params.delegateTransaction === true) {
    throw new ClaimPacketDelegationForbiddenError();
  }
  if (params.alreadyClaimedPack) {
    throw new ClaimPacketAlreadyClaimedError();
  }
  if (params.candidateSlotIndices.length === 0) {
    throw new ClaimPacketSpentError();
  }

  await ensureSdkWasmReady();
  let lastError: unknown;

  for (const slotIndex of params.candidateSlotIndices) {
    try {
      const reconstructed = await reconstructPacketSlotFromPayload(params.payload, slotIndex);
      if (!reconstructed.secretWord) {
        throw new ClaimPacketPayloadError('Derived slot material lacked secretWord');
      }

      const u64s = reconstructed.secretWord.toU64s();
      const secretWordBytes32 = limbsToBytes32([u64s[0] ?? 0n, u64s[1] ?? 0n, u64s[2] ?? 0n, u64s[3] ?? 0n]);
      let request: ReturnType<TransactionRequestBuilder['build']>;
      try {
        const builder =
          params.client && params.accountId
            ? await feeAwareRequestBuilder(
                params.client,
                walletAccountIdToSdk(params.accountId).toString(),
                randomFeeSalt()
              )
            : new TransactionRequestBuilder();
        const agedBuilder =
          typeof builder.withExpirationDelta === 'function' ? builder.withExpirationDelta(180) : builder;

        // Read `secretWord` limbs before `new NoteAndArgs(...)` moves WASM ownership of the `Word`.
        request = agedBuilder
          .withInputNotes(new NoteAndArgsArray([new NoteAndArgs(reconstructed.note, reconstructed.secretWord)]))
          .build();
      } catch (buildError) {
        secretWordBytes32.fill(0);
        throw buildError;
      }

      if (params.ephemeralTokenId) {
        setEphemeralClaimSecret(params.ephemeralTokenId, secretWordBytes32);
      }

      return {
        slotIndex,
        noteId: reconstructed.noteId,
        nullifierHex: reconstructed.nullifierHex,
        serialHex: reconstructed.serialHex,
        digestHex: reconstructed.digestHex,
        tag: reconstructed.tag,
        amount: reconstructed.amount,
        feeDustAmount: reconstructed.feeDustAmount,
        requestBytes: request.serialize(),
        secretWordBytes32
      };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new ClaimPacketSpentError();
}

/**
 * Rebuilds a consume TransactionRequest strictly in memory right before transaction submission
 * (so secret NOTE_ARG bytes never land in Dexie or encrypted backups).
 */
export async function buildConsumeClaimRequestFromLink(params: {
  client?: MidenClient;
  accountId?: string;
  slots: readonly IConsumeClaimPacketLink[];
  secretWordBytes32?: Uint8Array;
  assertLive?: (step?: string) => void;
}): Promise<Uint8Array> {
  if (params.slots.length === 0) {
    throw new ClaimPacketPayloadError('Cannot build consume request with zero claimPacket slots');
  }
  await ensureSdkWasmReady();
  const noteAndArgs: NoteAndArgs[] = [];
  const isReclaim = params.slots.every(s => s.isReclaim === true);
  if (!isReclaim && !params.secretWordBytes32) {
    throw new ClaimPacketPayloadError('Missing ephemeral claim secret for secret claim transaction');
  }

  const secretHex = isReclaim ? undefined : bytesToHex(params.secretWordBytes32!);
  for (const link of params.slots) {
    const reconstructed = await reconstructPacketSlotForReclaim({
      slot: {
        index: link.slotIndex,
        serialHex: link.serialHex,
        digestHex: link.digestHex,
        tag: link.tag,
        amount: link.amount,
        feeDustAmount: link.feeDustAmount
      },
      senderAccountId: link.senderAccountId,
      faucetId: link.faucetId,
      feeDustFaucetId: link.feeDustFaucetId,
      reclaimHeight: link.reclaimHeight
    });
    // Construct a fresh `Word` per slot because `new NoteAndArgs(...)` moves WASM ownership.
    const noteArgWord = isReclaim ? new Word(BigUint64Array.from([0n, 0n, 0n, 0n])) : hex32ToWord(secretHex!);
    noteAndArgs.push(new NoteAndArgs(reconstructed.note, noteArgWord));
  }

  const builder =
    params.client && params.accountId
      ? await feeAwareRequestBuilder(params.client, walletAccountIdToSdk(params.accountId).toString(), randomFeeSalt())
      : new TransactionRequestBuilder();
  params.assertLive?.('after fee-aware consume request builder');
  const agedBuilder = typeof builder.withExpirationDelta === 'function' ? builder.withExpirationDelta(180) : builder;
  const tolerantBuilder =
    isReclaim && typeof agedBuilder.ignoreInvalidInputNotes === 'function'
      ? agedBuilder.ignoreInvalidInputNotes()
      : agedBuilder;

  return tolerantBuilder.withInputNotes(new NoteAndArgsArray(noteAndArgs)).build().serialize();
}

/**
 * Builds a permissionless batch reclaim `TransactionRequest` using `ZERO_WORD` as
 * `NOTE_ARG` for any expired unclaimed slots. Does NOT require Vault secret `$K`.
 */
export async function buildReclaimPacketRequest(params: {
  packet: IClaimPacketRecord;
  currentBlockHeight: number;
  maxBatch?: number;
  client?: MidenClient;
  accountId?: string;
}): Promise<{
  slotIndices: number[];
  noteIds: string[];
  requestBytes: Uint8Array;
}> {
  const { packet, currentBlockHeight, maxBatch = MAX_RED_PACKET_SLOTS } = params;
  if (packet.reclaimHeight <= 0 || currentBlockHeight < packet.reclaimHeight) {
    throw new ClaimPacketPayloadError('Red Packet is not eligible for sender reclaim at current block height');
  }

  const eligibleSlots = packet.slots
    .filter(s => s.status === 'unclaimed' || s.status === 'expired' || s.status === 'pending')
    .slice(0, maxBatch);

  if (eligibleSlots.length === 0) {
    throw new ClaimPacketSpentError('No unclaimed Red Packet slots left to reclaim');
  }

  await ensureSdkWasmReady();
  const noteAndArgs: NoteAndArgs[] = [];
  const noteIds: string[] = [];

  for (let i = 0; i < eligibleSlots.length; i++) {
    const slot = eligibleSlots[i]!;
    const reconstructed = await reconstructPacketSlotForReclaim({
      slot,
      senderAccountId: packet.senderAccountId,
      faucetId: packet.faucetId,
      feeDustFaucetId: packet.feeDustFaucetId,
      reclaimHeight: packet.reclaimHeight
    });
    noteIds.push(reconstructed.noteId);
    // Construct a fresh `Word` per slot because `new NoteAndArgs(...)` moves WASM ownership.
    noteAndArgs.push(new NoteAndArgs(reconstructed.note, new Word(BigUint64Array.from([0n, 0n, 0n, 0n]))));
  }

  const builder =
    params.client && params.accountId
      ? await feeAwareRequestBuilder(params.client, walletAccountIdToSdk(params.accountId).toString(), randomFeeSalt())
      : new TransactionRequestBuilder();
  params.assertLive?.('after fee-aware consume request builder');
  const agedBuilder = typeof builder.withExpirationDelta === 'function' ? builder.withExpirationDelta(180) : builder;
  const tolerantBuilder =
    typeof agedBuilder.ignoreInvalidInputNotes === 'function' ? agedBuilder.ignoreInvalidInputNotes() : agedBuilder;

  const request = tolerantBuilder.withInputNotes(new NoteAndArgsArray(noteAndArgs)).build();

  return {
    slotIndices: eligibleSlots.map(s => s.index),
    noteIds,
    requestBytes: request.serialize()
  };
}

/** Projects a bounded non-secret backup header (<160B) for `ISendExtraInputs.claimPacket`. */
export function toClaimPacketBackupHeader(record: IClaimPacketRecord): IClaimPacketBackupHeader {
  return {
    packId: record.packId,
    mode: record.mode,
    slotCount: record.slotCount,
    reclaimHeight: record.reclaimHeight,
    faucetId: record.faucetId,
    totalAmount: record.totalAmount,
    ...(record.feeDustFaucetId && record.feeDustPerSlot
      ? { feeDustFaucetId: record.feeDustFaucetId, feeDustPerSlot: record.feeDustPerSlot }
      : {}),
    ...(record.memo ? { memo: record.memo.slice(0, 40) } : {})
  };
}
