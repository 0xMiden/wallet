/**
 * @jest-environment node
 */
// The relayer key: the Worker takes it with or without `0x`, and each reader gives the same result for both forms.
import { describe, expect, it } from '@jest/globals';
import { privateKeyToAddress } from 'viem/accounts';

import type { Hex } from '../src/parse';
import { relayerAddress, relayerKey } from '../src/secrets';

const DIGITS = '1f'.repeat(32);
const KEY: Hex = `0x${DIGITS}`;
const ADDRESS = privateKeyToAddress(KEY).toLowerCase();

describe('the relayer key', () => {
  it.each([
    ['with 0x', KEY],
    ['without 0x', DIGITS]
  ])('gives the same key and address %s', (_name, key) => {
    expect(relayerKey({ RELAYER_PRIVATE_KEY: key })).toBe(KEY);
    expect(relayerAddress({ RELAYER_PRIVATE_KEY: key })).toBe(ADDRESS);
  });

  it.each([
    ['63 characters', DIGITS.slice(1)],
    ['a character that is not hex', `zz${DIGITS.slice(2)}`],
    ['two prefixes', `0x${KEY}`]
  ])('refuses %s', (_name, key) => {
    expect(relayerKey({ RELAYER_PRIVATE_KEY: key })).toBeNull();
    expect(relayerAddress({ RELAYER_PRIVATE_KEY: key })).toBeNull();
  });
});
