/**
 * @jest-environment node
 */
import { getClaimHash, getCompactTypehash } from '@epoch-protocol/epoch-commons-sdk';
import { getTaskData } from '@epoch-protocol/epoch-intents-sdk/dist/sdk/get-task-data.js';
import { zeroAddress, type Address } from 'viem';

import { buildEVMToMidenTaskDataParams } from 'lib/epoch/bridge';
import { MIDEN_DESTINATION_CHAIN_ID } from 'lib/epoch/config';

import { BORROW_EPOCH_TYPEHASH, borrowEpochClaimHash, midenAccountHexOf } from './epoch-claim';

jest.mock('@miden-sdk/miden-sdk', () => ({
  AccountId: { fromHex: (value: string) => ({ toString: () => value }) }
}));

const LOAN: Address = '0x1111111111111111111111111111111111111111';
const ARBITER: Address = '0xff065285a18c4608901004788540bb83a2e29ad8';
const ACCOUNT = '0x0123456789abcdef0123456789abcd';
const FAUCET = '0xfedcba9876543210fedcba98765432';

// The vault builds the intent with its own code, so the hash must be the one that the installed SDK registers.
it('gives the claim hash and the typehash of the Epoch SDK', () => {
  const amount = 1_000_000_000_000_000_000n;
  const claim = { nonce: '123456789012345678901234567890', expires: '1800013800', minTokenOut: '99950000' };
  const { taskTypeString, intentData } = getTaskData(
    buildEVMToMidenTaskDataParams({
      sourceChainId: 8453,
      destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
      evmSourceAddress: LOAN,
      evmTokenAddress: zeroAddress,
      isNative: true,
      midenRecipientId: ACCOUNT,
      midenFaucetId: FAUCET,
      tokenInAmount: amount.toString(),
      minTokenOut: claim.minTokenOut
    })
  );
  const lockTag = 0x4c7a2e29b7ef4543a3e7c5n;
  const fromSdk = getClaimHash(
    {
      arbiter: ARBITER,
      sponsor: LOAN,
      nonce: BigInt(claim.nonce),
      expires: BigInt(claim.expires),
      id: lockTag << 160n,
      lockTag,
      token: zeroAddress,
      amount: amount.toString(),
      mandate: intentData
    },
    taskTypeString
  );
  expect(BORROW_EPOCH_TYPEHASH).toBe(getCompactTypehash(taskTypeString));
  expect(
    borrowEpochClaimHash({
      terms: { arbiter: ARBITER, lockTag: `0x${lockTag.toString(16).padStart(24, '0')}`, midenFaucetId: FAUCET },
      claim,
      sponsor: LOAN,
      amount,
      midenAccountHex: ACCOUNT
    })
  ).toBe(fromSdk);
});

it('reads the hex id of an account from each form of its public key', () => {
  expect(midenAccountHexOf(ACCOUNT)).toBe(ACCOUNT);
  expect(midenAccountHexOf(ACCOUNT.toUpperCase().replace('0X', '0x'))).toBe(ACCOUNT);
  expect(() => midenAccountHexOf('not an account')).toThrow();
});
