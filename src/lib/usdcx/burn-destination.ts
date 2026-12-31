import { Note, NoteRecipient, NoteScript, TransactionRequest } from '@miden-sdk/miden-sdk/lazy';
import { hexToBytes, isAddress, padHex } from 'viem';

import type { BridgedSendTransaction } from 'lib/miden/db/types';
import { accountRefToSdk } from 'lib/miden/sdk/helpers';

import { usdcxDestinations, USDCX_BURN_TAG } from './constant';
import { UsdcxBurnError } from './withdrawal';

/** A new Testnet burn must match the withdrawal the row will display, whichever provider the caller declares. */
export function assertBridgeBurnDestination(row: BridgedSendTransaction, bytes: Uint8Array, ownNoteId: string): void {
  const notes = TransactionRequest.deserialize(bytes).expectedOutputOwnNotes();
  const note = notes.find(
    output =>
      output.metadata().tag().asU32() === USDCX_BURN_TAG &&
      output.script().root().toHex() === NoteScript.burn().root().toHex()
  );
  const { provider, usdcxBurn, destinationNetwork, destinationAddress } = row.extraInputs;
  if (!note && provider !== 'usdcx') return;
  if (
    !note ||
    notes.length !== 1 ||
    provider !== 'usdcx' ||
    !usdcxBurn ||
    note.id().toString().toLowerCase() !== ownNoteId ||
    ownNoteId !== usdcxBurn.noteId ||
    !isAddress(destinationAddress) ||
    usdcxDestinations().get(destinationNetwork)?.domain !== usdcxBurn.destinationDomain
  )
    throw new UsdcxBurnError('usdcxInvalidDestination');

  const expected = Note.createXReserveBurnNote(
    accountRefToSdk(row.accountId),
    accountRefToSdk(row.faucetId),
    row.amount,
    usdcxBurn.destinationDomain,
    hexToBytes(padHex(destinationAddress, { size: 32 }))
  );
  // Only the serial is random. Reuse it to compare the SDK's complete canonical note, including both attachment schemes.
  const recipient = new NoteRecipient(note.recipient().serialNum(), expected.script(), expected.recipient().storage());
  const canonical = Note.withAttachments(expected.assets(), expected.metadata(), recipient, expected.attachments());
  if (canonical.id().toString().toLowerCase() !== ownNoteId) throw new UsdcxBurnError('usdcxInvalidDestination');
}
