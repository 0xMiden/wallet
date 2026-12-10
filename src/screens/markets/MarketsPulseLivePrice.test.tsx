import React from 'react';

import { act, render, screen } from '@testing-library/react';

import { useMarketsCatalog } from 'lib/markets/hooks';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsMarket } from 'lib/perps/types';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { MarketsPulseView } from './MarketsPulseView';

const mockPerpsApiUrl = 'https://perps.example';
const mockPerpsWsUrl = 'wss://perps.example/ws';

jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: 'acct-pulse-price' }),
  useAllBalances: () => ({ data: [], isLoading: false }),
  useAllTokensBaseMetadata: () => ({})
}));

jest.mock('lib/miden/front/storage', () => ({
  ...jest.requireActual('lib/miden/front/storage'),
  useNonSuspendingStorage: () => false
}));

jest.mock('lib/miden/swap/use-swap-tokens', () => ({ useSwapTokens: () => [] }));
jest.mock('lib/markets/kline-cache-read', () => ({ useCachedSpotSparklines: () => undefined }));
jest.mock('lib/prices/display-cache', () => ({
  ...jest.requireActual('lib/prices/display-cache'),
  useCachedDisplayQuotes: () => ({})
}));
jest.mock('screens/perps/usePerpsRuntime', () => ({ usePerpsRuntime: jest.fn() }));
jest.mock('screens/predictions/usePredictionsRuntime', () => ({ usePredictionsRuntime: jest.fn() }));
jest.mock('lib/perps/use-perps-availability', () => ({ usePerpsAvailability: () => ({ canOpenPerps: true }) }));
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => ({ canOpenPredictions: false, closeOnly: false })
}));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => ({
    network: 'testnet',
    status: 'ready',
    config: {
      features: { perps: true },
      perps: { apiUrl: mockPerpsApiUrl, wsBaseUrl: mockPerpsWsUrl }
    }
  })
}));

const market: PerpsMarket = {
  assetIndex: 0,
  coin: 'ETH',
  szDecimals: 3,
  maxLeverage: 40,
  onlyIsolated: false,
  markPx: '100',
  oraclePx: '100',
  midPx: '100',
  prevDayPx: '90',
  change24hPct: 11.11,
  dayNtlVlm: '1000000',
  openInterest: '50',
  fundingRate: '0.0001',
  nextFundingTime: 0
};

function PulseFromCatalog() {
  const catalog = useMarketsCatalog();
  return <MarketsPulseView {...catalog} onSelectLens={jest.fn()} />;
}

it('updates the Pulse price after a tick on the active Perps feed', () => {
  useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-pulse-price' } as never });
  usePerpsStore.getState().resetOnLock();
  usePerpsStore.getState().applyMarkets([market], mockPerpsApiUrl);
  render(<PulseFromCatalog />);

  const mover = screen.getByTestId('pulse-mover-perps:ETH');
  expect(mover).toHaveTextContent('$100.00');
  act(() => usePerpsStore.getState().applyMids({ ETH: '110' }));
  expect(usePerpsStore.getState().mids.ETH).toBe('110');
  expect(usePerpsStore.getState().markets[0]?.markPx).toBe('100');
  expect(mover).toHaveTextContent('$110.00');
});
