import { Note, NoteArray, NoteAssets, NoteAttachment, NoteType } from '@miden-sdk/miden-sdk/lazy';

import { midenClientProxy } from 'lib/miden/back/miden-client-proxy';
import {
  accountRefToSdk,
  feeAwareRequestBuilder,
  randomFeeSalt,
  resolveHeldFungibleAsset
} from 'lib/miden/sdk/helpers';
import { assertWasmHoldCurrent, getMidenClient, withWasmClientLock } from 'lib/miden/sdk/miden-client';
import { soleOwnOutputNoteId } from 'lib/miden/sdk/own-output-request';
import { awaitWithAbort, throwIfAborted } from 'lib/shared/abort';

import { getCurrentMidenBlock } from './chain';

/**
 * Parse a wallet account identifier into an SDK `AccountId`. Accepts the three
 * forms that reach the Epoch flows: bare bech32, composite guardian
 * `<address>_<suffix>` (only the address part is an account id), and hex in
 * either prefix case (the form the Epoch SDK hands to the mint callback).
 */
const toAccountId = accountRefToSdk;

export interface EpochCollateralNoteArgs {
  /** Sender's Miden account (bech32, composite, or hex). */
  senderAccountId: string;
  /** Epoch allocator account the collateral note is addressed to. */
  allocatorId: string;
  /** Faucet of the collateral asset. */
  faucetId: string;
  /** Collateral amount in faucet base units. */
  amount: bigint;
  /**
   * RELATIVE blocks-until-reclaim window, exactly as supplied by the Epoch SDK's
   * mint callback (allocator minimum + SDK drift buffer). Never recompute or
   * hardcode it - the SDK derives it from the allocator's live config.
   */
  recallBlocks: number;
  /**
   * Mandate-binding attachment felts, exactly as supplied by the Epoch SDK's
   * mint callback. The allocator recomputes the same EIP-712 witness hash from
   * the submitted mandate and rejects the note unless its attachment matches
   * ("Miden note is not bound to the intent mandate") - so the felts must be
   * written VERBATIM: no reordering, truncation, hashing, or `number` round-trips.
   */
  bindingAttachmentFelts: bigint[];
  /** Optional pre-build cancellation signal. */
  signal?: AbortSignal;
}

export interface EpochCollateralRequest {
  /** The serialized transaction request, submitted verbatim by every path. */
  requestBytes: Uint8Array;
  /** Absolute Miden block after which the sender can reclaim the note. */
  reclaimHeight: number;
  /** Id of the one P2IDE note the request creates, lowercased as the summary decode spells it. */
  noteId: string;
}

/**
 * Build (and serialize) the transaction request that mints an Epoch collateral
 * note - the smallocator PR #38 contract: a PUBLIC, reclaimable P2IDE note
 * addressed to the allocator, honoring the SDK-supplied `recallBlocks`, with the
 * SDK-supplied mandate-binding felts as its single attachment.
 *
 * `newSendTransactionRequest` cannot express the attachment, so the note is
 * built explicitly via `Note.createP2IDENote` and submitted as an own output
 * note - the same mechanism as the Agglayer B2AGG bridge note. The P2IDE serial
 * number is random, so the returned bytes must be built ONCE and persisted on
 * the row (`requestBytes`); retries and the guardian propose/sign path reuse
 * the exact same bytes.
 *
 * The reclaim height is `current chain head + recallBlocks`. The allocator
 * validates the REMAINING window against its own (later) head; the blocks that
 * elapse during proving/submission (and guardian co-signing) are covered by the
 * ~1000-block buffer the SDK bakes into `recallBlocks`. The height and the note id
 * come back with the bytes so a bridged-send row can record them (#1250), and so
 * both rows can bind signing to that one note.
 */
export async function buildEpochCollateralRequestBytes(args: EpochCollateralNoteArgs): Promise<EpochCollateralRequest> {
  const { signal } = args;
  throwIfAborted(signal);
  try {
    // Fresh RPC head (not the local sync height) so a cold-started wallet can't
    // understate the reclaim height. Also ensures the SDK WASM is initialized
    // before the note classes below are constructed.
    const currentBlock = await awaitWithAbort(getCurrentMidenBlock(), signal);
    throwIfAborted(signal);
    const reclaimHeight = currentBlock + args.recallBlocks;
    // A fresh salt per build. miden-client derives the native conversion info from the
    // anchored block and commits `hash(CONVERSION_INFO || SALT)` itself, so nothing has
    // to be read off the chain here. The salt is serialized with the request, and these
    // bytes are persisted and reused, so a rebuild by a co-signer commits the same word.
    const feeSalt = randomFeeSalt();
    return await withWasmClientLock(async hold => {
      throwIfAborted(signal);
      // The collateral asset is REMOVED from the sender's vault, so it has to carry
      // the vault key of the slot it is actually held in - the callback flag is part
      // of that key. Building it from faucet id + amount always yields the default
      // Disabled flag, so a collateral faucet issuing callback-ENABLED assets
      // addressed an empty slot and the kernel rejected the note ("failed to remove
      // the fungible asset from the vault"), taking the whole bridge or deposit with
      // it. Same resolution as every send path; see `resolveHeldFungibleAsset`.
      //
      // Read through the proxy, like the chain head above, so that under the
      // offscreen client the vault key comes from the realm that will EXECUTE this
      // request rather than from a second client that could disagree. The proxy read
      // is unlocked by design and this scope already holds the client lock, which is
      // what that contract requires.
      const senderAccount = await midenClientProxy.getAccount(toAccountId(args.senderAccountId).toString());
      throwIfAborted(signal);
      // Before touching the returned account: an eviction during the read above
      // hands the mutex to a successor without stopping this callback, and
      // `resolveHeldFungibleAsset` reads `vault().fungibleAssets()` - a WASM call
      // on an object borrowed from the client's RefCell, so continuing would be
      // the double borrow, not a stale read. Everything in this hold is write
      // PREP (the request is only built and serialized here, nothing is
      // submitted), so aborting is always safe.
      assertWasmHoldCurrent(hold, 'before the collateral vault read');
      const asset = resolveHeldFungibleAsset(senderAccount ?? undefined, args.faucetId, args.amount);
      const attachment = new NoteAttachment(BigUint64Array.from(args.bindingAttachmentFelts));
      const note = Note.createP2IDENote(
        toAccountId(args.senderAccountId),
        toAccountId(args.allocatorId),
        new NoteAssets([asset]),
        reclaimHeight,
        null,
        NoteType.Public,
        attachment
      );
      // Declared at BUILD time: the SDK exposes no setter on a finished `TransactionRequest`,
      // only on the builder. See `feeAwareRequestBuilder` for why it starts there.
      const midenClient = await awaitWithAbort(getMidenClient(), signal);
      throwIfAborted(signal);
      const builder = await feeAwareRequestBuilder(
        midenClient.client,
        toAccountId(args.senderAccountId).toString(),
        feeSalt
      );
      throwIfAborted(signal);
      assertWasmHoldCurrent(hold, 'after the fee-aware collateral builder');
      const request = builder.withOwnOutputNotes(new NoteArray([note])).build();
      // Read from the request whose bytes are queued: a row's signing may create only this note.
      return { requestBytes: request.serialize(), reclaimHeight, noteId: soleOwnOutputNoteId(request) };
    });
  } catch (err) {
    throwIfAborted(signal);
    throw err;
  }
}
