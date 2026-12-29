/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { keccak256, numberToHex, parseTransaction, type Hex } from 'viem';

import {
  ADMIN_NOW,
  ADMIN_URL,
  adminFixture,
  answerRelayer,
  type AdminFixture,
  type AdminFixtureOptions,
  type RelayerState
} from './admin-fakes';
import { TEST_EXECUTOR, bodyOf, price } from './harness';
import type { AdminContext } from '../src/admin/contract';
import { NEAR_BASE_URL, NEAR_MAX_BODY_BYTES, type NearFetch } from '../src/admin/near';
import { bridge, bridgeQuote, bridgeReferenceOut, bridgeStatus } from '../src/admin/routes/bridge';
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

type Json = Record<string, unknown>;

/** The quote request that the Worker must send for a bridge of AMOUNT_IN to Polygon. */
function quoteRequest(dry: boolean): Json {
  return {
    dry,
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
    deadline: new Date(ADMIN_NOW + 1800 * 1000).toISOString()
  };
}

/** The answer of a quote: the request echoed, and a deposit address and a deadline for a real quote. */
function quoteAnswer(request: Json): Json {
  const real = request.dry === false ? { depositAddress: DEPOSIT_ANSWER, deadline: request.deadline } : {};
  return {
    quote: {
      amountIn: request.amount,
      amountOut: AMOUNT_OUT.toString(),
      minAmountOut: MIN_OUT.toString(),
      timeEstimate: 51,
      ...real
    },
    quoteRequest: { ...request, depositMode: 'SIMPLE', appFees: [] },
    timestamp: new Date(ADMIN_NOW).toISOString()
  };
}

function statusAnswer(status: string, details: Json = {}): Json {
  return { status, quoteResponse: quoteAnswer(quoteRequest(false)), swapDetails: details };
}

/** Set a field of an object field of the answer. `undefined` removes it. */
function setIn(answer: Json, key: string, field: string, value: unknown): void {
  const inner = answer[key];
  if (!isRecord(inner)) throw new Error(`The answer has no ${key}.`);
  if (value === undefined) Reflect.deleteProperty(inner, field);
  else inner[field] = value;
}

/** A fake 1Click service. `editQuote`, `reply` and `status` change the answers; each request is recorded. */
class FakeNear {
  readonly requests: { url: string; init: RequestInit; body: unknown }[] = [];
  /** Change the quote answer before it is sent. */
  editQuote: (answer: Json) => void = () => undefined;
  /** Replace the whole answer of a request. */
  reply: (() => Response) | null = null;
  status: Json = statusAnswer('PENDING_DEPOSIT');

  readonly fetch: NearFetch = async (url, init) => {
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    this.requests.push({ url, init, body });
    if (this.reply !== null) return this.reply();
    if (url === `${NEAR_BASE_URL}/v0/status?depositAddress=${DEPOSIT}`) return Response.json(this.status);
    if (!isRecord(body)) throw new Error(`An unexpected request to ${url}.`);
    const answer = quoteAnswer(body);
    this.editQuote(answer);
    return Response.json(answer, { status: 201 });
  };
}

interface BridgeFixture extends AdminFixture {
  state: RelayerState;
  near: FakeNear;
}

/** Ethereum, Polygon, Base and Arc are served. Each has the native price of the default table. */
function fixture(options: AdminFixtureOptions): BridgeFixture {
  const near = new FakeNear();
  const made = adminFixture({ chains: [1, 137, 5042, 8453], nearFetch: near.fetch, ...options });
  const state: RelayerState = {
    nonce: 7,
    balance: 10n ** 18n,
    baseFee: 1_000_000_000n,
    priorityFee: 100_000_000n,
    estimate: 21_000n
  };
  answerRelayer(made.rpc, state);
  made.prices.prices.set('POLUSDT', price('0.1'));
  return { ...made, state, near };
}

const QUOTE_BODY = { fromChainId: 1, toChainId: 137, amountIn: AMOUNT_IN.toString() };
const BRIDGE_BODY = { ...QUOTE_BODY, minAmountOut: MIN_OUT.toString() };

const quoteFixture = (overrides: Json = {}) =>
  fixture({ method: 'POST', path: '/admin/api/bridge/quote', body: { ...QUOTE_BODY, ...overrides } });
const bridgeFixture = (overrides: Json = {}) =>
  fixture({ method: 'POST', path: '/admin/api/bridge', body: { ...BRIDGE_BODY, ...overrides } });
const statusFixture = (address: string) => fixture({ path: `/admin/api/bridge/status?depositAddress=${address}` });

/** The same context with a new request of the same body: a second click. */
function again(context: AdminContext): AdminContext {
  const request = new Request(`${ADMIN_URL}/admin/api/bridge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ADMIN_URL },
    body: JSON.stringify(BRIDGE_BODY)
  });
  return { ...context, request };
}

let warn: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('POST /admin/api/bridge/quote', () => {
  it('gives the reference output in integers only, rounded down', () => {
    const eth = { price: price('2000'), decimals: 18 };
    expect(bridgeReferenceOut(AMOUNT_IN, eth, { price: price('0.1'), decimals: 18 })).toBe(REFERENCE);
    expect(bridgeReferenceOut(AMOUNT_IN, eth, eth)).toBe(AMOUNT_IN);
    expect(bridgeReferenceOut(1n, eth, { price: price('3'), decimals: 18 })).toBe(666n);
  });

  it('sends a dry quote with the relayer as recipient and refund address and the pinned assets', async () => {
    const made = quoteFixture();
    await expect(bodyOf(await bridgeQuote(made.context))).resolves.toEqual({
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
    expect(made.near.requests).toEqual([
      {
        url: `${NEAR_BASE_URL}/v0/quote`,
        init: expect.objectContaining({ method: 'POST', redirect: 'manual' }),
        body: quoteRequest(true)
      }
    ]);
    // Every read is on Ethereum. The estimate is a transfer of the amount to the relayer itself.
    expect(made.rpc.calls.every(({ chainId }) => chainId === 1)).toBe(true);
    const estimate = made.rpc.calls.find(({ call }) => call.method === 'eth_estimateGas');
    expect(estimate?.call.params).toEqual([
      { from: TEST_EXECUTOR, to: TEST_EXECUTOR, value: numberToHex(AMOUNT_IN), data: '0x' }
    ]);
    expect(made.prices.requests).toEqual([['ETHUSDT', 'POLUSDT']]);
  });

  it('refuses every source chain but Ethereum, before any read', async () => {
    for (const fromChainId of [8453, 137, 10]) {
      const made = quoteFixture({ fromChainId, toChainId: 1 });
      await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 400, code: 'unsupported_chain' });
      expect(made.near.requests).toHaveLength(0);
      expect(made.rpc.batches).toBe(0);
    }
  });

  it('refuses the same chain, a destination that is not served, and a destination with no bridge asset', async () => {
    const same = quoteFixture({ toChainId: 1 });
    await expect(bridgeQuote(same.context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    const unserved = quoteFixture({ toChainId: 42161 });
    await expect(bridgeQuote(unserved.context)).rejects.toMatchObject({ status: 400, code: 'unsupported_chain' });
    const arc = quoteFixture({ toChainId: 5042 });
    await expect(bridgeQuote(arc.context)).rejects.toMatchObject({ status: 400, code: 'bridge_unavailable' });
    expect([same, unserved, arc].map(made => made.near.requests.length)).toEqual([0, 0, 0]);
  });

  it('refuses more than 100 USD at the price of ETH, and accepts exactly 100 USD', async () => {
    const limit = 50_000_000_000_000_000n;
    const high = quoteFixture({ amountIn: (limit + 1n).toString() });
    await expect(bridgeQuote(high.context)).rejects.toMatchObject({ status: 400, code: 'amount_too_high' });
    expect(high.near.requests).toHaveLength(0);
    const exact = quoteFixture({ amountIn: limit.toString() });
    // 100 USD of POL at 0.1 USD: 1000 POL, at the reference.
    exact.near.editQuote = answer => setIn(answer, 'quote', 'minAmountOut', '1000000000000000000000');
    await expect(bodyOf(await bridgeQuote(exact.context))).resolves.toMatchObject({ amountIn: limit.toString() });
  });

  it('refuses an amount that the relayer cannot send with the gas of the transfer', async () => {
    const made = quoteFixture();
    made.state.balance = AMOUNT_IN + 21_000n * 4_100_000_000n - 1n;
    await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 409, code: 'insufficient_balance' });
    expect(made.near.requests).toHaveLength(0);
  });

  it('never quotes without the price of both coins', async () => {
    const none = quoteFixture();
    none.prices.error = new PriceUnavailableError('No price.');
    const noPol = quoteFixture();
    noPol.prices.prices.delete('POLUSDT');
    for (const made of [none, noPol]) {
      await expect(bridgeQuote(made.context)).rejects.toMatchObject({ status: 503, code: 'price_unavailable' });
      expect(made.near.requests).toHaveLength(0);
    }
  });

  it('refuses a lowest output under the price floor, and accepts one at the floor', async () => {
    const low = quoteFixture();
    low.near.editQuote = answer => setIn(answer, 'quote', 'minAmountOut', (FLOOR - 1n).toString());
    await expect(bridgeQuote(low.context)).rejects.toMatchObject({ status: 409, code: 'price_check_failed' });
    const floor = quoteFixture();
    floor.near.editQuote = answer => setIn(answer, 'quote', 'minAmountOut', FLOOR.toString());
    await expect(bodyOf(await bridgeQuote(floor.context))).resolves.toMatchObject({ minAmountOut: FLOOR.toString() });
  });

  it.each<[string, () => Response, number, string]>([
    ['no liquidity', () => Response.json({ message: 'No liquidity available' }, { status: 400 }), 409, 'no_liquidity'],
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
    [
      'an amount that is not a digit string',
      () => {
        const answer = quoteAnswer(quoteRequest(true));
        setIn(answer, 'quote', 'minAmountOut', '1.5');
        return Response.json(answer, { status: 201 });
      },
      502,
      'quote_invalid'
    ]
  ])('maps %s to a fixed error and never repeats the text of 1Click', async (_name, reply, status, code) => {
    const made = quoteFixture();
    made.near.reply = reply;
    await expect(bridgeQuote(made.context)).rejects.toMatchObject({
      status,
      code,
      message: expect.not.stringMatching(/No liquidity available|1click\.example|1\.5/)
    });
    // The log line is a fixed text and a code, nothing else.
    expect(warn.mock.calls).toEqual([[expect.stringMatching(/^evm-relay: a NEAR Intents quote failed: [a-z_]+\.$/)]]);
  });
});

describe('POST /admin/api/bridge', () => {
  it('sends the amount to the deposit address of a real quote, through the Sender of Ethereum', async () => {
    const made = bridgeFixture();
    const body = await bodyOf(await bridge(made.context));
    const [row] = made.senders.rows(1);
    expect(row).toMatchObject({ evm_address: DEPOSIT, deadline: NOW_SECONDS + 600 });
    expect(body).toEqual({
      fromChainId: 1,
      toChainId: 137,
      depositAddress: DEPOSIT,
      minAmountOut: MIN_OUT.toString(),
      job: { id: row?.id, state: 'pending', txHash: row?.tx_hash },
      logged: true
    });
    expect(made.near.requests.map(request => request.body)).toEqual([quoteRequest(false)]);

    const [broadcast, ...more] = made.senders.broadcasts;
    if (broadcast === undefined) throw new Error('Nothing was broadcast.');
    expect(more).toEqual([]);
    expect(broadcast.chainId).toBe(1);
    const tx = parseTransaction(broadcast.raw);
    expect(tx.to?.toLowerCase()).toBe(DEPOSIT);
    expect(tx).toMatchObject({
      type: 'eip1559',
      value: AMOUNT_IN,
      nonce: 7,
      gas: 25_200n,
      maxFeePerGas: 4_100_000_000n,
      maxPriorityFeePerGas: 100_000_000n
    });
    expect(tx.data ?? '0x').toBe('0x');
    // The estimate is the transfer to the deposit address.
    const estimate = made.rpc.calls.find(({ call }) => call.method === 'eth_estimateGas');
    expect(estimate?.call.params).toEqual([
      { from: TEST_EXECUTOR, to: DEPOSIT, value: numberToHex(AMOUNT_IN), data: '0x' }
    ]);

    const page = await made.senders.directory(1).history({ limit: 10, before: null });
    expect(page.pending).toEqual([
      expect.objectContaining({
        kind: 'bridge',
        operator: 'operator@miden.team',
        detail: {
          toChainId: 137,
          amountIn: AMOUNT_IN.toString(),
          minAmountOut: MIN_OUT.toString(),
          depositAddress: DEPOSIT
        }
      })
    ]);
    expect(made.senders.settingsStore.auditPage({ limit: 10, before: null }).entries).toEqual([
      expect.objectContaining({
        by: 'operator@miden.team',
        chainId: 1,
        action: 'gas_bridge_started',
        after: '0.02 ETH on Ethereum to POL on Polygon',
        details: ['Minimum output 394 POL', `Deposit address ${DEPOSIT}`]
      })
    ]);
  });

  it('keeps the submitted transfer and answers logged: false when the entry cannot be written', async () => {
    const made = bridgeFixture();
    made.senders.auditError = new Error('The Durable Object does not answer.');
    await expect(bodyOf(await bridge(made.context))).resolves.toMatchObject({ logged: false });
    expect(made.senders.rows(1)).toHaveLength(1);
  });

  it('refuses a second click before it asks 1Click for a second deposit address', async () => {
    const made = bridgeFixture();
    await bridge(made.context);
    const [first] = made.senders.rows(1);
    const refusal = { status: 409, code: 'bridge_in_progress', extra: { id: first?.id } };
    await expect(bridge(again(made.context))).rejects.toMatchObject(refusal);
    // The node now sees the transfer, so the pending nonce and the id change: the pending row still refuses it.
    made.state.nonce = 8;
    await expect(bridge(again(made.context))).rejects.toMatchObject(refusal);
    // The transfer is mined, and a late node still gives the old nonce: the id of the final row refuses it.
    const [sent] = made.senders.broadcasts;
    if (sent === undefined) throw new Error('Nothing was broadcast.');
    made.senders.receipts.set(keccak256(sent.raw), 'success');
    await made.senders.tick(1);
    made.state.nonce = 7;
    await expect(bridge(again(made.context))).rejects.toMatchObject(refusal);
    expect(made.near.requests).toHaveLength(1);
    expect(made.senders.broadcasts).toHaveLength(1);
  });

  it.each<[string, string, string, unknown]>([
    ['another recipient', 'quoteRequest', 'recipient', OTHER],
    ['another refund address', 'quoteRequest', 'refundTo', OTHER],
    ['another origin asset', 'quoteRequest', 'originAsset', 'nep141:base.omft.near'],
    ['another destination asset', 'quoteRequest', 'destinationAsset', ETH_ASSET],
    ['another echoed amount', 'quoteRequest', 'amount', '1'],
    ['a recipient type INTENTS', 'quoteRequest', 'recipientType', 'INTENTS'],
    ['a refund type INTENTS', 'quoteRequest', 'refundType', 'INTENTS'],
    ['a deposit type INTENTS', 'quoteRequest', 'depositType', 'INTENTS'],
    ['another swap type', 'quoteRequest', 'swapType', 'EXACT_OUTPUT'],
    ['a dry quote', 'quoteRequest', 'dry', true],
    ['another amount', 'quote', 'amountIn', '1'],
    ['a deposit memo', 'quote', 'depositMemo', '12345'],
    ['no deposit address', 'quote', 'depositAddress', undefined],
    ['the zero address', 'quote', 'depositAddress', `0x${'0'.repeat(40)}`],
    ['the relayer as deposit address', 'quote', 'depositAddress', TEST_EXECUTOR],
    ['a deposit address that is not an EVM address', 'quote', 'depositAddress', 'abc.near'],
    ['no funding deadline', 'quote', 'deadline', undefined],
    ['a funding deadline under 15 minutes', 'quote', 'deadline', new Date(ADMIN_NOW + 899_000).toISOString()],
    ['a time that does not parse', 'quote', 'deadline', 'tomorrow']
  ])('refuses a deposit quote with %s and sends nothing', async (_name, key, field, value) => {
    const made = bridgeFixture();
    made.near.editQuote = answer => setIn(answer, key, field, value);
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 502, code: 'quote_invalid' });
    expect(made.senders.broadcasts).toHaveLength(0);
    expect(made.senders.rows(1)).toHaveLength(0);
  });

  // The highest requested minimum that a deposit quote of MIN_OUT still satisfies (BRIDGE_QUOTE_DRIFT_BPS is 50).
  const DRIFT_LIMIT = (MIN_OUT * 10_000n) / 9_950n;

  it('answers quote_changed when the deposit quote is under the minimum of the request by more than the drift', async () => {
    const made = bridgeFixture({ minAmountOut: (DRIFT_LIMIT + 1n).toString() });
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 409, code: 'quote_changed' });
    expect(made.senders.broadcasts).toHaveLength(0);
  });

  it('accepts a deposit quote that is under the minimum of the request by no more than the drift', async () => {
    const made = bridgeFixture({ minAmountOut: DRIFT_LIMIT.toString() });
    await bridge(made.context);
    expect(made.senders.rows(1)).toHaveLength(1);
  });

  it('runs the price check on the deposit quote', async () => {
    const made = bridgeFixture({ minAmountOut: '1' });
    made.near.editQuote = answer => setIn(answer, 'quote', 'minAmountOut', (FLOOR - 1n).toString());
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 409, code: 'price_check_failed' });
    expect(made.senders.broadcasts).toHaveLength(0);
  });

  it('answers simulation_failed when the transfer reverts in the estimate', async () => {
    const made = bridgeFixture();
    made.state.estimate = null;
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 409, code: 'simulation_failed' });
    expect(made.senders.broadcasts).toHaveLength(0);
  });

  it('checks the balance again with the estimate of the transfer', async () => {
    const made = bridgeFixture();
    made.state.balance = AMOUNT_IN + 21_000n * 4_100_000_000n;
    made.state.estimate = 100_000n;
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 409, code: 'insufficient_balance' });
    expect(made.near.requests).toHaveLength(1);
    expect(made.senders.broadcasts).toHaveLength(0);
  });

  it('refuses more than 100 USD before it asks 1Click', async () => {
    const made = bridgeFixture({ amountIn: '50000000000000001' });
    await expect(bridge(made.context)).rejects.toMatchObject({ status: 400, code: 'amount_too_high' });
    expect(made.near.requests).toHaveLength(0);
  });
});

describe('GET /admin/api/bridge/status', () => {
  it.each<[string, string]>([
    ['SUCCESS', 'delivered'],
    ['REFUNDED', 'refunded'],
    ['SOMETHING_NEW', 'unknown']
  ])('maps %s to %s', async (status, state) => {
    const made = statusFixture(DEPOSIT_ANSWER);
    made.near.status = statusAnswer(status);
    await expect(bodyOf(await bridgeStatus(made.context))).resolves.toEqual({
      depositAddress: DEPOSIT,
      state,
      amountOut: null,
      destinationTxHash: null
    });
  });

  it('gives the delivered amount and the hash of the delivery from the swap details', async () => {
    const hash = `0x${'ab'.repeat(32)}`;
    const made = statusFixture(DEPOSIT);
    made.near.status = statusAnswer('SUCCESS', {
      amountOut: '395000000000000000000',
      destinationChainTxHashes: [{ hash: `0x${'01'.repeat(32)}` }, { hash }]
    });
    await expect(bodyOf(await bridgeStatus(made.context))).resolves.toEqual({
      depositAddress: DEPOSIT,
      state: 'delivered',
      amountOut: '395000000000000000000',
      destinationTxHash: hash
    });
  });

  it('answers unknown for a failed read, an unknown address, a bad answer or the status of another address', async () => {
    const replies: (() => Response)[] = [
      () => new Response('oops', { status: 500 }),
      () => Response.json({ message: `Deposit address ${OTHER} not found` }, { status: 404 }),
      () => Response.json({ status: 42 }),
      // A delivery to DEPOSIT, which is not the address of the request.
      () => Response.json(statusAnswer('SUCCESS'))
    ];
    for (const reply of replies) {
      const made = statusFixture(OTHER);
      made.near.reply = reply;
      await expect(bodyOf(await bridgeStatus(made.context))).resolves.toMatchObject({
        state: 'unknown',
        amountOut: null
      });
    }
  });
});
