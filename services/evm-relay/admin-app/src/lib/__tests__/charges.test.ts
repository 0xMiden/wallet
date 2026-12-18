// The fee terms of relays in `deduct` mode: the row charge, the totals and the USD values.
// Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import type { Charge } from '../api';
import { chargeTotals, NATIVE_TOKEN, netCents, rowCharge, valueOf } from '../charges';
import type { NativeInfo, TokenInfo } from '../charges';

const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const UNKNOWN = '0x1111111111111111111111111111111111111111';
const ETH: NativeInfo = { symbol: 'ETH', decimals: 18, priceUsd: '3000' };
const TOKENS: TokenInfo[] = [
  { token: USDC, symbol: 'USDC', decimals: 6, stable: true },
  { token: '0x2222222222222222222222222222222222222222', symbol: 'WBTC', decimals: 8, stable: false }
];

const charge: Charge = {
  token: USDC,
  amount: '420000',
  quotedGas: '200000',
  estimatedGas: '180000',
  estimatedCostWei: '108000000000000'
};

describe('charges', () => {
  test('valueOf: native coin at its price, a stablecoin at 1 USD, an unknown token with no price', () => {
    expect(valueOf(NATIVE_TOKEN, 10n ** 15n, ETH, TOKENS)).toEqual({ value: '0.001', unit: 'ETH', cents: 300n });
    // The lookup ignores the case of the address.
    expect(valueOf(USDC.toUpperCase().replace('0X', '0x'), 420_000n, ETH, TOKENS)).toEqual({
      value: '0.42',
      unit: 'USDC',
      cents: 42n
    });
    expect(valueOf('0x2222222222222222222222222222222222222222', 1n, ETH, TOKENS).cents).toBeNull();
    const unknown = valueOf(UNKNOWN, 12345n, ETH, TOKENS);
    expect(unknown.value).toBe('12345');
    expect(unknown.unit).toBe('units of 0x1111…1111');
    expect(unknown.cents).toBeNull();
    expect(valueOf(NATIVE_TOKEN, 1n, { ...ETH, priceUsd: null }, TOKENS).cents).toBeNull();
  });

  test('netCents is taken less used, and null when one side has no price', () => {
    expect(netCents([42n], 30n)).toBe(12n);
    expect(netCents([10n, 5n], 30n)).toBe(-15n);
    expect(netCents([], 30n)).toBe(-30n);
    expect(netCents([null], 30n)).toBeNull();
    expect(netCents([42n], null)).toBeNull();
  });

  test('rowCharge of a succeeded relay', () => {
    // Used 0.0001 ETH = 30 cents at 3000 USD; taken 0.42 USDC.
    const view = rowCharge({ state: 'succeeded', feeWei: '100000000000000', charge }, ETH, TOKENS);
    expect(view).not.toBeNull();
    expect(view?.estimatedGas).toBe('180000');
    expect(view?.estimatedCostWei).toBe(108_000_000_000_000n);
    expect(view?.taken.value).toBe('0.42');
    expect(view?.wasTaken).toBe(true);
    expect(view?.net).toBe(12n);
  });

  test('rowCharge of a relay that took less than it used', () => {
    const view = rowCharge({ state: 'succeeded', feeWei: '200000000000000', charge }, ETH, TOKENS);
    expect(view?.net).toBe(-18n);
  });

  test('rowCharge of a reverted relay: the fee was not taken, the gas was paid', () => {
    const view = rowCharge({ state: 'reverted', feeWei: '100000000000000', charge }, ETH, TOKENS);
    expect(view?.wasTaken).toBe(false);
    expect(view?.net).toBe(-30n);
  });

  test('rowCharge of a pending relay has no net yet, and a row without a charge has no view', () => {
    expect(rowCharge({ state: 'pending', feeWei: null, charge }, ETH, TOKENS)?.net).toBeNull();
    expect(rowCharge({ state: 'succeeded', feeWei: '1', charge: null }, ETH, TOKENS)).toBeNull();
    expect(rowCharge({ state: 'succeeded', feeWei: '1', charge: { ...charge, amount: '-1' } }, ETH, TOKENS)).toBeNull();
  });

  test('rowCharge with no native price gives no net', () => {
    const view = rowCharge({ state: 'succeeded', feeWei: '1', charge }, { ...ETH, priceUsd: null }, TOKENS);
    expect(view?.net).toBeNull();
  });

  test('chargeTotals sums every fee token against the used gas', () => {
    const totals = chargeTotals(
      {
        relays: 12,
        estimatedCostWei: '1300000000000000',
        usedCostWei: '1000000000000000',
        taken: [
          { token: USDC, amount: '2500000' },
          { token: NATIVE_TOKEN, amount: '200000000000000' }
        ]
      },
      ETH,
      TOKENS
    );
    expect(totals).not.toBeNull();
    expect(totals?.relays).toBe(12);
    expect(totals?.taken).toHaveLength(2);
    // Taken: 2.50 USD + 0.0002 ETH (60 cents). Used: 0.001 ETH (300 cents).
    expect(totals?.net).toBe(250n + 60n - 300n);
  });

  test('chargeTotals is null without a charged relay, and has no net with an unpriced token', () => {
    expect(chargeTotals(null, ETH, TOKENS)).toBeNull();
    expect(chargeTotals({ relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] }, ETH, TOKENS)).toBeNull();
    const totals = chargeTotals(
      { relays: 1, estimatedCostWei: '1', usedCostWei: '1', taken: [{ token: UNKNOWN, amount: '5' }] },
      ETH,
      TOKENS
    );
    expect(totals?.net).toBeNull();
  });
});
