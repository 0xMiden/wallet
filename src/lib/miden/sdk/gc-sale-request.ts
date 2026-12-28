import { Felt, InputNote, type MidenClient, Word } from '@miden-sdk/miden-sdk/lazy';

import { RpcTimeoutError } from 'lib/miden-chain/rpc-timeout';
import { annotatePurchaseBuild, type PurchaseBuildReason } from 'lib/telemetry/purchase-build-diagnostics';

import { feeAwareRequestBuilder, randomFeeSalt, sameWalletAccountId, walletAccountIdToSdk } from './helpers';
import type { AssertLive, PswapConsumeRequestInputs } from './miden-client-interface';
import {
  GC_SALE_SCRIPT_ROOT,
  isPswapReadUnsettledError,
  readPublicPswapNote,
  type PublicPswapNoteRead
} from './pswap-order-note';

function failPurchaseBuild(error: unknown, purchaseBuildReason: PurchaseBuildReason): never {
  annotatePurchaseBuild(error, { purchaseBuildReason });
  throw error;
}

/** Build a purchase with an explicit payment. Call under the WASM client lock. */
export async function buildGcSaleRequest(
  client: MidenClient,
  accountId: string,
  { noteId, fillAmount, creatorAccountId }: PswapConsumeRequestInputs,
  assertLive: AssertLive
): Promise<Uint8Array> {
  if (sameWalletAccountId(accountId, creatorAccountId)) {
    failPurchaseBuild(new Error("A GameCoin purchase cannot consume the buyer's own sale"), 'own_sale');
  }
  let read: PublicPswapNoteRead;
  try {
    read = await readPublicPswapNote(noteId, GC_SALE_SCRIPT_ROOT);
  } catch (error) {
    failPurchaseBuild(
      error,
      error instanceof RpcTimeoutError
        ? 'note_read_timeout'
        : isPswapReadUnsettledError(error)
          ? 'note_read_busy'
          : 'note_read_failed'
    );
  }
  try {
    assertLive('after the node note read');
  } catch (error) {
    failPurchaseBuild(error, 'hold_evicted_note_read');
  }
  if (read.kind !== 'open') {
    failPurchaseBuild(
      new Error(`GameCoin sale note ${noteId} is unavailable`),
      read.kind === 'spent' ? 'sale_note_spent' : 'sale_note_absent'
    );
  }
  if (!sameWalletAccountId(read.fields.creator, creatorAccountId)) {
    failPurchaseBuild(new Error(`GameCoin sale note ${noteId} has a different seller`), 'seller_mismatch');
  }
  const requested = read.fields.storage[2] ?? 0n;
  const floor = read.fields.storage[3] ?? 0n;
  if (fillAmount < 1n || fillAmount > requested || fillAmount < (floor < requested ? floor : requested)) {
    failPurchaseBuild(new Error(`GameCoin sale note ${noteId} refuses the payment amount`), 'payment_refused');
  }
  let builder: Awaited<ReturnType<typeof feeAwareRequestBuilder>>;
  try {
    const buyer = walletAccountIdToSdk(accountId).toString();
    builder = await feeAwareRequestBuilder(client, buyer, randomFeeSalt());
  } catch (error) {
    failPurchaseBuild(error, 'fee_builder_failed');
  }
  try {
    assertLive('after the fee-aware request builder');
  } catch (error) {
    failPurchaseBuild(error, 'hold_evicted_fee_builder');
  }
  try {
    const input = InputNote.authenticated(read.note, read.inclusionProof);
    const args = Word.newFromFelts([new Felt(fillAmount), new Felt(0n), new Felt(0n), new Felt(0n)]);
    return builder.withExplicitInputNote(input, args).build().serialize();
  } catch (error) {
    failPurchaseBuild(error, 'request_build_failed');
  }
}
