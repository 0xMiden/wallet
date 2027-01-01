/**
 * @jest-environment node
 */
import { createLockTag, getAllocatorId } from '@epoch-protocol/epoch-intents-sdk/dist/helpers/chains.js';
import { numberToHex } from 'viem';

import { TEST_ALLOCATOR_URL, TEST_BRIDGE_CONFIG_SNAPSHOT } from 'lib/epoch/testing/bridge-config';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';

import { borrowLockTagsKey, readBorrowChainContext } from './context';

const mockStore = new Map<string, unknown>();
let mockFailWrite = false;
jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: async (key: string) => mockStore.get(key) ?? null,
  putToStorage: async (key: string, value: unknown) => {
    if (mockFailWrite) throw new Error('storage is full');
    mockStore.set(key, value);
  },
  inStorageTurn: async <T>(_key: string, run: () => Promise<T>) => run()
}));

let mockSnapshot: BridgeConfigSnapshot;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockSnapshot)
);

const SEPOLIA = 11155111;
const COMPACT = '0x00000000000000171ede64904551eeDF3C6C9788';
const ALLOCATOR = '0xC7a2E29b7ef4543a3e7c50057d83beDfCdE2fb0C';
const ARBITER = '0xff065285a18C4608901004788540BB83A2e29ad8';
const ETH_FAUCET = '0xfedcba9876543210fedcba98765432';
const LOCK_TAG = numberToHex(createLockTag(4n, 0n, getAllocatorId(ALLOCATOR)), { size: 12 });
const OLD_TAG = `0x${'0a'.repeat(12)}`;
const COMPACT_BATCH = { op: 'batch', calls: [{ to: COMPACT.toLowerCase(), value: '0', data: '0x' }] };

const MARKET: BorrowMarketConfig = {
  id: 'aave-sepolia-eth',
  name: 'Aave V3',
  protocol: 'aave-v3',
  chainId: SEPOLIA,
  pool: '0x1111111111111111111111111111111111111111',
  collateral: { symbol: 'ETH', contractAddress: '0x2222222222222222222222222222222222222222' },
  loan: { symbol: 'USDC', contractAddress: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238' },
  swapRouter: '0x3333333333333333333333333333333333333333',
  borrowEnabled: false
};

function snapshotWith(relayDeposit: boolean): BridgeConfigSnapshot {
  const copy: BridgeConfigSnapshot = JSON.parse(JSON.stringify(TEST_BRIDGE_CONFIG_SNAPSHOT));
  const epoch = copy.config?.supportedEvmChains.sepolia?.bridges.epoch;
  const reads = copy.derived?.chains[SEPOLIA]?.epoch;
  if (!copy.config || !epoch || !reads) throw new Error('The test snapshot is missing');
  // The switch stays off: it stops new loans only.
  copy.config.features = { ...copy.config.features, borrow: false, relayDeposit };
  copy.config.borrow = { markets: [MARKET, { ...MARKET, id: 'other-chain', chainId: 84532 }] };
  copy.config.relay = {
    baseUrl: 'https://relay.test',
    executor: '0x4444444444444444444444444444444444444444',
    calibur: {
      address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
      runtimeHash: `0x${'ab'.repeat(32)}`,
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    },
    maxFee: { l1: 500_000, l2: 50_000 }
  };
  epoch.tokens.ETH = { contractAddress: '0x0000000000000000000000000000000000000000', outputs: [] };
  reads.tokens.ETH = {
    state: 'ok',
    value: { symbol: 'ETH', decimals: 18, midenFaucetId: ETH_FAUCET, midenSymbol: 'ETH', midenDecimals: 8 }
  };
  return copy;
}

const HEALTH = {
  status: 'healthy',
  compactLockResetPeriod: 4,
  compactLockScope: 0,
  compactAddresses: { [SEPOLIA]: COMPACT },
  allocatorAddresses: { [SEPOLIA]: ALLOCATOR },
  arbiterAddresses: { [SEPOLIA]: ARBITER }
};

const mockFetch = jest.fn<Promise<Response>, [string]>();
const answer = (body: object, status = 200) =>
  mockFetch.mockImplementation(async () => new Response(JSON.stringify(body), { status }));

const realFetch = global.fetch;
beforeEach(() => {
  mockStore.clear();
  mockFailWrite = false;
  mockFetch.mockReset();
  answer(HEALTH);
  global.fetch = Object.assign((url: RequestInfo | URL) => mockFetch(String(url)), {});
  mockSnapshot = snapshotWith(true);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

it('reads the markets of the chain and the Circle route while new loans are off', async () => {
  const context = await readBorrowChainContext(SEPOLIA, { op: 'authorization', chainId: SEPOLIA, nonce: 0 });
  expect(context.chain.chainId).toBe(SEPOLIA);
  expect(context.markets.map(market => market.id)).toEqual(['aave-sepolia-eth']);
  expect(context.circle).toMatchObject({ route: 'cctp-executor', domain: 0, target: { domain: 26 } });
  expect(context.epoch).toBeNull();
  // A repayment must not depend on Epoch.
  expect(mockFetch).not.toHaveBeenCalled();
});

it('refuses a chain that the relay does not serve', async () => {
  await expect(readBorrowChainContext(1, {})).rejects.toThrow('The relay does not serve this chain');
  mockSnapshot = snapshotWith(false);
  await expect(readBorrowChainContext(SEPOLIA, {})).rejects.toThrow('The relay does not serve this chain');
});

it('takes the relay of the loans before the deposit relay, also while the deposit switch is off', async () => {
  const executor = '0x7777777777777777777777777777777777777777';
  for (const relayDeposit of [true, false]) {
    mockSnapshot = snapshotWith(relayDeposit);
    const { relay, borrow } = mockSnapshot.config ?? {};
    if (relay === undefined || borrow === undefined) throw new Error('The test snapshot is missing');
    borrow.relay = { ...relay, executor };
    expect((await readBorrowChainContext(SEPOLIA, {})).chain.executor).toBe(executor);
  }
});

it('reads the lock settings for a batch that calls The Compact, and keeps the lock tag', async () => {
  const { epoch } = await readBorrowChainContext(SEPOLIA, COMPACT_BATCH);
  expect(epoch).toEqual({
    compact: COMPACT,
    terms: { arbiter: ARBITER, lockTag: LOCK_TAG, midenFaucetId: ETH_FAUCET },
    lockTags: [LOCK_TAG]
  });
  expect(mockFetch).toHaveBeenCalledWith(`${TEST_ALLOCATOR_URL}/health`);
  expect(mockStore.get(borrowLockTagsKey(SEPOLIA))).toEqual([LOCK_TAG]);
});

it('keeps an old lock tag beside a new one, and writes a known one once', async () => {
  mockStore.set(borrowLockTagsKey(SEPOLIA), [OLD_TAG, 'not a tag', 7]);
  const first = await readBorrowChainContext(SEPOLIA, COMPACT_BATCH);
  const second = await readBorrowChainContext(SEPOLIA, COMPACT_BATCH);
  expect(first.epoch?.lockTags).toEqual([LOCK_TAG, OLD_TAG]);
  expect(second.epoch?.lockTags).toEqual([LOCK_TAG, OLD_TAG]);
});

it.each<[string, () => void]>([
  ['does not answer', () => mockFetch.mockRejectedValue(new Error('offline'))],
  ['answers with an error', () => answer(HEALTH, 503)],
  ['is not healthy', () => answer({ ...HEALTH, status: 'degraded' })],
  ['names another Compact', () => answer({ ...HEALTH, compactAddresses: { [SEPOLIA]: ARBITER } })],
  ['gives no allocator for the chain', () => answer({ ...HEALTH, allocatorAddresses: {} })],
  ['gives no arbiter for the chain', () => answer({ ...HEALTH, arbiterAddresses: {} })],
  ['gives an invalid reset period', () => answer({ ...HEALTH, compactLockResetPeriod: 8 })],
  ['gives an invalid scope', () => answer({ ...HEALTH, compactLockScope: 2 })]
])('has no terms, but keeps the known lock tags, when the allocator %s', async (_label, arrange) => {
  arrange();
  expect((await readBorrowChainContext(SEPOLIA, COMPACT_BATCH)).epoch).toEqual({
    compact: COMPACT,
    terms: null,
    lockTags: []
  });
  mockStore.set(borrowLockTagsKey(SEPOLIA), [OLD_TAG]);
  expect((await readBorrowChainContext(SEPOLIA, COMPACT_BATCH)).epoch?.lockTags).toEqual([OLD_TAG]);
});

it('has no terms when the lock tag cannot be stored, so no deposit gets a lock that the wallet forgets', async () => {
  mockFailWrite = true;
  expect((await readBorrowChainContext(SEPOLIA, COMPACT_BATCH)).epoch?.terms).toBeNull();
});

it('has no terms while the faucet of ETH is not read, but keeps the lock tag', async () => {
  const tokens = mockSnapshot.derived?.chains[SEPOLIA]?.epoch.tokens;
  if (tokens) tokens.ETH = { state: 'error', message: 'down' };
  const { epoch } = await readBorrowChainContext(SEPOLIA, COMPACT_BATCH);
  expect(epoch?.terms).toBeNull();
  expect(epoch?.lockTags).toEqual([LOCK_TAG]);
});
