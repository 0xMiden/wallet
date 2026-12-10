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
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { readWithOwnRpcClient } from 'lib/usdcx/rpc-client';

import { bytes32ToLimbs, deriveSlotMaterial, limbsToBytes32, normalizeAccountHex15 } from './crypto';
import { loadClaimPacketScript } from './script';
import type { IClaimPacketSlotRecord, ParsedClaimLinkPayload } from './types';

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

function buildWordFromLimbs(limbs: readonly [bigint, bigint, bigint, bigint]): Word {
  return new Word(BigUint64Array.from([...limbs]));
}

export function wordToHex32(word: Word): string {
  return word.toHex().toLowerCase();
}

export function limbsToHex32(limbs: readonly [bigint, bigint, bigint, bigint]): string {
  const bytes = limbsToBytes32(limbs);
  let out = '0x';
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

export function hex32ToWord(hex: string): Word {
  const clean = (hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex).toLowerCase();
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return buildWordFromLimbs(bytes32ToLimbs(bytes));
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
  options?: { script?: NoteScript; senderAccount?: Account }
): Promise<ReconstructedPacketSlot> {
  await ensureSdkWasmReady();
  const material = await deriveSlotMaterial(payload.keyBytes, slotIndex);
  const amount = payload.amounts[slotIndex];
  if (amount === undefined) {
    throw new Error(`Missing amount for slot ${slotIndex}`);
  }

  const secretWord = buildWordFromLimbs(material.secretLimbs);
  const serialWord = buildWordFromLimbs(material.serialLimbs);
  const digestWord = Poseidon2.hashElements(new FeltArray(secretWord.toFelts()));
  const script = options?.script ?? (await loadClaimPacketScript());

  const built = buildPacketNote({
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

  return {
    ...built,
    serialHex: limbsToHex32(material.serialLimbs)
  };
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
}): Promise<ReconstructedPacketSlot> {
  await ensureSdkWasmReady();
  const script = params.script ?? (await loadClaimPacketScript());
  const serialWord = hex32ToWord(params.slot.serialHex);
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
 * Checks nullifier spent status and note inclusion via RPC in batch, falling
 * back gracefully when `rpcClient` is unavailable (e.g. MockClient tests).
 */
export async function checkPacketSlotStatuses(params: {
  slots: readonly { noteId: string; nullifierHex: string }[];
  createdAtBlock: number;
  rpcClient?: RpcClient;
}): Promise<Map<string, SlotStatusCheckResult>> {
  const { slots, createdAtBlock, rpcClient } = params;
  const results = new Map<string, SlotStatusCheckResult>();
  if (slots.length === 0) return results;

  await ensureSdkWasmReady();

  if (!rpcClient) {
    for (const slot of slots) {
      results.set(slot.noteId.toLowerCase(), {
        noteId: slot.noteId.toLowerCase(),
        nullifierHex: slot.nullifierHex.toLowerCase(),
        isCommitted: false,
        isSpent: false
      });
    }
    return results;
  }

  const nullifierWords = slots.map(s => Word.fromHex(s.nullifierHex));
  const noteIds = slots.map(s => NoteId.fromHex(s.noteId));
  const scanFrom = Math.max(0, createdAtBlock - 1);

  const nullifierUpdates = await rpcClient.getNullifierCommitHeights(nullifierWords, scanFrom).catch(() => []);
  const fetchedNotes = await rpcClient.getNotesById(noteIds).catch(() => []);

  const spentByNullifier = new Map<string, number>();
  for (const update of nullifierUpdates) {
    const u = update as unknown as {
      nullifier?: Word | (() => Word);
      blockNum?: number | (() => number);
      block_num?: number;
    };
    const nullifierWord = typeof u.nullifier === 'function' ? u.nullifier() : u.nullifier;
    const hex = nullifierWord ? nullifierWord.toHex().toLowerCase() : undefined;
    const height =
      typeof u.blockNum === 'function' ? u.blockNum() : typeof u.blockNum === 'number' ? u.blockNum : u.block_num;
    if (hex && typeof height === 'number') {
      spentByNullifier.set(hex, height);
    }
  }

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

/**
 * Ensures the reconstructed private note + its chain inclusion proof are
 * imported into `client` so a subsequent `TransactionRequest` can consume it.
 */
export async function importReconstructedPacketNote(params: {
  client: MidenClient;
  reconstructed: ReconstructedPacketSlot;
  createdAtBlock: number;
  rpcClient?: RpcClient;
}): Promise<boolean> {
  const { client, reconstructed, createdAtBlock, rpcClient } = params;
  await ensureSdkWasmReady();

  if (rpcClient) {
    try {
      const fetchedList = await rpcClient.getNotesById([NoteId.fromHex(reconstructed.noteId)]);
      const fetched = fetchedList[0];
      if (fetched?.inclusionProof) {
        const authenticated = InputNote.authenticated(reconstructed.note, fetched.inclusionProof);
        await client.notes.import(NoteFile.fromInputNote(authenticated));
        return true;
      }
    } catch {
      // Fall back to expected note hint below.
    }
  }

  const expected = NoteFile.fromExpectedNote(
    new NoteDetails(reconstructed.note.assets(), reconstructed.note.recipient()),
    new NoteTag(reconstructed.tag),
    Math.max(0, createdAtBlock - 1)
  );
  await client.notes.import(expected);
  return true;
}
