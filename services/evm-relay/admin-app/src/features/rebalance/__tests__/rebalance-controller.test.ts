// The runner of the rebalance flow: the guards that keep the money of the relayer safe (no confirm without a usable
// quote, no second submit, a stop after a session end) and the flow from the confirm to the result.
// Run: yarn admin:test (in services/evm-relay).
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import type {
  ChainOk,
  Job,
  Overview,
  Quote,
  SwapQuoteRequest,
  SwapRequest,
  SwapResult,
  SwapStatus
} from '../../../lib/api';
import { ApiError } from '../../../lib/errors';
import { RebalanceController } from '../rebalance-controller';
import type { RebalanceDeps } from '../rebalance-controller';

const USDC = `0x${'83'.repeat(20)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const START = 1_800_000_000_000;

function chain(chainId: number, name: string): ChainOk {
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
    gasBridge: false,
    native: { symbol: 'ETH', decimals: 18, balance: '2141000000000000', priceUsd: '3412.55' },
    tokens: [{ token: USDC, symbol: 'USDC', decimals: 6, balance: '412180044', stable: true, swappable: true }],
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
  chains: [chain(8453, 'Base'), chain(42161, 'Arbitrum One')]
};

function quoteFor(request: SwapQuoteRequest, steps: Quote['steps'] = ['approve', 'swap']): Quote {
  return {
    chainId: request.chainId,
    token: request.token,
    tokenSymbol: 'USDC',
    tokenDecimals: 6,
    nativeSymbol: 'ETH',
    amountIn: request.amountIn,
    amountOut: '120000000000000000',
    minAmountOut: '119400000000000000',
    poolFee: 500,
    referenceOut: '120780000000000000',
    deviationBps: -65,
    gas: null,
    steps,
    validUntil: Math.floor(Date.now() / 1000) + 30
  };
}

interface Harness {
  controller: RebalanceController;
  deps: RebalanceDeps;
  quotes: SwapQuoteRequest[];
  posts: SwapRequest[];
  polls: string[];
  sessionEnds: () => number;
  activity: () => number;
  /** `logged` of each POST /swap answer, in order. */
  writes: (boolean | null)[];
}

function harness(
  options: {
    post?: (request: SwapRequest, count: number) => Promise<SwapResult>;
    status?: (id: string, count: number) => Promise<SwapStatus>;
    quote?: (request: SwapQuoteRequest) => Promise<Quote>;
  } = {}
): Harness {
  const quotes: SwapQuoteRequest[] = [];
  const posts: SwapRequest[] = [];
  const polls: string[] = [];
  let sessionEnds = 0;
  let activity = 0;
  const writes: (boolean | null)[] = [];
  const deps: RebalanceDeps = {
    fetchQuote: request => {
      quotes.push(request);
      return options.quote ? options.quote(request) : Promise.resolve(quoteFor(request));
    },
    postSwap: request => {
      posts.push(request);
      const job: Job = { id: hash(posts.length), state: 'pending', txHash: hash(posts.length + 1000) };
      const step = posts.length === 1 ? 'approve' : 'swap';
      return options.post
        ? options.post(request, posts.length)
        : Promise.resolve({ chainId: request.chainId, step, job, logged: posts.length === 1 ? null : false });
    },
    fetchSwapStatus: (chainId, id) => {
      polls.push(id);
      return options.status
        ? options.status(id, polls.length)
        : Promise.resolve({ chainId, job: { id, state: 'succeeded', txHash: hash(9) } });
    },
    getOverview: () => OVERVIEW,
    onSessionEnd: () => {
      sessionEnds += 1;
    },
    onActivity: () => {
      activity += 1;
    },
    onWrite: logged => {
      writes.push(logged);
    },
    now: () => Date.now()
  };
  return {
    controller: new RebalanceController(deps),
    deps,
    quotes,
    posts,
    polls,
    sessionEnds: () => sessionEnds,
    activity: () => activity,
    writes
  };
}

/** Open the sheet on Base and let the first quote land. */
async function opened(h: Harness) {
  h.controller.open(8453, null);
  await jest.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  jest.useFakeTimers({ now: START });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('rebalance controller', () => {
  test('open fills the whole balance and reads a quote for it', async () => {
    const h = harness();
    await opened(h);
    const state = h.controller.getSnapshot();
    expect(state.target).toEqual({ chainId: 8453, token: USDC });
    expect(state.amountText).toBe('412.180044');
    expect(h.quotes).toEqual([{ chainId: 8453, token: USDC, amountIn: '412180044' }]);
    expect(state.quote?.amountIn).toBe('412180044');
    expect(state.flow.steps.map(entry => entry.step)).toEqual(['approve', 'swap']);
  });

  test('a typed amount waits 400 ms before the quote; an invalid amount clears the quote', async () => {
    const h = harness();
    await opened(h);
    h.controller.setAmount('100');
    await jest.advanceTimersByTimeAsync(399);
    expect(h.quotes).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(h.quotes[1]?.amountIn).toBe('100000000');
    h.controller.setAmount('4');
    await jest.advanceTimersByTimeAsync(400);
    expect(h.quotes).toHaveLength(2);
    expect(h.controller.getSnapshot().quote).toBeNull();
  });

  test('no confirm without a quote of the typed amount, or after the quote time is over', async () => {
    const h = harness();
    await opened(h);
    h.controller.setAmount('100');
    // The quote of 412.18 is on screen, but the field says 100.
    h.controller.confirm();
    expect(h.posts).toHaveLength(0);
    expect(h.controller.getSnapshot().flow.phase).toBe('edit');
    await jest.advanceTimersByTimeAsync(400);
    // The quote expires: no confirm, and the tick reads a new one.
    jest.setSystemTime(START + 31_000);
    h.controller.confirm();
    expect(h.posts).toHaveLength(0);
    h.controller.tick();
    await jest.advanceTimersByTimeAsync(0);
    expect(h.quotes).toHaveLength(3);
    h.controller.confirm();
    expect(h.posts).toHaveLength(1);
  });

  test('a quote for another chain or token is refused as a shape error', async () => {
    const h = harness({ quote: request => Promise.resolve(quoteFor({ ...request, chainId: 1 })) });
    await opened(h);
    const state = h.controller.getSnapshot();
    expect(state.quote).toBeNull();
    expect(state.quoteError).toBeInstanceOf(ApiError);
  });

  test('the happy path: approve, swap, done; a second confirm sends nothing', async () => {
    const h = harness();
    await opened(h);
    h.controller.confirm();
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(0);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]).toEqual({
      chainId: 8453,
      token: USDC,
      amountIn: '412180044',
      minAmountOut: '119400000000000000'
    });
    expect(h.controller.getSnapshot().balanceAtConfirm).toBe(2_141_000_000_000_000n);
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.polls).toEqual([hash(1)]);
    expect(h.posts).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(3000);
    const state = h.controller.getSnapshot();
    expect(state.flow.phase).toBe('done');
    expect(state.finishedAt).toBe(START + 6000);
    expect(h.activity()).toBeGreaterThanOrEqual(3);
    // Each sent step is a write of the change log; its `logged` goes to the page as it came.
    expect(h.writes).toEqual([null, false]);
    h.controller.confirm();
    expect(h.posts).toHaveLength(2);
  });

  test('closing the sheet does not stop the flow; the result waits in the flow bar until seen', async () => {
    const h = harness();
    await opened(h);
    h.controller.confirm();
    h.controller.close();
    expect(h.controller.getSnapshot().dismissed).toBe(false);
    await jest.advanceTimersByTimeAsync(6000);
    let state = h.controller.getSnapshot();
    expect(state.flow.phase).toBe('done');
    expect(state.dismissed).toBe(false);
    // Open and close again: the operator saw the result.
    h.controller.open(8453, USDC);
    h.controller.close();
    state = h.controller.getSnapshot();
    expect(state.dismissed).toBe(true);
    // The next open starts a new flow.
    h.controller.open(8453, null);
    expect(h.controller.getSnapshot().flow.phase).toBe('edit');
  });

  test('while a flow runs, opening another chain shows that flow', async () => {
    const h = harness({
      status: id => Promise.resolve({ chainId: 8453, job: { id, state: 'pending', txHash: hash(9) } })
    });
    await opened(h);
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(0);
    h.controller.close();
    h.controller.open(42161, null);
    const state = h.controller.getSnapshot();
    expect(state.target?.chainId).toBe(8453);
    expect(state.flow.phase).toBe('running');
    h.controller.selectToken(`0x${'11'.repeat(20)}`);
    expect(h.controller.getSnapshot().target?.token).toBe(USDC);
  });

  test('a session error on the swap ends the flow and stops every request', async () => {
    const h = harness({ post: () => Promise.reject(new ApiError({ kind: 'session', status: 401 })) });
    await opened(h);
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(h.controller.getSnapshot().flow.phase).toBe('session');
    expect(h.sessionEnds()).toBe(1);
    expect(h.posts).toHaveLength(1);
    expect(h.polls).toHaveLength(0);
  });

  test('a session end elsewhere stops the polling and the quotes', async () => {
    const h = harness({
      status: id => Promise.resolve({ chainId: 8453, job: { id, state: 'pending', txHash: hash(9) } })
    });
    await opened(h);
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.polls).toHaveLength(1);
    h.controller.sessionEnded();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(h.polls).toHaveLength(1);
    expect(h.controller.getSnapshot().flow.phase).toBe('session');
    h.controller.retryQuote();
    await jest.advanceTimersByTimeAsync(1000);
    expect(h.quotes).toHaveLength(1);
  });

  test('a failed status read keeps the flow and waits longer before the next read', async () => {
    const h = harness({
      status: (id, count) =>
        count <= 2
          ? Promise.reject(new ApiError({ kind: 'network' }))
          : Promise.resolve({ chainId: 8453, job: { id, state: 'pending', txHash: hash(9) } })
    });
    await opened(h);
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.polls).toHaveLength(1);
    expect(h.controller.getSnapshot().flow.pollTrouble).toBe(true);
    await jest.advanceTimersByTimeAsync(5999);
    expect(h.polls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(h.polls).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(12_000);
    expect(h.polls).toHaveLength(3);
    const state = h.controller.getSnapshot();
    expect(state.flow.phase).toBe('running');
    expect(state.flow.pollTrouble).toBe(false);
  });

  test('quote_changed returns to edit and reads a new quote before the next confirm', async () => {
    const h = harness({
      post: () => Promise.reject(new ApiError({ kind: 'api', status: 409, code: 'quote_changed' }))
    });
    await opened(h);
    h.controller.confirm();
    await jest.advanceTimersByTimeAsync(0);
    const state = h.controller.getSnapshot();
    expect(state.flow.phase).toBe('edit');
    expect(state.flow.error?.code).toBe('quote_changed');
    expect(h.quotes).toHaveLength(2);
    expect(state.flow.needsQuote).toBe(false);
  });
});
