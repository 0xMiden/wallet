import { utf8ToBytes } from '@noble/hashes/utils';
import type { Address, Hex } from 'viem';

import { deriveHkdfSecp256k1Key } from 'lib/miden/hkdf-secp256k1';

// Frozen: a change of the salt or of the info moves every loan address, and the money at the old ones is lost.
export const BORROW_LOAN_HKDF_SALT = 'Bread borrow loan v1';
export const MAX_BORROW_LOAN_INDEX = 10_000;
export const MAX_BORROW_LOAN_RETRY_ATTEMPTS = 255;

const SALT_BYTES = utf8ToBytes(BORROW_LOAN_HKDF_SALT);

export interface DerivedBorrowLoanKey {
  loanIndex: number;
  retry: number;
  privateKey: Hex;
  address: Address;
}

/**
 * The secp256k1 key of one Borrow loan, from the account's stored 32-byte `AccEvmSecretKey`: RFC 5869 HKDF-SHA256 with
 * salt `'Bread borrow loan v1'` and info `'v1\0loan:<loanIndex>:retry:<retry>'`. The recovery phrase gives the EVM key,
 * so it gives each loan key again. `deriveHkdfSecp256k1Key` zeroes the key buffers.
 */
export function deriveBorrowLoanKey(
  accountEvmSecretKeyHex: Hex,
  loanIndex: number,
  expandOverride?: (info: Uint8Array) => Uint8Array
): DerivedBorrowLoanKey {
  if (!Number.isSafeInteger(loanIndex) || loanIndex < 0 || loanIndex > MAX_BORROW_LOAN_INDEX) {
    throw new RangeError(`Borrow loanIndex out of bounds: ${String(loanIndex)}`);
  }
  const { retry, privateKey, address } = deriveHkdfSecp256k1Key({
    rootEvmPrivateKey: accountEvmSecretKeyHex,
    saltBytes: SALT_BYTES,
    formatInfo: retryAttempt => `v1\0loan:${loanIndex}:retry:${retryAttempt}`,
    maxRetryAttempts: MAX_BORROW_LOAN_RETRY_ATTEMPTS,
    invalidRootMessage: 'Invalid Borrow root EVM private key',
    retryExhaustedMessage: `Unable to derive valid secp256k1 Borrow key within ${MAX_BORROW_LOAN_RETRY_ATTEMPTS} retries`,
    expandOverride
  });
  return { loanIndex, retry, privateKey, address };
}
