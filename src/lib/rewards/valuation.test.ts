import { fetchTokenMetadata } from 'lib/miden/metadata';
import { _resetNormalizedFaucetIdsForTest } from 'lib/miden/swap/tokens';
import { hasNoUsdMarket } from 'lib/prices/feed';
import { getPriceMicro } from 'lib/prices/usd';

import { parsePositiveUsd, valueKnownUsd, valueMidenAssetUsd } from './valuation';

const ETH_MAINNET_FAUCET = '0x69f706cd24861e69c5d3b2b25e503d';
const NATIVE_MAINNET_FAUCET = '0x44444444444444444444444444444444';

jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: jest.fn(async () => {})
}));
jest.mock('lib/miden/sdk/helpers', () => ({
  ...jest.requireActual('lib/miden/sdk/helpers'),
  accountRefToSdk: (id: string) => {
    if (!id.startsWith('0x') && !id.startsWith('miden1') && !id.startsWith('mtst1')) {
      throw new Error('Invalid faucet id');
    }
    return id;
  },
  getBech32AddressFromAccountId: (id: string) => id
}));
jest.mock('lib/miden/swap/bridge-price-allowlist', () => ({
  bridgePriceAllowlist: jest.fn(() => [])
}));
jest.mock('lib/token-list/runtime', () => ({
  peekTokenPriceAssets: jest.fn(() => new Map([[ETH_MAINNET_FAUCET, 'ETH']])),
  peekTokenBaskets: jest.fn(() => new Map())
}));
jest.mock('lib/miden/metadata', () => ({
  fetchTokenMetadata: jest.fn()
}));
jest.mock('lib/prices/usd', () => ({
  getPriceMicro: jest.fn()
}));
jest.mock('lib/prices/feed', () => ({
  hasNoUsdMarket: jest.fn(() => false)
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: jest.fn(() => NATIVE_MAINNET_FAUCET),
  getNativeAssetMetadataSync: jest.fn(() => ({ symbol: 'USDCX', decimals: 6 })),
  getSdkSyncedNativeAssetIdSync: jest.fn(() => NATIVE_MAINNET_FAUCET)
}));

describe('rewards/valuation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _resetNormalizedFaucetIdsForTest();
  });

  it('values canonical native USDCx cleanly and rejects unknown custom faucets / decimal overrides', async () => {
    const usdcxUsd = await valueMidenAssetUsd({
      faucetId: NATIVE_MAINNET_FAUCET,
      nativeFaucetId: NATIVE_MAINNET_FAUCET,
      amount: 50_000_000n,
      network: 'mainnet'
    });
    expect(usdcxUsd).toBe(50);

    // Unknown custom faucet claiming symbol "USDC" without strict allowlist must fail closed ($0)
    const spoofedUsd = await valueMidenAssetUsd({
      faucetId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      nativeFaucetId: NATIVE_MAINNET_FAUCET,
      amount: 1_000_000_000n,
      network: 'mainnet',
      metadata: { decimals: 6, symbol: 'USDC', name: 'Fake USDC' }
    });
    expect(spoofedUsd).toBe(0);

    // Allowlisted ETH faucet with user scaleFromOverride === true must fail closed ($0)
    const overriddenUsd = await valueMidenAssetUsd({
      faucetId: ETH_MAINNET_FAUCET,
      amount: 1_000_000_000n,
      network: 'mainnet',
      metadata: { decimals: 8, symbol: 'ETH', name: 'Ethereum', scaleFromOverride: true },
      prices: { ETH: { price: 3000 } } as any
    });
    expect(overriddenUsd).toBe(0);

    // Unknown scale placeholder must fail closed ($0)
    const unknownScaleUsd = await valueMidenAssetUsd({
      faucetId: ETH_MAINNET_FAUCET,
      amount: 1_000_000n,
      network: 'mainnet',
      metadata: { decimals: 6, symbol: 'Unknown', name: 'Unknown', scaleIsUnknown: true }
    });
    expect(unknownScaleUsd).toBe(0);
  });

  it('uses getPriceMicro or cached prices for allowlisted mainnet assets and handles errors gracefully', async () => {
    jest.mocked(fetchTokenMetadata).mockResolvedValueOnce({
      decimals: 8,
      symbol: 'ETH',
      name: 'Ethereum'
    });
    jest.mocked(getPriceMicro).mockResolvedValueOnce(2_500_000_000n);

    const ethUsd = await valueMidenAssetUsd({
      faucetId: ETH_MAINNET_FAUCET,
      nativeFaucetId: NATIVE_MAINNET_FAUCET,
      amount: 100_000_000n, // 1 ETH (8 decimals)
      network: 'mainnet',
      nowMs: 1_800_000_000_000
    });
    expect(ethUsd).toBe(2500);

    jest.mocked(fetchTokenMetadata).mockRejectedValueOnce(new Error('offline'));
    expect(
      await valueMidenAssetUsd({
        faucetId: ETH_MAINNET_FAUCET,
        nativeFaucetId: NATIVE_MAINNET_FAUCET,
        amount: 100n,
        network: 'mainnet'
      })
    ).toBe(0);

    expect(
      await valueMidenAssetUsd({
        faucetId: 'not-a-valid-faucet-id!!',
        amount: 100n,
        network: 'mainnet'
      })
    ).toBe(0);

    expect(valueKnownUsd(5_000_000n, 6, 1.5)).toBe(7.5);
    expect(valueKnownUsd(0n, 6, 1.5)).toBe(0);
    expect(valueKnownUsd(10n, 40, 1.5)).toBe(0);
    expect(valueKnownUsd(10n, 6, -1)).toBe(0);
    expect(parsePositiveUsd('12.34')).toBe(12.34);
    expect(parsePositiveUsd(42.5)).toBe(42.5);
    expect(parsePositiveUsd(0)).toBe(0);
    expect(parsePositiveUsd(Number.NaN)).toBe(0);
    expect(parsePositiveUsd('-5')).toBe(0);
    expect(parsePositiveUsd('')).toBe(0);
    expect(parsePositiveUsd(null)).toBe(0);

    // Invalid amount / empty faucetId returns 0 immediately
    expect(await valueMidenAssetUsd({ faucetId: '', amount: 10n, network: 'mainnet' })).toBe(0);
    expect(await valueMidenAssetUsd({ faucetId: ETH_MAINNET_FAUCET, amount: 0n, network: 'mainnet' })).toBe(0);

    // Cached price hit path
    const cachedEthUsd = await valueMidenAssetUsd({
      faucetId: ETH_MAINNET_FAUCET,
      amount: 100_000_000n,
      network: 'mainnet',
      metadata: { decimals: 8, symbol: 'ETH', name: 'Ethereum' },
      prices: { ETH: { price: 2_000 } } as any
    });
    expect(cachedEthUsd).toBe(2_000);

    // Asset without USD market fails closed ($0)
    jest.mocked(hasNoUsdMarket).mockReturnValueOnce(true);
    const noMarketUsd = await valueMidenAssetUsd({
      faucetId: ETH_MAINNET_FAUCET,
      amount: 100_000_000n,
      network: 'mainnet',
      metadata: { decimals: 8, symbol: 'MIDEN', name: 'Miden' }
    });
    expect(noMarketUsd).toBe(0);

    // ensureSdkWasmReady rejection still continues cleanly and invalid nativeFaucetId fails safely
    const { ensureSdkWasmReady } = jest.requireMock('lib/miden-chain/constants');
    ensureSdkWasmReady.mockRejectedValueOnce(new Error('wasm skip'));
    jest.mocked(getPriceMicro).mockResolvedValueOnce(0n);
    jest.mocked(fetchTokenMetadata).mockResolvedValueOnce({ decimals: 8, symbol: 'ETH', name: 'Ethereum' });
    expect(
      await valueMidenAssetUsd({
        faucetId: ETH_MAINNET_FAUCET,
        nativeFaucetId: 'invalid-native-id',
        amount: 100_000_000n,
        network: 'mainnet',
        prices: { ETH: { price: 0 } } as any
      })
    ).toBe(0);
  });
});
