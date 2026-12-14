import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { useEnsurePublicMarketQuotes } from 'lib/markets/hooks';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';

import { HomeWatchlistStrip } from './HomeWatchlistStrip';

jest.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

const mockCatalog = {
  account: { publicKey: 'acct-home-1' },
  balancesLoading: false,
  spotRows: [
    {
      kind: 'spot' as const,
      tokenId: 'faucet-miden',
      canonicalTokenId: 'faucet-miden',
      symbol: 'MIDEN',
      title: 'Miden',
      decimals: 6,
      priceSymbol: 'MIDEN',
      priceUsd: 1.42,
      change24hPct: 12.4,
      balance: 100,
      balanceUsd: 142,
      verified: true,
      swappable: true
    }
  ],
  tokenPrices: {},
  cachedQuotes: {},
  perpsMarkets: [],
  predictionMarkets: [],
  perpsAvailable: true,
  predictionsAvailable: true
};

jest.mock('lib/markets/hooks', () => ({
  useMarketsCatalog: jest.fn(() => mockCatalog),
  useEnsurePublicMarketQuotes: jest.fn()
}));

describe('HomeWatchlistStrip', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders cold-start items from persisted snapshots before live venue quotes arrive and calls public refresh', () => {
    useMarketsWatchlistStore.setState({
      hydrated: true,
      storageKey: 'markets_watchlist_v1:acct-home-1',
      activeLens: 'pulse',
      recentSearches: [],
      items: [
        {
          key: 'spot:faucet-miden',
          kind: 'spot',
          id: 'faucet-miden',
          addedAt: 1000
        },
        {
          key: 'perps:BTC',
          kind: 'perps',
          id: 'BTC',
          addedAt: 1001,
          snapshot: {
            title: 'BTC-PERP',
            subtitle: '40x Perp',
            priceText: '$98,420.00',
            changePct: 2.3
          }
        },
        {
          key: 'predictions:101',
          kind: 'predictions',
          id: '101',
          addedAt: 1002,
          snapshot: {
            title: 'BTC > $100k',
            subtitle: 'Predict',
            priceText: '64¢',
            changePct: 6.7
          }
        }
      ]
    });

    render(<HomeWatchlistStrip />);

    expect(useEnsurePublicMarketQuotes).toHaveBeenCalledWith({ needsPerps: true, needsPredictions: true });
    expect(screen.getByRole('heading', { level: 2, name: 'marketsWatchlistTitle' })).toHaveClass(
      'font-heading',
      'text-2xl',
      'font-extrabold',
      'text-text-primary-token'
    );
    expect(screen.getByTestId('home-watchlist-card-perps:BTC')).toHaveTextContent('$98,420.00');
    expect(screen.getByTestId('home-watchlist-card-predictions:101')).toHaveTextContent('64¢');

    fireEvent.click(screen.getByTestId('home-watchlist-card-perps:BTC'));
    expect(navigate).toHaveBeenCalledWith('/perps/market/BTC');

    fireEvent.click(screen.getByTestId('home-watchlist-card-spot:faucet-miden'));
    expect(navigate).toHaveBeenCalledWith('/token-detail/faucet-miden?from=markets');
  });

  it('keeps inactive Home watchlist requests and writes paused', () => {
    const store = useMarketsWatchlistStore.getState();
    const updateSnapshots = jest.fn(async () => undefined);
    useMarketsWatchlistStore.setState({
      hydrated: true,
      storageKey: 'markets_watchlist_v1:acct-home-1',
      items: [
        { key: 'spot:faucet-miden', kind: 'spot', id: 'faucet-miden', addedAt: 1000 },
        { key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: 1001 },
        { key: 'predictions:101', kind: 'predictions', id: '101', addedAt: 1002 }
      ],
      updateSnapshots
    });

    try {
      const { rerender } = render(
        <PageActiveContext.Provider value={false}>
          <HomeWatchlistStrip />
        </PageActiveContext.Provider>
      );

      expect(screen.getByTestId('home-watchlist-card-spot:faucet-miden')).toBeInTheDocument();
      expect({
        quoteRequest: jest.mocked(useEnsurePublicMarketQuotes).mock.lastCall?.[0],
        snapshotWrites: updateSnapshots.mock.calls.length
      }).toEqual({ quoteRequest: { needsPerps: false, needsPredictions: false }, snapshotWrites: 0 });

      rerender(
        <PageActiveContext.Provider value={true}>
          <HomeWatchlistStrip />
        </PageActiveContext.Provider>
      );

      expect(useEnsurePublicMarketQuotes).toHaveBeenLastCalledWith({ needsPerps: true, needsPredictions: true });
      expect(updateSnapshots).toHaveBeenCalledWith(expect.objectContaining({ 'spot:faucet-miden': expect.anything() }));
    } finally {
      useMarketsWatchlistStore.setState({ updateSnapshots: store.updateSnapshots });
    }
  });

  it('hydrates scoped watchlist only when wallet is Ready with currentAccount and renders nothing while empty', () => {
    const hydrateSpy = jest.fn().mockResolvedValue(undefined);
    useMarketsWatchlistStore.setState({
      hydrated: false,
      items: [],
      hydrate: hydrateSpy
    });
    const acct = {
      publicKey: 'acct-strip-empty',
      name: 'Account',
      type: WalletType.OnChain,
      isPublic: true,
      hdIndex: 0,
      authScheme: 'falcon'
    };
    useWalletStore.setState({
      status: WalletStatus.Locked,
      currentAccount: acct as never
    });

    const { container, rerender } = render(<HomeWatchlistStrip />);
    expect(container.firstChild).toBeNull();
    expect(hydrateSpy).not.toHaveBeenCalled();

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: acct as never });
    rerender(<HomeWatchlistStrip />);
    expect(hydrateSpy).toHaveBeenCalledWith({
      accountPublicKey: 'acct-strip-empty',
      networkScope: expect.any(String)
    });
  });

  it('marks pending during cached Home until scoped watchlist finishes hydrating', () => {
    const cachedHome = document.createElement('main');
    cachedHome.dataset.sidebarCachedHome = '';
    document.body.appendChild(cachedHome);
    const acct = {
      publicKey: 'acct-strip-cached',
      name: 'Account',
      type: WalletType.OnChain,
      isPublic: true,
      hdIndex: 0,
      authScheme: 'falcon'
    };
    const hydrateSpy = jest.fn().mockResolvedValue(undefined);
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: acct as never });
    useMarketsWatchlistStore.setState({
      hydrated: false,
      items: [],
      hydrate: hydrateSpy
    });
    try {
      const { container, rerender } = render(<HomeWatchlistStrip />);
      expect(container.querySelector('[data-sidebar-home-card-pending="watchlist"]')).not.toBeNull();

      useMarketsWatchlistStore.setState({
        hydrated: true,
        storageKey: 'markets_watchlist_v1:acct-strip-cached:testnet',
        items: []
      });
      rerender(<HomeWatchlistStrip />);
      expect(container.querySelector('[data-sidebar-home-card-pending="watchlist"]')).toBeNull();
    } finally {
      cachedHome.remove();
    }
  });
});
