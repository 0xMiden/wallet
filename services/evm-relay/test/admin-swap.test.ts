/**
 * @jest-environment node
 */
import { describe, expect, it, jest } from '@jest/globals';
import {
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  isHex,
  numberToHex,
  parseTransaction,
  type Hex
} from 'viem';

import { ADMIN_NOW, ADMIN_URL, adminFixture, type AdminFixture, type AdminFixtureOptions } from './admin-fakes';
import { TEST_EXECUTOR, chainEntry, relayConfigOf } from './harness';
import type { AdminContext } from '../src/admin/contract';
import { swap, swapQuote, swapStatus } from '../src/admin/routes/swap';
import { QUOTER_ABI, ROUTER_ABI, uniswapDeployment } from '../src/admin/uniswap';
import type { RpcCall, RpcOutcome } from '../src/chain';
import { RpcUnavailableError } from '../src/chain';
import { isRecord } from '../src/http';
import { PriceUnavailableError } from '../src/prices';

const USDC: Hex = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH: Hex = '0x4200000000000000000000000000000000000006';
const ROUTER: Hex = '0x2626664c2603336e57b271c5c0b26f421741e481';
const QUOTER: Hex = '0x3d4e44eb1374240ce5f1b871ab261cd16335b76a';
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
const REVERT: RpcOutcome = { error: { code: 3, message: 'execution reverted' } };

/** The chain that the fake RPC shows. A test changes a field before it calls the route. */
interface ChainState {
  decimals: number;
  symbol: string;
  balance: bigint;
  allowance: bigint;
  nonce: number;
  nativeBalance: bigint;
  baseFee: bigint;
  priorityFee: bigint;
  quotes: Map<number, bigint | null>;
  /** The gas estimate of every transaction, or null for a revert. */
  estimate: bigint | null;
}

function chainState(): ChainState {
  return {
    decimals: 6,
    symbol: 'USDC',
    balance: 500_000_000n,
    allowance: AMOUNT_IN,
    nonce: 7,
    nativeBalance: 10n ** 18n,
    baseFee: 1_000_000_000n,
    priorityFee: 100_000_000n,
    quotes: new Map([
      [100, null],
      [500, BEST_OUT],
      [3000, 49_500_000_000_000_000n],
      [10000, null]
    ]),
    estimate: 150_000n
  };
}

/** The `to` and `data` of the transaction object of an eth_call or an eth_estimateGas. */
function transactionOf(call: RpcCall): { to: Hex; data: Hex } {
  const [transaction] = call.params;
  if (!isRecord(transaction) || !isHex(transaction.to) || !isHex(transaction.data)) {
    throw new Error('The call has no transaction object.');
  }
  return { to: transaction.to, data: transaction.data };
}

function ethCallAnswer(state: ChainState, call: RpcCall): RpcOutcome {
  const { to, data } = transactionOf(call);
  if (to === QUOTER) {
    const decoded = decodeFunctionData({ abi: QUOTER_ABI, data });
    const amountOut = state.quotes.get(decoded.args[0].fee) ?? null;
    if (amountOut === null) return REVERT;
    return {
      result: encodeFunctionResult({
        abi: QUOTER_ABI,
        functionName: 'quoteExactInputSingle',
        result: [amountOut, 0n, 0, 0n]
      })
    };
  }
  if (to !== USDC) throw new Error(`An eth_call to an unknown contract ${to}.`);
  const decoded = decodeFunctionData({ abi: erc20Abi, data });
  switch (decoded.functionName) {
    case 'decimals':
      return { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: state.decimals }) };
    case 'symbol':
      return { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: state.symbol }) };
    case 'balanceOf':
      return { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: state.balance }) };
    case 'allowance':
      return { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'allowance', result: state.allowance }) };
    default:
      throw new Error(`An unexpected token call ${decoded.functionName}.`);
  }
}

function answer(state: ChainState, call: RpcCall): RpcOutcome {
  switch (call.method) {
    case 'eth_getTransactionCount':
      return { result: numberToHex(state.nonce) };
    case 'eth_getBalance':
      return { result: numberToHex(state.nativeBalance) };
    case 'eth_feeHistory':
      return { result: { baseFeePerGas: ['0x1', numberToHex(state.baseFee)] } };
    case 'eth_maxPriorityFeePerGas':
      return { result: numberToHex(state.priorityFee) };
    case 'eth_estimateGas':
      return state.estimate === null ? REVERT : { result: numberToHex(state.estimate) };
    case 'eth_call':
      return ethCallAnswer(state, call);
    default:
      throw new Error(`An unexpected method ${call.method}.`);
  }
}

interface SwapFixture extends AdminFixture {
  state: ChainState;
}

function fixture(path: string, body: unknown, options: AdminFixtureOptions = {}): SwapFixture {
  const state = chainState();
  const made = adminFixture({ method: 'POST', path, body, ...options });
  made.rpc.on((_chainId, call) => answer(state, call));
  return { ...made, state };
}

function quoteFixture(body: unknown = { chainId: 8453, token: USDC, amountIn: AMOUNT_IN.toString() }, options = {}) {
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

function swapFixture(body: unknown = swapBody()): SwapFixture {
  return fixture('/admin/api/swap', body);
}

/** The same context with a new request of the same body: a second click. `later` moves the clock. */
function again(context: AdminContext, body: unknown, later = 0): AdminContext {
  const request = new Request(`${ADMIN_URL}/admin/api/swap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ADMIN_URL },
    body: JSON.stringify(body)
  });
  return { ...context, request, now: () => ADMIN_NOW + later };
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error('The response body is not an object.');
  return value;
}

/** The `to`, `data` and fees of the transaction that the test Sender broadcast last. */
function lastBroadcast(made: SwapFixture) {
  const broadcast = made.senders.broadcasts[made.senders.broadcasts.length - 1];
  if (broadcast === undefined) throw new Error('Nothing was broadcast.');
  const parsed = parseTransaction(broadcast.raw);
  if (parsed.to === undefined || parsed.to === null || parsed.data === undefined) throw new Error('No call.');
  return { ...parsed, to: parsed.to.toLowerCase(), data: parsed.data };
}

describe('POST /admin/api/swap/quote', () => {
  it('quotes the best fee tier with the price check and estimates the swap when the allowance is enough', async () => {
    const made = quoteFixture();
    const body = await bodyOf(await swapQuote(made.context));
    expect(body).toEqual({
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
    // One read batch, then one estimate batch. The estimate is the swap from the relayer on the router.
    expect(made.rpc.batches).toBe(2);
    expect(made.prices.requests).toEqual([['ETHUSDT']]);
    const estimate = made.rpc.calls.find(({ call }) => call.method === 'eth_estimateGas');
    if (estimate === undefined) throw new Error('No estimate.');
    const [transaction] = estimate.call.params;
    expect(isRecord(transaction) && transaction.from).toBe(TEST_EXECUTOR);
    expect(transactionOf(estimate.call).to).toBe(ROUTER);
    // The quote reads every fee tier in the first batch.
    expect(
      made.rpc.calls.filter(({ call }) => call.method === 'eth_call' && transactionOf(call).to === QUOTER)
    ).toHaveLength(4);
  });

  it('asks for approve then swap when the allowance is 0, with no gas', async () => {
    const made = quoteFixture();
    made.state.allowance = 0n;
    const body = await bodyOf(await swapQuote(made.context));
    expect(body.steps).toEqual(['approve', 'swap']);
    expect(body.gas).toBeNull();
    expect(made.rpc.batches).toBe(1);
  });

  it('asks for a reset first when a non-zero allowance is too low', async () => {
    const made = quoteFixture();
    made.state.allowance = 1n;
    const body = await bodyOf(await swapQuote(made.context));
    expect(body.steps).toEqual(['reset', 'approve', 'swap']);
  });

  it('gives no gas when the swap estimate reverts', async () => {
    const made = quoteFixture();
    made.state.estimate = null;
    const body = await bodyOf(await swapQuote(made.context));
    expect(body.gas).toBeNull();
    expect(body.steps).toEqual(['swap']);
  });

  it('keeps the quoted minimum at the price floor when the slippage would go under it', async () => {
    const made = quoteFixture();
    made.state.quotes = new Map([[500, FLOOR]]);
    const body = await bodyOf(await swapQuote(made.context));
    expect(body.amountOut).toBe(FLOOR.toString());
    expect(body.minAmountOut).toBe(FLOOR.toString());
    expect(body.deviationBps).toBe(-300);
  });

  it('refuses a quote under the price floor', async () => {
    const made = quoteFixture();
    made.state.quotes = new Map([[500, FLOOR - 1n]]);
    await expect(swapQuote(made.context)).rejects.toMatchObject({ status: 409, code: 'price_check_failed' });
  });

  it('answers no_route when no tier has a pool', async () => {
    const made = quoteFixture();
    made.state.quotes = new Map([[3000, 0n]]);
    await expect(swapQuote(made.context)).rejects.toMatchObject({ status: 409, code: 'no_route' });
  });

  it('never quotes without a price of the native coin', async () => {
    const made = quoteFixture();
    made.prices.error = new PriceUnavailableError('No price.');
    await expect(swapQuote(made.context)).rejects.toMatchObject({ status: 503, code: 'price_unavailable' });
  });

  it('refuses less than the minimum amount and more than the balance', async () => {
    const low = quoteFixture({ chainId: 8453, token: USDC, amountIn: '4999999' });
    await expect(swapQuote(low.context)).rejects.toMatchObject({ status: 400, code: 'amount_too_low' });
    const high = quoteFixture();
    high.state.balance = AMOUNT_IN - 1n;
    await expect(swapQuote(high.context)).rejects.toMatchObject({ status: 409, code: 'insufficient_balance' });
  });

  it('accepts exactly the minimum amount', async () => {
    const made = quoteFixture({ chainId: 8453, token: USDC, amountIn: '5000000' });
    made.state.quotes = new Map([[500, 2_500_000_000_000_000n]]);
    const body = await bodyOf(await swapQuote(made.context));
    expect(body.referenceOut).toBe('2500000000000000');
  });

  it('refuses a token that is not a stable fee token', async () => {
    const OTHER: Hex = `0x${'0b'.repeat(20)}`;
    const made = quoteFixture(
      { chainId: 8453, token: OTHER, amountIn: '100000000' },
      { relayConfig: relayConfigOf({ '8453': { feeTokens: { [OTHER]: 'BTCUSDT' } } }, { feeRecipient: undefined }) }
    );
    await expect(swapQuote(made.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    const unknown = quoteFixture({ chainId: 8453, token: WETH, amountIn: '100000000' });
    await expect(swapQuote(unknown.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(unknown.rpc.batches).toBe(0);
  });

  it('has no rebalance where the native coin is a USD coin or where Uniswap is not known', async () => {
    const arc = quoteFixture(
      { chainId: 5042, token: '0x3600000000000000000000000000000000000000', amountIn: '100000000' },
      { chains: [5042] }
    );
    await expect(swapQuote(arc.context)).rejects.toMatchObject({ status: 400, code: 'swap_unavailable' });
    const other = quoteFixture(
      { chainId: 999, token: `0x${'aa'.repeat(20)}`, amountIn: '100000000' },
      { chains: [999], relayConfig: relayConfigOf({ '999': chainEntry() }, { feeRecipient: undefined }) }
    );
    await expect(swapQuote(other.context)).rejects.toMatchObject({ status: 400, code: 'swap_unavailable' });
  });

  it('refuses a chain that is not served, an unknown field and an amount that is not a decimal string', async () => {
    const chain = quoteFixture({ chainId: 1, token: USDC, amountIn: '100000000' });
    await expect(swapQuote(chain.context)).rejects.toMatchObject({ status: 400, code: 'unsupported_chain' });
    const field = quoteFixture({ chainId: 8453, token: USDC, amountIn: '100000000', recipient: TEST_EXECUTOR });
    await expect(swapQuote(field.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    const number = quoteFixture({ chainId: 8453, token: USDC, amountIn: 100000000 });
    await expect(swapQuote(number.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    const zero = quoteFixture({ chainId: 8453, token: USDC, amountIn: '0' });
    await expect(swapQuote(zero.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
  });

  it('answers rpc_unavailable when the RPC fails', async () => {
    const made = quoteFixture();
    made.rpc.error = new RpcUnavailableError('down');
    await expect(swapQuote(made.context)).rejects.toMatchObject({ status: 502, code: 'rpc_unavailable' });
  });
});

describe('POST /admin/api/swap', () => {
  it('sends the swap to the router, and the native coin can only go to the relayer', async () => {
    const made = swapFixture();
    const body = await bodyOf(await swap(made.context));
    expect(body.chainId).toBe(8453);
    expect(body.step).toBe('swap');
    const tx = lastBroadcast(made);
    expect(tx.to).toBe(ROUTER);
    expect(tx.value ?? 0n).toBe(0n);
    expect(tx.nonce).toBe(7);
    expect(tx.gas).toBe(180_000n);
    expect(tx.maxFeePerGas).toBe(2_100_000_000n);
    expect(tx.maxPriorityFeePerGas).toBe(100_000_000n);

    const multicall = decodeFunctionData({ abi: ROUTER_ABI, data: tx.data });
    if (multicall.functionName !== 'multicall') throw new Error('not a multicall');
    const [deadline, calls] = multicall.args;
    expect(deadline).toBe(BigInt(DEADLINE));
    expect(calls).toHaveLength(2);
    const [first, second] = calls;
    if (first === undefined || second === undefined) throw new Error('missing call');
    const exact = decodeFunctionData({ abi: ROUTER_ABI, data: first });
    if (exact.functionName !== 'exactInputSingle') throw new Error('not exactInputSingle');
    const params = exact.args[0];
    expect(params.tokenIn.toLowerCase()).toBe(USDC);
    expect(params.tokenOut.toLowerCase()).toBe(WETH);
    expect(params.fee).toBe(500);
    expect(params.recipient).toBe('0x0000000000000000000000000000000000000002');
    expect(params.amountIn).toBe(AMOUNT_IN);
    expect(params.amountOutMinimum).toBe(QUOTED_MIN);
    expect(params.sqrtPriceLimitX96).toBe(0n);
    const unwrap = decodeFunctionData({ abi: ROUTER_ABI, data: second });
    if (unwrap.functionName !== 'unwrapWETH9') throw new Error('not unwrapWETH9');
    expect(unwrap.args[0]).toBe(QUOTED_MIN);
    expect(unwrap.args[1].toLowerCase()).toBe(TEST_EXECUTOR);

    const [row] = made.senders.rows(8453);
    expect(row?.evm_address).toBe(ROUTER);
    expect(row?.deadline).toBe(DEADLINE);
  });

  it('writes rebalance_started once, when the Sender accepts the swap', async () => {
    const made = swapFixture();
    const body = await bodyOf(await swap(made.context));
    expect(body.logged).toBe(true);
    const page = () => made.senders.settingsStore.auditPage({ limit: 10, before: null }).entries;
    expect(page()).toEqual([
      {
        id: '1',
        at: ADMIN_NOW,
        by: 'operator@miden.team',
        chainId: 8453,
        action: 'rebalance_started',
        before: null,
        after: '100 USDC to ETH',
        details: ['Minimum output 0.0496505 ETH']
      }
    ]);
    // The same click again gives the known job and no second entry.
    await expect(bodyOf(await swap(again(made.context, swapBody(), 5_000)))).resolves.toMatchObject({ logged: true });
    expect(page()).toHaveLength(1);
  });

  it('writes no entry for an approve, which only changes an allowance', async () => {
    const made = swapFixture();
    made.state.allowance = 0n;
    await expect(bodyOf(await swap(made.context))).resolves.toMatchObject({ step: 'approve', logged: true });
    expect(made.senders.settingsStore.auditPage({ limit: 10, before: null }).entries).toEqual([]);
  });

  it('keeps the submitted swap and answers logged: false when the entry cannot be written', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const made = swapFixture();
    made.senders.auditError = new Error('The Durable Object does not answer.');
    const response = await swap(made.context);
    expect(response.status).toBe(200);
    await expect(bodyOf(response)).resolves.toMatchObject({ step: 'swap', logged: false });
    expect(made.senders.rows(8453)).toHaveLength(1);
    expect(logged).toHaveBeenCalledWith('evm-relay: a change log entry could not be written.');
    logged.mockRestore();
  });

  it('refuses every field that could name a recipient, a router, a pool or calldata', async () => {
    for (const field of ['recipient', 'router', 'pool', 'fee', 'data', 'to']) {
      const made = swapFixture(swapBody({ [field]: TEST_EXECUTOR }));
      await expect(swap(made.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
      expect(made.senders.broadcasts).toHaveLength(0);
    }
  });

  it('approves the exact amount when the allowance is 0', async () => {
    const made = swapFixture();
    made.state.allowance = 0n;
    const body = await bodyOf(await swap(made.context));
    expect(body.step).toBe('approve');
    const tx = lastBroadcast(made);
    expect(tx.to).toBe(USDC);
    const approve = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    if (approve.functionName !== 'approve') throw new Error('not approve');
    expect(approve.args[0].toLowerCase()).toBe(ROUTER);
    expect(approve.args[1]).toBe(AMOUNT_IN);
  });

  it('resets a non-zero allowance that is too low to 0 first', async () => {
    const made = swapFixture();
    made.state.allowance = 1n;
    const body = await bodyOf(await swap(made.context));
    expect(body.step).toBe('reset');
    const approve = decodeFunctionData({ abi: erc20Abi, data: lastBroadcast(made).data });
    if (approve.functionName !== 'approve') throw new Error('not approve');
    expect(approve.args[1]).toBe(0n);
  });

  it('gives the same id to the same click, also a few seconds later, and stores one transaction', async () => {
    const made = swapFixture();
    const first = await bodyOf(await swap(made.context));
    const second = await bodyOf(await swap(again(made.context, swapBody(), 5_000)));
    expect(second.job).toEqual(first.job);
    expect(made.senders.rows(8453)).toHaveLength(1);
    expect(made.senders.broadcasts).toHaveLength(1);
  });

  it('gives a later rebalance a new id; while the first is pending the Sender answers busy with its id', async () => {
    const made = swapFixture();
    const first = await bodyOf(await swap(made.context));
    const firstJob = first.job;
    if (!isRecord(firstJob)) throw new Error('No job.');
    made.state.nonce = 8;
    await expect(swap(again(made.context, swapBody()))).rejects.toMatchObject({
      status: 409,
      code: 'busy',
      extra: { id: firstJob.id }
    });
  });

  it('refuses a minimum under the price floor, so a request cannot send 0 or a low value', async () => {
    const made = swapFixture(swapBody({ minAmountOut: (FLOOR - 1n).toString() }));
    await expect(swap(made.context)).rejects.toMatchObject({ status: 409, code: 'price_check_failed' });
    const zero = swapFixture(swapBody({ minAmountOut: '0' }));
    await expect(swap(zero.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(made.senders.broadcasts).toHaveLength(0);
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
  });

  it('answers relayer_unfunded when the relayer cannot pay the gas', async () => {
    const made = swapFixture();
    made.state.nativeBalance = 180_000n * 2_100_000_000n - 1n;
    await expect(swap(made.context)).rejects.toMatchObject({ status: 503, code: 'relayer_unfunded' });
  });

  it('refuses a request without minAmountOut', async () => {
    const made = swapFixture({ chainId: 8453, token: USDC, amountIn: AMOUNT_IN.toString() });
    await expect(swap(made.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
  });
});

describe('GET /admin/api/swap/status', () => {
  it('answers a stored job and 404 for an unknown id', async () => {
    const made = swapFixture();
    const body = await bodyOf(await swap(made.context));
    const job = body.job;
    if (!isRecord(job) || typeof job.id !== 'string') throw new Error('No job.');
    const status = adminFixture({ path: `/admin/api/swap/status?chainId=8453&id=${job.id}` });
    const context = { ...status.context, senders: made.context.senders };
    expect(await bodyOf(await swapStatus(context))).toEqual({ chainId: 8453, job });

    const unknown = adminFixture({ path: `/admin/api/swap/status?chainId=8453&id=0x${'99'.repeat(32)}` });
    await expect(swapStatus(unknown.context)).rejects.toMatchObject({ status: 404, code: 'not_found' });
    const bad = adminFixture({ path: '/admin/api/swap/status?chainId=8453&id=0x12' });
    await expect(swapStatus(bad.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    const chain = adminFixture({ path: `/admin/api/swap/status?chainId=1&id=0x${'99'.repeat(32)}` });
    await expect(swapStatus(chain.context)).rejects.toMatchObject({ status: 400, code: 'unsupported_chain' });
  });

  it('pins the Base deployment that the tests use', () => {
    expect(uniswapDeployment(8453)).toMatchObject({ router: ROUTER, quoter: QUOTER, wrappedNative: WETH });
  });
});
