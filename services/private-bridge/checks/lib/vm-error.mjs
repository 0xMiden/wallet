// Reads the reason of a failed transaction from an error of the Miden SDK.
import { blake3 } from '@noble/hashes/blake3';

const FIELD_MODULUS = 0xffffffff00000001n;

/** The error texts of auth.masm. */
export const AUTH_ERROR = {
  NO_INPUT_NOTE: 'passthrough transaction must consume a bridge-out note',
  FOREIGN_NOTE: 'passthrough account accepts only bridge-out notes',
  NUM_NOTES: 'passthrough account accepts one bridge-out note or the two notes of a refund',
  NOT_COLLATERAL: 'the first note of a refund must be a P2IDE note',
  NOT_REFUND: 'the second note of a refund must be a refund note',
  TX_SCRIPT: 'passthrough account does not accept a transaction script',
  STATE_CHANGED: 'passthrough account state must remain unchanged'
};

/** The error texts of the note scripts and of the standard scripts that they use. */
export const NOTE_ERROR = {
  WRONG_TARGET: 'active account is not the target account',
  ARGS: 'Epoch bridge-out note expects action 0 or 1',
  SENDER: 'the passthrough account did not send the collateral note',
  TERMS: 'the refund terms are not the terms of the collateral note',
  TOO_EARLY: 'failed to reclaim the note because the reclaim block height is not reached yet',
  NOT_RECLAIMER: 'failed to reclaim the note because the reclaiming account is not the reclaimer',
  // The core library gives no text when the data does not have the committed hash.
  BAD_PREIMAGE: 'error code 0',
  SEALED: 'sealed output notes cannot be modified'
};

/**
 * The part of an SDK error that gives the reason. The SDK does not keep the error texts of account code, so the VM
 * reports only a code: the start of the BLAKE3 hash of the text.
 */
export function vmErrorReason(error) {
  const message = String(error.message);
  const code = message.match(/assertion failed with error code: (\d+)/)?.[1];
  if (code) return Object.values(AUTH_ERROR).find(text => String(errorCode(text)) === code) ?? `error code ${code}`;
  return message.match(/error message: ([^\n]*)/)?.[1] ?? message;
}

function errorCode(text) {
  return Buffer.from(blake3(new TextEncoder().encode(text))).readBigUInt64LE() % FIELD_MODULUS;
}
