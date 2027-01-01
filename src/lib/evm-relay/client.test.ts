import type { Address, Hex } from 'viem';

import { initBridgeConfig } from 'lib/remote-config/runtime';
import { getRelayConfig } from 'lib/remote-config/values';

import type { BatchCall } from './batch';
import {
  MAX_RELAY_BALANCE_TOKENS,
  MAX_RELAY_QUOTE_CALLS,
  MAX_RELAY_RESPONSE_BYTES,
  RELAY_TIMEOUT_MS,
  fetchRelayAccount,
  fetchRelayEstimate,
  fetchRelayJob,
  fetchRelayQuote,
  relayQuoteBody,
  relaySubmissionBody,
  submitRelay,
  type RelayFetch,
  type RelayQuoteQuery,
  type RelayRequestInit
} from './client';
import { RelayApiError, RelayUnavailableError } from './errors';
import {
  CHAIN,
  FEE_RECIPIENT,
  JOB_ID,
  NATIVE,
  QUOTE_PROOF,
  RELAY_ADDRESS,
  SALT,
  TX_HASH,
  USDC,
  accountBody,
  deductAccountBody,
  estimateBody,
  jobBody,
  quoteBody,
  relayConfig,
  stubResponse,
  upperHex
} from './testing';
import type { RelaySubmission } from './types';

jest.mock('lib/remote-config/runtime', () => ({ initBridgeConfig: jest.fn() }));
jest.mock('lib/remote-config/values', () => ({ getRelayConfig: jest.fn() }));

const BASE = 'https://relay.example.workers.dev';
const SIGNATURE: Hex = `0x${'c3'.repeat(65)}`;
const TARGET: Address = '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582';
const CALLS: BatchCall[] = [
  { to: TARGET, value: 0n, data: '0xabcdef' },
  { to: FEE_RECIPIENT, value: 25n, data: '0x' }
];

let calls: { url: string; init: RelayRequestInit }[] = [];

function fetchReturning(response: ReturnType<typeof stubResponse>): RelayFetch {
  return async (url, init) => {
    calls.push({ url, init });
    return response;
  };
}

function call(index: number): { url: string; init: RelayRequestInit } {
  const sent = calls[index];
  if (sent === undefined) throw new Error(`no request ${index}`);
  return sent;
}

beforeEach(() => {
  calls = [];
  delete process.env.MIDEN_EVM_RELAY_URL;
  jest.mocked(initBridgeConfig).mockReset();
  jest.mocked(getRelayConfig).mockReset().mockReturnValue(relayConfig(BASE));
});

function submission(overrides: Partial<RelaySubmission> = {}): RelaySubmission {
  return {
    chainId: 8453,
    evmAddress: RELAY_ADDRESS,
    calls: CALLS,
    batchNonce: (5n << 64n) | 3n,
    salt: SALT,
    deadline: 1_900_000_000n,
    signature: SIGNATURE,
    ...overrides
  };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: unknown) => error
  );
}

const QUERY = { chainId: 8453, address: RELAY_ADDRESS };

describe('fetchRelayAccount', () => {
  it('reads the account and lower-cases addresses and hashes', async () => {
    const fetchFn = fetchReturning(stubResponse(200, accountBody()));
    const account = await fetchRelayAccount(QUERY, { fetch: fetchFn });
    expect(account).toEqual({
      chainId: 8453,
      address: RELAY_ADDRESS,
      mode: 'sponsor',
      executor: CHAIN.executor,
      feeRecipient: null,
      needsAuthorization: true,
      authorizationNonce: 0,
      salt: SALT,
      sequence: 3n,
      feeTokens: [],
      allowedTargets: null,
      balances: [],
      // The body has no `relayerFunded`, as a service that does not have the field sends it.
      relayerFunded: null
    });
    expect(initBridgeConfig).toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(call(0).url).toBe(`${BASE}/v1/account?chainId=8453&address=${RELAY_ADDRESS}`);
    expect(call(0).init).toMatchObject({ method: 'GET', cache: 'no-store', credentials: 'omit' });
    expect(call(0).init.headers).toEqual({ Accept: 'application/json' });
    expect(call(0).init.body).toBeUndefined();
  });

  it('reads a deduct account with its fee tokens and allowed targets, and ignores unknown fields', async () => {
    const body = { ...deductAccountBody(), allowedTargets: [upperHex(TARGET)], extra: 1 };
    const account = await fetchRelayAccount(QUERY, { fetch: fetchReturning(stubResponse(200, body)) });
    expect(account.mode).toBe('deduct');
    expect(account.feeRecipient).toBe(FEE_RECIPIENT);
    expect(account.feeTokens).toEqual([NATIVE, USDC]);
    expect(account.allowedTargets).toEqual([TARGET]);
  });

  it.each([
    ['true', true, true],
    ['false', false, false],
    ['null', null, null]
  ])('reads relayerFunded %s', async (_name, sent, read) => {
    const body = { ...accountBody(), relayerFunded: sent };
    const account = await fetchRelayAccount(QUERY, { fetch: fetchReturning(stubResponse(200, body)) });
    expect(account.relayerFunded).toBe(read);
  });

  it.each([true, false])('reads sponsorsRecovery %s', async sponsorsRecovery => {
    const body = { ...deductAccountBody(), sponsorsRecovery };
    const account = await fetchRelayAccount(QUERY, { fetch: fetchReturning(stubResponse(200, body)) });
    expect(account.sponsorsRecovery).toBe(sponsorsRecovery);
  });

  it('leaves sponsorsRecovery out for an older service that does not have the field', async () => {
    const account = await fetchRelayAccount(QUERY, { fetch: fetchReturning(stubResponse(200, deductAccountBody())) });
    expect(account).not.toHaveProperty('sponsorsRecovery');
  });

  it('ignores the fee table of an older service shape', async () => {
    const body = { ...deductAccountBody(), fees: [{ token: USDC, fee: '1' }] };
    const account = await fetchRelayAccount(QUERY, { fetch: fetchReturning(stubResponse(200, body)) });
    expect(account).not.toHaveProperty('fees');
  });

  it('asks for the distinct tokens in their order and reads their balances', async () => {
    const body = {
      ...accountBody(),
      balances: [
        { token: upperHex(USDC), balance: '1000000' },
        { token: NATIVE, balance: '0' }
      ]
    };
    const account = await fetchRelayAccount(
      { ...QUERY, tokens: [upperHex(USDC), NATIVE, USDC] },
      { fetch: fetchReturning(stubResponse(200, body)) }
    );
    expect(account.balances).toEqual([
      { token: USDC, balance: 1_000_000n },
      { token: NATIVE, balance: 0n }
    ]);
    expect(call(0).url).toBe(
      `${BASE}/v1/account?chainId=8453&address=${RELAY_ADDRESS}&tokens=${encodeURIComponent(`${USDC},${NATIVE}`)}`
    );
  });

  it('sends no tokens parameter for an empty token list', async () => {
    await fetchRelayAccount({ ...QUERY, tokens: [] }, { fetch: fetchReturning(stubResponse(200, accountBody())) });
    expect(call(0).url).toBe(`${BASE}/v1/account?chainId=8453&address=${RELAY_ADDRESS}`);
  });

  it.each([
    ['balances of other tokens', [{ token: NATIVE, balance: '1' }]],
    [
      'balances in another order',
      [
        { token: NATIVE, balance: '1' },
        { token: USDC, balance: '1' }
      ]
    ],
    ['a missing balance', [{ token: USDC, balance: '1' }]]
  ])('refuses %s', async (_name, balances) => {
    const body = { ...accountBody(), balances };
    const error = await failure(
      fetchRelayAccount({ ...QUERY, tokens: [USDC, NATIVE] }, { fetch: fetchReturning(stubResponse(200, body)) })
    );
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
  });

  it.each([
    ['a body that is not an object', []],
    ['a missing chain id', { chainId: undefined }],
    ['a chain id of 0', { chainId: 0 }],
    ['a short address', { address: '0x1234' }],
    ['an unknown mode', { mode: 'free' }],
    ['a missing executor', { executor: undefined }],
    ['a missing fee recipient', { feeRecipient: undefined }],
    ['a fee recipient that is not an address', { feeRecipient: 'nobody' }],
    ['needsAuthorization as a string', { needsAuthorization: 'true' }],
    ['a negative authorization nonce', { authorizationNonce: -1 }],
    ['a fractional authorization nonce', { authorizationNonce: 1.5 }],
    ['a short salt', { salt: '0x1234' }],
    ['a missing sequence', { sequence: undefined }],
    ['a sequence as a number', { sequence: 3 }],
    ['a sequence of 2^64', { sequence: (1n << 64n).toString() }],
    ['missing fee tokens', { feeTokens: undefined }],
    ['fee tokens that is not a list', { feeTokens: {} }],
    ['a fee token that is not an address', { feeTokens: ['0x12'] }],
    ['a fee token as an object', { feeTokens: [{ token: USDC, fee: '1' }] }],
    ['one fee token two times', { feeTokens: [USDC, upperHex(USDC)] }],
    ['allowed targets that are not a list', { allowedTargets: TARGET }],
    ['an allowed target that is not an address', { allowedTargets: ['0x12'] }],
    ['missing allowed targets', { allowedTargets: undefined }],
    ['balances that is not a list', { balances: {} }],
    ['balances for a read without tokens', { balances: [{ token: USDC, balance: '1' }] }],
    ['relayerFunded as a string', { relayerFunded: 'false' }],
    ['sponsorsRecovery as a string', { sponsorsRecovery: 'true' }]
  ])('refuses %s', async (_name, change) => {
    const body = Array.isArray(change) ? change : { ...accountBody(), ...change };
    const error = await failure(fetchRelayAccount(QUERY, { fetch: fetchReturning(stubResponse(200, body)) }));
    expect(error).toBeInstanceOf(RelayUnavailableError);
    expect(error).toMatchObject({ reason: 'bad_response' });
  });

  it.each([
    ['a balance as a number', { token: USDC, balance: 1 }],
    ['a balance of 2^256', { token: USDC, balance: (1n << 256n).toString() }],
    ['a balance without a token', { balance: '1' }]
  ])('refuses %s', async (_name, balance) => {
    const body = { ...accountBody(), balances: [balance] };
    const error = await failure(
      fetchRelayAccount({ ...QUERY, tokens: [USDC] }, { fetch: fetchReturning(stubResponse(200, body)) })
    );
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
  });

  it.each<[string, number, string, readonly string[]]>([
    ['a chain id of 0', 0, RELAY_ADDRESS, []],
    ['a fractional chain id', 1.5, RELAY_ADDRESS, []],
    ['an address that is not valid', 8453, '0x12', []],
    ['a token that is not valid', 8453, RELAY_ADDRESS, ['0x12']],
    [
      'too many tokens',
      8453,
      RELAY_ADDRESS,
      Array.from(
        { length: MAX_RELAY_BALANCE_TOKENS + 1 },
        (_entry, index) => `0x${index.toString(16).padStart(40, '0')}`
      )
    ]
  ])('refuses %s before any request', async (_name, chainId, address, tokens) => {
    const fetchFn = fetchReturning(stubResponse(200, accountBody()));
    const query = {
      chainId,
      address: `0x${address.slice(2)}` satisfies Address,
      tokens: tokens.map((token): Address => `0x${token.slice(2)}`)
    };
    await expect(fetchRelayAccount(query, { fetch: fetchFn })).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('takes 16 distinct tokens', async () => {
    const tokens = Array.from(
      { length: MAX_RELAY_BALANCE_TOKENS },
      (_entry, index): Address => `0x${index.toString(16).padStart(40, '0')}`
    );
    const body = { ...accountBody(), balances: tokens.map(token => ({ token, balance: '0' })) };
    const account = await fetchRelayAccount({ ...QUERY, tokens }, { fetch: fetchReturning(stubResponse(200, body)) });
    expect(account.balances).toHaveLength(MAX_RELAY_BALANCE_TOKENS);
  });
});

describe('relaySubmissionBody', () => {
  it('writes the calls with decimal values, the nonce as a decimal and the deadline as a number', () => {
    expect(relaySubmissionBody(submission())).toEqual({
      chainId: 8453,
      evmAddress: RELAY_ADDRESS,
      calls: [
        { to: TARGET, value: '0', data: '0xabcdef' },
        { to: FEE_RECIPIENT, value: '25', data: '0x' }
      ],
      batchNonce: ((5n << 64n) | 3n).toString(),
      salt: SALT,
      deadline: 1_900_000_000,
      signature: SIGNATURE
    });
  });

  it('writes the authorization', () => {
    const authorization = { address: CHAIN.calibur.address, chainId: 8453, nonce: 0, r: SALT, s: JOB_ID, yParity: 1 };
    const request = submission({ authorization });
    const body = relaySubmissionBody(request);
    expect(body.authorization).toEqual(authorization);
    expect(relaySubmissionBody(request)).toEqual(body);
  });

  it('writes the signed quote with decimal gas', () => {
    const { gas, validUntil, signature } = QUOTE_PROOF;
    expect(relaySubmissionBody(submission({ quote: QUOTE_PROOF })).quote).toEqual({
      gas: gas.toString(),
      validUntil,
      signature
    });
  });

  it('writes the lock id of a recovery claim as a decimal string, and no quote', () => {
    const lockId = (1n << 256n) - 1n;
    const body = relaySubmissionBody(submission({ recovery: { lockId } }));
    expect(body.recovery).toEqual({ lockId: lockId.toString() });
    expect(body).not.toHaveProperty('quote');
  });

  it('writes no recovery field without a claim', () => {
    expect(relaySubmissionBody(submission())).not.toHaveProperty('recovery');
  });

  it.each([
    ['above the safe integers', 2n ** 53n],
    ['negative', -1n]
  ])('refuses a deadline %s', (_name, deadline) => {
    expect(() => relaySubmissionBody(submission({ deadline }))).toThrow(TypeError);
  });
});

describe('submitRelay', () => {
  it('posts the body and reads the job', async () => {
    const fetchFn = fetchReturning(stubResponse(200, jobBody()));
    const job = await submitRelay(submission(), { fetch: fetchFn });
    expect(job).toEqual({ id: JOB_ID, state: 'pending', txHash: TX_HASH });
    expect(call(0).url).toBe(`${BASE}/v1/relay`);
    expect(call(0).init).toMatchObject({ method: 'POST', cache: 'no-store', credentials: 'omit' });
    expect(call(0).init.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/json' });
    expect(call(0).init.body).toBe(JSON.stringify(relaySubmissionBody(submission())));
  });

  it('sends the same body when the same request is sent again', async () => {
    const fetchFn = fetchReturning(stubResponse(200, jobBody()));
    const first = await submitRelay(submission(), { fetch: fetchFn });
    const second = await submitRelay(submission(), { fetch: fetchFn });
    expect(second).toEqual(first);
    expect(call(1).init.body).toBe(call(0).init.body);
  });

  it('refuses a chain id of 0 before any request', async () => {
    const fetchFn = fetchReturning(stubResponse(200, jobBody()));
    await expect(submitRelay(submission({ chainId: 0 }), { fetch: fetchFn })).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['an unknown state', jobBody('done')],
    ['a missing tx hash', { id: JOB_ID, state: 'pending' }],
    ['an id that is not a hash', { ...jobBody(), id: '0x12' }]
  ])('refuses %s', async (_name, body) => {
    const error = await failure(submitRelay(submission(), { fetch: fetchReturning(stubResponse(200, body)) }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
  });
});

describe('fetchRelayQuote', () => {
  const QUOTE_CALL: BatchCall = { to: upperHex(TARGET), value: 7n, data: '0xABCDEF' };
  const QUOTE_CALLS: BatchCall[] = [QUOTE_CALL];
  const QUOTE_QUERY = { chainId: 8453, evmAddress: upperHex(RELAY_ADDRESS), calls: QUOTE_CALLS, feeToken: USDC };

  it('posts the calls and the fee token, and reads the quote', async () => {
    const fetchFn = fetchReturning(stubResponse(200, { ...quoteBody(), extra: 1 }));
    const quote = await fetchRelayQuote(QUOTE_QUERY, { fetch: fetchFn });
    expect(quote).toEqual({
      chainId: 8453,
      token: USDC,
      recipient: FEE_RECIPIENT,
      fee: 1000n,
      ...QUOTE_PROOF
    });
    expect(call(0).url).toBe(`${BASE}/v1/quote`);
    expect(call(0).init).toMatchObject({ method: 'POST', cache: 'no-store', credentials: 'omit' });
    expect(call(0).init.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/json' });
    expect(JSON.parse(call(0).init.body ?? '')).toEqual({
      chainId: 8453,
      evmAddress: RELAY_ADDRESS,
      calls: [{ to: TARGET, value: '7', data: '0xabcdef' }],
      feeToken: USDC
    });
  });

  it.each([true, false])('sends authorization %p when the caller gives it', async authorization => {
    expect(relayQuoteBody({ ...QUOTE_QUERY, authorization }).authorization).toBe(authorization);
    expect(relayQuoteBody(QUOTE_QUERY)).not.toHaveProperty('authorization');
  });

  it('takes 7 calls', () => {
    const calls = Array.from({ length: MAX_RELAY_QUOTE_CALLS }, () => QUOTE_CALL);
    expect(relayQuoteBody({ ...QUOTE_QUERY, calls }).calls).toHaveLength(MAX_RELAY_QUOTE_CALLS);
  });

  it.each<[string, Partial<RelayQuoteQuery>]>([
    ['a chain id of 0', { chainId: 0 }],
    ['an address that is not valid', { evmAddress: '0x12' }],
    ['a fee token that is not valid', { feeToken: '0x12' }],
    ['no call', { calls: [] }],
    ['16 calls', { calls: Array.from({ length: MAX_RELAY_QUOTE_CALLS + 1 }, () => QUOTE_CALL) }],
    ['the zero target', { calls: [{ to: NATIVE, value: 0n, data: '0x' }] }],
    ['the relay address as the target', { calls: [{ to: RELAY_ADDRESS, value: 0n, data: '0x' }] }],
    ['a target that is not an address', { calls: [{ to: '0x12', value: 0n, data: '0x' }] }],
    ['a negative value', { calls: [{ to: TARGET, value: -1n, data: '0x' }] }],
    ['a value of 2^256', { calls: [{ to: TARGET, value: 1n << 256n, data: '0x' }] }],
    ['calldata of half a byte', { calls: [{ to: TARGET, value: 0n, data: '0x123' }] }]
  ])('refuses %s before any request', async (_name, change) => {
    const fetchFn = fetchReturning(stubResponse(200, quoteBody()));
    await expect(fetchRelayQuote({ ...QUOTE_QUERY, ...change }, { fetch: fetchFn })).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['a body that is not an object', []],
    ['a missing chain id', { chainId: undefined }],
    ['a chain id of 0', { chainId: 0 }],
    ['a token that is not an address', { token: 'usdc' }],
    ['a missing recipient', { recipient: undefined }],
    ['a fee as a number', { fee: 1000 }],
    ['a fee with a leading zero', { fee: '01' }],
    ['a negative fee', { fee: '-1' }],
    ['a fee of 2^256', { fee: (1n << 256n).toString() }],
    ['gas as a number', { gas: 210_000 }],
    ['gas of 2^64', { gas: (1n << 64n).toString() }],
    ['validUntil as a string', { validUntil: '1800000120' }],
    ['a fractional validUntil', { validUntil: 1.5 }],
    ['a negative validUntil', { validUntil: -1 }],
    ['a zero gas estimate', { gas: '0' }],
    ['a missing signature', { signature: undefined }],
    ['a short signature', { signature: '0xab' }],
    ['a sequence above uint64', { sequence: (1n << 64n).toString() }]
  ])('refuses %s', async (_name, change) => {
    const body = Array.isArray(change) ? change : { ...quoteBody(), ...change };
    const error = await failure(fetchRelayQuote(QUOTE_QUERY, { fetch: fetchReturning(stubResponse(200, body)) }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
  });

  it.each([
    ['fee_not_needed', 400],
    ['fee_token_not_accepted', 400],
    ['price_unavailable', 503],
    ['simulation_failed', 409]
  ])('maps the refusal %s', async (code, status) => {
    const fetchFn = fetchReturning(stubResponse(status, { error: code, message: 'text' }));
    const error = await failure(fetchRelayQuote(QUOTE_QUERY, { fetch: fetchFn }));
    expect(error).toBeInstanceOf(RelayApiError);
    expect(error).toMatchObject({ code, status });
  });
});

describe('fetchRelayEstimate', () => {
  const ESTIMATE_CALL: BatchCall = { to: upperHex(TARGET), value: 7n, data: '0xABCDEF' };
  const ESTIMATE_QUERY = {
    chainId: 8453,
    evmAddress: upperHex(RELAY_ADDRESS),
    calls: [ESTIMATE_CALL],
    feeToken: USDC
  };

  it('posts the body of a quote request to the estimate route, and reads the estimate', async () => {
    const fetchFn = fetchReturning(stubResponse(200, { ...estimateBody(), extra: 1 }));
    const estimate = await fetchRelayEstimate({ ...ESTIMATE_QUERY, authorization: true }, { fetch: fetchFn });
    expect(estimate).toEqual({
      chainId: 8453,
      token: USDC,
      recipient: FEE_RECIPIENT,
      fee: 1000n,
      gas: QUOTE_PROOF.gas
    });
    expect(call(0).url).toBe(`${BASE}/v1/estimate`);
    expect(call(0).init).toMatchObject({ method: 'POST', cache: 'no-store', credentials: 'omit' });
    expect(JSON.parse(call(0).init.body ?? '')).toEqual({
      chainId: 8453,
      evmAddress: RELAY_ADDRESS,
      calls: [{ to: TARGET, value: '7', data: '0xabcdef' }],
      feeToken: USDC,
      authorization: true
    });
  });

  it('keeps only the fee terms of a body that also has quote fields', async () => {
    const fetchFn = fetchReturning(stubResponse(200, quoteBody()));
    const estimate = await fetchRelayEstimate(ESTIMATE_QUERY, { fetch: fetchFn });
    expect(Object.keys(estimate).sort()).toEqual(['chainId', 'fee', 'gas', 'recipient', 'token']);
  });

  it.each<[string, Partial<RelayQuoteQuery>]>([
    ['a chain id of 0', { chainId: 0 }],
    ['an address that is not valid', { evmAddress: '0x12' }],
    ['a fee token that is not valid', { feeToken: '0x12' }],
    ['no call', { calls: [] }],
    ['16 calls', { calls: Array.from({ length: MAX_RELAY_QUOTE_CALLS + 1 }, () => ESTIMATE_CALL) }],
    ['the relay address as the target', { calls: [{ to: RELAY_ADDRESS, value: 0n, data: '0x' }] }],
    ['calldata of half a byte', { calls: [{ to: TARGET, value: 0n, data: '0x123' }] }]
  ])('refuses %s before any request', async (_name, change) => {
    const fetchFn = fetchReturning(stubResponse(200, estimateBody()));
    await expect(fetchRelayEstimate({ ...ESTIMATE_QUERY, ...change }, { fetch: fetchFn })).rejects.toBeInstanceOf(
      TypeError
    );
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['a body that is not an object', []],
    ['a missing chain id', { chainId: undefined }],
    ['a token that is not an address', { token: 'usdc' }],
    ['a missing recipient', { recipient: undefined }],
    ['a fee as a number', { fee: 1000 }],
    ['a fee of 2^256', { fee: (1n << 256n).toString() }],
    ['gas of 2^64', { gas: (1n << 64n).toString() }],
    ['a zero gas estimate', { gas: '0' }]
  ])('refuses %s', async (_name, change) => {
    const body = Array.isArray(change) ? change : { ...estimateBody(), ...change };
    const error = await failure(fetchRelayEstimate(ESTIMATE_QUERY, { fetch: fetchReturning(stubResponse(200, body)) }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
  });

  it.each([
    ['fee_not_needed', 400],
    ['fee_token_not_accepted', 400],
    ['price_unavailable', 503],
    ['simulation_failed', 409]
  ])('maps the refusal %s', async (code, status) => {
    const fetchFn = fetchReturning(stubResponse(status, { error: code, message: 'text' }));
    const error = await failure(fetchRelayEstimate(ESTIMATE_QUERY, { fetch: fetchFn }));
    expect(error).toBeInstanceOf(RelayApiError);
    expect(error).toMatchObject({ code, status });
  });
});

describe('fetchRelayJob', () => {
  it('reads the job by its id', async () => {
    const fetchFn = fetchReturning(stubResponse(200, jobBody('succeeded')));
    const job = await fetchRelayJob({ id: JOB_ID }, { fetch: fetchFn });
    expect(job.state).toBe('succeeded');
    expect(call(0).url).toBe(`${BASE}/v1/relay/${JOB_ID}`);
    expect(call(0).init.method).toBe('GET');
    expect(call(0).init.signal.aborted).toBe(true);
  });

  it('names the chain when the caller gives it', async () => {
    const fetchFn = fetchReturning(stubResponse(200, jobBody('reverted')));
    const job = await fetchRelayJob({ id: upperHex(JOB_ID), chainId: 8453 }, { fetch: fetchFn });
    expect(job.state).toBe('reverted');
    expect(call(0).url).toBe(`${BASE}/v1/relay/${JOB_ID}?chainId=8453`);
  });

  it('reads an expired job, whose hash is the cancel transaction', async () => {
    const fetchFn = fetchReturning(stubResponse(200, jobBody('expired')));
    expect(await fetchRelayJob({ id: JOB_ID }, { fetch: fetchFn })).toEqual({
      id: JOB_ID,
      state: 'expired',
      txHash: TX_HASH
    });
  });

  it.each([
    ['an id that is not a hash', { id: '0x12/../account' }],
    ['a chain id of 0', { id: JOB_ID, chainId: 0 }]
  ])('refuses %s before any request', async (_name, query) => {
    const fetchFn = fetchReturning(stubResponse(200, jobBody()));
    await expect(fetchRelayJob({ ...query, id: `0x${query.id.slice(2)}` }, { fetch: fetchFn })).rejects.toBeInstanceOf(
      TypeError
    );
    expect(calls).toHaveLength(0);
  });

  it('maps a 404 to not_found', async () => {
    const body = { error: 'not_found', message: 'no relay' };
    const error = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchReturning(stubResponse(404, body)) }));
    expect(error).toBeInstanceOf(RelayApiError);
    expect(error).toMatchObject({ code: 'not_found', status: 404 });
    expect(call(0).init.signal.aborted).toBe(true);
  });
});

describe('error bodies', () => {
  it.each([
    ['invalid_request', 400],
    ['unsupported_chain', 400],
    ['target_not_allowed', 400],
    ['fee_too_low', 400],
    ['invalid_fee_quote', 400],
    ['fee_token_not_accepted', 400],
    ['fee_not_needed', 400],
    ['price_unavailable', 503],
    ['bad_signature', 400],
    ['stale_request', 409],
    ['simulation_failed', 409],
    ['busy', 409],
    ['relayer_unfunded', 503],
    ['rpc_unavailable', 502],
    ['rate_limited', 429],
    ['origin_not_allowed', 403],
    ['not_found', 404],
    ['method_not_allowed', 405],
    ['payload_too_large', 413],
    ['not_implemented', 501],
    ['service_unavailable', 503],
    ['internal_error', 500]
  ])('maps %s', async (code, status) => {
    const fetchFn = fetchReturning(stubResponse(status, { error: code, message: 'text' }));
    const error = await failure(submitRelay(submission(), { fetch: fetchFn }));
    expect(error).toBeInstanceOf(RelayApiError);
    expect(error).toMatchObject({ code, status, retryAfter: undefined, id: undefined });
  });

  it.each(['teapot', 'token_not_allowed', 'below_minimum'])(
    'maps the code %s, which this build does not know, to unknown_error',
    async code => {
      const fetchFn = fetchReturning(stubResponse(418, { error: code, message: 'short and stout' }));
      const error = await failure(submitRelay(submission(), { fetch: fetchFn }));
      expect(error).toMatchObject({ code: 'unknown_error', status: 418 });
    }
  );

  it("takes retryAfter from the body before the header's", async () => {
    const body = { error: 'rate_limited', message: 'slow down', retryAfter: 60 };
    const fetchFn = fetchReturning(stubResponse(429, body, { 'Retry-After': '5' }));
    expect(await failure(submitRelay(submission(), { fetch: fetchFn }))).toMatchObject({ retryAfter: 60 });
  });

  it.each([
    ['the header', {}, { 'Retry-After': '30' }, 30],
    ['a long wait held to one hour', { retryAfter: 86_400 }, {}, 3600],
    ['an HTTP date header, which is ignored', {}, { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' }, undefined]
  ])('reads retryAfter from %s', async (_name, extra, headers, expected) => {
    const body = { error: 'rate_limited', message: 'slow down', ...extra };
    const fetchFn = fetchReturning(stubResponse(429, body, headers));
    expect(await failure(submitRelay(submission(), { fetch: fetchFn }))).toMatchObject({ retryAfter: expected });
  });

  it('reads the open relay id on busy', async () => {
    const body = { error: 'busy', message: 'open relay', id: upperHex(JOB_ID) };
    const error = await failure(submitRelay(submission(), { fetch: fetchReturning(stubResponse(409, body)) }));
    expect(error).toMatchObject({ code: 'busy', id: JOB_ID });
  });

  it('keeps extra fee_too_low fields out of a plain RelayApiError', async () => {
    const body = {
      error: 'fee_too_low',
      message: 'low',
      required: '1500',
      token: upperHex(USDC),
      retryAfter: 30,
      id: upperHex(JOB_ID)
    };
    const error = await failure(submitRelay(submission(), { fetch: fetchReturning(stubResponse(400, body)) }));
    expect(Object.getPrototypeOf(error)).toBe(RelayApiError.prototype);
    expect(error).toMatchObject({
      code: 'fee_too_low',
      status: 400,
      retryAfter: 30,
      id: JOB_ID,
      message: 'relay (400 fee_too_low): low'
    });
    expect(error).not.toHaveProperty('required');
    expect(error).not.toHaveProperty('token');
  });

  it('leaves out a busy id that is not a hash', async () => {
    const body = { error: 'busy', message: 'open relay', id: 'nope' };
    const error = await failure(submitRelay(submission(), { fetch: fetchReturning(stubResponse(409, body)) }));
    expect(error).toMatchObject({ code: 'busy', id: undefined });
  });

  it.each([
    ['a body without an error code', { message: 'no code' }],
    ['a body that is not an object', 'null']
  ])('treats %s as a bad response', async (_name, body) => {
    const error = await failure(submitRelay(submission(), { fetch: fetchReturning(stubResponse(500, body)) }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
  });
});

describe('transport', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('refuses without a base URL and sends nothing', async () => {
    jest.mocked(getRelayConfig).mockReturnValue(null);
    const fetchFn = fetchReturning(stubResponse(200, jobBody()));
    const error = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchFn }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'not_configured' });
    expect(calls).toHaveLength(0);
  });

  it('still reads the base URL when the bridge config fails to hydrate', async () => {
    jest.mocked(initBridgeConfig).mockRejectedValue(new Error('storage'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const job = await fetchRelayJob({ id: JOB_ID }, { fetch: fetchReturning(stubResponse(200, jobBody())) });
    expect(job.id).toBe(JOB_ID);
    warn.mockRestore();
  });

  it('maps a network failure', async () => {
    const fetchFn: RelayFetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    const error = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchFn }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'network' });
  });

  it('maps a timeout', async () => {
    jest.useFakeTimers();
    const fetchFn: RelayFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    const outcome = failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchFn }));
    await jest.advanceTimersByTimeAsync(RELAY_TIMEOUT_MS);
    expect(await outcome).toMatchObject({ name: 'RelayUnavailableError', reason: 'timeout' });
  });

  it('refuses a body that is not JSON', async () => {
    const error = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchReturning(stubResponse(200, '<html>')) }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
    expect(call(0).init.signal.aborted).toBe(true);
  });

  it('refuses a body above the cap by its declared length', async () => {
    const response = stubResponse(200, jobBody(), { 'Content-Length': String(MAX_RELAY_RESPONSE_BYTES + 1) });
    const error = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchReturning(response) }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
    expect(call(0).init.signal.aborted).toBe(true);
  });

  it('refuses a body above the cap as it reads it', async () => {
    const response = stubResponse(200, { ...jobBody(), pad: 'x'.repeat(MAX_RELAY_RESPONSE_BYTES) });
    const error = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchReturning(response) }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
    expect(call(0).init.signal.aborted).toBe(true);
  });

  it('aborts the request when a streamed response body exceeds the cap', async () => {
    const fetchFn: RelayFetch = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value: new Uint8Array(MAX_RELAY_RESPONSE_BYTES + 1) })
          })
        },
        json: async () => jobBody()
      };
    };
    const error = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchFn }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
    expect(call(0).init.signal.aborted).toBe(true);
  });

  it('aborts the request when reading a response body fails', async () => {
    const fetchFn: RelayFetch = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: async () => {
              throw new TypeError('stream broken');
            }
          })
        },
        json: async () => jobBody()
      };
    };
    const error = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchFn }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'network' });
    expect(call(0).init.signal.aborted).toBe(true);
  });

  it('aborts the request when a json-only response fails to decode', async () => {
    const fetchFn: RelayFetch = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => {
          throw new SyntaxError('bad json');
        }
      };
    };
    const error = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchFn }));
    expect(error).toMatchObject({ name: 'RelayUnavailableError', reason: 'bad_response' });
    expect(call(0).init.signal.aborted).toBe(true);
  });

  it('honors caller AbortSignal before and during relay requests', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const fetchSpy = jest.fn(fetchReturning(stubResponse(200, jobBody())));
    const preErr = await failure(fetchRelayJob({ id: JOB_ID }, { fetch: fetchSpy, signal: preAborted.signal }));
    expect(preErr).toMatchObject({ name: 'RelayUnavailableError' });
    expect(fetchSpy).not.toHaveBeenCalled();

    const midController = new AbortController();
    let capturedInitSignal: AbortSignal | undefined;
    const hangingFetch: RelayFetch = (_url, init) => {
      capturedInitSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    };
    const outcome = failure(
      submitRelay(
        {
          chainId: CHAIN.chainId,
          evmAddress: RELAY_ADDRESS,
          calls: CALLS,
          batchNonce: 0n,
          salt: SALT,
          deadline: 1_900_000_000n,
          signature: SIGNATURE
        },
        { fetch: hangingFetch, signal: midController.signal }
      )
    );
    await Promise.resolve();
    midController.abort(new Error('mutex timed out'));
    expect(await outcome).toMatchObject({ name: 'RelayUnavailableError' });
    expect(capturedInitSignal?.aborted).toBe(true);
  });
});
