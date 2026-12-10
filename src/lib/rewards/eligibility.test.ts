import { isSwapEnabled } from 'lib/feature-flags';
import { getEffectiveNetworkName, hasCustomEndpointOverride } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { getNearIntentsConfig } from 'lib/one-click/config';
import * as availability from 'lib/remote-config/availability';
import { selectPerpsConfig, selectPredictionsConfig, selectSwapPairs, selectGcSale } from 'lib/remote-config/values';

import { resolveRewardsEligibility } from './eligibility';

jest.mock('lib/feature-flags', () => ({
  isSwapEnabled: jest.fn(() => true)
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getActiveOverride: jest.fn(() => null),
  getEffectiveNetworkName: jest.fn(() => MIDEN_NETWORK_NAME.MAINNET),
  hasCustomEndpointOverride: jest.fn(() => false)
}));
jest.mock('lib/remote-config/availability', () => {
  const actual = jest.requireActual('lib/remote-config/availability');
  return {
    ...actual,
    detectPerpsPlatform: jest.fn(() => 'extension'),
    featureAvailability: jest.fn(() => ({ state: 'available' })),
    geoFeatureGate: jest.fn(() => null),
    perpsCloseOnlyAvailability: jest.fn(() => ({ state: 'unavailable' })),
    perpsTradeAvailability: jest.fn(() => ({ state: 'available' })),
    predictionsTradeAvailability: jest.fn(() => ({ state: 'available' })),
    resolvePredictionsAvailability: jest.fn(() => ({ tradeAvailable: true, closeOnly: false }))
  };
});
jest.mock('lib/remote-config/values', () => ({
  selectPerpsConfig: jest.fn(() => ({ isTestnet: false, apiUrl: 'https://api.hyperliquid.xyz' })),
  selectPredictionsConfig: jest.fn(() => ({ isTestnet: false, apiUrl: 'https://api.hyperliquid.xyz' })),
  selectSwapPairs: jest.fn(() => null),
  selectGcSale: jest.fn(() => ({ seller: '0x1234' }))
}));
jest.mock('lib/one-click/config', () => ({
  getNearIntentsConfig: jest.fn(() => ({ apiUrl: 'https://1click' }))
}));

function makeSnapshot(overrides: Partial<any> = {}): any {
  return {
    network: MIDEN_NETWORK_NAME.MAINNET,
    status: 'ready',
    geo: { decision: 'allowed' },
    config: {
      network: MIDEN_NETWORK_NAME.MAINNET,
      features: { earn: true, nearIntents: true, arcadeGcPurchase: true, perps: true, predictions: true },
      swap: { etaUrl: 'https://eta.example' },
      midenName: { enabled: true },
      ...overrides.config
    },
    ...overrides
  };
}

describe('rewards/eligibility', () => {
  beforeEach(() => {
    jest.mocked(isSwapEnabled).mockReturnValue(true);
    jest.mocked(getEffectiveNetworkName).mockReturnValue(MIDEN_NETWORK_NAME.MAINNET);
    jest.mocked(hasCustomEndpointOverride).mockReturnValue(false);
    jest.mocked(availability.featureAvailability).mockReturnValue({ state: 'available' } as any);
    jest.mocked(availability.geoFeatureGate).mockReturnValue(null);
    jest.mocked(availability.perpsTradeAvailability).mockReturnValue({ state: 'available' } as any);
    jest.mocked(availability.perpsCloseOnlyAvailability).mockReturnValue({ state: 'unavailable' } as any);
    jest.mocked(availability.predictionsTradeAvailability).mockReturnValue({ state: 'available' } as any);
    jest
      .mocked(availability.resolvePredictionsAvailability)
      .mockReturnValue({ tradeAvailable: true, closeOnly: false } as any);
    jest.mocked(selectPerpsConfig).mockReturnValue({ isTestnet: false, apiUrl: 'https://hl' } as any);
    jest.mocked(selectPredictionsConfig).mockReturnValue({ isTestnet: false, apiUrl: 'https://hl' } as any);
    jest.mocked(selectSwapPairs).mockReturnValue({
      tokens: [
        { faucetId: '0xaaaa', ticker: 'AAA', decimals: 6 },
        { faucetId: '0xbbbb', ticker: 'BBB', decimals: 6 }
      ],
      pairs: [{ faucetIds: ['0xaaaa', '0xbbbb'] }]
    } as any);
    jest.mocked(selectGcSale).mockReturnValue({ seller: '0xseller' } as any);
    jest.mocked(getNearIntentsConfig).mockReturnValue({ apiUrl: 'https://1click' } as any);
  });

  it('enables all mainnet verticals when desktop/extension user has EVM key and geo is allowed', () => {
    const elig = resolveRewardsEligibility(makeSnapshot(), { hasEvmKey: true });
    expect(elig).toEqual({
      isMainnet: true,
      hasCustomOverride: false,
      swapAvailable: true,
      nearIntentsAvailable: true,
      earnAvailable: true,
      midenNameAvailable: true,
      arcadeGcAvailable: true,
      perpsTradeAvailable: true,
      perpsCloseOnly: false,
      predictionsTradeAvailable: true,
      predictionsCloseOnly: false,
      hasEvmKey: true,
      canBridgeIn: true,
      canSendExternal: true
    });
  });

  it('disables swap/perps/predictions/nearIntents on iOS + geo-blocked + single-key while keeping bridge/send open', () => {
    jest.mocked(isSwapEnabled).mockReturnValue(false);
    jest.mocked(availability.geoFeatureGate).mockReturnValue({ reason: 'restricted' } as any);
    jest.mocked(availability.perpsTradeAvailability).mockReturnValue({ state: 'unavailable' } as any);
    jest.mocked(availability.predictionsTradeAvailability).mockReturnValue({ state: 'unavailable' } as any);
    jest
      .mocked(availability.resolvePredictionsAvailability)
      .mockReturnValue({ tradeAvailable: false, closeOnly: true } as any);
    jest.mocked(availability.perpsCloseOnlyAvailability).mockReturnValue({ state: 'available' } as any);
    jest.mocked(getNearIntentsConfig).mockReturnValue(null);

    const elig = resolveRewardsEligibility(
      makeSnapshot({ config: { network: MIDEN_NETWORK_NAME.MAINNET, features: { earn: false } } }),
      { hasEvmKey: false, hasPerpsExposure: true, hasPredictionsExposure: true },
      'ios'
    );
    expect(elig.swapAvailable).toBe(false);
    expect(elig.perpsTradeAvailable).toBe(false);
    expect(elig.perpsCloseOnly).toBe(true);
    expect(elig.predictionsTradeAvailable).toBe(false);
    expect(elig.predictionsCloseOnly).toBe(true);
    expect(elig.hasEvmKey).toBe(false);
    expect(elig.canBridgeIn).toBe(true);
    expect(elig.canSendExternal).toBe(true);
  });

  it('rejects mainnet scoring when custom endpoint override is active or testnet HyperCore endpoint is configured', () => {
    jest.mocked(hasCustomEndpointOverride).mockReturnValue(true);
    jest.mocked(selectPerpsConfig).mockReturnValue({ isTestnet: true } as any);
    jest.mocked(selectGcSale).mockReturnValue(null);

    const elig = resolveRewardsEligibility(
      makeSnapshot({ config: { network: MIDEN_NETWORK_NAME.MAINNET, features: { arcadeGcPurchase: false } } }),
      { hasEvmKey: true }
    );
    expect(elig.isMainnet).toBe(false);
    expect(elig.hasCustomOverride).toBe(true);
    expect(elig.arcadeGcAvailable).toBe(false);
  });

  it('sets canBridgeIn false on mainnet when all bridge routes are unavailable or geo-blocked', () => {
    jest.mocked(availability.featureAvailability).mockReturnValue({ state: 'unavailable' } as any);
    jest.mocked(getNearIntentsConfig).mockReturnValue(null);
    const elig = resolveRewardsEligibility(makeSnapshot(), { hasEvmKey: true });
    expect(elig.isMainnet).toBe(true);
    expect(elig.canBridgeIn).toBe(false);
    expect(elig.canSendExternal).toBe(true);
  });

  it('requires at least one valid pair with listed tokens (treats empty {tokens:[], pairs:[]} as swapAvailable: false)', () => {
    jest.mocked(selectSwapPairs).mockReturnValue({ tokens: [], pairs: [] } as any);
    expect(resolveRewardsEligibility(makeSnapshot(), { hasEvmKey: true }).swapAvailable).toBe(false);

    jest.mocked(selectSwapPairs).mockReturnValue({
      tokens: [{ faucetId: '0xaaaa', ticker: 'AAA', decimals: 6 }],
      pairs: [{ faucetIds: ['0xaaaa', '0xmissing'] }]
    } as any);
    expect(resolveRewardsEligibility(makeSnapshot(), { hasEvmKey: true }).swapAvailable).toBe(false);

    jest.mocked(selectSwapPairs).mockReturnValue({
      tokens: [{ faucetId: '0xaaaa', ticker: 'AAA', decimals: 6 }],
      pairs: [{ faucetIds: ['0xaaaa', '0xaaaa'] }]
    } as any);
    expect(resolveRewardsEligibility(makeSnapshot(), { hasEvmKey: true }).swapAvailable).toBe(false);

    jest.mocked(selectSwapPairs).mockReturnValue(null);
    expect(resolveRewardsEligibility(makeSnapshot(), { hasEvmKey: true }).swapAvailable).toBe(false);
  });
});
