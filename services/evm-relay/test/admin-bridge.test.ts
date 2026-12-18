/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { isHex, numberToHex, parseTransaction, type Hex } from 'viem';

import { ADMIN_NOW, ADMIN_URL, adminFixture, type AdminFixture, type AdminFixtureOptions } from './admin-fakes';
import { TEST_EXECUTOR, price } from './harness';
import { BRIDGE_SOURCE_CHAIN_ID, type AdminContext } from '../src/admin/contract';
import { NEAR_BASE_URL, NEAR_MAX_BODY_BYTES, nearNative, type NearFetch } from '../src/admin/near';
import { bridge, bridgeQuote, bridgeReferenceOut, bridgeStatus } from '../src/admin/routes/bridge';
import type { RpcCall, RpcOutcome } from '../src/chain';
import { isRecord } from '../src/http';
import { PriceUnavailableError } from '../src/prices';

const ETH_ASSET = 'nep141:eth.omft.near';
const POL_ASSET = 'nep141:pol.omdep.near';
/** 0.02 ETH: 40 USD at the fake ETHUSDT price of 2000. */
const AMOUNT_IN = 20_000_000_000_000_000n;
/** 40 USD of POL at 0.1 USD: 400 POL. */
const REFERENCE = 400_000_000_000_000_000_000n;
/** The reference less 3 %. */
const FLOOR = 388_000_000_000_000_000_000n;
/** The quoted output, 50 basis points under the reference. */
const AMOUNT_OUT = 398_000_000_000_000_000_000n;
/** The lowest output of the quote, 150 basis points under the reference. */
const MIN_OUT = 394_000_000_000_000_000_000n;
/** The deposit address, as 1Click gives it in mixed case. */
const DEPOSIT_ANSWER = `0x${'D0'.repeat(20)}`;
const DEPOSIT: Hex = `0x${'d0'.repeat(20)}`;
const OTHER: Hex = `0x${'0e'.repeat(20)}`;
const NOW_SECONDS = Math.floor(ADMIN_NOW / 1000);
const QUOTE_DEADLINE = new Date(ADMIN_NOW + 1800 * 1000).toISOString();
const REVERT: RpcOutcome = { error: { code: 3, message: 'execution reverted' } };

/** The source chain that the fake RPC shows. A test changes a field before it calls the route. */
interface ChainState {
  nonce: number;
  balance: bigint;
  baseFee: bigint;
  priorityFee: bigint;
  /** The gas estimate of a transfer, or null for a revert. */
  estimate: bigint | null;
}

function answer(state: ChainState, call: RpcCall): RpcOutcome {
  switch (call.method) {
    case 'eth_getTransactionCount':
      return { result: numberToHex(state.nonce) };
    case 'eth_getBalance':
      return { result: numberToHex(state.balance) };
    case 'eth_feeHistory':
      return { result: { baseFeePerGas: ['0x1', numberToHex(state.baseFee)] } };
    case 'eth_maxPriorityFeePerGas':
      return { result: numberToHex(state.priorityFee) };
    case 'eth_estimateGas':
      return state.estimate === null ? REVERT : { result: numberToHex(state.estimate) };
    default:
      throw new Error(`An unexpected method ${call.method}.`);
  }
}

/** One request that the fake 1Click service got. */
interface NearRequest {
  url: string;
  init: RequestInit;
  body: Record<string, unknown> | null;
}

/** The answer of a quote: the request echoed, and a deposit address and a deadline for a real quote. */
function quoteAnswer(request: Record<string, unknown>): Record<string, unknown> {
  const real = request.dry === false ? { depositAddress: DEPOSIT_ANSWER, deadline: request.deadline } : {};
  return {
    quote: {
      amountIn: request.amount,
      amountInFormatted: '0.02',
      amountInUsd: '40',
      minAmountIn: request.amount,
      amountOut: AMOUNT_OUT.toString(),
      amountOutFormatted: '398',
      amountOutUsd: '39.8',
      minAmountOut: MIN_OUT.toString(),
      timeEstimate: 51,
      refundFee: '35000000000000',
      ...real
    },
    quoteRequest: { ...request, depositMode: 'SIMPLE', confidentiality: 'public', appFees: [] },
    signature: 'ed25519:test',
    timestamp: new Date(ADMIN_NOW).toISOString(),
    correlationId: 'test-correlation'
  };
}

/** A fake 1Click service. `quote` and `status` change the answers; each request is recorded. */
class FakeNear {
  readonly requests: NearRequest[] = [];
  /** Change the quote answer before it is sent. */
  editQuote: (answer: Record<string, unknown>) => void = () => undefined;
  /** Replace the whole answer of a request. */
  reply: ((request: NearRequest) => Response) | null = null;
  status: Record<string, unknown> = statusAnswer('PENDING_DEPOSIT');

  readonly fetch: NearFetch = async (url, init) => {
    const text = typeof init.body === 'string' ? init.body : null;
    const parsed: unknown = text === null ? null : JSON.parse(text);
    const request: NearRequest = { url, init, body: isRecord(parsed) ? parsed : null };
    this.requests.push(request);
    if (this.reply !== null) return this.reply(request);
    if (url.startsWith(`${NEAR_BASE_URL}/v0/status`)) return Response.json(this.status);
    if (request.body === null) throw new Error('A quote with no body.');
    const answer = quoteAnswer(request.body);
    this.editQuote(answer);
    return Response.json(answer, { status: 201 });
  };

  /** The requests of quotes, in order. */
  quotes(): Record<string, unknown>[] {
    return this.requests.flatMap(request => (request.body === null ? [] : [request.body]));
  }
}

function statusAnswer(status: string, details: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    correlationId: 'test-correlation',
    status,
    updatedAt: new Date(ADMIN_NOW).toISOString(),
    quoteResponse: quoteAnswer({
      dry: false,
      amount: AMOUNT_IN.toString(),
      deadline: QUOTE_DEADLINE,
      recipient: TEST_EXECUTOR,
      refundTo: TEST_EXECUTOR
    }),
    swapDetails: {
      intentHashes: [],
      nearTxHashes: [],
      originChainTxHashes: [],
      destinationChainTxHashes: [],
      ...details
    }
  };
}

interface BridgeFixture extends AdminFixture {
  state: ChainState;
  near: FakeNear;
}

/** Ethereum, Polygon, Base and Arc are served. Each has the native price of the default table. */
function fixture(path: string, body: unknown, options: AdminFixtureOptions = {}): BridgeFixture {
  const state: ChainState = {
    nonce: 7,
    balance: 10n ** 18n,
    baseFee: 1_000_000_000n,
    priorityFee: 100_000_000n,
    estimate: 21_000n
  };
  const near = new FakeNear();
  const made = adminFixture({
    method: 'POST',
    path,
    body,
    chains: [1, 137, 5042, 8453],
    nearFetch: near.fetch,
    ...options
  });
  made.rpc.on((_chainId, call) => answer(state, call));
  made.prices.prices.set('POLUSDT', price('0.1'));
  return { ...made, state, near };
}

function quoteBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { fromChainId: 1, toChainId: 137, amountIn: AMOUNT_IN.toString(), ...overrides };
}

function bridgeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...quoteBody(), minAmountOut: MIN_OUT.toString(), ...overrides };
}

const quoteFixture = (body: unknown = quoteBody(), options: AdminFixtureOptions = {}) =>
  fixture('/admin/api/bridge/quote', body, options);
const bridgeFixture = (body: unknown = bridgeBody(), options: AdminFixtureOptions = {}) =>
  fixture('/admin/api/bridge', body, options);

/** The same context with a new request of the same body: a second click. */
function again(context: AdminContext, body: unknown): AdminContext {
  const request = new Request(`${ADMIN_URL}/admin/api/bridge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ADMIN_URL },
    body: JSON.stringify(body)
  });
  return { ...context, request };
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error('The response body is not an object.');
  return value;
}

function statusFixture(query: string): BridgeFixture {
  return fixture(`/admin/api/bridge/status?${query}`, undefined, { method: 'GET' });
}

let warn: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the gas bridge prices', () => {
  it('pins the native asset of the six chains and none for Arc', () => {
    expect([1, 10, 137, 4663, 8453, 42161].map(chainId => nearNative(chainId)?.assetId)).toEqual([
      ETH_ASSET,
      'nep245:v2_1.omni.hot.tg:10_11111111111111111111',
      POL_ASSET,
      'nep141:hood.omft.near',
      'nep141:base.omft.near',
      'nep141:arb.omft.near'
    ]);
    expect(nearNative(5042)).toBeNull();
    expect(BRIDGE_SOURCE_CHAIN_ID).toBe(1);
  });

  it('gives the reference output in integers only, rounded down', () => {
    const eth = { price: price('2000'), decimals: 18 };
    expect(bridgeReferenceOut(AMOUNT_IN, eth, { price: price('0.1'), decimals: 18 })).toBe(REFERENCE);
    expect(bridgeReferenceOut(AMOUNT_IN, eth, eth)).toBe(AMOUNT_IN);
    expect(bridgeReferenceOut(1n, eth, { price: price('3'), decimals: 18 })).toBe(666n);
  });
});

describe('POST /admin/api/bridge/quote', () => {
  it('sends a dry quote with the relayer as recipient and refund address and the pinned assets', async () => {
    const made = quoteFixture();
    const body = await bodyOf(await bridgeQuote(made.context));
    expect(body).toEqual({
      fromChainId: 1,
      toChainId: 137,
      fromSymbol: 'ETH',
      toSymbol: 'POL',
      amountIn: AMOUNT_IN.toString(),
      amountOut: AMOUNT_OUT.toString(),
      minAmountOut: MIN_OUT.toString(),
      referenceOut: REFERENCE.toString(),
      deviationBps: -50,
      timeEstimateSeconds: 51,
      gas: { units: '21000', feeWei: (21_000n * 1_100_000_000n).toString() },
      validUntil: NOW_SECONDS + 30
    });
    expect(made.near.requests).toHaveLength(1);
    const [request] = made.near.requests;
    expect(request?.url).toBe(`${NEAR_BASE_URL}/v0/quote`);
    expect(request?.init.method).toBe('POST');
    expect(request?.init.redirect).toBe('manual');
    expect(request?.body).toEqual({
      dry: true,
      swapType: 'EXACT_INPUT',
      slippageTolerance: 100,
      originAsset: ETH_ASSET,
      depositType: 'ORIGIN_CHAIN',
      destinationAsset: POL_ASSET,
      amount: AMOUNT_IN.toString(),
      refundTo: TEST_EXECUTOR,
      refundType: 'ORIGIN_CHAIN',
      recipient: TEST_EXECUTOR,
      recipientType: 'DESTINATION_CHAIN',
      deadline: QUOTE_DEADLINE
    });
    // One batch on Ethereum: the relayer state and the estimate of a transfer of the amount to itself.
    expect(made.rpc.batches).toBe(1);
    expect(made.rpc.calls.every(({ chainId }) => chainId === 1)).toBe(true);
    const estimate = made.rpc.calls.find(({ call }) => call.method === 'eth_estimateGas');
    expect(estimate?.call.params).toEqual([
      { from: TEST_EXECUTOR, to: TEST_EXECUTOR, value: numberToHex(AMOUNT_IN), data: '0x' }
    ]);
    expect(made.prices.requests).toEqual([['ETHUSDT', 'POLUSDT']]);
  });

  it('gives no gas when the estimate fails', async () => {
    const made = quoteFixture();
    made.state.estimate = null;
    await expect(bodyOf(await bridgeQuote(made.context))).resolves.toMatchObject({ gas: null });
  });

  it('refuses every source chain but Ethereum, before any read', async () => {
    for (const fromChainId of [8453, 137, 10]) {
      const made = quoteFixture(quoteBody({ fromChainId, toChainId: 1 }));
      await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 400, code: 'unsupported_chain' });
      expect(made.near.requests).toHaveLength(0);
      expect(made.rpc.batches).toBe(0);
    }
  });

  it('refuses Ethereum as the source when the Worker does not serve it', async () => {
    const made = quoteFixture(quoteBody(), { chains: [137, 8453] });
    await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 400, code: 'unsupported_chain' });
  });

  it('refuses the same chain, a destination that is not served, and a destination with no bridge asset', async () => {
    const same = quoteFixture(quoteBody({ toChainId: 1 }));
    await expect(bridgeQuote(same.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    const unserved = quoteFixture(quoteBody({ toChainId: 42161 }));
    await expect(bridgeQuote(unserved.context)).rejects.toMatchObject({ status: 400, code: 'unsupported_chain' });
    const arc = quoteFixture(quoteBody({ toChainId: 5042 }));
    await expect(bridgeQuote(arc.context)).rejects.toMatchObject({ status: 400, code: 'bridge_unavailable' });
    expect([same, unserved, arc].map(made => made.near.requests.length)).toEqual([0, 0, 0]);
  });

  it('accepts Base as a destination: the two native coins have one price', async () => {
    const made = quoteFixture(quoteBody({ toChainId: 8453 }));
    made.near.editQuote = answer => {
      if (isRecord(answer.quote)) {
        answer.quote.amountOut = AMOUNT_IN.toString();
        answer.quote.minAmountOut = (AMOUNT_IN - 1n).toString();
      }
    };
    const body = await bodyOf(await bridgeQuote(made.context));
    expect(body).toMatchObject({ toSymbol: 'ETH', referenceOut: AMOUNT_IN.toString(), deviationBps: 0 });
    expect(made.near.quotes()[0]?.destinationAsset).toBe('nep141:base.omft.near');
    expect(made.prices.requests).toEqual([['ETHUSDT']]);
  });

  it('refuses an amount of 0, an unknown field and an amount that is not a decimal string', async () => {
    for (const body of [
      quoteBody({ amountIn: '0' }),
      quoteBody({ recipient: TEST_EXECUTOR }),
      quoteBody({ amountIn: 1000 }),
      { fromChainId: 1, amountIn: '1' }
    ]) {
      const made = quoteFixture(body);
      await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    }
  });

  it('refuses more than 100 USD at the price of ETH, and accepts exactly 100 USD', async () => {
    const limit = 50_000_000_000_000_000n;
    const high = quoteFixture(quoteBody({ amountIn: (limit + 1n).toString() }));
    await expect(bridgeQuote(high.context)).rejects.toMatchObject({ status: 400, code: 'amount_too_high' });
    expect(high.near.requests).toHaveLength(0);
    const exact = quoteFixture(quoteBody({ amountIn: limit.toString() }));
    // 100 USD of POL at 0.1 USD: 1000 POL, at the reference.
    exact.near.editQuote = answer => setIn(answer, 'quote', 'minAmountOut', '1000000000000000000000');
    await expect(bodyOf(await bridgeQuote(exact.context))).resolves.toMatchObject({ amountIn: limit.toString() });
  });

  it('refuses an amount that the relayer cannot send with the gas of the transfer', async () => {
    const made = quoteFixture();
    made.state.balance = AMOUNT_IN + 21_000n * 2_100_000_000n - 1n;
    await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 409, code: 'insufficient_balance' });
    expect(made.near.requests).toHaveLength(0);
  });

  it('never quotes without the price of both coins', async () => {
    const made = quoteFixture();
    made.prices.error = new PriceUnavailableError('No price.');
    await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 503, code: 'price_unavailable' });
    const pol = quoteFixture();
    pol.prices.prices.delete('POLUSDT');
    await expect(bridgeQuote(pol.context)).rejects.toMatchObject({ status: 503, code: 'price_unavailable' });
    expect([made, pol].map(fixed => fixed.near.requests.length)).toEqual([0, 0]);
  });

  it('refuses a lowest output under the price floor, and accepts one at the floor', async () => {
    const low = quoteFixture();
    low.near.editQuote = answer => {
      if (isRecord(answer.quote)) answer.quote.minAmountOut = (FLOOR - 1n).toString();
    };
    await expect(bridgeQuote(low.context)).rejects.toMatchObject({ status: 409, code: 'price_check_failed' });
    const floor = quoteFixture();
    floor.near.editQuote = answer => {
      if (isRecord(answer.quote)) answer.quote.minAmountOut = FLOOR.toString();
    };
    await expect(bodyOf(await bridgeQuote(floor.context))).resolves.toMatchObject({ minAmountOut: FLOOR.toString() });
  });

  it('refuses an answer that echoes another recipient, refund address, asset, amount or type', async () => {
    const edits: ((request: Record<string, unknown>) => void)[] = [
      request => (request.recipient = OTHER),
      request => (request.refundTo = OTHER),
      request => (request.originAsset = 'nep141:base.omft.near'),
      request => (request.destinationAsset = ETH_ASSET),
      request => (request.amount = '1'),
      request => (request.recipientType = 'INTENTS'),
      request => (request.dry = false)
    ];
    for (const edit of edits) {
      const made = quoteFixture();
      made.near.editQuote = answer => {
        if (isRecord(answer.quoteRequest)) edit(answer.quoteRequest);
      };
      await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 502, code: 'quote_invalid' });
    }
    const amount = quoteFixture();
    amount.near.editQuote = answer => {
      if (isRecord(answer.quote)) answer.quote.amountIn = '1';
    };
    await expect(bridgeQuote(amount.context)).rejects.toMatchObject({ status: 502, code: 'quote_invalid' });
  });

  it.each<[string, () => Response, number, string]>([
    ['no liquidity', () => Response.json({ message: 'No liquidity available' }, { status: 400 }), 409, 'no_liquidity'],
    [
      'an amount that is too low',
      () => Response.json({ message: 'Amount is too low for bridge, try at least 560000000001' }, { status: 400 }),
      400,
      'amount_too_low'
    ],
    [
      'a pair with no quote',
      () => Response.json({ message: 'Quoting for this pair is not available' }, { status: 400 }),
      409,
      'no_route'
    ],
    [
      'an invalid recipient',
      () => Response.json({ message: 'recipient is not valid' }, { status: 400 }),
      502,
      'near_unavailable'
    ],
    ['a server error', () => new Response('oops', { status: 500 }), 502, 'near_unavailable'],
    [
      'a redirect',
      () => new Response(null, { status: 302, headers: { Location: 'https://1click.example' } }),
      502,
      'near_unavailable'
    ],
    [
      'a body over the limit',
      () => new Response('x'.repeat(NEAR_MAX_BODY_BYTES + 1), { status: 201 }),
      502,
      'near_unavailable'
    ],
    ['a body that is not JSON', () => new Response('not json', { status: 201 }), 502, 'quote_invalid'],
    [
      'an amount that is not a digit string',
      () => Response.json({ ...quoteAnswer(quoteBodyEcho()), quote: { minAmountOut: '1.5' } }, { status: 201 }),
      502,
      'quote_invalid'
    ]
  ])('maps %s to a fixed error and never repeats the text of 1Click', async (_name, reply, status, code) => {
    const made = quoteFixture();
    made.near.reply = reply;
    const failure = await bridgeQuote(made.context).then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toMatchObject({ status, code });
    const message = failure instanceof Error ? failure.message : '';
    expect(message).not.toMatch(/No liquidity available|560000000001|recipient is not valid|oops|1click\.example/);
    // The log line is a fixed text and a code, nothing else.
    for (const call of warn.mock.calls) {
      expect(call).toEqual([expect.stringMatching(/^evm-relay: a NEAR Intents quote failed: [a-z_]+\.$/)]);
    }
  });

  it('answers near_unavailable when the request fails or times out', async () => {
    const made = quoteFixture();
    made.near.reply = () => {
      throw new Error('The operation was aborted due to timeout');
    };
    await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 502, code: 'near_unavailable' });
  });
});

/** A quote request that the fake service echoes, for an answer built in a test. */
function quoteBodyEcho(): Record<string, unknown> {
  return {
    dry: true,
    swapType: 'EXACT_INPUT',
    slippageTolerance: 100,
    originAsset: ETH_ASSET,
    depositType: 'ORIGIN_CHAIN',
    destinationAsset: POL_ASSET,
    amount: AMOUNT_IN.toString(),
    refundTo: TEST_EXECUTOR,
    refundType: 'ORIGIN_CHAIN',
    recipient: TEST_EXECUTOR,
    recipientType: 'DESTINATION_CHAIN',
    deadline: QUOTE_DEADLINE
  };
}

describe('POST /admin/api/bridge', () => {
  it('sends the amount to the deposit address of a real quote, through the Sender of Ethereum', async () => {
    const made = bridgeFixture();
    const body = await bodyOf(await bridge(made.context));
    const [row] = made.senders.rows(1);
    expect(body).toEqual({
      fromChainId: 1,
      toChainId: 137,
      depositAddress: DEPOSIT,
      minAmountOut: MIN_OUT.toString(),
      job: { id: row?.id, state: 'pending', txHash: row?.tx_hash },
      logged: true
    });

    expect(made.near.quotes()).toEqual([{ ...quoteBodyEcho(), dry: false }]);
    const broadcast = made.senders.broadcasts.at(-1);
    if (broadcast === undefined) throw new Error('Nothing was broadcast.');
    expect(broadcast.chainId).toBe(1);
    const tx = parseTransaction(broadcast.raw);
    expect(tx.to?.toLowerCase()).toBe(DEPOSIT);
    expect(tx.value).toBe(AMOUNT_IN);
    expect(tx.data ?? '0x').toBe('0x');
    expect(tx.nonce).toBe(7);
    expect(tx.gas).toBe(25_200n);
    expect(tx.maxFeePerGas).toBe(2_100_000_000n);
    expect(tx.maxPriorityFeePerGas).toBe(100_000_000n);
    expect(tx.authorizationList).toBeUndefined();
    expect(row?.evm_address).toBe(DEPOSIT);
    expect(row?.deadline).toBe(NOW_SECONDS + 600);

    // The estimate is the transfer to the deposit address.
    const estimate = made.rpc.calls.find(({ call }) => call.method === 'eth_estimateGas');
    expect(estimate?.call.params).toEqual([
      { from: TEST_EXECUTOR, to: DEPOSIT, value: numberToHex(AMOUNT_IN), data: '0x' }
    ]);
    const page = await made.senders.directory(1).history({ limit: 10, before: null });
    expect(page.pending).toEqual([
      expect.objectContaining({
        kind: 'bridge',
        evmAddress: DEPOSIT,
        operator: 'operator@miden.team',
        detail: {
          toChainId: 137,
          amountIn: AMOUNT_IN.toString(),
          minAmountOut: MIN_OUT.toString(),
          depositAddress: DEPOSIT
        }
      })
    ]);
  });

  it('writes gas_bridge_started when the Sender accepts the transfer', async () => {
    const made = bridgeFixture();
    await bridge(made.context);
    expect(made.senders.settingsStore.auditPage({ limit: 10, before: null }).entries).toEqual([
      {
        id: '1',
        at: ADMIN_NOW,
        by: 'operator@miden.team',
        chainId: 1,
        action: 'gas_bridge_started',
        before: null,
        after: '0.02 ETH on Ethereum to POL on Polygon',
        details: ['Minimum output 394 POL', `Deposit address ${DEPOSIT}`]
      }
    ]);
  });

  it('keeps the submitted transfer and answers logged: false when the entry cannot be written', async () => {
    const made = bridgeFixture();
    made.senders.auditError = new Error('The Durable Object does not answer.');
    await expect(bodyOf(await bridge(made.context))).resolves.toMatchObject({ logged: false });
    expect(made.senders.rows(1)).toHaveLength(1);
  });

  it('runs on a paused Ethereum: a paused chain still runs operator jobs', async () => {
    const made = bridgeFixture();
    await made.senders.senderOf(1).setPaused(true, 'operator@miden.team');
    await expect(bodyOf(await bridge(made.context))).resolves.toMatchObject({ depositAddress: DEPOSIT });
  });

  it('refuses a second click before it asks 1Click for a second deposit address', async () => {
    const made = bridgeFixture();
    const first = await bodyOf(await bridge(made.context));
    const job = first.job;
    if (!isRecord(job)) throw new Error('No job.');
    await expect(bridge(again(made.context, bridgeBody()))).rejects.toMatchObject({
      status: 409,
      code: 'bridge_in_progress',
      extra: { id: job.id }
    });
    // The node now sees the transfer, so the pending nonce and the id change: the pending row still refuses it.
    made.state.nonce = 8;
    await expect(bridge(again(made.context, bridgeBody()))).rejects.toMatchObject({
      status: 409,
      code: 'bridge_in_progress',
      extra: { id: job.id }
    });
    expect(made.near.requests).toHaveLength(1);
    expect(made.senders.broadcasts).toHaveLength(1);
  });

  it('refuses another source chain', async () => {
    const made = bridgeFixture(bridgeBody({ fromChainId: 8453, toChainId: 137 }));
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 400, code: 'unsupported_chain' });
    expect(made.near.requests).toHaveLength(0);
  });

  it.each<[string, (answer: Record<string, unknown>) => void]>([
    ['another recipient', answer => setIn(answer, 'quoteRequest', 'recipient', OTHER)],
    ['another refund address', answer => setIn(answer, 'quoteRequest', 'refundTo', OTHER)],
    ['another destination asset', answer => setIn(answer, 'quoteRequest', 'destinationAsset', ETH_ASSET)],
    ['another amount', answer => setIn(answer, 'quote', 'amountIn', '1')],
    ['a deposit memo', answer => setIn(answer, 'quote', 'depositMemo', '12345')],
    ['no deposit address', answer => setIn(answer, 'quote', 'depositAddress', undefined)],
    ['the zero address', answer => setIn(answer, 'quote', 'depositAddress', `0x${'0'.repeat(40)}`)],
    ['the relayer as deposit address', answer => setIn(answer, 'quote', 'depositAddress', TEST_EXECUTOR)],
    ['a deposit address that is not an EVM address', answer => setIn(answer, 'quote', 'depositAddress', 'abc.near')],
    ['no funding deadline', answer => setIn(answer, 'quote', 'deadline', undefined)],
    [
      'a funding deadline under 15 minutes',
      answer => setIn(answer, 'quote', 'deadline', new Date(ADMIN_NOW + 899_000).toISOString())
    ],
    ['a time that does not parse', answer => setIn(answer, 'quote', 'deadline', 'tomorrow')],
    ['a dry quote', answer => setIn(answer, 'quoteRequest', 'dry', true)]
  ])('refuses a deposit quote with %s and sends nothing', async (_name, edit) => {
    const made = bridgeFixture();
    made.near.editQuote = edit;
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 502, code: 'quote_invalid' });
    expect(made.senders.broadcasts).toHaveLength(0);
    expect(made.senders.rows(1)).toHaveLength(0);
  });

  // The highest requested minimum that a deposit quote of MIN_OUT still satisfies (BRIDGE_QUOTE_DRIFT_BPS is 50).
  const DRIFT_LIMIT = (MIN_OUT * 10_000n) / 9_950n;

  it('answers quote_changed when the deposit quote is under the minimum of the request by more than the drift', async () => {
    const made = bridgeFixture(bridgeBody({ minAmountOut: (DRIFT_LIMIT + 1n).toString() }));
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 409, code: 'quote_changed' });
    expect(made.senders.broadcasts).toHaveLength(0);
  });

  it('accepts a deposit quote that is under the minimum of the request by no more than the drift', async () => {
    const made = bridgeFixture(bridgeBody({ minAmountOut: DRIFT_LIMIT.toString() }));
    const response = await bridge(made.context);
    expect(response.status).toBe(200);
    expect(made.senders.rows(1)).toHaveLength(1);
  });

  it('runs the price check on the deposit quote', async () => {
    const made = bridgeFixture(bridgeBody({ minAmountOut: '1' }));
    made.near.editQuote = answer => setIn(answer, 'quote', 'minAmountOut', (FLOOR - 1n).toString());
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 409, code: 'price_check_failed' });
    expect(made.senders.broadcasts).toHaveLength(0);
  });

  it('answers simulation_failed when the transfer reverts in the estimate', async () => {
    const made = bridgeFixture();
    made.state.estimate = null;
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 409, code: 'simulation_failed' });
  });

  it('checks the balance again with the estimate of the transfer', async () => {
    const made = bridgeFixture();
    made.state.balance = AMOUNT_IN + 21_000n * 2_100_000_000n;
    made.state.estimate = 100_000n;
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 409, code: 'insufficient_balance' });
    expect(made.near.requests).toHaveLength(1);
    expect(made.senders.broadcasts).toHaveLength(0);
  });

  it('refuses more than 100 USD before it asks 1Click', async () => {
    const made = bridgeFixture(bridgeBody({ amountIn: '50000000000000001' }));
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 400, code: 'amount_too_high' });
    expect(made.near.requests).toHaveLength(0);
  });

  it('refuses a request without minAmountOut or with a minimum of 0', async () => {
    for (const body of [quoteBody(), bridgeBody({ minAmountOut: '0' })]) {
      const made = bridgeFixture(body);
      await expect(bridge(made.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    }
  });
});

/** Set a field of an object field of the answer. `undefined` removes it. */
function setIn(answer: Record<string, unknown>, key: string, field: string, value: unknown): void {
  const inner = answer[key];
  if (!isRecord(inner)) throw new Error(`The answer has no ${key}.`);
  if (value === undefined) Reflect.deleteProperty(inner, field);
  else inner[field] = value;
}

describe('GET /admin/api/bridge/status', () => {
  it.each<[string, string]>([
    ['PENDING_DEPOSIT', 'waiting'],
    ['KNOWN_DEPOSIT_TX', 'processing'],
    ['PROCESSING', 'processing'],
    ['INCOMPLETE_DEPOSIT', 'processing'],
    ['SUCCESS', 'delivered'],
    ['REFUNDED', 'refunded'],
    ['FAILED', 'failed'],
    ['SOMETHING_NEW', 'unknown']
  ])('maps %s to %s', async (status, state) => {
    const made = statusFixture(`depositAddress=${DEPOSIT_ANSWER}`);
    made.near.status = statusAnswer(status);
    await expect(bodyOf(await bridgeStatus(made.context))).resolves.toEqual({
      depositAddress: DEPOSIT,
      state,
      amountOut: null,
      destinationTxHash: null
    });
    expect(made.near.requests[0]?.url).toBe(`${NEAR_BASE_URL}/v0/status?depositAddress=${DEPOSIT}`);
  });

  it('gives the delivered amount and the hash of the delivery from the swap details', async () => {
    const hash = `0x${'ab'.repeat(32)}`;
    const made = statusFixture(`depositAddress=${DEPOSIT}`);
    made.near.status = statusAnswer('SUCCESS', {
      amountOut: '395000000000000000000',
      destinationChainTxHashes: [
        { hash: `0x${'01'.repeat(32)}`, explorerUrl: '' },
        { hash, explorerUrl: '' }
      ]
    });
    const body = await bodyOf(await bridgeStatus(made.context));
    expect(body).toEqual({
      depositAddress: DEPOSIT,
      state: 'delivered',
      amountOut: '395000000000000000000',
      destinationTxHash: hash
    });
    expect(isHex(body.destinationTxHash)).toBe(true);
  });

  it('answers unknown for a failed read, an unknown address, a bad answer or the status of another address', async () => {
    const replies: (() => Response)[] = [
      () => new Response('oops', { status: 500 }),
      () => Response.json({ message: `Deposit address ${DEPOSIT} not found` }, { status: 404 }),
      () => Response.json({ status: 42 }),
      () => {
        throw new Error('timeout');
      }
    ];
    for (const reply of replies) {
      const made = statusFixture(`depositAddress=${DEPOSIT}`);
      made.near.reply = reply;
      const response = await bridgeStatus(made.context);
      expect(response.status).toBe(200);
      await expect(bodyOf(response)).resolves.toMatchObject({ state: 'unknown', amountOut: null });
    }
    const other = statusFixture(`depositAddress=${OTHER}`);
    other.near.status = statusAnswer('SUCCESS');
    await expect(bodyOf(await bridgeStatus(other.context))).resolves.toMatchObject({ state: 'unknown' });
  });

  it('refuses a query without one valid address', async () => {
    for (const query of ['', 'depositAddress=0x12', `depositAddress=${DEPOSIT}&depositAddress=${DEPOSIT}`, `id=1`]) {
      const made = statusFixture(query);
      await expect(bridgeStatus(made.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
      expect(made.near.requests).toHaveLength(0);
    }
  });
});
