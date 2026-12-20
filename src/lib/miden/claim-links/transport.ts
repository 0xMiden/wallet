import {
  Account,
  Felt,
  FeltArray,
  FungibleAsset,
  InputNote,
  MidenClient,
  Note,
  NoteAssets,
  NoteDetails,
  NoteFile,
  NoteId,
  type NoteInclusionProof,
  NoteMetadata,
  NoteRecipient,
  NoteScript,
  NoteStorage,
  NoteTag,
  NoteType,
  Poseidon2,
  RpcClient,
  Word
} from '@miden-sdk/miden-sdk/lazy';

import { accountRefToSdk, resolveHeldFungibleAsset, walletAccountIdToSdk } from 'lib/miden/sdk/helpers';
import { rethrowTrapOrKill } from 'lib/miden/sdk/sdk-error-code';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';
import { readWithOwnRpcClient } from 'lib/usdcx/rpc-client';

import { deriveSlotMaterial, normalizeAccountHex15 } from './crypto';
import { ClaimPacketStatusUnavailableError } from './errors';
import { loadClaimPacketScript } from './script';
import type { ClaimPacketNetwork, IClaimPacketRecord, IClaimPacketSlotRecord, ParsedClaimLinkPayload } from './types';

export interface ReconstructedPacketSlot {
  slotIndex: number;
  note: Note;
  noteId: string;
  nullifierHex: string;
  serialHex: string;
  digestHex: string;
  tag: number;
  amount: bigint;
  feeDustAmount?: bigint;
  secretWord?: Word;
}

export interface SlotStatusCheckResult {
  noteId: string;
  nullifierHex: string;
  isCommitted: boolean;
  spentAtBlock?: number;
  isSpent: boolean;
}

export type ClaimHistorySpentLookup = (
  nullifiers: readonly string[],
  createdAtBlock: number
) => Promise<Map<string, number>>;
const unsettledHistoryReads = new Map<string, number>();
const MAX_UNSETTLED_HISTORY_READS = 2;

export function createClaimHistorySpentLookup(network: ClaimPacketNetwork): ClaimHistorySpentLookup | undefined {
  if (process.env.MIDEN_USE_MOCK_CLIENT === 'true') return undefined;
  const networkName = network === 'local' ? 'localnet' : network;
  const rpcUrl = getEffectiveRpcUrl();

  return async (nullifiers, createdAtBlock) => {
    if (nullifiers.length === 0) return new Map();
    try {
      await ensureSdkWasmReady();
      const updates = await withRpcTimeout(() => {
        if (getEffectiveNetworkName() !== networkName || getEffectiveRpcUrl() !== rpcUrl) {
          throw new Error('Claim packet history network changed');
        }
        const active = unsettledHistoryReads.get(rpcUrl) ?? 0;
        if (active >= MAX_UNSETTLED_HISTORY_READS)
          throw new Error('Previous claim packet history reads are still active');

        // The timeout ends the wait. Only native settlement releases capacity.
        unsettledHistoryReads.set(rpcUrl, active + 1);
        const settled = () => {
          const remaining = (unsettledHistoryReads.get(rpcUrl) ?? 1) - 1;
          if (remaining > 0) unsettledHistoryReads.set(rpcUrl, remaining);
          else unsettledHistoryReads.delete(rpcUrl);
        };
        try {
          const pending = readWithOwnRpcClient(rpc =>
            rpc.getNullifierCommitHeights(
              nullifiers.map(hex => Word.fromHex(hex)),
              Math.max(0, createdAtBlock - 1)
            )
          );
          void pending.then(settled, settled);
          return pending;
        } catch (error) {
          settled();
          throw error;
        }
      }, 'claim history nullifiers');
      return spentNullifierHeights(updates);
    } catch {
      return new Map();
    }
  };
}

function buildWordFromLimbs(limbs: readonly [bigint, bigint, bigint, bigint]): Word {
  return new Word(BigUint64Array.from([...limbs]));
}

export function wordToHex32(word: Word): string {
  return word.toHex().toLowerCase();
}

function buildPacketAssets(
  senderAccount: Account | undefined,
  faucetIdRef: string,
  amount: bigint,
  feeDustFaucetIdRef?: string,
  feeDustAmount?: bigint
): FungibleAsset[] {
  const assets: FungibleAsset[] = [
    senderAccount
      ? resolveHeldFungibleAsset(senderAccount, faucetIdRef, amount)
      : new FungibleAsset(accountRefToSdk(faucetIdRef), amount)
  ];

  if (feeDustFaucetIdRef && feeDustAmount !== undefined && feeDustAmount > 0n) {
    const mainHex = normalizeAccountHex15(accountRefToSdk(faucetIdRef).toString());
    const dustHex = normalizeAccountHex15(accountRefToSdk(feeDustFaucetIdRef).toString());
    if (mainHex !== dustHex) {
      assets.push(
        senderAccount
          ? resolveHeldFungibleAsset(senderAccount, feeDustFaucetIdRef, feeDustAmount)
          : new FungibleAsset(accountRefToSdk(feeDustFaucetIdRef), feeDustAmount)
      );
    }
  }

  return assets;
}

/**
 * Builds the deterministic Private Note & NoteStorage shared across Create, Claim,
 * and Reclaim paths so asset ordering, fee-dust deduplication, and SDK address
 * coercion stay byte-identical.
 */
function buildPacketNote(params: {
  slotIndex: number;
  serialWord: Word;
  digestWord: Word;
  tag: number;
  senderAccountId: string;
  faucetId: string;
  amount: bigint;
  feeDustFaucetId?: string;
  feeDustAmount?: bigint;
  reclaimHeight: number;
  script: NoteScript;
  senderAccount?: Account;
  secretWord?: Word;
}): ReconstructedPacketSlot {
  const storage = new NoteStorage(
    new FeltArray([...params.digestWord.toFelts(), new Felt(BigInt(params.reclaimHeight))])
  );
  const assets = buildPacketAssets(
    params.senderAccount,
    params.faucetId,
    params.amount,
    params.feeDustFaucetId,
    params.feeDustAmount
  );

  const note = new Note(
    new NoteAssets(assets),
    new NoteMetadata(walletAccountIdToSdk(params.senderAccountId), NoteType.Private, new NoteTag(params.tag)),
    new NoteRecipient(params.serialWord, params.script, storage)
  );

  return {
    slotIndex: params.slotIndex,
    note,
    noteId: note.id().toString().toLowerCase(),
    nullifierHex: wordToHex32(note.nullifier()),
    serialHex: wordToHex32(params.serialWord),
    digestHex: wordToHex32(params.digestWord),
    tag: params.tag,
    amount: params.amount,
    feeDustAmount: params.feeDustAmount,
    ...(params.secretWord ? { secretWord: params.secretWord } : {})
  };
}

/**
 * Reconstructs the deterministic private Red Packet note for a single slot from
 * the decoded `#v=1&p=...` link payload + slotIndex.
 */
export async function reconstructPacketSlotFromPayload(
  payload: ParsedClaimLinkPayload,
  slotIndex: number,
  options?: { script?: NoteScript; senderAccount?: Account; assertLive?: (step?: string) => void }
): Promise<ReconstructedPacketSlot> {
  await ensureSdkWasmReady();
  const material = await deriveSlotMaterial(payload.keyBytes, slotIndex);
  const amount = payload.amounts[slotIndex];
  if (amount === undefined) {
    throw new Error(`Missing amount for slot ${slotIndex}`);
  }

  const script = options?.script ?? (await loadClaimPacketScript());
  options?.assertLive?.('before constructing claim packet output');
  const secretWord = buildWordFromLimbs(material.secretLimbs);
  const serialWord = buildWordFromLimbs(material.serialLimbs);
  const digestWord = Poseidon2.hashElements(new FeltArray(secretWord.toFelts()));

  return buildPacketNote({
    slotIndex,
    serialWord,
    digestWord,
    tag: material.tag,
    senderAccountId: payload.senderAccountIdHex,
    faucetId: payload.faucetIdHex,
    amount,
    feeDustFaucetId: payload.feeDustFaucetIdHex,
    feeDustAmount: payload.feeDustPerSlot,
    reclaimHeight: payload.reclaimHeight,
    script,
    senderAccount: options?.senderAccount,
    secretWord
  });
}

/**
 * Reconstructs an unclaimed expired packet note strictly from non-secret Dexie
 * metadata (without `$K` or Vault secret) for permissionless sender reclaim.
 */
export async function reconstructPacketSlotForReclaim(params: {
  slot: Pick<IClaimPacketSlotRecord, 'index' | 'serialHex' | 'digestHex' | 'tag' | 'amount' | 'feeDustAmount'>;
  senderAccountId: string;
  faucetId: string;
  feeDustFaucetId?: string;
  reclaimHeight: number;
  script?: NoteScript;
  assertLive?: (step?: string) => void;
}): Promise<ReconstructedPacketSlot> {
  await ensureSdkWasmReady();
  const script = params.script ?? (await loadClaimPacketScript());
  params.assertLive?.('before constructing claim packet input');
  const serialWord = Word.fromHex(params.slot.serialHex);
  const digestWord = Word.fromHex(params.slot.digestHex);
  const amount = BigInt(params.slot.amount);
  const feeDustAmount = params.slot.feeDustAmount ? BigInt(params.slot.feeDustAmount) : undefined;

  return buildPacketNote({
    slotIndex: params.slot.index,
    serialWord,
    digestWord,
    tag: params.slot.tag,
    senderAccountId: params.senderAccountId,
    faucetId: params.faucetId,
    amount,
    feeDustFaucetId: params.feeDustFaucetId,
    feeDustAmount,
    reclaimHeight: params.reclaimHeight,
    script
  });
}

/**
 * Awaits SDK WASM initialization before allocating a fresh RPC client and frees it
 * once `read` settles, falling back to `undefined` when mock mode is enabled or
 * client initialization is unavailable.
 */
export async function withClaimRpcClient<T>(read: (rpcClient: RpcClient | undefined) => Promise<T>): Promise<T> {
  if (process.env.MIDEN_USE_MOCK_CLIENT === 'true') {
    return read(undefined);
  }
  let readStarted = false;
  try {
    await ensureSdkWasmReady();
    return await readWithOwnRpcClient(rpc => {
      readStarted = true;
      return read(rpc);
    });
  } catch (error) {
    if (readStarted) throw error;
    console.warn('[claim-links] Proceeding without direct RpcClient:', error);
    return read(undefined);
  }
}

/**
 * Checks nullifier spent status and note inclusion via RPC in batch, returning an
 * empty map when `rpcClient` is unavailable. Recipient checks can distinguish a nullifier query failure.
 */
export async function checkPacketSlotStatuses(params: {
  slots: readonly { noteId: string; nullifierHex: string }[];
  createdAtBlock: number;
  rpcClient?: RpcClient;
  requireNullifierStatus?: boolean;
}): Promise<Map<string, SlotStatusCheckResult>> {
  const { slots, createdAtBlock, rpcClient } = params;
  const results = new Map<string, SlotStatusCheckResult>();
  if (slots.length === 0 || !rpcClient) return results;

  await ensureSdkWasmReady();

  const nullifierWords = slots.map(s => Word.fromHex(s.nullifierHex));
  const noteIds = slots.map(s => NoteId.fromHex(s.noteId));
  const scanFrom = Math.max(0, createdAtBlock - 1);

  let nullifierUpdates: Awaited<ReturnType<RpcClient['getNullifierCommitHeights']>>;
  try {
    nullifierUpdates = await rpcClient.getNullifierCommitHeights(nullifierWords, scanFrom);
  } catch {
    if (params.requireNullifierStatus) throw new ClaimPacketStatusUnavailableError();
    return results;
  }
  const fetchedNotes = await rpcClient.getNotesById(noteIds).catch(() => []);

  const spentByNullifier = spentNullifierHeights(nullifierUpdates);
  const committedNoteIds = new Set<string>();
  for (const fetched of fetchedNotes) {
    committedNoteIds.add(fetched.noteId.toString().toLowerCase());
  }

  for (const slot of slots) {
    const id = slot.noteId.toLowerCase();
    const nullifierHex = slot.nullifierHex.toLowerCase();
    const spentAtBlock = spentByNullifier.get(nullifierHex);
    results.set(id, {
      noteId: id,
      nullifierHex,
      isCommitted: committedNoteIds.has(id) || spentAtBlock !== undefined,
      spentAtBlock,
      isSpent: spentAtBlock !== undefined
    });
  }

  return results;
}

const activeShareReadEndpoints = new Set<string>();

export async function listClaimablePacketSlotIndices(
  packet: Pick<IClaimPacketRecord, 'network' | 'createdAtBlock' | 'slots'>
): Promise<number[] | undefined> {
  const networkName = packet.network === 'local' ? 'localnet' : packet.network;
  if (getEffectiveNetworkName() !== networkName) return undefined;

  const slots = packet.slots.filter(slot => slot.status !== 'claimed' && slot.status !== 'reclaimed');
  if (slots.length === 0) return [];
  if (process.env.MIDEN_USE_MOCK_CLIENT === 'true') return slots.map(slot => slot.index);

  const endpoint = getEffectiveRpcUrl();
  if (activeShareReadEndpoints.has(endpoint)) return undefined;
  activeShareReadEndpoints.add(endpoint);

  // Keep one native read in flight per endpoint, including after the UI timeout.
  const isCurrentEndpoint = () => getEffectiveNetworkName() === networkName && getEffectiveRpcUrl() === endpoint;
  const read = withClaimRpcClient(rpcClient => {
    if (!isCurrentEndpoint()) throw new ClaimPacketStatusUnavailableError();
    return checkPacketSlotStatuses({
      rpcClient,
      slots: slots.map(slot => ({ noteId: slot.noteId, nullifierHex: slot.nullifier })),
      createdAtBlock: packet.createdAtBlock,
      requireNullifierStatus: true
    });
  }).finally(() => activeShareReadEndpoints.delete(endpoint));

  try {
    const statuses = await withRpcTimeout(() => read, 'red packet share availability', { retries: 0 });
    if (!isCurrentEndpoint() || !slots.every(slot => statuses.has(slot.noteId.toLowerCase()))) {
      return undefined;
    }

    return slots.flatMap(slot => {
      const status = statuses.get(slot.noteId.toLowerCase());
      return status?.isCommitted && !status.isSpent ? [slot.index] : [];
    });
  } catch {
    return undefined;
  }
}

function spentNullifierHeights(
  updates: Awaited<ReturnType<RpcClient['getNullifierCommitHeights']>>
): Map<string, number> {
  const heights = new Map<string, number>();
  for (const update of updates) {
    const u = update as unknown as {
      nullifier?: Word | (() => Word);
      blockNum?: number | (() => number);
      block_num?: number;
    };
    const nullifierWord = typeof u.nullifier === 'function' ? u.nullifier() : u.nullifier;
    const hex = nullifierWord ? nullifierWord.toHex().toLowerCase() : undefined;
    const height =
      typeof u.blockNum === 'function' ? u.blockNum() : typeof u.blockNum === 'number' ? u.blockNum : u.block_num;
    if (hex && typeof height === 'number') heights.set(hex, height);
  }
  return heights;
}

/**
 * Ensures the reconstructed private note + its chain inclusion proof are
 * imported into `client` so a subsequent `TransactionRequest` can consume it.
 */
export async function importReconstructedPacketNote(params: {
  client: MidenClient;
  reconstructed: ReconstructedPacketSlot;
  createdAtBlock: number;
  rpcClient?: RpcClient;
  assertLive?: (step?: string) => void;
  opId?: string;
}): Promise<boolean> {
  const { client, reconstructed, createdAtBlock, rpcClient, assertLive, opId } = params;
  await ensureSdkWasmReady();

  let inclusionProof: NoteInclusionProof | undefined;
  if (rpcClient) {
    try {
      const fetchedList = await withRpcTimeout(
        () => rpcClient.getNotesById([NoteId.fromHex(reconstructed.noteId)]),
        'importReconstructedPacketNote.getNotesById',
        { retries: 0 }
      );
      inclusionProof = fetchedList[0]?.inclusionProof;
    } catch (err) {
      rethrowTrapOrKill(err);
      // Fall back to expected note hint below.
    }
  }

  assertLive?.('before importing reconstructed claim packet note');
  // Keep reconstructed.note unconsumed until one NoteFile is constructed so client.notes.import runs once.
  const noteFile = inclusionProof
    ? NoteFile.fromInputNote(InputNote.authenticated(reconstructed.note, inclusionProof))
    : NoteFile.fromExpectedNote(
        new NoteDetails(reconstructed.note.assets(), reconstructed.note.recipient()),
        new NoteTag(reconstructed.tag),
        Math.max(0, createdAtBlock - 1)
      );
  let primaryError = false;
  try {
    if (noteFile.noteType() !== 'NoteId') {
      const rpcUrl = getEffectiveRpcUrl();
      const bytes = noteFile.serialize();
      const [{ retainIncomingNotes }, { WalletStorageUnavailableError }] = await Promise.all([
        import('lib/miden/sdk/storage-recovery-bridge'),
        import('lib/miden/storage-health')
      ]);
      assertLive?.('before journaling reconstructed claim packet note');
      try {
        await retainIncomingNotes({ notes: [bytes] }, rpcUrl, opId);
      } catch (error) {
        rethrowTrapOrKill(error);
        if (error instanceof WalletStorageUnavailableError) throw error;
        throw new WalletStorageUnavailableError({ cause: error });
      }
      assertLive?.('after journaling reconstructed claim packet note');
    }
    await client.notes.import(noteFile);
    return true;
  } catch (error) {
    primaryError = true;
    throw error;
  } finally {
    try {
      noteFile.free();
    } catch (cleanupError) {
      if (!primaryError && cleanupError instanceof WebAssembly.RuntimeError) throw cleanupError;
      // Preserve the primary result or error; callers rely on hold checks for traps.
    }
  }
}
