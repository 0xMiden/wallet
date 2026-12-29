/**
 * @jest-environment node
 */
import { describe, expect, it, jest } from '@jest/globals';
import { decodeFunctionData, encodeFunctionResult, erc20Abi, isHex, parseTransaction, type Hex } from 'viem';

import {
  ADMIN_NOW,
  ADMIN_URL,
  adminFixture,
  answerRelayer,
  type AdminFixture,
  type AdminFixtureOptions,
  type RelayerState
} from './admin-fakes';
import { TEST_EXECUTOR, bodyOf, relayConfigOf } from './harness';
import type { AdminContext } from '../src/admin/contract';
import { swap, swapQuote, swapStatus } from '../src/admin/routes/swap';
import { QUOTER_ABI, ROUTER_ABI } from '../src/admin/uniswap';
import type { RpcCall, RpcOutcome } from '../src/chain';
import { isRecord } from '../src/http';
import { PriceUnavailableError } from '../src/prices';

const USDC: Hex = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH: Hex = '0x4200000000000000000000000000000000000006';
const ROUTER: Hex = '0x2626664c2603336e57b271c5c0b26f421741e481';
const QUOTER: Hex = '0x3d4e44eb1374240ce5f1b871ab261cd16335b76a';
/** Ethereum: the USDC of the default fee tokens and the quoter. */
const ETHEREUM_USDC: Hex = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const ETHEREUM_QUOTER: Hex = '0x61ffe014ba17989e743c5f6cb21bf9697530b21e';
const AMOUNT_IN = 100_000_000n; // 100 USDC
/** 100 USD at the fake ETHUSDT price of 2000. */
const REFERENCE = 50_000_000_000_000_000n;
/** The reference less 3 %. */
const FLOOR = 48_500_000_000_000_000n;
/** The best tier (500) pays 20 basis points under the reference. */
const BEST_OUT = 49_900_000_000_000_000n;
/** BEST_OUT less 0.5 %. */
const QUOTED_MIN = 49_650_500_000_000_000n;
const DEADLINE = Math.floor(ADMIN_NOW / 1000) + 600;

/** The chain that the fake RPC shows. A test changes a field before it calls the route. */
interface ChainState extends RelayerState {
  tokenBalance: bigint;
  allowance: bigint;
  /** The output of each fee tier. A tier that is not in the map reverts: it has no pool. */
  quotes: Map<number, bigint>;
}

/** The `to` and `data` of the transaction object of an eth_call or an eth_estimateGas. */
function transactionOf(call: RpcCall): { to: Hex; data: Hex } {
  const [transaction] = call.params;
  if (!isRecord(transaction) || !isHex(transaction.to) || !isHex(transaction.data)) {
    throw new Error('The call has no transaction object.');
  }
  return { to: transaction.to, data: transaction.data };
}

function quoterAnswer(state: ChainState, data: Hex): RpcOutcome {
  const amountOut = state.quotes.get(decodeFunctionData({ abi: QUOTER_ABI, data }).args[0].fee);
  if (amountOut === undefined) return { error: { code: 3, message: 'execution reverted' } };
  const result: [bigint, bigint, number, bigint] = [amountOut, 0n, 0, 0n];
  return { result: encodeFunctionResult({ abi: QUOTER_ABI, functionName: 'quoteExactInputSingle', result }) };
}

function tokenAnswer(state: ChainState, data: Hex): RpcOutcome {
  const { functionName } = decodeFunctionData({ abi: erc20Abi, data });
  switch (functionName) {
    case 'decimals':
      return { result: encodeFunctionResult({ abi: erc20Abi, functionName, result: 6 }) };
    case 'symbol':
      return { result: encodeFunctionResult({ abi: erc20Abi, functionName, result: 'USDC' }) };
    case 'balanceOf':
      return { result: encodeFunctionResult({ abi: erc20Abi, functionName, result: state.tokenBalance }) };
    case 'allowance':
      return { result: encodeFunctionResult({ abi: erc20Abi, functionName, result: state.allowance }) };
    default:
      throw new Error(`An unexpected token call ${functionName}.`);
  }
}

function ethCallAnswer(state: ChainState, call: RpcCall): RpcOutcome | undefined {
  if (call.method !== 'eth_call') return undefined;
  const { to, data } = transactionOf(call);
  switch (to) {
    case QUOTER:
    case ETHEREUM_QUOTER:
      return quoterAnswer(state, data);
    case USDC:
    case ETHEREUM_USDC:
      return tokenAnswer(state, data);
    default:
      throw new Error(`An eth_call to an unknown contract ${to}.`);
  }
}

interface SwapFixture extends AdminFixture {
  state: ChainState;
}

function fixture(path: string, body: unknown, options: AdminFixtureOptions = {}): SwapFixture {
  const state: ChainState = {
    nonce: 7,
    balance: 10n ** 18n,
    baseFee: 1_000_000_000n,
    priorityFee: 100_000_000n,
    estimate: 150_000n,
    tokenBalance: 500_000_000n,
    allowance: AMOUNT_IN,
    quotes: new Map([
      [500, BEST_OUT],
      [3000, 49_500_000_000_000_000n]
    ])
  };
  const made = adminFixture({ method: 'POST', path, body, ...options });
  answerRelayer(made.rpc, state);
  made.rpc.on((_chainId, call) => ethCallAnswer(state, call));
  return { ...made, state };
}

function quoteFixture(overrides: Record<string, unknown> = {}, options: AdminFixtureOptions = {}): SwapFixture {
  const body = { chainId: 8453, token: USDC, amountIn: AMOUNT_IN.toString(), ...overrides };
  return fixture('/admin/api/swap/quote', body, options);
}

function swapBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chainId: 8453,
    token: USDC,
    amountIn: AMOUNT_IN.toString(),
    minAmountOut: QUOTED_MIN.toString(),
    ...overrides
  };
}

function swapFixture(overrides: Record<string, unknown> = {}, options: AdminFixtureOptions = {}): SwapFixture {
  return fixture('/admin/api/swap', swapBody(overrides), options);
}

/** The same context with a new request of the same body: a second click. `later` moves the clock. */
function again(context: AdminContext, later = 0): AdminContext {
  const request = new Request(`${ADMIN_URL}/admin/api/swap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ADMIN_URL },
    body: JSON.stringify(swapBody())
  });
  return { ...context, request, now: () => ADMIN_NOW + later };
}

/** The transaction that the test Sender broadcast last. */
function lastBroadcast(made: SwapFixture) {
  const broadcast = made.senders.broadcasts.at(-1);
  if (broadcast === undefined) throw new Error('Nothing was broadcast.');
  const parsed = parseTransaction(broadcast.raw);
  if (parsed.data === undefined) throw new Error('No call.');
  return { ...parsed, to: parsed.to?.toLowerCase(), data: parsed.data };
}

/** The spender and the amount of the approve that the test Sender broadcast last. */
function lastApprove(made: SwapFixture): { spender: string; amount: bigint } {
  const { to, data } = lastBroadcast(made);
  expect(to).toBe(USDC);
  const approve = decodeFunctionData({ abi: erc20Abi, data });
  if (approve.functionName !== 'approve') throw new Error('not approve');
  return { spender: approve.args[0].toLowerCase(), amount: approve.args[1] };
}

describe('POST /admin/api/swap/quote', () => {
  it('quotes the best fee tier with the price check and estimates the swap when the allowance is enough', async () => {
    const made = quoteFixture();
    await expect(bodyOf(await swapQuote(made.context))).resolves.toEqual({
      chainId: 8453,
      token: USDC,
      tokenSymbol: 'USDC',
      tokenDecimals: 6,
      nativeSymbol: 'ETH',
      amountIn: AMOUNT_IN.toString(),
      amountOut: BEST_OUT.toString(),
      minAmountOut: QUOTED_MIN.toString(),
      poolFee: 500,
      referenceOut: REFERENCE.toString(),
      deviationBps: -20,
      gas: { units: '150000', feeWei: (150_000n * 1_100_000_000n).toString() },
      steps: ['swap'],
      validUntil: Math.floor(ADMIN_NOW / 1000) + 30
    });
    expect(made.prices.requests).toEqual([['ETHUSDT']]);
    // The estimate is the swap from the relayer on the router.
    const estimate = made.rpc.calls.find(({ call }) => call.method === 'eth_estimateGas');
    expect(estimate?.call.params).toEqual([expect.objectContaining({ from: TEST_EXECUTOR, to: ROUTER })]);
  });

  it('refuses a quote under the price floor', async () => {
    const made = quoteFixture();
    made.state.quotes = new Map([[500, FLOOR - 1n]]);
    await expect(swapQuote(made.context)).rejects.toMatchObject({ status: 409, code: 'price_check_failed' });
  });

  it('never quotes without a price of the native coin', async () => {
    const made = quoteFixture();
    made.prices.error = new PriceUnavailableError('No price.');
    await expect(swapQuote(made.context)).rejects.toMatchObject({ status: 503, code: 'price_unavailable' });
  });

  it('refuses less than the minimum amount and more than the balance', async () => {
    const low = quoteFixture({ amountIn: '1999999' });
    await expect(swapQuote(low.context)).rejects.toMatchObject({ status: 400, code: 'amount_too_low' });
    const high = quoteFixture();
    high.state.tokenBalance = AMOUNT_IN - 1n;
    await expect(swapQuote(high.context)).rejects.toMatchObject({ status: 409, code: 'insufficient_balance' });
  });

  it('accepts exactly the minimum amount', async () => {
    const made = quoteFixture({ amountIn: '2000000' });
    made.state.quotes = new Map([[500, 1_000_000_000_000_000n]]);
    await expect(bodyOf(await swapQuote(made.context))).resolves.toMatchObject({ referenceOut: '1000000000000000' });
  });

  it('refuses a token that is not a stable fee token', async () => {
    const other: Hex = `0x${'0b'.repeat(20)}`;
    const relayConfig = relayConfigOf({ '8453': { feeTokens: { [other]: 'BTCUSDT' } } }, { feeRecipient: undefined });
    for (const made of [quoteFixture({ token: other }, { relayConfig }), quoteFixture({ token: WETH })]) {
      await expect(swapQuote(made.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
      expect(made.rpc.batches).toBe(0);
    }
  });
});

describe('POST /admin/api/swap', () => {
  it('sends the swap to the router, and the native coin can only go to the relayer', async () => {
    const made = swapFixture();
    await expect(bodyOf(await swap(made.context))).resolves.toMatchObject({ chainId: 8453, step: 'swap' });
    const tx = lastBroadcast(made);
    expect(tx).toMatchObject({
      to: ROUTER,
      nonce: 7,
      gas: 180_000n,
      maxFeePerGas: 4_100_000_000n,
      maxPriorityFeePerGas: 100_000_000n
    });
    expect(tx.value ?? 0n).toBe(0n);

    const multicall = decodeFunctionData({ abi: ROUTER_ABI, data: tx.data });
    if (multicall.functionName !== 'multicall') throw new Error('not a multicall');
    const [deadline, calls] = multicall.args;
    expect(deadline).toBe(BigInt(DEADLINE));
    const [exact, unwrap, ...more] = calls.map(data => decodeFunctionData({ abi: ROUTER_ABI, data }));
    expect(more).toEqual([]);
    if (exact?.functionName !== 'exactInputSingle') throw new Error('not exactInputSingle');
    const { tokenIn, tokenOut, ...params } = exact.args[0];
    expect([tokenIn.toLowerCase(), tokenOut.toLowerCase()]).toEqual([USDC, WETH]);
    // The recipient 2 is the router itself. The unwrap then sends the native coin to the relayer.
    expect(params).toEqual({
      fee: 500,
      recipient: '0x0000000000000000000000000000000000000002',
      amountIn: AMOUNT_IN,
      amountOutMinimum: QUOTED_MIN,
      sqrtPriceLimitX96: 0n
    });
    if (unwrap?.functionName !== 'unwrapWETH9') throw new Error('not unwrapWETH9');
    expect(unwrap.args[0]).toBe(QUOTED_MIN);
    expect(unwrap.args[1].toLowerCase()).toBe(TEST_EXECUTOR);

    expect(made.senders.rows(8453)).toEqual([expect.objectContaining({ evm_address: ROUTER, deadline: DEADLINE })]);
  });

  it('refuses 4.999999 USDC on Ethereum, where the minimum is 5 USD, and accepts 5 USDC', async () => {
    /** 5 USD at 2000 USD per coin. */
    const reference = 2_500_000_000_000_000n;
    const ethereum = (amountIn: string): SwapFixture => {
      const minAmountOut = reference.toString();
      const made = swapFixture({ chainId: 1, token: ETHEREUM_USDC, amountIn, minAmountOut }, { chains: [1] });
      made.state.quotes = new Map([[500, reference]]);
      return made;
    };
    const low = ethereum('4999999');
    await expect(swap(low.context)).rejects.toMatchObject({ status: 400, code: 'amount_too_low' });
    expect(low.senders.broadcasts).toHaveLength(0);
    const exact = ethereum('5000000');
    await expect(bodyOf(await swap(exact.context))).resolves.toMatchObject({ chainId: 1, step: 'swap' });
  });

  it('writes rebalance_started once, when the Sender accepts the swap', async () => {
    const made = swapFixture();
    await expect(bodyOf(await swap(made.context))).resolves.toMatchObject({ logged: true });
    const entries = () => made.senders.settingsStore.auditPage({ limit: 10, before: null }).entries;
    expect(entries()).toEqual([
      expect.objectContaining({
        by: 'operator@miden.team',
        chainId: 8453,
        action: 'rebalance_started',
        after: '100 USDC to ETH',
        details: ['Minimum output 0.0496505 ETH']
      })
    ]);
    // The same click again gives the known job and no second entry.
    await expect(bodyOf(await swap(again(made.context, 5_000)))).resolves.toMatchObject({ logged: true });
    expect(entries()).toHaveLength(1);
  });

  it('keeps the submitted swap and answers logged: false when the entry cannot be written', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const made = swapFixture();
    made.senders.auditError = new Error('The Durable Object does not answer.');
    await expect(bodyOf(await swap(made.context))).resolves.toMatchObject({ step: 'swap', logged: false });
    expect(made.senders.rows(8453)).toHaveLength(1);
    logged.mockRestore();
  });

  it('refuses every field that could name a recipient, a router, a pool or calldata', async () => {
    for (const field of ['recipient', 'router', 'pool', 'fee', 'data', 'to']) {
      const made = swapFixture({ [field]: TEST_EXECUTOR });
      await expect(swap(made.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
      expect(made.senders.broadcasts).toHaveLength(0);
    }
  });

  it('approves the exact amount when the allowance is 0', async () => {
    const made = swapFixture();
    made.state.allowance = 0n;
    await expect(bodyOf(await swap(made.context))).resolves.toMatchObject({ step: 'approve' });
    expect(lastApprove(made)).toEqual({ spender: ROUTER, amount: AMOUNT_IN });
  });

  it('resets a non-zero allowance that is too low to 0 first', async () => {
    const made = swapFixture();
    made.state.allowance = 1n;
    await expect(bodyOf(await swap(made.context))).resolves.toMatchObject({ step: 'reset' });
    expect(lastApprove(made)).toEqual({ spender: ROUTER, amount: 0n });
  });

  it('gives the same id to the same click, also a few seconds later, and stores one transaction', async () => {
    const made = swapFixture();
    const first = await bodyOf(await swap(made.context));
    const second = await bodyOf(await swap(again(made.context, 5_000)));
    expect(second.job).toEqual(first.job);
    expect(made.senders.rows(8453)).toHaveLength(1);
    expect(made.senders.broadcasts).toHaveLength(1);
  });

  it('gives a later rebalance a new id; while the first is pending the Sender answers busy with its id', async () => {
    const made = swapFixture();
    await swap(made.context);
    const [first] = made.senders.rows(8453);
    made.state.nonce = 8;
    await expect(swap(again(made.context))).rejects.toMatchObject({
      status: 409,
      code: 'busy',
      extra: { id: first?.id }
    });
    expect(made.senders.broadcasts).toHaveLength(1);
  });

  it('refuses a minimum under the price floor, so a request cannot send 0 or a low value', async () => {
    const low = swapFixture({ minAmountOut: (FLOOR - 1n).toString() });
    await expect(swap(low.context)).rejects.toMatchObject({ status: 409, code: 'price_check_failed' });
    const zero = swapFixture({ minAmountOut: '0' });
    await expect(swap(zero.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    const none = swapFixture({ minAmountOut: undefined });
    await expect(swap(none.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect([low, zero, none].map(made => made.senders.broadcasts.length)).toEqual([0, 0, 0]);
  });

  it('answers quote_changed when the pool now pays less than the minimum', async () => {
    const made = swapFixture();
    made.state.quotes = new Map([[500, QUOTED_MIN - 1n]]);
    await expect(swap(made.context)).rejects.toMatchObject({ status: 409, code: 'quote_changed' });
    expect(made.senders.broadcasts).toHaveLength(0);
  });

  it('runs the price check before an approve too', async () => {
    const made = swapFixture();
    made.state.allowance = 0n;
    made.state.quotes = new Map([[500, FLOOR - 1n]]);
    await expect(swap(made.context)).rejects.toMatchObject({ status: 409, code: 'price_check_failed' });
    expect(made.senders.broadcasts).toHaveLength(0);
  });

  it('answers simulation_failed when the transaction reverts in the estimate', async () => {
    const made = swapFixture();
    made.state.estimate = null;
    await expect(swap(made.context)).rejects.toMatchObject({ status: 409, code: 'simulation_failed' });
    expect(made.senders.broadcasts).toHaveLength(0);
  });
});

describe('GET /admin/api/swap/status', () => {
  it('answers a stored job and 404 for an unknown id', async () => {
    const made = swapFixture();
    const { job } = await bodyOf(await swap(made.context));
    const [row] = made.senders.rows(8453);
    const statusOf = (id: string) => {
      const { context } = adminFixture({ path: `/admin/api/swap/status?chainId=8453&id=${id}`, senders: made.senders });
      return swapStatus(context);
    };
    await expect(bodyOf(await statusOf(String(row?.id)))).resolves.toEqual({ chainId: 8453, job });
    await expect(statusOf(`0x${'99'.repeat(32)}`)).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });
});
