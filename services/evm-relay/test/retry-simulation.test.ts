/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Hex } from 'viem';

import { CALIBUR_ADDRESS, TEST_EXECUTOR, TEST_RPC_URL } from './harness';
import type { Fetcher } from '../src/chain';
import { SIMULATE_BATCH_SIZE, simulateRetries, simulateRetry, type RetryCall } from '../src/retry-simulation';
import type { Env } from '../src/types';

const ENV: Env = Object.assign({ GAS_MODE: 'sponsor' }, { RPC_URL_1: TEST_RPC_URL });
const ADDRESS: Hex = `0x${'0a'.repeat(20)}`;
const CALL: RetryCall = {
  from: TEST_EXECUTOR,
  to: ADDRESS,
  data: '0xdeadbeef',
  value: 0n,
  gas: 240_000n,
  authorizationList: null
};
const SENT_CALL = { from: TEST_EXECUTOR, to: ADDRESS, data: '0xdeadbeef', value: '0x0', gas: '0x3a980' };

/** A node that answers each request with this body, and records the requests. */
function nodeOf(body: unknown, status = 200): { fetcher: Fetcher; requests: { url: string; body: unknown }[] } {
  const requests: { url: string; body: unknown }[] = [];
  const fetcher: Fetcher = async (url, init) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(body), { status });
  };
  return { fetcher, requests };
}

const errorBody = (code: number, message: string) => [{ jsonrpc: '2.0', id: 0, error: { code, message } }];

afterEach(() => {
  jest.restoreAllMocks();
});

describe('simulateRetry', () => {
  it('simulates a gas bridge with the value that it sends', async () => {
    const node = nodeOf([{ jsonrpc: '2.0', id: 0, result: '0x5208' }]);
    await simulateRetry(ENV, 1, { ...CALL, data: '0x', value: 1_000_000_000_000_000n }, node.fetcher);
    expect(node.requests[0]?.body).toMatchObject([
      { params: [{ ...SENT_CALL, data: '0x', value: '0x38d7ea4c68000' }, 'latest'] }
    ]);
  });

  it('estimates the call on the latest state with its own gas limit and no fee fields', async () => {
    const node = nodeOf([{ jsonrpc: '2.0', id: 0, result: '0x30d40' }]);
    await expect(simulateRetry(ENV, 1, CALL, node.fetcher)).resolves.toBe('succeeds');
    expect(node.requests).toEqual([
      {
        url: TEST_RPC_URL,
        body: [{ jsonrpc: '2.0', id: 0, method: 'eth_estimateGas', params: [SENT_CALL, 'latest'] }]
      }
    ]);
  });

  it('sends the authorization of a type 4 transaction as quantities', async () => {
    const node = nodeOf([{ jsonrpc: '2.0', id: 0, result: '0x30d40' }]);
    const authorization = {
      address: CALIBUR_ADDRESS,
      chainId: 1,
      nonce: 0,
      r: `0x${'00'.repeat(31)}05`,
      s: `0x${'07'.repeat(32)}`,
      v: 27n,
      yParity: 0
    } satisfies NonNullable<RetryCall['authorizationList']>[number];
    await simulateRetry(ENV, 1, { ...CALL, authorizationList: [authorization] }, node.fetcher);
    const authorizationList = [
      {
        address: CALIBUR_ADDRESS,
        chainId: '0x1',
        nonce: '0x0',
        r: '0x5',
        s: `0x7${'07'.repeat(31)}`,
        yParity: '0x0'
      }
    ];
    expect(node.requests[0]?.body).toEqual([
      { jsonrpc: '2.0', id: 0, method: 'eth_estimateGas', params: [{ ...SENT_CALL, authorizationList }, 'latest'] }
    ]);
  });

  it.each([
    [3, 'execution reverted: quote expired'],
    [-32000, 'execution reverted'],
    [-32015, 'VM execution error.'],
    [-32000, 'gas required exceeds allowance (240000)']
  ])('reads the error %s "%s" as a revert', async (code, message) => {
    await expect(simulateRetry(ENV, 1, CALL, nodeOf(errorBody(code, message)).fetcher)).resolves.toBe('reverts');
  });

  it.each([
    ['a rate limit', errorBody(-32005, 'limit exceeded')],
    ['a missing block', errorBody(-32000, 'header not found')],
    ['an unknown method', errorBody(-32601, 'the method does not exist')],
    ['an error with no code', [{ jsonrpc: '2.0', id: 0, error: { message: 'execution reverted' } }]],
    ['a result that is not hex', [{ jsonrpc: '2.0', id: 0, result: null }]],
    ['an empty hex result', [{ jsonrpc: '2.0', id: 0, result: '0x' }]],
    ['a mismatched batch id', [{ jsonrpc: '2.0', id: 1, result: '0x30d40' }]],
    ['an empty batch', []],
    ['one error for the batch', { jsonrpc: '2.0', id: null, error: { code: 3, message: 'execution reverted' } }]
  ])('answers unknown for %s', async (_name, body) => {
    await expect(simulateRetry(ENV, 1, CALL, nodeOf(body).fetcher)).resolves.toBe('unknown');
  });

  it('answers unknown, with no log line, for an HTTP failure, a failed fetch and a chain with no RPC URL', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const down = nodeOf(errorBody(3, 'execution reverted'), 503);
    await expect(simulateRetry(ENV, 1, CALL, down.fetcher)).resolves.toBe('unknown');
    const failed: Fetcher = () => Promise.reject(new TypeError(`connect failed: ${TEST_RPC_URL}`));
    await expect(simulateRetry(ENV, 1, CALL, failed)).resolves.toBe('unknown');
    const unused = nodeOf([]);
    await expect(simulateRetry({}, 1, CALL, unused.fetcher)).resolves.toBe('unknown');
    expect(unused.requests).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it.each([429, 503])('cancels response.body on HTTP %i and answers unknown', async status => {
    const cancel = jest.fn(async () => undefined);
    const fetcher: Fetcher = async () => {
      const response = new Response(JSON.stringify(errorBody(3, 'execution reverted')), { status });
      Object.defineProperty(response, 'body', { value: { cancel } });
      return response;
    };
    await expect(simulateRetry(ENV, 1, CALL, fetcher)).resolves.toBe('unknown');
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('simulateRetries', () => {
  it('returns an empty array without calling fetch when given no calls', async () => {
    const node = nodeOf([]);
    await expect(simulateRetries(ENV, 1, [], node.fetcher)).resolves.toEqual([]);
    expect(node.requests).toEqual([]);
  });

  it('chunks calls sequentially at SIMULATE_BATCH_SIZE and isolates chunk failures', async () => {
    expect(SIMULATE_BATCH_SIZE).toBe(10);
    const calls: RetryCall[] = Array.from({ length: 12 }, (_unused, index) => ({
      ...CALL,
      to: `0x${(index + 1).toString(16).padStart(40, '0')}`
    }));
    const batchSizes: number[] = [];
    const fetcher: Fetcher = async (_url, init) => {
      const parsed: unknown = JSON.parse(String(init.body));
      if (!Array.isArray(parsed)) throw new Error('Expected a JSON-RPC batch');
      batchSizes.push(parsed.length);
      if (batchSizes.length === 1) return new Response('down', { status: 503 });
      return Response.json(
        parsed.map((_item, id) => ({
          jsonrpc: '2.0',
          id,
          ...(id === 0 ? { result: '0x30d40' } : { error: { code: 3, message: 'execution reverted' } })
        }))
      );
    };
    const results = await simulateRetries(ENV, 1, calls, fetcher);
    expect(batchSizes).toEqual([10, 2]);
    expect(results).toEqual([...Array(10).fill('unknown'), 'succeeds', 'reverts']);
  });
});
