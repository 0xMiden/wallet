/**
 * @jest-environment node
 */
// The relayer key: the Worker takes it with or without `0x`, and each reader gives the same result for both forms.
import { describe, expect, it } from '@jest/globals';
import { privateKeyToAddress } from 'viem/accounts';

import { signFeeQuote, verifyFeeQuote } from '../src/fee-quote-proof';
import type { Hex } from '../src/parse';
import { relayerAddress, relayerKey } from '../src/secrets';

const DIGITS = '1f'.repeat(32);
const KEY: Hex = `0x${DIGITS}`;
const ADDRESS = privateKeyToAddress(KEY).toLowerCase();

const FORMS = [
  ['with 0x', KEY],
  ['without 0x', DIGITS]
];

const TERMS: Parameters<typeof signFeeQuote>[1] = {
  chainId: 8453,
  evmAddress: '0x1111111111111111111111111111111111111234',
  batchNonce: 1n,
  token: '0x2222222222222222222222222222222222222222',
  recipient: '0x3333333333333333333333333333333333333333',
  amount: 10n,
  gas: 21_000n,
  validUntil: 1_800_000_000
};

describe('the relayer key', () => {
  it.each(FORMS)('gives the same key and address %s', (_name, key) => {
    expect(relayerKey({ RELAYER_PRIVATE_KEY: key })).toBe(KEY);
    expect(relayerAddress({ RELAYER_PRIVATE_KEY: key })).toBe(ADDRESS);
  });

  it.each(FORMS)('signs a fee quote as the relayer %s', async (_name, key) => {
    const env = { RELAYER_PRIVATE_KEY: key };
    const relayer = relayerAddress(env);
    if (relayer === null) throw new Error('The test key is not valid.');
    expect(await verifyFeeQuote(relayer, TERMS, await signFeeQuote(env, TERMS))).toBe(true);
  });

  it.each([
    ['63 characters', DIGITS.slice(1)],
    ['66 characters without 0x', `${DIGITS}00`],
    ['a character that is not hex', `zz${DIGITS.slice(2)}`],
    ['two prefixes', `0x${KEY}`],
    ['an empty value', '']
  ])('refuses %s', (_name, key) => {
    expect(relayerKey({ RELAYER_PRIVATE_KEY: key })).toBeNull();
    expect(relayerAddress({ RELAYER_PRIVATE_KEY: key })).toBeNull();
  });

  it('gives no address for a key that is not a valid scalar', () => {
    expect(relayerAddress({ RELAYER_PRIVATE_KEY: '0'.repeat(64) })).toBeNull();
  });
});
