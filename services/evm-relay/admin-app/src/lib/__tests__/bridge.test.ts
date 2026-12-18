// The readers of the gas bridge (the overview fields, the bridge rows, the three bridge answers) and the shared rules
// of the source chain (bridge-sources.ts).
// Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import { overviewBody } from '../__fixtures__/overview';
import {
  BRIDGE_SOURCE_CHAIN_ID,
  readBridgeQuote,
  readBridgeResult,
  readBridgeStatus,
  readOverview,
  readTransactions,
  type Chain,
  type ChainOk
} from '../api';
import { bridgeDestinations, bridgeSource, bridgeSourceProblem, isBridgeDestination } from '../bridge-sources';

const DEPOSIT = `0x${'de'.repeat(20)}`;
const HASH = `0x${'ab'.repeat(32)}`;

function base(): ChainOk {
  const chain = readOverview(overviewBody()).chains.find(item => item.chainId === 8453);
  if (chain === undefined || chain.status !== 'ok') throw new Error('The fixture has no Base chain.');
  return chain;
}

function quoteBody(over: Record<string, unknown> = {}) {
  return {
    fromChainId: 1,
    toChainId: 137,
    fromSymbol: 'ETH',
    toSymbol: 'POL',
    amountIn: '10000000000000000',
    amountOut: '155000000000000000000',
    minAmountOut: '153000000000000000000',
    referenceOut: '156000000000000000000',
    deviationBps: -60,
    timeEstimateSeconds: 20,
    gas: { units: '21000', feeWei: '72240000000000' },
    validUntil: 1_800_000_030,
    ...over
  };
}

function rowBody(kind: string, detail: unknown) {
  return {
    id: HASH,
    kind,
    state: 'succeeded',
    evmAddress: DEPOSIT,
    txHash: HASH,
    nonce: 1,
    attempts: 1,
    createdAt: 1,
    finishedAt: 2,
    gasUsed: '21000',
    feeWei: '1',
    operator: 'ops@miden.team',
    charge: null,
    detail
  };
}

describe('the overview fields', () => {
  test('gasBridge and maxBridgeUsd, and their values from a Worker older than the gas bridge', () => {
    const overview = readOverview(overviewBody());
    expect(overview.limits.maxBridgeUsd).toBe(100);
    expect(base().gasBridge).toBe(true);
    const body = overviewBody();
    const { maxBridgeUsd: _limit, ...limits } = body.limits;
    const old = readOverview({
      ...body,
      limits,
      chains: body.chains.map(chain => ({ ...chain, gasBridge: undefined }))
    });
    expect(old.limits.maxBridgeUsd).toBeNull();
    expect(old.chains.map(chain => (chain.status === 'ok' ? chain.gasBridge : null))).toEqual([null, false]);
  });

  test('a gasBridge or a maxBridgeUsd of the wrong type is refused', () => {
    const body = overviewBody();
    expect(() =>
      readOverview({ ...body, chains: body.chains.map(chain => ({ ...chain, gasBridge: 'yes' })) })
    ).toThrow();
    expect(() => readOverview({ ...body, limits: { ...body.limits, maxBridgeUsd: -1 } })).toThrow();
  });
});

describe('the bridge rows', () => {
  test('the detail of a bridge row goes to `bridge`, never to `detail`', () => {
    const detail = { toChainId: 137, amountIn: '1', minAmountOut: '2', depositAddress: DEPOSIT };
    const page = readTransactions({ chainId: 1, pending: [], rows: [rowBody('bridge', detail)], nextBefore: null });
    expect(page.rows[0]).toMatchObject({ kind: 'bridge', detail: null, bridge: detail });
    const swap = { token: DEPOSIT, amountIn: '1', minAmountOut: null };
    const swapPage = readTransactions({ chainId: 1, pending: [], rows: [rowBody('swap', swap)], nextBefore: null });
    expect(swapPage.rows[0]).toMatchObject({ kind: 'swap', detail: swap, bridge: null });
    const noDetail = readTransactions({ chainId: 1, pending: [], rows: [rowBody('bridge', null)], nextBefore: null });
    expect(noDetail.rows[0]).toMatchObject({ detail: null, bridge: null });
  });

  test('a bridge row with a bad detail is refused', () => {
    const bad = { toChainId: 137, amountIn: '1', minAmountOut: '2', depositAddress: 'nope' };
    expect(() =>
      readTransactions({ chainId: 1, pending: [], rows: [rowBody('bridge', bad)], nextBefore: null })
    ).toThrow();
  });
});

describe('the bridge answers', () => {
  test('readBridgeQuote', () => {
    expect(readBridgeQuote(quoteBody())).toEqual(quoteBody());
    expect(readBridgeQuote(quoteBody({ gas: null })).gas).toBeNull();
    expect(() => readBridgeQuote(quoteBody({ toChainId: 1 }))).toThrow();
    expect(() => readBridgeQuote(quoteBody({ minAmountOut: '156000000000000000000' }))).toThrow();
    expect(() => readBridgeQuote(quoteBody({ timeEstimateSeconds: -1 }))).toThrow();
  });

  test('readBridgeResult', () => {
    const body = {
      fromChainId: 1,
      toChainId: 137,
      depositAddress: DEPOSIT,
      minAmountOut: '153000000000000000000',
      job: { id: HASH, state: 'pending', txHash: HASH },
      logged: false
    };
    expect(readBridgeResult(body)).toEqual(body);
    expect(() => readBridgeResult({ ...body, depositAddress: '0x12' })).toThrow();
  });

  test('readBridgeStatus', () => {
    const body = { depositAddress: DEPOSIT, state: 'delivered', amountOut: '1', destinationTxHash: HASH };
    expect(readBridgeStatus(body)).toEqual(body);
    expect(readBridgeStatus({ ...body, state: 'unknown', amountOut: null, destinationTxHash: null }).state).toBe(
      'unknown'
    );
    expect(() => readBridgeStatus({ ...body, state: 'lost' })).toThrow();
    expect(() => readBridgeStatus({ ...body, destinationTxHash: '0x1' })).toThrow();
  });
});

describe('the chains of a gas bridge', () => {
  const ethereum: ChainOk = {
    ...base(),
    chainId: BRIDGE_SOURCE_CHAIN_ID,
    name: 'Ethereum',
    native: { ...base().native, balance: '1000000000000000000' }
  };

  test('Ethereum is the source and never a destination', () => {
    const chains: Chain[] = [ethereum, base()];
    expect(bridgeSource(chains)).toEqual({ kind: 'ok', chain: ethereum });
    expect(isBridgeDestination(ethereum)).toBe(false);
    expect(bridgeDestinations(chains).map(chain => chain.chainId)).toEqual([8453]);
  });

  test('the problems of the source, in words', () => {
    expect(bridgeSourceProblem(bridgeSource([base()]))).toBe('Add Ethereum on the Configuration tab to bridge gas.');
    const empty = { ...ethereum, native: { ...ethereum.native, balance: '0' } };
    expect(bridgeSource([empty]).kind).toBe('empty');
    expect(bridgeSource([{ ...ethereum, gasBridge: false }]).kind).toBe('closed');
    expect(bridgeSourceProblem(bridgeSource([ethereum]))).toBeNull();
  });
});
