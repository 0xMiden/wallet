import {
  APIError,
  ActionType,
  EpochIntentSDK,
  GaslessUnavailableError,
  MIDEN_VIRTUAL_CHAIN_ID,
  STATELESS_7702_IMPLEMENTATION,
  mockEip7702DelegatedCode,
  type BeforeExecute,
  type ExecuteActionOptions,
  type ExecuteActionParams,
  type PreparedExecution
} from '@epoch-protocol/epoch-intents-sdk';
import { fetchRelayResult } from '@epoch-protocol/epoch-intents-sdk/dist/gasless/relay-transport';
import { createWalletClient, custom } from 'viem';
import { toAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

import { deferred } from './testing/earn-locks';

const mockCreatePublicClient = jest.fn();
const mockSignDepositDelegation = jest.fn();
const mockEncodeRedeemExecutionData = jest.fn();
const mockSign7702AuthorizationIfNeeded = jest.fn();
const originalFetch = globalThis.fetch;

jest.mock('viem', () => ({
  ...jest.requireActual<typeof import('viem')>('viem'),
  createPublicClient: (...args: unknown[]) => mockCreatePublicClient(...args)
}));

jest.mock('@epoch-protocol/epoch-intents-sdk/dist/gasless/relay', () => ({
  ...jest.requireActual<typeof import('@epoch-protocol/epoch-intents-sdk/dist/gasless/relay')>(
    '@epoch-protocol/epoch-intents-sdk/dist/gasless/relay'
  ),
  signDepositDelegation: () => mockSignDepositDelegation(),
  encodeRedeemExecutionData: () => mockEncodeRedeemExecutionData(),
  sign7702AuthorizationIfNeeded: () => mockSign7702AuthorizationIfNeeded()
}));

const OWNER = '0x1111111111111111111111111111111111111111';
const UNDERLYING = '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69';
const MIDEN_RECIPIENT = '0x0123456789abcdef0123456789abcd';
const MIDEN_FAUCET = '0x123456789abcdef0123456789abcde';
const API_BASE = 'https://allocator.invalid';
const API_ORIGIN = new URL(API_BASE).origin;
const ALLOCATOR_ADDRESS = '0xa46827635A7d329608085401a3b2Bf14a8a2bDF9';
const ARBITER_ADDRESS = '0x2F5eA866716A04e91a55099620F2e1B423eC7011';
const COMPACT_ADDRESS = '0x00000000000000171ede64904551eeDF3C6C9788';

/**
 * The `/health` body the SDK reads its service configuration from before each compact
 * build (epoch-intents-sdk 2.0): the values the SDK compiled in before 2.0.
 */
function healthResponse() {
  return {
    status: 'healthy',
    allocatorAddresses: { [sepolia.id]: ALLOCATOR_ADDRESS, [MIDEN_VIRTUAL_CHAIN_ID]: ALLOCATOR_ADDRESS },
    arbiterAddresses: { [sepolia.id]: ARBITER_ADDRESS, [MIDEN_VIRTUAL_CHAIN_ID]: ARBITER_ADDRESS },
    compactAddresses: { [sepolia.id]: COMPACT_ADDRESS, [MIDEN_VIRTUAL_CHAIN_ID]: COMPACT_ADDRESS },
    midenVirtualChainId: MIDEN_VIRTUAL_CHAIN_ID,
    midenTestnetVirtualChainId: MIDEN_VIRTUAL_CHAIN_ID,
    midenMainnetVirtualChainId: 123456789,
    compactLockResetPeriod: 4,
    compactLockScope: 0,
    compactExpirySeconds: 600,
    compactExpiryBufferSeconds: 60,
    midenRecallBufferBlocks: 1000,
    signingAddress: OWNER,
    timestamp: new Date(0).toISOString(),
    supportedChains: []
  };
}
const TEST_CHAIN = {
  ...sepolia,
  rpcUrls: { ...sepolia.rpcUrls, default: { http: ['https://rpc.invalid'] } }
};

interface AllocatorOptions {
  readonly resourceLocks?: readonly boolean[];
  readonly suggestedNonces?: readonly string[];
  readonly allowRelayExecute?: boolean;
  readonly allowRelayEnableDelegation?: boolean;
  readonly relayPostMode?: 'stall' | 'async-pending' | 'mismatch-nonce';
  readonly relayStatusFault?: 'pending' | 'unstructured-503' | 'network-error' | 'stall';
  readonly relayStatusSequence?: readonly { readonly status: number; readonly body: object }[];
}

function hash(value: number): `0x${string}` {
  return `0x${value.toString(16).padStart(64, '0')}`;
}

function jsonResponse(body: object, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERROR',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
    clone: () => jsonResponse(body, status)
  };
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function actionParams(options: ExecuteActionOptions): ExecuteActionParams {
  return {
    action: ActionType.Withdraw,
    underlying: UNDERLYING,
    amount: '1000000',
    protocol: 'dummy-lending',
    chainId: sepolia.id,
    swapAndBridge: {
      toToken: MIDEN_FAUCET,
      toChainId: MIDEN_VIRTUAL_CHAIN_ID,
      recipient: MIDEN_RECIPIENT
    },
    ...options
  };
}

function installAllocator(events: string[], options: AllocatorOptions = {}) {
  const compactBodies: string[] = [];
  const statusQueries: Array<{ pathname: string; userAddress: string | null; chainId: string | null }> = [];
  const statusQueue = options.relayStatusSequence ? [...options.relayStatusSequence] : null;
  const suggestedNonces = [...(options.suggestedNonces ?? ['101', '102', '11', '103', '22'])];
  const resourceLocks = [...(options.resourceLocks ?? [true, true, true])];
  let quoteCount = 0;
  let suggestedNonceRequestCount = 0;
  let relayExecuteCount = 0;
  const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const requestUrl = new URL(url);
    if (requestUrl.origin !== API_ORIGIN) throw new Error(`Unhandled fetch URL: ${url}`);
    const path = requestUrl.pathname;
    events.push(`fetch:${path}`);
    if (path === '/health') return jsonResponse(healthResponse());
    if (path === '/checkIfDepositNeeded' && init?.method === 'POST') {
      quoteCount += 1;
      const resourceLockRequired = resourceLocks.shift();
      if (resourceLockRequired === undefined) throw new Error('Unexpected extra quote request');
      return jsonResponse({
        success: true,
        resourceLockRequired,
        transactions: resourceLockRequired
          ? []
          : [{ target: OWNER, callData: '0x1234', value: '0', chainId: sepolia.id }],
        path: [],
        tokenIn: UNDERLYING,
        tokenOut: '1000000',
        tokenInDecimals: 6,
        tokenInSymbol: 'USDC'
      });
    }
    if (path.startsWith('/suggested-nonce/') && init?.method === 'GET') {
      suggestedNonceRequestCount += 1;
      const nonce = suggestedNonces.shift();
      if (!nonce) throw new Error('Unexpected extra suggested-nonce request');
      return jsonResponse({ success: true, nonce });
    }
    if (path === '/relay-enable-delegation' && init?.method === 'POST' && options.allowRelayEnableDelegation) {
      if (options.relayPostMode === 'stall') return new Promise<Response>(() => {});
      if (options.relayPostMode === 'mismatch-nonce') {
        return jsonResponse({ intentNonce: 'unexpected-nonce' }, 202);
      }
      if (options.relayPostMode === 'async-pending') {
        const parsed = JSON.parse(String(init.body)) as { idempotencyKey?: string };
        return jsonResponse({ intentNonce: parsed.idempotencyKey ?? 'delegation-1' }, 202);
      }
      return jsonResponse({ ok: true, success: true, txHash: hash(3) });
    }
    if (path === '/relay-execute' && init?.method === 'POST' && options.allowRelayExecute) {
      relayExecuteCount += 1;
      if (options.relayPostMode === 'stall') return new Promise<Response>(() => {});
      if (options.relayPostMode === 'mismatch-nonce') {
        return jsonResponse({ intentNonce: 'unexpected-nonce' }, 202);
      }
      if (options.relayPostMode === 'async-pending') {
        const parsed = JSON.parse(String(init.body)) as { idempotencyKey?: string };
        return jsonResponse({ intentNonce: parsed.idempotencyKey ?? 'relay-999' }, 202);
      }
      return jsonResponse({ success: true, txHash: hash(3), nonce: 'relay-999' });
    }
    if (path.startsWith('/relay-status/') && (!init?.method || init.method === 'GET')) {
      const nonce = decodeURIComponent(path.slice('/relay-status/'.length));
      statusQueries.push({
        pathname: path,
        userAddress: requestUrl.searchParams.get('userAddress'),
        chainId: requestUrl.searchParams.get('chainId')
      });
      if (statusQueue) {
        const next = statusQueue.shift();
        if (!next) throw new Error(`Unexpected extra relay-status poll for ${nonce}`);
        return jsonResponse(next.body, next.status);
      }
      if (options.relayStatusFault === 'pending') {
        return jsonResponse({ intentNonce: nonce, status: 'pending' }, 202);
      }
      if (options.relayStatusFault === 'unstructured-503') {
        return jsonResponse({ detail: 'relay busy' }, 503);
      }
      if (options.relayStatusFault === 'network-error') {
        throw new Error('network down');
      }
      if (options.relayStatusFault === 'stall') {
        return new Promise<Response>(() => {});
      }
      return jsonResponse({ success: true, ok: true, txHash: hash(3) }, 200);
    }
    if (path === '/compact' && init?.method === 'POST') {
      const body = String(init.body);
      compactBodies.push(body);
      const request = JSON.parse(body);
      return jsonResponse({
        hash: hash(90 + compactBodies.length),
        signature: '0x00',
        digest: hash(80),
        nonce: request.compact.nonce
      });
    }
    throw new Error(`Unhandled allocator request: ${init?.method ?? 'GET'} ${path}`);
  });
  Object.defineProperty(globalThis, 'fetch', {
    value: fetchMock,
    writable: true,
    configurable: true
  });
  return {
    compactBodies,
    statusQueries,
    counts: () => ({ quoteCount, suggestedNonceRequestCount, relayExecuteCount })
  };
}

function installPublicClient(events: string[], getCodeResult: `0x${string}` = '0x') {
  const readContract = jest.fn(async () => 1n << 255n);
  const waitForTransactionReceipt = jest.fn(async ({ hash: transactionHash }) => {
    events.push(`receipt:${transactionHash}`);
    return { status: 'success', transactionHash };
  });
  const getCode = jest.fn(async () => getCodeResult);
  const client = { readContract, waitForTransactionReceipt, getCode };
  mockCreatePublicClient.mockReturnValue(client);
  return client;
}

function sequentialWallet(events: string[]) {
  const sentHashes = [hash(1), hash(2), hash(5), hash(6)];
  const request = jest.fn(async ({ method }: { method: string }) => {
    events.push(`wallet:${method}`);
    if (method === 'wallet_getCapabilities') return { '0xaa36a7': {} };
    if (method === 'eth_chainId') return `0x${sepolia.id.toString(16)}`;
    if (method === 'eth_sendTransaction') {
      const transactionHash = sentHashes.shift();
      if (!transactionHash) throw new Error('Unexpected extra eth_sendTransaction');
      return transactionHash;
    }
    throw new Error(`Unhandled wallet RPC method: ${method}`);
  });
  return {
    request,
    client: createWalletClient({ account: OWNER, chain: TEST_CHAIN, transport: custom({ request }) })
  };
}

function batchWallet(events: string[]) {
  const request = jest.fn(async ({ method }: { method: string }) => {
    events.push(`wallet:${method}`);
    if (method === 'wallet_getCapabilities') {
      return { '0xaa36a7': { atomic: { status: 'supported' } } };
    }
    if (method === 'wallet_sendCalls') return 'bundle-1';
    if (method === 'wallet_getCallsStatus') {
      return {
        atomic: true,
        chainId: '0xaa36a7',
        status: 200,
        version: '2.0.0',
        receipts: [{ transactionHash: hash(4), status: '0x1', blockNumber: '0x1', gasUsed: '0x1' }]
      };
    }
    throw new Error(`Unhandled wallet RPC method: ${method}`);
  });
  return {
    request,
    client: createWalletClient({ account: OWNER, chain: TEST_CHAIN, transport: custom({ request }) })
  };
}

function gaslessWallet(events: string[]) {
  const signature: `0x${string}` = `0x${'01'.repeat(65)}`;
  const account = toAccount({
    address: OWNER,
    async signMessage() {
      return signature;
    },
    async signTransaction() {
      return '0x02';
    },
    async signTypedData() {
      return signature;
    }
  });
  const request = jest.fn(async ({ method }: { method: string }) => {
    events.push(`wallet:${method}`);
    throw new Error(`Unhandled wallet RPC method: ${method}`);
  });
  return {
    request,
    client: createWalletClient({ account, chain: TEST_CHAIN, transport: custom({ request }) })
  };
}

function parkedCallback(events: string[]) {
  const entered = deferred<void>();
  const release = deferred<void>();
  const captures: PreparedExecution[] = [];
  const callback: BeforeExecute = async prepared => {
    events.push('callback:entered');
    captures.push(prepared);
    entered.resolve();
    await release.promise;
    events.push('callback:released');
  };
  return { callback, captures, entered, release };
}

function callbackForRejection(events: string[]) {
  const rejection = new Error('persistence rejected');
  const callback = jest.fn<ReturnType<BeforeExecute>, Parameters<BeforeExecute>>(async () => {
    events.push('callback:rejected');
    throw rejection;
  });
  return { callback, rejection };
}

function preparedNonces(prepared: PreparedExecution): string[] {
  return prepared.allocations.map(allocation => allocation.nonce);
}

function submittedNonces(bodies: readonly string[]): string[] {
  return bodies.map(body => JSON.parse(body).compact.nonce);
}

function isCompactRequest(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'compact' in value && 'witnessTypeString' in value;
}

async function settleAsyncWork(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSignDepositDelegation.mockReset();
  mockEncodeRedeemExecutionData.mockReset();
  mockSign7702AuthorizationIfNeeded.mockReset();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  Object.defineProperty(globalThis, 'fetch', {
    value: originalFetch,
    writable: true,
    configurable: true
  });
});

test('rejects allocator lookalike origins', async () => {
  const events: string[] = [];
  installAllocator(events);

  await expect(
    globalThis.fetch('https://allocator.invalid.attacker.example/compact', {
      method: 'POST',
      body: JSON.stringify({ compact: { nonce: '1' } })
    })
  ).rejects.toThrow('Unhandled fetch URL');
  expect(events).toEqual([]);
});

test('parks paid sequential execution on immutable exact allocation descriptors', async () => {
  const events: string[] = [];
  const allocator = installAllocator(events);
  const publicClient = installPublicClient(events);
  const wallet = sequentialWallet(events);
  const parked = parkedCallback(events);
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  const execution = sdk.helpers.executeActions(actionParams({ gasless: false, onBeforeExecute: parked.callback }));
  await parked.entered.promise;
  await settleAsyncWork();

  expect(wallet.request.mock.calls.map(([request]) => request.method)).not.toContain('eth_sendTransaction');
  expect(publicClient.waitForTransactionReceipt).not.toHaveBeenCalled();
  expect(allocator.compactBodies).toEqual([]);
  expect(parked.captures).toHaveLength(1);
  const prepared = parked.captures[0];
  expect(prepared).toBeDefined();
  if (!prepared) throw new Error('Missing prepared execution');
  expect(Object.isFrozen(prepared)).toBe(true);
  expect(Object.isFrozen(prepared.allocations)).toBe(true);
  expect(prepared.allocations.every(Object.isFrozen)).toBe(true);
  expect(prepared.chainId).toBe(sepolia.id);
  expect(preparedNonces(prepared)).toEqual(['11', '22']);
  expect(prepared.allocations.map(allocation => allocation.sponsor)).toEqual([OWNER, OWNER]);
  expect(prepared.allocations.every(allocation => /^\d+$/.test(allocation.expires))).toBe(true);
  for (const allocation of prepared.allocations) {
    const request = JSON.parse(allocation.requestJson);
    expect({ sponsor: allocation.sponsor, nonce: allocation.nonce, expires: allocation.expires }).toEqual({
      sponsor: request.compact.sponsor,
      nonce: request.compact.nonce,
      expires: request.compact.expires
    });
  }

  parked.release.resolve();
  const result = await execution;

  expect(wallet.request.mock.calls.map(([request]) => request.method)).toEqual([
    'wallet_getCapabilities',
    'eth_chainId',
    'eth_sendTransaction',
    'eth_chainId',
    'eth_sendTransaction'
  ]);
  expect(publicClient.waitForTransactionReceipt).toHaveBeenCalledTimes(2);
  expect(allocator.compactBodies).toEqual(prepared.allocations.map(allocation => allocation.requestJson));
  expect(submittedNonces(allocator.compactBodies)).toEqual(['11', '22']);
  expect(result.allocations.map(allocation => allocation.nonce)).toEqual(['11', '22']);
});

test('rejecting the callback prevents paid sequential execution and allocation submission', async () => {
  const events: string[] = [];
  const allocator = installAllocator(events);
  const publicClient = installPublicClient(events);
  const wallet = sequentialWallet(events);
  const denied = callbackForRejection(events);
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  await expect(
    sdk.helpers.executeActions(actionParams({ gasless: false, onBeforeExecute: denied.callback }))
  ).rejects.toBe(denied.rejection);

  expect(denied.callback).toHaveBeenCalledTimes(1);
  expect(wallet.request.mock.calls.map(([request]) => request.method)).not.toContain('eth_sendTransaction');
  expect(publicClient.waitForTransactionReceipt).not.toHaveBeenCalled();
  expect(allocator.compactBodies).toEqual([]);
});

test('parks paid batch execution before wallet_sendCalls and then continues', async () => {
  const events: string[] = [];
  const allocator = installAllocator(events);
  installPublicClient(events);
  const wallet = batchWallet(events);
  const parked = parkedCallback(events);
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  const execution = sdk.helpers.executeActions(
    actionParams({ gasless: false, forceAtomic: true, onBeforeExecute: parked.callback })
  );
  await parked.entered.promise;
  await settleAsyncWork();
  expect(wallet.request).not.toHaveBeenCalled();
  expect(allocator.compactBodies).toEqual([]);

  parked.release.resolve();
  const result = await execution;

  expect(wallet.request.mock.calls.map(([request]) => request.method)).toEqual([
    'wallet_getCapabilities',
    'wallet_sendCalls',
    'wallet_getCallsStatus'
  ]);
  expect(submittedNonces(allocator.compactBodies)).toEqual(['11', '22']);
  expect(result.allocations.map(allocation => allocation.nonce)).toEqual(['11', '22']);
  expect(events.indexOf('wallet:wallet_sendCalls')).toBeLessThan(events.indexOf('fetch:/compact'));
});

test('rejecting the callback prevents paid batch execution and allocation submission', async () => {
  const events: string[] = [];
  const allocator = installAllocator(events);
  installPublicClient(events);
  const wallet = batchWallet(events);
  const denied = callbackForRejection(events);
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  await expect(
    sdk.helpers.executeActions(actionParams({ gasless: false, forceAtomic: true, onBeforeExecute: denied.callback }))
  ).rejects.toBe(denied.rejection);

  expect(wallet.request).not.toHaveBeenCalled();
  expect(allocator.compactBodies).toEqual([]);
});

test('parks gasless execution before relay and then continues with a distinct relay nonce', async () => {
  const events: string[] = [];
  const allocator = installAllocator(events, { allowRelayExecute: true });
  const delegate = STATELESS_7702_IMPLEMENTATION[sepolia.id];
  if (!delegate) throw new Error('Missing test-chain 7702 implementation');
  const publicClient = installPublicClient(events, mockEip7702DelegatedCode(delegate));
  mockSignDepositDelegation.mockImplementation(async () => {
    events.push('sign:delegation');
    return { delegate: OWNER, delegator: OWNER, authority: hash(0), caveats: [], salt: '0x00' };
  });
  mockEncodeRedeemExecutionData.mockImplementation(() => {
    events.push('encode:redeem');
    return '0x1234';
  });
  mockSign7702AuthorizationIfNeeded.mockImplementation(async () => {
    events.push('sign:authorization');
    return undefined;
  });
  const wallet = gaslessWallet(events);
  const parked = parkedCallback(events);
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  const execution = sdk.helpers.executeActions(actionParams({ gasless: true, onBeforeExecute: parked.callback }));
  await parked.entered.promise;
  await settleAsyncWork();
  expect(mockSignDepositDelegation).not.toHaveBeenCalled();
  expect(allocator.counts().relayExecuteCount).toBe(0);
  expect(allocator.compactBodies).toEqual([]);

  parked.release.resolve();
  const result = await execution;

  expect(mockSignDepositDelegation).toHaveBeenCalledTimes(1);
  expect(mockEncodeRedeemExecutionData).toHaveBeenCalledTimes(1);
  expect(mockSign7702AuthorizationIfNeeded).toHaveBeenCalledTimes(1);
  expect(allocator.counts().relayExecuteCount).toBe(1);
  expect(submittedNonces(allocator.compactBodies)).toEqual(['11', '22']);
  expect(result.allocations.map(allocation => allocation.nonce)).toEqual(['11', '22']);
  expect(events.indexOf('fetch:/relay-execute')).toBeLessThan(events.indexOf('fetch:/compact'));
  expect(publicClient.getCode).toHaveBeenCalledTimes(2);
});

test('rejecting the callback prevents gasless signing, relay, and allocation submission', async () => {
  const events: string[] = [];
  const allocator = installAllocator(events, { allowRelayExecute: true });
  const delegate = STATELESS_7702_IMPLEMENTATION[sepolia.id];
  if (!delegate) throw new Error('Missing test-chain 7702 implementation');
  installPublicClient(events, mockEip7702DelegatedCode(delegate));
  const wallet = gaslessWallet(events);
  const denied = callbackForRejection(events);
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  await expect(
    sdk.helpers.executeActions(actionParams({ gasless: true, onBeforeExecute: denied.callback }))
  ).rejects.toBe(denied.rejection);

  expect(mockSignDepositDelegation).not.toHaveBeenCalled();
  expect(mockEncodeRedeemExecutionData).not.toHaveBeenCalled();
  expect(mockSign7702AuthorizationIfNeeded).not.toHaveBeenCalled();
  expect(allocator.counts().relayExecuteCount).toBe(0);
  expect(allocator.compactBodies).toEqual([]);
});

test.each([
  {
    name: 'zero',
    resourceLocks: [false, false, false],
    suggestedNonces: ['101', '102', '103'],
    expected: []
  },
  {
    name: 'one',
    resourceLocks: [true, true, false],
    suggestedNonces: ['101', '102', '11', '103'],
    expected: ['11']
  }
])('invokes the callback once for $name prepared allocations', async fixture => {
  const events: string[] = [];
  const allocator = installAllocator(events, fixture);
  installPublicClient(events);
  const wallet = sequentialWallet(events);
  const captures: PreparedExecution[] = [];
  const callback: BeforeExecute = async prepared => {
    captures.push(prepared);
  };
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  await sdk.helpers.executeActions(actionParams({ gasless: false, onBeforeExecute: callback }));

  expect(captures).toHaveLength(1);
  const prepared = captures[0];
  if (!prepared) throw new Error('Missing prepared execution');
  expect(preparedNonces(prepared)).toEqual(fixture.expected);
  expect(submittedNonces(allocator.compactBodies)).toEqual(fixture.expected);
});

test('does not serialize prepared descriptors when the callback is absent', async () => {
  const events: string[] = [];
  installAllocator(events);
  installPublicClient(events);
  const wallet = sequentialWallet(events);
  const stringify = jest.spyOn(JSON, 'stringify');
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  await sdk.helpers.executeActions(actionParams({ gasless: false }));

  const compactSerializations = stringify.mock.calls.filter(([value]) => isCompactRequest(value));
  expect(compactSerializations).toHaveLength(5);
});

function installGaslessSigningMocks(events: string[]) {
  mockSignDepositDelegation.mockImplementation(async () => {
    events.push('sign:delegation');
    return { delegate: OWNER, delegator: OWNER, authority: hash(0), caveats: [], salt: '0x00' };
  });
  mockEncodeRedeemExecutionData.mockImplementation(() => {
    events.push('encode:redeem');
    return '0x1234';
  });
  mockSign7702AuthorizationIfNeeded.mockImplementation(async () => {
    events.push('sign:authorization');
    return undefined;
  });
}

test('times out initial async relay POST after 90_000 ms with APIError 504', async () => {
  jest.useFakeTimers();
  const events: string[] = [];
  installAllocator(events, { allowRelayExecute: true, relayPostMode: 'stall' });
  const delegate = STATELESS_7702_IMPLEMENTATION[sepolia.id];
  if (!delegate) throw new Error('Missing test-chain 7702 implementation');
  installPublicClient(events, mockEip7702DelegatedCode(delegate));
  installGaslessSigningMocks(events);
  const wallet = gaslessWallet(events);
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  let settled = false;
  const outcome = sdk.helpers.executeActions(actionParams({ gasless: true })).catch((error: unknown) => {
    settled = true;
    return error;
  });

  await jest.advanceTimersByTimeAsync(89_999);
  expect(settled).toBe(false);

  await jest.advanceTimersByTimeAsync(1);
  expect(settled).toBe(true);
  const error = await outcome;
  expect(error).toBeInstanceOf(APIError);
  expect((error as APIError).status).toBe(504);
});

test('times out persistent 202 /relay-status polling after 120_000 ms with APIError 504', async () => {
  jest.useFakeTimers();
  const events: string[] = [];
  installAllocator(events, {
    allowRelayExecute: true,
    relayPostMode: 'async-pending',
    relayStatusFault: 'pending'
  });
  const delegate = STATELESS_7702_IMPLEMENTATION[sepolia.id];
  if (!delegate) throw new Error('Missing test-chain 7702 implementation');
  installPublicClient(events, mockEip7702DelegatedCode(delegate));
  installGaslessSigningMocks(events);
  const wallet = gaslessWallet(events);
  const sdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: wallet.client });

  let settled = false;
  const outcome = sdk.helpers.executeActions(actionParams({ gasless: true })).catch((error: unknown) => {
    settled = true;
    return error;
  });

  await jest.advanceTimersByTimeAsync(119_999);
  expect(settled).toBe(false);

  await jest.advanceTimersByTimeAsync(1);
  expect(settled).toBe(true);
  const error = await outcome;
  expect(error).toBeInstanceOf(APIError);
  expect((error as APIError).status).toBe(504);
});

test('settles after 5 consecutive unstructured 503 poll responses with caller-specific errors', async () => {
  jest.useFakeTimers();
  const execEvents: string[] = [];
  installAllocator(execEvents, {
    allowRelayExecute: true,
    relayPostMode: 'async-pending',
    relayStatusFault: 'unstructured-503'
  });
  const delegate = STATELESS_7702_IMPLEMENTATION[sepolia.id];
  if (!delegate) throw new Error('Missing test-chain 7702 implementation');
  installPublicClient(execEvents, mockEip7702DelegatedCode(delegate));
  installGaslessSigningMocks(execEvents);
  const execWallet = gaslessWallet(execEvents);
  const execSdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: execWallet.client });

  let execSettled = false;
  const execOutcome = execSdk.helpers.executeActions(actionParams({ gasless: true })).catch((error: unknown) => {
    execSettled = true;
    return error;
  });

  await jest.advanceTimersByTimeAsync(12_000);
  expect(execSettled).toBe(true);
  expect(await execOutcome).toBeInstanceOf(GaslessUnavailableError);
  expect(execEvents.filter(event => event.startsWith('fetch:/relay-status/'))).toHaveLength(5);

  const convEvents: string[] = [];
  installAllocator(convEvents, {
    allowRelayEnableDelegation: true,
    relayPostMode: 'async-pending',
    relayStatusFault: 'unstructured-503'
  });
  installPublicClient(convEvents, '0x');
  mockSign7702AuthorizationIfNeeded.mockResolvedValue({
    chainId: sepolia.id,
    address: delegate,
    nonce: 0,
    yParity: 0,
    r: hash(1),
    s: hash(2)
  });
  const convWallet = gaslessWallet(convEvents);
  const convSdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: convWallet.client });

  let convSettled = false;
  const convOutcome = convSdk.convertToSmartAccount({ chainId: sepolia.id }).catch((error: unknown) => {
    convSettled = true;
    return error;
  });

  await jest.advanceTimersByTimeAsync(12_000);
  expect(convSettled).toBe(true);
  const convError = await convOutcome;
  expect(convError).toBeInstanceOf(APIError);
  expect((convError as APIError).status).toBe(503);
  expect(convEvents.filter(event => event.startsWith('fetch:/relay-status/'))).toHaveLength(5);
});

test('stops polling after 5 consecutive status fetch rejections or 15_000 ms poll timeouts', async () => {
  jest.useFakeTimers();
  const errEvents: string[] = [];
  installAllocator(errEvents, {
    allowRelayExecute: true,
    relayPostMode: 'async-pending',
    relayStatusFault: 'network-error'
  });
  const delegate = STATELESS_7702_IMPLEMENTATION[sepolia.id];
  if (!delegate) throw new Error('Missing test-chain 7702 implementation');
  installPublicClient(errEvents, mockEip7702DelegatedCode(delegate));
  installGaslessSigningMocks(errEvents);
  const errSdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: gaslessWallet(errEvents).client });

  let errSettled = false;
  const errOutcome = errSdk.helpers.executeActions(actionParams({ gasless: true })).catch((error: unknown) => {
    errSettled = true;
    return error;
  });

  await jest.advanceTimersByTimeAsync(12_000);
  expect(errSettled).toBe(true);
  const errResult = await errOutcome;
  expect(errResult).toBeInstanceOf(APIError);
  expect((errResult as APIError).status).toBe(504);
  expect(errEvents.filter(event => event.startsWith('fetch:/relay-status/'))).toHaveLength(5);

  const stallEvents: string[] = [];
  installAllocator(stallEvents, {
    allowRelayExecute: true,
    relayPostMode: 'async-pending',
    relayStatusFault: 'stall'
  });
  installPublicClient(stallEvents, mockEip7702DelegatedCode(delegate));
  installGaslessSigningMocks(stallEvents);
  const stallSdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: gaslessWallet(stallEvents).client });

  let stallSettled = false;
  const stallOutcome = stallSdk.helpers.executeActions(actionParams({ gasless: true })).catch((error: unknown) => {
    stallSettled = true;
    return error;
  });

  await jest.advanceTimersByTimeAsync(90_000);
  expect(stallSettled).toBe(true);
  const stallResult = await stallOutcome;
  expect(stallResult).toBeInstanceOf(APIError);
  expect((stallResult as APIError).status).toBe(504);
  expect(stallEvents.filter(event => event.startsWith('fetch:/relay-status/'))).toHaveLength(5);
});

test('aborts fetchRelayResult immediately on caller signal without AbortSignal.timeout or AbortSignal.any', async () => {
  jest.useFakeTimers();
  const events: string[] = [];
  installAllocator(events, {
    allowRelayExecute: true,
    relayPostMode: 'async-pending',
    relayStatusFault: 'stall'
  });

  const abortSignalCtor = AbortSignal as unknown as Record<string, unknown>;
  const origTimeout = abortSignalCtor.timeout;
  const origAny = abortSignalCtor.any;
  abortSignalCtor.timeout = undefined;
  abortSignalCtor.any = undefined;
  try {
    const controller = new AbortController();
    const abortReason = new DOMException('Caller cancelled relay', 'AbortError');
    let settled = false;
    const outcome = fetchRelayResult(
      { apiBaseUrl: API_BASE },
      '/relay-execute',
      { userAddress: OWNER, chainId: sepolia.id, idempotencyKey: 'exec-abort-1' },
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'exec-abort-1' }),
        signal: controller.signal
      }
    ).catch((error: unknown) => {
      settled = true;
      return error;
    });

    await jest.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(false);
    expect(events.filter(event => event.startsWith('fetch:/relay-status/'))).toHaveLength(1);

    controller.abort(abortReason);
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(await outcome).toBe(abortReason);

    installAllocator(events, { allowRelayExecute: true, relayPostMode: 'stall' });
    let timeoutSettled = false;
    const timeoutOutcome = fetchRelayResult(
      { apiBaseUrl: API_BASE },
      '/relay-execute',
      { userAddress: OWNER, chainId: sepolia.id, idempotencyKey: 'exec-stall-fallback' },
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'exec-stall-fallback' })
      }
    ).catch((error: unknown) => {
      timeoutSettled = true;
      return error;
    });
    await jest.advanceTimersByTimeAsync(90_000);
    expect(timeoutSettled).toBe(true);
    const timeoutError = await timeoutOutcome;
    expect(timeoutError).toBeInstanceOf(APIError);
    expect((timeoutError as APIError).status).toBe(504);
  } finally {
    abortSignalCtor.timeout = origTimeout;
    abortSignalCtor.any = origAny;
  }
});

test('polls GET /relay-status from 202 to 200 for gasless executeActions and convertToSmartAccount', async () => {
  jest.useFakeTimers();
  const execEvents: string[] = [];
  const execAllocator = installAllocator(execEvents, {
    allowRelayExecute: true,
    relayPostMode: 'async-pending',
    relayStatusSequence: [
      { status: 202, body: { status: 'pending' } },
      { status: 200, body: { success: true, txHash: hash(3), nonce: 'relay-999' } }
    ]
  });
  const delegate = STATELESS_7702_IMPLEMENTATION[sepolia.id];
  if (!delegate) throw new Error('Missing test-chain 7702 implementation');
  installPublicClient(execEvents, mockEip7702DelegatedCode(delegate));
  installGaslessSigningMocks(execEvents);
  const execSdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: gaslessWallet(execEvents).client });

  const execPromise = execSdk.helpers.executeActions(actionParams({ gasless: true }));
  await jest.advanceTimersByTimeAsync(4_000);
  const execResult = await execPromise;
  expect(execResult.allocations).toHaveLength(2);
  expect(execAllocator.statusQueries).toHaveLength(2);
  expect(execAllocator.statusQueries[0]?.pathname).toMatch(/^\/relay-status\/.+/);
  expect(execAllocator.statusQueries.every(q => q.userAddress === OWNER && q.chainId === String(sepolia.id))).toBe(
    true
  );

  const convEvents: string[] = [];
  const convAllocator = installAllocator(convEvents, {
    allowRelayEnableDelegation: true,
    relayPostMode: 'async-pending',
    relayStatusSequence: [
      { status: 202, body: { status: 'pending' } },
      { status: 200, body: { ok: true, success: true, txHash: hash(4) } }
    ]
  });
  installPublicClient(convEvents, '0x');
  mockSign7702AuthorizationIfNeeded.mockResolvedValue({
    chainId: sepolia.id,
    address: delegate,
    nonce: 0,
    yParity: 0,
    r: hash(1),
    s: hash(2)
  });
  const convSdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: gaslessWallet(convEvents).client });

  const convPromise = convSdk.convertToSmartAccount({ chainId: sepolia.id });
  await jest.advanceTimersByTimeAsync(4_000);
  const convResult = await convPromise;
  expect(convResult).toMatchObject({ ok: true, txHash: hash(4) });
  expect(convAllocator.statusQueries).toHaveLength(2);
  expect(convAllocator.statusQueries[0]?.pathname).toMatch(/^\/relay-status\/.+/);
  expect(convAllocator.statusQueries.every(q => q.userAddress === OWNER && q.chainId === String(sepolia.id))).toBe(
    true
  );
});

test('rejects with APIError 502 on mismatched async 202 intentNonce and settles immediately on 500 failed status', async () => {
  jest.useFakeTimers();
  const mismatchEvents: string[] = [];
  const mismatchAllocator = installAllocator(mismatchEvents, {
    allowRelayExecute: true,
    relayPostMode: 'mismatch-nonce'
  });
  const delegate = STATELESS_7702_IMPLEMENTATION[sepolia.id];
  if (!delegate) throw new Error('Missing test-chain 7702 implementation');
  installPublicClient(mismatchEvents, mockEip7702DelegatedCode(delegate));
  installGaslessSigningMocks(mismatchEvents);
  const mismatchSdk = new EpochIntentSDK({
    apiBaseUrl: API_BASE,
    walletClient: gaslessWallet(mismatchEvents).client
  });

  await expect(mismatchSdk.helpers.executeActions(actionParams({ gasless: true }))).rejects.toMatchObject({
    status: 502
  });
  expect(mismatchAllocator.statusQueries).toHaveLength(0);

  const failedEvents: string[] = [];
  const failedAllocator = installAllocator(failedEvents, {
    allowRelayExecute: true,
    relayPostMode: 'async-pending',
    relayStatusSequence: [{ status: 500, body: { status: 'failed', error: 'simulation reverted' } }]
  });
  installPublicClient(failedEvents, mockEip7702DelegatedCode(delegate));
  installGaslessSigningMocks(failedEvents);
  const failedSdk = new EpochIntentSDK({ apiBaseUrl: API_BASE, walletClient: gaslessWallet(failedEvents).client });

  const failedPromise = failedSdk.helpers.executeActions(actionParams({ gasless: true })).catch((err: unknown) => err);
  await jest.advanceTimersByTimeAsync(2_000);
  const failedError = await failedPromise;
  expect(failedError).toBeInstanceOf(APIError);
  expect((failedError as APIError).status).toBe(500);
  expect((failedError as APIError).message).toContain('simulation reverted');
  expect(failedAllocator.statusQueries).toHaveLength(1);
});
