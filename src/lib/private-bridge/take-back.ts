import { Felt, InputNote, type MidenClient, Note, Word } from '@miden-sdk/miden-sdk/lazy';
import { hexToBytes } from 'viem';

import { feeAwareRequestBuilder, randomFeeSalt, walletAccountIdToSdk } from 'lib/miden/sdk/helpers';
import type { AssertLive } from 'lib/miden/sdk/miden-client-interface';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';
import { readWithOwnRpcClient } from 'lib/usdcx/rpc-client';

import { PrivateBridgeError } from './errors';
import { BRIDGE_NOTE_SCRIPT_ROOT } from './note-script';
import type { ReleaseBody } from './release';

/** One read, with no second try, so that the hold of the caller stays short. */
const NOTE_READ_TIMEOUT_MS = 10_000;

/**
 * The serialized request that takes the money of the private note back. Only the sender of the note can run it. The
 * caller must cancel the release first (`cancelRelease`), or the take-back can lose a race with the release.
 *
 * Call it under `withWasmClientLock`, because it uses `client`. `assertLive` checks that the hold is current after each
 * wait. It catches nothing, so the lock retires the client for a trap. The caller must run the request: this function
 * submits nothing. It does not check that the note is unspent; the execution refuses a spent note.
 */
export async function buildTakeBackRequest(
  client: MidenClient,
  accountId: string,
  body: Pick<ReleaseBody, 'note'>,
  assertLive: AssertLive
): Promise<Uint8Array> {
  const account = walletAccountIdToSdk(accountId).toString();
  const note = Note.deserialize(hexToBytes(`0x${body.note}`));
  if (note.script().root().toHex() !== BRIDGE_NOTE_SCRIPT_ROOT || note.metadata().sender().toString() !== account) {
    throw new PrivateBridgeError('note_not_ours');
  }
  const noteId = note.id().toString();
  const fetched = await withRpcTimeout(
    () => readWithOwnRpcClient(rpc => rpc.getNotesById([note.id()])),
    'private bridge note',
    { timeoutMs: NOTE_READ_TIMEOUT_MS, retries: 0 }
  );
  assertLive('after the node note read');
  const entry = fetched.find(candidate => candidate.noteId.toString() === noteId);
  if (entry === undefined) throw new PrivateBridgeError('note_not_found');
  const builder = await feeAwareRequestBuilder(client, account, randomFeeSalt());
  assertLive('after the fee-aware request builder');
  // The first argument 1 selects the take-back in note.masm.
  const takeBack = Word.newFromFelts([new Felt(1n), new Felt(0n), new Felt(0n), new Felt(0n)]);
  return builder
    .withExplicitInputNote(InputNote.authenticated(note, entry.inclusionProof), takeBack)
    .build()
    .serialize();
}
