/** @jest-environment node */
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  authorizeDepositLeg,
  blocksSpending,
  carryDepositAddressCheckpoint,
  fundedDisposition,
  fundingDisposition,
  fundingGate,
  loadDepositAddressCheckpoint,
  parseDepositAddressCheckpoint,
  saveDepositAddressCheckpoint,
  unsettledLegs,
  updateDepositLeg,
  type DepositAddressCheckpoint
} from './mainnet-deposit-address-checkpoint';
import type { DepositAddressRoute } from './mainnet-deposit-address-plan';

const RELAY = '0xabcdef3333333333333333333333333333abcdef';
const FUNDER = '0xfedcba5555555555555555555555555555fedcba';
/** `address` with its hex digits in upper case; the `0x` prefix stays. */
const upperHex = (address: string) => `0x${address.slice(2).toUpperCase()}`;
const HASH_A = `0x${'a'.repeat(64)}`;
const HASH_B = `0x${'b'.repeat(64)}`;
const HASH_C = `0x${'c'.repeat(64)}`;
const ACCOUNT = 'mm1qexampleaccount';

const fresh = (runId = '100'): DepositAddressCheckpoint =>
  carryDepositAddressCheckpoint(undefined, { runId, account: ACCOUNT, relayAddress: RELAY, funder: FUNDER });

const USDCX: DepositAddressRoute = 'usdcx';
const usdcLeg = (hash: string, runId = '100') => ({
  route: USDCX,
  runId,
  chainId: 5042,
  tokenKey: 'CIRCLE_USDC',
  token: { address: '0x3600000000000000000000000000000000000000', symbol: 'USDC', decimals: 6 },
  amountBaseUnits: '2000000',
  amountText: '2',
  funding: { nonce: 7, hash }
});

describe('the leg life cycle', () => {
  it('records a leg before its transfer, then moves it to complete', () => {
    let checkpoint = authorizeDepositLeg(fresh(), usdcLeg(HASH_A));
    expect(checkpoint.phase).toBe('open');
    expect(checkpoint.legs[0]?.phase).toBe('funding-authorized');
    checkpoint = updateDepositLeg(checkpoint, HASH_A, { phase: 'funded' });
    checkpoint = updateDepositLeg(checkpoint, HASH_A, {
      phase: 'relayed',
      relayTxHash: HASH_B,
      feeBaseUnits: '12345',
      bridgedBaseUnits: '1987655'
    });
    expect(checkpoint.phase).toBe('open');
    checkpoint = updateDepositLeg(checkpoint, HASH_A, { phase: 'complete', outcome: 'arrived' });
    expect(checkpoint.phase).toBe('complete');
    expect(unsettledLegs(checkpoint)).toEqual([]);
  });

  it('keeps a funded leg whose fee was refused open, with its own outcome', () => {
    let checkpoint = authorizeDepositLeg(fresh(), usdcLeg(HASH_A));
    checkpoint = updateDepositLeg(checkpoint, HASH_A, { phase: 'funded', outcome: 'relay-fee-refused' });
    expect(checkpoint.phase).toBe('open');
    expect(unsettledLegs(checkpoint).map(leg => leg.outcome)).toEqual(['relay-fee-refused']);
  });

  it('refuses a new leg while an older one can still hold funds', () => {
    const authorized = authorizeDepositLeg(fresh(), usdcLeg(HASH_A));
    expect(() => authorizeDepositLeg(authorized, usdcLeg(HASH_C))).toThrow('can still hold funds');
    const funded = updateDepositLeg(authorized, HASH_A, { phase: 'funded' });
    expect(() => authorizeDepositLeg(funded, usdcLeg(HASH_C))).toThrow('can still hold funds');
  });

  it('allows a new leg after a relayed one, which stays open until its arrival is closed', () => {
    const relayed = updateDepositLeg(
      updateDepositLeg(authorizeDepositLeg(fresh(), usdcLeg(HASH_A)), HASH_A, { phase: 'funded' }),
      HASH_A,
      { phase: 'relayed', relayTxHash: HASH_B, outcome: 'arrival-unobserved' }
    );
    expect(relayed.legs.map(blocksSpending)).toEqual([false]);
    const next = authorizeDepositLeg(relayed, usdcLeg(HASH_C));
    expect(next.legs.map(leg => leg.phase)).toEqual(['relayed', 'funding-authorized']);
    expect(next.phase).toBe('open');
  });

  it('refuses a step back and an unknown leg', () => {
    let checkpoint = authorizeDepositLeg(fresh(), usdcLeg(HASH_A));
    checkpoint = updateDepositLeg(checkpoint, HASH_A, { phase: 'unspent', outcome: 'unspent' });
    expect(() => updateDepositLeg(checkpoint, HASH_A, { phase: 'funded' })).toThrow();
    expect(() => updateDepositLeg(checkpoint, HASH_C, { phase: 'funded' })).toThrow();
  });

  it('refuses a relayed leg with no batch hash', () => {
    const checkpoint = updateDepositLeg(authorizeDepositLeg(fresh(), usdcLeg(HASH_A)), HASH_A, { phase: 'funded' });
    expect(() => updateDepositLeg(checkpoint, HASH_A, { phase: 'relayed' })).toThrow();
  });
});

describe('carryDepositAddressCheckpoint', () => {
  it('keeps the restored legs under the new run id', () => {
    const restored = authorizeDepositLeg(fresh('99'), usdcLeg(HASH_A, '99'));
    const carried = carryDepositAddressCheckpoint(restored, {
      runId: '100',
      account: ACCOUNT,
      relayAddress: upperHex(RELAY),
      funder: upperHex(FUNDER)
    });
    expect(carried.sourceRunId).toBe('100');
    expect(carried.legs).toEqual(restored.legs);
    expect(carried.phase).toBe('open');
  });

  it('drops the settled legs of the restored record', () => {
    let restored = authorizeDepositLeg(fresh('99'), usdcLeg(HASH_A, '99'));
    restored = updateDepositLeg(restored, HASH_A, { phase: 'unspent', outcome: 'unspent' });
    restored = authorizeDepositLeg(restored, usdcLeg(HASH_C, '99'));
    const carried = carryDepositAddressCheckpoint(restored, {
      runId: '100',
      account: ACCOUNT,
      relayAddress: RELAY,
      funder: FUNDER
    });
    expect(carried.legs.map(leg => leg.funding.hash)).toEqual([HASH_C]);
  });

  it.each([
    ['another account', { account: 'mm1qother' }],
    ['another relay address', { relayAddress: FUNDER }],
    ['another funder', { funder: RELAY }]
  ])('refuses a restored record for %s', (_name, change) => {
    const restored = fresh('99');
    expect(() =>
      carryDepositAddressCheckpoint(restored, {
        runId: '100',
        account: ACCOUNT,
        relayAddress: RELAY,
        funder: FUNDER,
        ...change
      })
    ).toThrow();
  });
});

describe('parseDepositAddressCheckpoint', () => {
  const valid = () => JSON.parse(JSON.stringify(authorizeDepositLeg(fresh(), usdcLeg(HASH_A))));

  it('reads its own output', () => {
    expect(parseDepositAddressCheckpoint(valid())).toEqual(authorizeDepositLeg(fresh(), usdcLeg(HASH_A)));
  });

  it.each([
    ['an unknown field', (value: Record<string, unknown>) => ({ ...value, extra: 1 })],
    ['another version', (value: Record<string, unknown>) => ({ ...value, version: 2 })],
    ['a phase that does not match the legs', (value: Record<string, unknown>) => ({ ...value, phase: 'complete' })],
    ['a mixed-case relay address', (value: Record<string, unknown>) => ({ ...value, relayAddress: upperHex(RELAY) })]
  ])('refuses %s', (_name, change) => {
    expect(() => parseDepositAddressCheckpoint(change(valid()))).toThrow();
  });

  it('refuses two legs with one funding transfer', () => {
    const value = valid();
    value.legs = [value.legs[0], value.legs[0]];
    expect(() => parseDepositAddressCheckpoint(value)).toThrow('one funding transfer');
  });
});

type FundingCase = [Parameters<typeof fundingDisposition>[0], ReturnType<typeof fundingDisposition>];
const AMOUNT = 2_000_000n;
const used = { nonce: 7, latestNonce: 8, amount: AMOUNT };
const FUNDING_CASES: FundingCase[] = [
  [{ ...used, receipt: 'success', confirmReceipt: 'missing', relayBalance: 0n }, 'funded'],
  [{ ...used, receipt: 'missing', confirmReceipt: 'success', relayBalance: 0n }, 'funded'],
  [{ ...used, receipt: 'reverted', confirmReceipt: 'reverted', relayBalance: AMOUNT }, 'unspent'],
  // A lagging node can miss a mined receipt: the funds at the relay address decide, and else a second read.
  [{ ...used, receipt: 'missing', confirmReceipt: 'missing', relayBalance: AMOUNT }, 'funded'],
  [{ ...used, receipt: 'missing', confirmReceipt: 'missing', relayBalance: AMOUNT - 1n }, 'unspent'],
  [{ ...used, receipt: 'missing', confirmReceipt: 'missing', relayBalance: 0n }, 'unspent'],
  // A free nonce: the signed transfer can still be included.
  [{ ...used, latestNonce: 7, receipt: 'missing', confirmReceipt: 'missing', relayBalance: 0n }, 'pending'],
  [{ ...used, latestNonce: 7, receipt: 'missing', confirmReceipt: 'missing', relayBalance: AMOUNT }, 'pending']
];

describe('the recovery dispositions', () => {
  it.each(FUNDING_CASES)('reads %p as %s', (args, expected) => {
    expect(fundingDisposition(args)).toBe(expected);
  });

  it('finishes the bridge while funds are at the relay address', () => {
    expect(fundedDisposition(2_000_000n, 2_000_000n)).toBe('finish');
    expect(fundedDisposition(2_500_000n, 2_000_000n)).toBe('finish');
    expect(fundedDisposition(1_000_000n, 2_000_000n)).toBe('finish-partial');
    expect(fundedDisposition(0n, 2_000_000n)).toBe('closed');
  });
});

describe('the checkpoint file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deposit-address-checkpoint-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves owner-only and loads the same record', () => {
    const path = join(dir, 'roundtrip.json');
    expect(loadDepositAddressCheckpoint(path)).toBeUndefined();
    const checkpoint = authorizeDepositLeg(fresh(), usdcLeg(HASH_A));
    saveDepositAddressCheckpoint(path, checkpoint);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadDepositAddressCheckpoint(path)).toEqual(checkpoint);
    expect(readFileSync(path, 'utf8').endsWith('\n')).toBe(true);
    expect(fundingGate(path, 'agglayer')).toBe(`${path}.fund-agglayer`);
  });

  it('refuses a link and an empty file', () => {
    const target = join(dir, 'target.json');
    saveDepositAddressCheckpoint(target, fresh());
    const link = join(dir, 'link.json');
    symlinkSync(target, link);
    expect(() => loadDepositAddressCheckpoint(link)).toThrow();
    const empty = join(dir, 'empty.json');
    writeFileSync(empty, '');
    expect(() => loadDepositAddressCheckpoint(empty)).toThrow();
  });
});
