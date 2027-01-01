import { hashStruct, keccak256, slice, toBytes, zeroAddress, zeroHash, type Address, type Hex } from 'viem';

import { MIDEN_DESTINATION_CHAIN_ID } from 'lib/epoch/config';
import type { BorrowEpochClaim } from 'lib/shared/types';
import { midenAccountRefToXReserveRecipient } from 'lib/usdcx/recipient';

/**
 * The Epoch intent that sends native ETH from a loan address to Miden. The deposit call holds only the hash of this
 * intent, so the backend builds the whole intent again and compares the hash (`sign-rules.ts`). The type text is the
 * SDK's own (`getTaskData` with `EVM_TO_MIDEN_EXTRA_TYPESTRING`). It is frozen here: a new SDK with another text makes
 * the vault refuse the deposit, and a test compares the two.
 */

const COMPACT_FIELDS = [
  { name: 'arbiter', type: 'address' },
  { name: 'sponsor', type: 'address' },
  { name: 'nonce', type: 'uint256' },
  { name: 'expires', type: 'uint256' },
  { name: 'lockTag', type: 'bytes12' },
  { name: 'token', type: 'address' },
  { name: 'amount', type: 'uint256' },
  { name: 'mandate', type: 'Mandate' }
];

const MANDATE_FIELDS = [
  { name: 'tokenIn', type: 'address' },
  { name: 'tokenInAmount', type: 'uint256' },
  { name: 'tokenOut', type: 'address' },
  { name: 'minTokenOut', type: 'uint256' },
  { name: 'destinationChainId', type: 'uint256' },
  { name: 'taskType', type: 'bytes4' },
  { name: 'protocolHashIdentifier', type: 'bytes32' },
  { name: 'recipient', type: 'address' },
  { name: 'midenRecipientAccount', type: 'string' },
  { name: 'midenFaucetId', type: 'string' }
];

const fieldList = (fields: ReadonlyArray<{ name: string; type: string }>): string =>
  fields.map(({ name, type }) => `${type} ${name}`).join(',');

/** The `typehash` argument of the deposit call. */
export const BORROW_EPOCH_TYPEHASH = keccak256(
  toBytes(`Compact(${fieldList(COMPACT_FIELDS)})Mandate(${fieldList(MANDATE_FIELDS)})`)
);

/** The SDK's `TaskType.GetTokenOut`, as its witness holds it. */
const GET_TOKEN_OUT_TASK = slice(keccak256(toBytes('gettokenout')), 0, 4);

/** What the backend reads from its config and from the configured allocator. No field comes from the request. */
export interface BorrowEpochTerms {
  arbiter: Address;
  /** The allocator's lock settings: 12 bytes. */
  lockTag: Hex;
  /** The Miden faucet of the chain's ETH route: `0x` and 30 lower-case hex digits. */
  midenFaucetId: string;
}

/** The hex id of a Miden account (`0x` and 30 lower-case digits), as Epoch's intent holds it. It needs no WASM. */
export function midenAccountHexOf(accountRef: string): Hex {
  return slice(midenAccountRefToXReserveRecipient(accountRef), 16, 31);
}

/** The claim hash of a deposit of `amount` wei by `sponsor`, which pays `midenAccountHex` on Miden. */
export function borrowEpochClaimHash({
  terms,
  claim,
  sponsor,
  amount,
  midenAccountHex
}: {
  terms: BorrowEpochTerms;
  claim: BorrowEpochClaim;
  sponsor: Address;
  amount: bigint;
  midenAccountHex: string;
}): Hex {
  return hashStruct({
    types: { Compact: COMPACT_FIELDS, Mandate: MANDATE_FIELDS },
    primaryType: 'Compact',
    data: {
      arbiter: terms.arbiter,
      sponsor,
      nonce: BigInt(claim.nonce),
      expires: BigInt(claim.expires),
      lockTag: terms.lockTag,
      token: zeroAddress,
      amount,
      mandate: {
        tokenIn: zeroAddress,
        tokenInAmount: amount,
        tokenOut: zeroAddress,
        minTokenOut: BigInt(claim.minTokenOut),
        destinationChainId: BigInt(MIDEN_DESTINATION_CHAIN_ID),
        taskType: GET_TOKEN_OUT_TASK,
        protocolHashIdentifier: zeroHash,
        recipient: sponsor,
        midenRecipientAccount: midenAccountHex,
        midenFaucetId: terms.midenFaucetId
      }
    }
  });
}
