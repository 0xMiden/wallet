// node --test services/evm-relay/test-ui/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NATIVE_TOKEN, chargeTotals, netCents, rowCharge, valueOf } from '../admin-ui/admin/charges.js';

const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const UNKNOWN = '0x1111111111111111111111111111111111111111';
const ETH = { symbol: 'ETH', decimals: 18, priceUsd: '3000' };
const TOKENS = [
  { token: USDC, symbol: 'USDC', decimals: 6, stable: true },
  { token: '0x2222222222222222222222222222222222222222', symbol: 'WBTC', decimals: 8, stable: false }
];

test('valueOf: native coin at its price, a stablecoin at 1 USD, an unknown token with no price', () => {
  assert.deepEqual(valueOf(NATIVE_TOKEN, 10n ** 15n, ETH, TOKENS), { value: '0.001', unit: 'ETH', cents: 300n });
  // The lookup ignores the case of the address.
  assert.deepEqual(valueOf(USDC.toUpperCase().replace('0X', '0x'), 420_000n, ETH, TOKENS), {
    value: '0.42',
    unit: 'USDC',
    cents: 42n
  });
  assert.equal(valueOf('0x2222222222222222222222222222222222222222', 1n, ETH, TOKENS).cents, null);
  const unknown = valueOf(UNKNOWN, 12345n, ETH, TOKENS);
  assert.equal(unknown.value, '12345');
  assert.equal(unknown.unit, 'units of 0x1111…1111');
  assert.equal(unknown.cents, null);
  assert.equal(valueOf(NATIVE_TOKEN, 1n, { ...ETH, priceUsd: null }, TOKENS).cents, null);
});

test('netCents is taken less used, and null when one side has no price', () => {
  assert.equal(netCents([42n], 30n), 12n);
  assert.equal(netCents([10n, 5n], 30n), -15n);
  assert.equal(netCents([], 30n), -30n);
  assert.equal(netCents([null], 30n), null);
  assert.equal(netCents([42n], null), null);
});

const charge = {
  token: USDC,
  amount: '420000',
  quotedGas: '200000',
  estimatedGas: '180000',
  estimatedCostWei: '108000000000000'
};

test('rowCharge of a succeeded relay', () => {
  // Used 0.0001 ETH = 30 cents at 3000 USD; taken 0.42 USDC.
  const view = rowCharge({ state: 'succeeded', feeWei: '100000000000000', charge }, ETH, TOKENS);
  assert.ok(view);
  assert.equal(view.estimatedGas, '180000');
  assert.equal(view.estimatedCostWei, 108_000_000_000_000n);
  assert.equal(view.taken.value, '0.42');
  assert.equal(view.wasTaken, true);
  assert.equal(view.net, 12n);
});

test('rowCharge of a relay that took less than it used', () => {
  const view = rowCharge({ state: 'succeeded', feeWei: '200000000000000', charge }, ETH, TOKENS);
  assert.equal(view?.net, -18n);
});

test('rowCharge of a reverted relay: the fee was not taken, the gas was paid', () => {
  const view = rowCharge({ state: 'reverted', feeWei: '100000000000000', charge }, ETH, TOKENS);
  assert.equal(view?.wasTaken, false);
  assert.equal(view?.net, -30n);
});

test('rowCharge of a pending relay has no net yet, and a row without a charge has no view', () => {
  assert.equal(rowCharge({ state: 'pending', feeWei: null, charge }, ETH, TOKENS)?.net, null);
  assert.equal(rowCharge({ state: 'succeeded', feeWei: '1', charge: null }, ETH, TOKENS), null);
  assert.equal(rowCharge({ state: 'succeeded', feeWei: '1', charge: { ...charge, amount: '-1' } }, ETH, TOKENS), null);
});

test('rowCharge with no native price gives no net', () => {
  const view = rowCharge({ state: 'succeeded', feeWei: '1', charge }, { ...ETH, priceUsd: null }, TOKENS);
  assert.equal(view?.net, null);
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
  assert.ok(totals);
  assert.equal(totals.relays, 12);
  assert.equal(totals.taken.length, 2);
  // Taken: 2.50 USD + 0.0002 ETH (60 cents). Used: 0.001 ETH (300 cents).
  assert.equal(totals.net, 250n + 60n - 300n);
});

test('chargeTotals is null without a charged relay, and has no net with an unpriced token', () => {
  assert.equal(chargeTotals(null, ETH, TOKENS), null);
  assert.equal(chargeTotals({ relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] }, ETH, TOKENS), null);
  const totals = chargeTotals(
    { relays: 1, estimatedCostWei: '1', usedCostWei: '1', taken: [{ token: UNKNOWN, amount: '5' }] },
    ETH,
    TOKENS
  );
  assert.equal(totals?.net, null);
});
