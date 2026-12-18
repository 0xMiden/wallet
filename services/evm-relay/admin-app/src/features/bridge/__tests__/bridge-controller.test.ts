// The runner of the gas bridge flow: the guards that keep the money of the relayer safe (no confirm without a usable
// quote, one bridge request for each confirm, a stop after a session end) and the flow from the confirm to the result.
// Run: yarn admin:test (in services/evm-relay).
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import type {
  BridgeQuote,
  BridgeQuoteRequest,
  BridgeRequest,
  BridgeResult,
  BridgeStatus,
  ChainOk,
  Overview,
  SwapStatus
} from '../../../lib/api';
import { ApiError } from '../../../lib/errors';
import { BridgeController } from '../bridge-controller';
import type { BridgeDeps } from '../bridge-controller';

const START = 1_800_000_000_000;
const DEPOSIT = `0x${'de'.repeat(20)}`;
const HASH = `0x${'ab'.repeat(32)}`;

function chain(chainId: number, name: string, symbol: string): ChainOk {
  return {
    chainId,
    name,
    explorerTxUrl: null,
    explorerAddressUrl: null,
    control: null,
    controlAbsent: false,
    rpc: null,
    status: 'ok',
    unavailable: false,
    gasBridge: true,
    native: { symbol, decimals: 18, balance: '2000000000000000000', priceUsd: '2500' },
    tokens: [],
    gas: { level: 'critical', relaysLeft: 20, costPerRelayWei: '100000000000000', costSource: 'history' },
    stats: {
      pending: 0,
      relays: { succeeded: 0, reverted: 0, expired: 0 },
      rebalances: { succeeded: 0, reverted: 0, expired: 0 },
      relaysLast24h: 0,
      gasSpentWei: '0',
      recentRelayCostWei: null,
      charges: null
    },
    swap: { available: true, reason: null }
  };
}

const OVERVIEW: Overview = {
  auth: { provider: 'google' },
  operator: 'ops@miden.team',
  mode: 'deduct',
  gasMode: null,
  alerts: null,
  relayer: `0x${'7a'.repeat(20)}`,
  revision: 'abc',
  generatedAt: START,
  limits: {
    minSwapUsd: 5,
    slippageBps: 50,
    maxPriceDeviationBps: 300,
    lowRelaysLeft: 100,
    criticalRelaysLeft: 25,
    quoteSeconds: 30,
    maxBridgeUsd: 100
  },
  chains: [chain(1, 'Ethereum', 'ETH'), chain(137, 'Polygon', 'POL')]
};

function quoteFor(request: BridgeQuoteRequest): BridgeQuote {
  return {
    ...request,
    fromSymbol: 'ETH',
    toSymbol: 'POL',
    amountOut: '99000000000000000000',
    minAmountOut: '98000000000000000000',
    referenceOut: '100000000000000000000',
    deviationBps: -100,
    timeEstimateSeconds: 45,
    gas: null,
    validUntil: Math.floor(Date.now() / 1000) + 30
  };
}

interface Harness {
  controller: BridgeController;
  quotes: BridgeQuoteRequest[];
  posts: BridgeRequest[];
  transferPolls: string[];
  deliveryPolls: string[];
  sessionEnds: () => number;
  writes: (boolean | null)[];
}

function harness(
  options: {
    post?: (request: BridgeRequest) => Promise<BridgeResult>;
    transfer?: (id: string, count: number) => Promise<SwapStatus>;
    delivery?: (count: number) => Promise<BridgeStatus>;
  } = {}
): Harness {
  const quotes: BridgeQuoteRequest[] = [];
  const posts: BridgeRequest[] = [];
  const transferPolls: string[] = [];
  const deliveryPolls: string[] = [];
  const writes: (boolean | null)[] = [];
  let sessionEnds = 0;
  const deps: BridgeDeps = {
    fetchBridgeQuote: request => {
      quotes.push(request);
      return Promise.resolve(quoteFor(request));
    },
    postBridge: request => {
      posts.push(request);
      if (options.post) return options.post(request);
      return Promise.resolve({
        fromChainId: request.fromChainId,
        toChainId: request.toChainId,
        depositAddress: DEPOSIT,
        minAmountOut: request.minAmountOut,
        job: { id: 'job-1', state: 'pending', txHash: HASH },
        logged: true
      });
    },
    fetchSwapStatus: (chainId, id) => {
      transferPolls.push(id);
      if (options.transfer) return options.transfer(id, transferPolls.length);
      return Promise.resolve({ chainId, job: { id, state: 'succeeded', txHash: HASH } });
    },
    fetchBridgeStatus: depositAddress => {
      deliveryPolls.push(depositAddress);
      if (options.delivery) return options.delivery(deliveryPolls.length);
      return Promise.resolve({
        depositAddress,
        state: 'delivered',
        amountOut: '99000000000000000000',
        destinationTxHash: HASH
      });
    },
    getOverview: () => OVERVIEW,
    onSessionEnd: () => {
      sessionEnds += 1;
    },
    onActivity: () => {},
    onWrite: logged => {
      writes.push(logged);
    },
    now: () => Date.now()
  };
  return {
    controller: new BridgeController(deps),
    quotes,
    posts,
    transferPolls,
    deliveryPolls,
    sessionEnds: () => sessionEnds,
    writes
  };
}

/** Open the sheet for Polygon, type 0.01 ETH, and let the quote land. */
async function quoted(h: Harness) {
  h.controller.open(137);
  h.controller.setAmount('0.01');
  await jest.advanceTimersByTimeAsync(400);
}

beforeEach(() => {
  jest.useFakeTimers({ now: START });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('bridge controller', () => {
  test('the quote always asks for Ethereum to the chain of the card', async () => {
    const h = harness();
    await quoted(h);
    expect(h.quotes).toEqual([{ fromChainId: 1, toChainId: 137, amountIn: '10000000000000000' }]);
    expect(h.controller.getSnapshot().quote?.minAmountOut).toBe('98000000000000000000');
  });

  test('a confirm sends one bridge request with the minimum of the quote, then follows both steps to the end', async () => {
    const h = harness();
    await quoted(h);
    h.controller.confirm();
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(0);
    expect(h.posts).toEqual([
      { fromChainId: 1, toChainId: 137, amountIn: '10000000000000000', minAmountOut: '98000000000000000000' }
    ]);
    expect(h.writes).toEqual([true]);
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.transferPolls).toEqual(['job-1']);
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.deliveryPolls).toEqual([DEPOSIT]);
    const state = h.controller.getSnapshot();
    expect(state.flow.phase).toBe('done');
    expect(state.flow.delivery).toMatchObject({ status: 'done', amountOut: '99000000000000000000' });
    // An end state: no more reads.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(h.deliveryPolls).toHaveLength(1);
  });

  test('an expired quote is never sent: the confirm reads a new quote', async () => {
    const h = harness();
    await quoted(h);
    h.controller.close();
    await jest.advanceTimersByTimeAsync(31_000);
    h.controller.open(137);
    // The open reads a new quote at once, because the old one expired.
    await jest.advanceTimersByTimeAsync(0);
    expect(h.quotes).toHaveLength(2);
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(0);
    expect(h.posts).toHaveLength(1);
    expect(h.controller.getSnapshot().flow.request?.minAmountOut).toBe('98000000000000000000');
  });

  test('the flow goes on while the sheet is closed, and the sheet shows it again', async () => {
    const h = harness({
      delivery: count =>
        Promise.resolve({
          depositAddress: DEPOSIT,
          state: count < 3 ? 'processing' : 'delivered',
          amountOut: null,
          destinationTxHash: null
        })
    });
    await quoted(h);
    h.controller.confirm();
    h.controller.close();
    await jest.advanceTimersByTimeAsync(12_000);
    expect(h.deliveryPolls).toHaveLength(3);
    expect(h.controller.getSnapshot()).toMatchObject({ sheetOpen: false, dismissed: false, flow: { phase: 'done' } });
    // The flow bar opens the sheet of the flow again: it shows the result.
    h.controller.open(137);
    expect(h.controller.getSnapshot()).toMatchObject({ sheetOpen: true, flow: { phase: 'done' } });
    // After the operator saw it, a bridge to another chain starts a new flow.
    h.controller.close();
    h.controller.open(8453);
    expect(h.controller.getSnapshot()).toMatchObject({ toChainId: 8453, flow: { phase: 'edit' }, amountText: '' });
  });

  test('while a flow runs, every open shows that flow', async () => {
    const h = harness({ transfer: id => Promise.resolve({ chainId: 1, job: { id, state: 'pending', txHash: HASH } }) });
    await quoted(h);
    h.controller.confirm();
    h.controller.close();
    h.controller.open(8453);
    expect(h.controller.getSnapshot()).toMatchObject({ toChainId: 137, flow: { phase: 'running' } });
  });

  test('unknown keeps reading; a refund ends the flow', async () => {
    const h = harness({
      delivery: count =>
        Promise.resolve({
          depositAddress: DEPOSIT,
          state: count === 1 ? 'unknown' : 'refunded',
          amountOut: null,
          destinationTxHash: null
        })
    });
    await quoted(h);
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(6000);
    expect(h.controller.getSnapshot().flow.delivery.unknown).toBe(true);
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.controller.getSnapshot().flow).toMatchObject({ phase: 'failed', delivery: { status: 'refunded' } });
  });

  test('quote_changed asks for a new quote and waits for a new confirm', async () => {
    const h = harness({
      post: () => Promise.reject(new ApiError({ kind: 'api', status: 409, code: 'quote_changed' }))
    });
    await quoted(h);
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(0);
    expect(h.quotes).toHaveLength(2);
    expect(h.controller.getSnapshot().flow).toMatchObject({ phase: 'edit', needsQuote: false });
    expect(h.posts).toHaveLength(1);
  });

  test('a session error ends the flow and stops every read', async () => {
    const h = harness({ transfer: () => Promise.reject(new ApiError({ kind: 'session' })) });
    await quoted(h);
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.controller.getSnapshot().flow.phase).toBe('session');
    expect(h.sessionEnds()).toBe(1);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(h.transferPolls).toHaveLength(1);
  });
});
