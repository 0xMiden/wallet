import { _resetNormalizedFaucetIdsForTest } from 'lib/miden/swap/tokens';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import {
  getNativeAssetId,
  getNativeAssetIdSync,
  getNativeAssetMetadata,
  getNativeAssetMetadataSync,
  getSdkSyncedNativeAssetIdSync
} from 'lib/miden-chain/native-asset';
import type { StorageProvider } from 'lib/platform/storage-adapter';
import { hasNoUsdMarket } from 'lib/prices/feed';
import { getPriceMicro } from 'lib/prices/usd';
import { deriveBridgeConfig, type DerivedBridgeConfig, type Probe } from 'lib/remote-config/derive';
import { _resetBridgeConfigRuntimeForTest, initBridgeConfig } from 'lib/remote-config/runtime';
import { _setBridgeConfigSourceDepsForTest } from 'lib/remote-config/source';
import { _resetTokenListForTest, loadVerifiedFaucetIds } from 'lib/token-list/runtime';

import { fetchTokenMetadata } from '../metadata';
import { SpendingLimitPriceUnavailableError } from './types';
import { resolveSpendsUsd } from './valuation';

const NATIVE_FEE_ID = 'mm1qnativefee0000000000000000000000000000';
const MAINNET_ETH_FAUCET = 'mm1qmainneteth00000000000000000000000000';
const MAINNET_BASKET_FAUCET = 'mm1qmainnetbsk00000000000000000000000000';
const AGGLAYER_ETH_FAUCET = '0x0b372f2735e33e91216d995bf29b91';
const EARN_USDC_FAUCET = '0x537c15a622074e91188aa894456c52';
const NOW_MS = 1_800_000_000_000;

let mockNetwork = 'mainnet';
const storageData = new Map<string, unknown>();
const changeHandlers = new Map<string, Set<() => void>>();

const platformStorage: StorageProvider = {
  async get<T = Record<string, unknown>>(keys?: string[]): Promise<T> {
    if (!keys) {
      return Object.fromEntries(storageData) as T;
    }
    return Object.fromEntries(keys.filter(key => storageData.has(key)).map(key => [key, storageData.get(key)])) as T;
  },
  async set(items: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(items)) {
      storageData.set(key, value);
    }
  },
  async remove(keys: string[]): Promise<void> {
    for (const key of keys) {
      storageData.delete(key);
    }
  }
};

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => mockNetwork,
  getEffectiveRpcUrl: () => `https://rpc.${mockNetwork}.example`,
  subscribeEffectiveEndpoints: () => () => undefined
}));

jest.mock('lib/miden-chain/constants', () => ({
  ensureSdkWasmReady: jest.fn(async () => undefined),
  getNetworkId: () => mockNetwork,
  getRpcEndpoint: () => `https://rpc.${mockNetwork}.example`
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetId: jest.fn(async () => NATIVE_FEE_ID),
  getNativeAssetMetadata: jest.fn(async () => ({ symbol: 'USDCX', decimals: 6 })),
  getNativeAssetIdSync: jest.fn(() => NATIVE_FEE_ID),
  getNativeAssetMetadataSync: jest.fn(() => ({ symbol: 'USDCX', decimals: 6 })),
  getSdkSyncedNativeAssetIdSync: jest.fn(() => NATIVE_FEE_ID)
}));

jest.mock('../sdk/helpers', () => ({
  accountRefToSdk: (id: string) => id,
  getBech32AddressFromAccountId: (id: string) => id
}));

jest.mock('../metadata', () => ({ fetchTokenMetadata: jest.fn() }));

jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(async (key: string) => storageData.get(key) ?? null),
  putToStorage: jest.fn(async (key: string, value: unknown) => {
    storageData.set(key, value);
  }),
  inStorageTurn: jest.requireActual('lib/miden/front/storage').inStorageTurn,
  onStorageChanged: jest.fn((key: string, handler: () => void) => {
    const set = changeHandlers.get(key) ?? new Set<() => void>();
    set.add(handler);
    changeHandlers.set(key, set);
    return Object.assign(
      () => {
        set.delete(handler);
      },
      { attached: Promise.resolve(true) }
    );
  })
}));

jest.mock('lib/remote-config/derive', () => ({
  deriveBridgeConfig: jest.fn()
}));

jest.mock('lib/prices/feed', () => ({
  hasNoUsdMarket: jest.fn(() => false),
  usdMarketPending: jest.fn(() => false)
}));

jest.mock('lib/prices/display-feed', () => ({
  feedFoundNoQuote: jest.fn(() => false)
}));

jest.mock('lib/prices/usd', () => ({
  ...jest.requireActual('lib/prices/usd'),
  getPriceMicro: jest.fn(),
  prefetchUsdPrices: jest.fn(async () => undefined)
}));

const mockedMetadata = jest.mocked(fetchTokenMetadata);
const mockedPrice = jest.mocked(getPriceMicro);
const mockedDerive = jest.mocked(deriveBridgeConfig);
const mockedHasNoUsdMarket = jest.mocked(hasNoUsdMarket);

let tokenListFetch: jest.Mock;
let bridgeConfigFetch: jest.Mock;
let warnSpy: jest.SpyInstance;

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  text: async () => JSON.stringify(body)
});

const errorResponse = (status = 500) => ({
  ok: false,
  status,
  headers: { get: () => null },
  text: async () => 'error'
});

const bridgeConfigDoc = (network = 'mainnet', version = 1) => ({
  network,
  version,
  'bridge-providers': {
    epoch: {
      outputs: {
        'usdc-output': { faucetId: EARN_USDC_FAUCET }
      }
    },
    agglayer: { indexerUrl: 'https://indexer.example' },
    usdcx: {}
  },
  supportedEvmChains: {
    ethereum: {
      chainId: 1,
      bridges: {
        agglayer: {
          depositEnabled: true,
          withdrawalEnabled: true,
          contractAddress: '0x1348947e282138d8f377b467f7d9c2eb0f335d1f',
          midenBridgeId: '0x3b66e20b5088f25133b69216484652'
        }
      }
    }
  },
  features: { earn: false, nearIntents: false }
});

const skipped: Probe<never> = { state: 'skipped' };

const buildDerived = (
  network: string,
  version: number,
  agglayerTokens: DerivedBridgeConfig['chains'][number]['agglayer']['tokens']
): DerivedBridgeConfig => ({
  network,
  version,
  derivedAt: NOW_MS,
  chains: {
    1: {
      agglayer: {
        rollupId: { state: 'ok', value: 1 },
        tokens: agglayerTokens,
        evmNetworkId: { state: 'ok', value: 1 },
        l1BridgeCode: { state: 'ok', value: true },
        depositTokens: skipped
      },
      epoch: { tokens: {} }
    }
  },
  agglayer: { indexer: skipped },
  epoch: {
    allocator: skipped,
    allocatorAccount: skipped,
    market: skipped,
    midenUsdcFaucet: skipped,
    vaults: skipped
  },
  swap: { pairs: skipped }
});

const readyAgglayerTokens: DerivedBridgeConfig['chains'][number]['agglayer']['tokens'] = {
  state: 'ok',
  value: [
    {
      midenFaucetId: AGGLAYER_ETH_FAUCET,
      originToken: '0x0000000000000000000000000000000000000000',
      originNetwork: 0,
      scale: 10
    }
  ]
};

const mainnetTokenListDoc = (withBasket = false) => ({
  name: 'Miden Mainnet Verified Tokens',
  timestamp: '2026-10-26T12:08:51.000Z',
  version: { major: 1, minor: 0, patch: 0 },
  tokens: [
    {
      network: 'mainnet',
      faucetId: MAINNET_ETH_FAUCET,
      symbol: 'IETH',
      name: 'IETH',
      decimals: 8,
      binanceAsset: 'ETH'
    },
    ...(withBasket
      ? [
          {
            network: 'mainnet',
            faucetId: MAINNET_BASKET_FAUCET,
            symbol: 'BLUEDW',
            name: 'Blue Basket',
            decimals: 6,
            basket: { constituents: [MAINNET_ETH_FAUCET] }
          }
        ]
      : [])
  ]
});

const seedStoredBridgeConfig = (
  network = 'mainnet',
  version = 1,
  derivedTokens: DerivedBridgeConfig['chains'][number]['agglayer']['tokens'] = readyAgglayerTokens
) => {
  const doc = bridgeConfigDoc(network, version);
  storageData.set(`bridge_config_v1:${network}`, { fetchedAt: NOW_MS, body: doc });
  storageData.set(`bridge_config_derived_v2:${network}`, buildDerived(network, version, derivedTokens));
};

const seedStoredTokenList = (network = 'mainnet', withBasket = false) => {
  storageData.set(`token_list_cache_v2:${network}`, {
    fetchedAt: NOW_MS,
    body: mainnetTokenListDoc(withBasket)
  });
};

const savedEnv = {
  e2e: process.env.MIDEN_E2E_TEST,
  remoteUrl: process.env.MIDEN_REMOTE_CONFIG_URL
};

beforeEach(() => {
  jest.clearAllMocks();
  storageData.clear();
  changeHandlers.clear();
  mockNetwork = 'mainnet';
  delete process.env.MIDEN_E2E_TEST;
  delete process.env.MIDEN_REMOTE_CONFIG_URL;
  _resetNormalizedFaucetIdsForTest();
  tokenListFetch = jest.fn();
  bridgeConfigFetch = jest.fn();
  _resetTokenListForTest({ storage: platformStorage, fetch: tokenListFetch, now: () => NOW_MS });
  _setBridgeConfigSourceDepsForTest({ storage: platformStorage, fetch: bridgeConfigFetch, now: () => NOW_MS });
  _resetBridgeConfigRuntimeForTest();
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

  jest.mocked(ensureSdkWasmReady).mockResolvedValue(undefined);
  jest.mocked(getNativeAssetId).mockResolvedValue(NATIVE_FEE_ID);
  jest.mocked(getNativeAssetIdSync).mockReturnValue(NATIVE_FEE_ID);
  jest.mocked(getNativeAssetMetadata).mockResolvedValue({ symbol: 'USDCX', decimals: 6 });
  jest.mocked(getNativeAssetMetadataSync).mockReturnValue({ symbol: 'USDCX', decimals: 6 });
  jest.mocked(getSdkSyncedNativeAssetIdSync).mockReturnValue(NATIVE_FEE_ID);
  mockedHasNoUsdMarket.mockReturnValue(false);
  mockedDerive.mockImplementation(async cfg => buildDerived(cfg.network, cfg.version, readyAgglayerTokens));

  mockedMetadata.mockImplementation(async faucetId => {
    if (faucetId === MAINNET_ETH_FAUCET) return { symbol: 'IETH', decimals: 8, name: 'IETH' };
    if (faucetId === MAINNET_BASKET_FAUCET) return { symbol: 'BLUEDW', decimals: 6, name: 'Blue Basket' };
    if (faucetId === AGGLAYER_ETH_FAUCET) return { symbol: 'ETH', decimals: 18, name: 'ETH' };
    if (faucetId === EARN_USDC_FAUCET) return { symbol: 'USDC', decimals: 6, name: 'USDC' };
    return { symbol: 'CUSTOM', decimals: 6, name: 'CUSTOM' };
  });
  mockedPrice.mockImplementation(async symbol => {
    if (symbol === 'ETH') return 4_000_000_000n;
    if (symbol === 'USDC' || symbol === 'USDCX') return 1_000_000n;
    return undefined;
  });
});

afterEach(() => {
  warnSpy.mockRestore();
  if (savedEnv.e2e === undefined) delete process.env.MIDEN_E2E_TEST;
  else process.env.MIDEN_E2E_TEST = savedEnv.e2e;
  if (savedEnv.remoteUrl === undefined) delete process.env.MIDEN_REMOTE_CONFIG_URL;
  else process.env.MIDEN_REMOTE_CONFIG_URL = savedEnv.remoteUrl;
});

describe('resolveSpendsUsd pricing readiness integration', () => {
  it('waits for an uncached mainnet token list fetch before pricing a token-list asset', async () => {
    seedStoredBridgeConfig('mainnet');
    let releaseTokenList!: (res: ReturnType<typeof okResponse>) => void;
    tokenListFetch.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseTokenList = resolve;
        })
    );

    const valuation = resolveSpendsUsd([{ faucetId: MAINNET_ETH_FAUCET, amount: 50_000_000n }], 10);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockedMetadata).not.toHaveBeenCalled();

    releaseTokenList(okResponse(mainnetTokenListDoc()));
    await expect(valuation).resolves.toBe(2_000_000_000n);
  });

  it('refuses a mainnet spend instead of counting $0 when the uncached token list fails to load', async () => {
    seedStoredBridgeConfig('mainnet');
    tokenListFetch.mockResolvedValueOnce(errorResponse(503));

    await expect(resolveSpendsUsd([{ faucetId: MAINNET_ETH_FAUCET, amount: 50_000_000n }], 10)).rejects.toBeInstanceOf(
      SpendingLimitPriceUnavailableError
    );
    expect(mockedPrice).not.toHaveBeenCalled();
  });

  it('refuses a multi-asset spend instead of understating it when the token list is unavailable', async () => {
    seedStoredBridgeConfig('mainnet');
    tokenListFetch.mockRejectedValueOnce(new Error('offline'));

    await expect(
      resolveSpendsUsd(
        [
          { faucetId: NATIVE_FEE_ID, amount: 10_000_000n },
          { faucetId: MAINNET_ETH_FAUCET, amount: 50_000_000n }
        ],
        10
      )
    ).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
  });

  it('recovers when a mainnet spend retries after an earlier offline token-list failure', async () => {
    seedStoredBridgeConfig('mainnet');
    tokenListFetch.mockRejectedValueOnce(new Error('offline'));
    await loadVerifiedFaucetIds('mainnet');
    await new Promise(resolve => setTimeout(resolve, 0));

    tokenListFetch.mockResolvedValueOnce(okResponse(mainnetTokenListDoc()));
    await expect(resolveSpendsUsd([{ faucetId: MAINNET_ETH_FAUCET, amount: 50_000_000n }], 10)).resolves.toBe(
      2_000_000_000n
    );
  });

  it('waits for an uncached bridge config fetch and derivation before pricing AggLayer ETH', async () => {
    seedStoredTokenList('mainnet');
    let releaseConfig!: (res: ReturnType<typeof okResponse>) => void;
    bridgeConfigFetch.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseConfig = resolve;
        })
    );

    const valuation = resolveSpendsUsd([{ faucetId: AGGLAYER_ETH_FAUCET, amount: 500_000_000_000_000_000n }], 10);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockedMetadata).not.toHaveBeenCalled();

    releaseConfig(okResponse(bridgeConfigDoc('mainnet')));
    await expect(valuation).resolves.toBe(2_000_000_000n);
  });

  it('refuses a spend when bridge config fetch fails on a fresh realm', async () => {
    seedStoredTokenList('mainnet');
    bridgeConfigFetch.mockResolvedValueOnce(errorResponse(503));

    await expect(
      resolveSpendsUsd([{ faucetId: AGGLAYER_ETH_FAUCET, amount: 500_000_000_000_000_000n }], 10)
    ).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
  });

  it('refuses a spend when stored bridge config has no derived snapshot and re-derivation fails', async () => {
    seedStoredTokenList('mainnet');
    storageData.set('bridge_config_v1:mainnet', { fetchedAt: NOW_MS, body: bridgeConfigDoc('mainnet', 1) });
    bridgeConfigFetch.mockResolvedValueOnce(okResponse(bridgeConfigDoc('mainnet', 1)));
    mockedDerive.mockRejectedValueOnce(new Error('rpc unreachable'));

    await expect(
      resolveSpendsUsd([{ faucetId: AGGLAYER_ETH_FAUCET, amount: 500_000_000_000_000_000n }], 10)
    ).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
  });

  it('refuses a spend when an AggLayer bridge registry probe errored and no prior ok probe stands', async () => {
    seedStoredTokenList('mainnet');
    seedStoredBridgeConfig('mainnet', 1, { state: 'error', message: 'node offline' });
    bridgeConfigFetch.mockResolvedValueOnce(okResponse(bridgeConfigDoc('mainnet', 1)));
    mockedDerive.mockResolvedValueOnce(buildDerived('mainnet', 1, { state: 'error', message: 'node offline' }));

    await expect(
      resolveSpendsUsd([{ faucetId: AGGLAYER_ETH_FAUCET, amount: 500_000_000_000_000_000n }], 10)
    ).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
  });

  it('recovers when a cold bridge config failed at startup and succeeds at spend time', async () => {
    seedStoredTokenList('mainnet');
    bridgeConfigFetch.mockRejectedValueOnce(new Error('offline'));
    await initBridgeConfig();
    await new Promise(resolve => setTimeout(resolve, 0));

    bridgeConfigFetch.mockResolvedValueOnce(okResponse(bridgeConfigDoc('mainnet')));
    await expect(
      resolveSpendsUsd([{ faucetId: AGGLAYER_ETH_FAUCET, amount: 500_000_000_000_000_000n }], 10)
    ).resolves.toBe(2_000_000_000n);
  });

  it('refuses a verified basket token spend instead of counting $0 through hasNoUsdMarket', async () => {
    seedStoredBridgeConfig('mainnet');
    seedStoredTokenList('mainnet', true);
    mockedHasNoUsdMarket.mockImplementation(symbol => symbol === 'BLUEDW');

    await expect(
      resolveSpendsUsd([{ faucetId: MAINNET_BASKET_FAUCET, amount: 1_000_000n }], 10)
    ).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
    expect(mockedPrice).not.toHaveBeenCalledWith('BLUEDW', 10);
  });

  it('refuses a declared basket omitted from usable baskets or lacking a valid price symbol', async () => {
    seedStoredBridgeConfig('mainnet');
    storageData.set('token_list_cache_v2:mainnet', {
      fetchedAt: NOW_MS,
      body: {
        name: 'Miden Mainnet Verified Tokens',
        timestamp: '2026-10-26T12:08:51.000Z',
        version: { major: 1, minor: 0, patch: 0 },
        tokens: [
          {
            network: 'mainnet',
            faucetId: MAINNET_ETH_FAUCET,
            symbol: 'IETH',
            name: 'IETH',
            decimals: 8,
            binanceAsset: 'ETH'
          },
          {
            network: 'mainnet',
            faucetId: MAINNET_BASKET_FAUCET,
            symbol: 'bluedw',
            name: 'Unpriced Dropped Basket',
            decimals: 6,
            basket: { constituents: ['mm1qmissing0000000000000000000000000000'] }
          }
        ]
      }
    });
    mockedMetadata.mockResolvedValue({ symbol: 'bluedw', decimals: 6, name: 'Unpriced Dropped Basket' });
    mockedHasNoUsdMarket.mockImplementation(symbol => symbol === 'bluedw');

    await expect(
      resolveSpendsUsd([{ faucetId: MAINNET_BASKET_FAUCET, amount: 1_000_000n }], 10)
    ).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
  });

  it('continues valuing localnet native USDCX and E2E fixture spends without a remote bridge config or token list', async () => {
    mockNetwork = 'localnet';
    process.env.MIDEN_E2E_TEST = 'true';
    mockedMetadata.mockImplementation(async faucetId =>
      faucetId === 'local-tst'
        ? { symbol: 'TST', decimals: 6, name: 'TST' }
        : { symbol: 'CUSTOM', decimals: 6, name: 'CUSTOM' }
    );
    mockedPrice.mockResolvedValue(1_000_000n);
    // Even if an exchange check previously marked TST unlisted, the E2E fixture quote stands.
    mockedHasNoUsdMarket.mockImplementation(symbol => symbol === 'TST');

    await expect(resolveSpendsUsd([{ faucetId: NATIVE_FEE_ID, amount: 2_000_000n }], 10)).resolves.toBe(2_000_000n);
    await expect(resolveSpendsUsd([{ faucetId: 'local-tst', amount: 3_000_000n }], 10)).resolves.toBe(3_000_000n);
    await expect(resolveSpendsUsd([{ faucetId: 'local-custom', amount: 5_000_000n }], 10)).resolves.toBe(0n);
    expect(tokenListFetch).not.toHaveBeenCalled();
    expect(bridgeConfigFetch).not.toHaveBeenCalled();
  });

  it('refuses a spend when the effective network switches while an uncached token-list fetch is in flight', async () => {
    seedStoredBridgeConfig('mainnet');
    let releaseList!: (res: ReturnType<typeof okResponse>) => void;
    tokenListFetch.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseList = resolve;
        })
    );

    const valuation = resolveSpendsUsd([{ faucetId: MAINNET_ETH_FAUCET, amount: 50_000_000n }], 10);
    await new Promise(resolve => setTimeout(resolve, 0));
    mockNetwork = 'testnet';
    releaseList(okResponse(mainnetTokenListDoc()));

    await expect(valuation).rejects.toBeInstanceOf(SpendingLimitPriceUnavailableError);
  });
});
