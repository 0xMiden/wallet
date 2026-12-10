import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { useEnsurePublicMarketQuotes, useMarketsCatalog } from 'lib/markets/hooks';
import { buildWatchlistStorageKey, useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';

import { HomeWatchlistStrip } from './HomeWatchlistStrip';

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
  predictionsAvailable: true,
  hideBalances: false
};

jest.mock('lib/markets/hooks', () => ({
  useMarketsCatalog: jest.fn(() => mockCatalog),
  useEnsurePublicMarketQuotes: jest.fn(),
  formatPrivateAmount: (v: string, hidden: boolean) => (hidden ? '••••••' : v)
}));

describe('HomeWatchlistStrip', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCatalog.hideBalances = false;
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
    expect(screen.getByTestId('home-watchlist-card-perps:BTC')).toHaveTextContent('$98,420.00');
    expect(screen.getByTestId('home-watchlist-card-predictions:101')).toHaveTextContent('64¢');

    fireEvent.click(screen.getByTestId('home-watchlist-card-perps:BTC'));
    expect(navigate).toHaveBeenCalledWith('/perps/market/BTC');

    fireEvent.click(screen.getByTestId('home-watchlist-card-spot:faucet-miden'));
    expect(navigate).toHaveBeenCalledWith('/token-detail/faucet-miden?from=markets');
  });

  it('redacts held balances when hideBalances is enabled', () => {
    mockCatalog.hideBalances = true;
    (useMarketsCatalog as jest.Mock).mockReturnValue({ ...mockCatalog, hideBalances: true });
    useMarketsWatchlistStore.setState({
      hydrated: true,
      storageKey: 'markets_watchlist_v1:acct-home-1',
      activeLens: 'pulse',
      recentSearches: [],
      items: [{ key: 'spot:faucet-miden', kind: 'spot', id: 'faucet-miden', addedAt: 1000 }]
    });

    render(<HomeWatchlistStrip />);
    expect(screen.getByTestId('home-watchlist-card-spot:faucet-miden')).toHaveTextContent('••••••');
  });

  it('clears Home watchlist cards on an account change while the next hydration is pending', () => {
    const account = {
      publicKey: 'acct-home-first',
      name: 'First account',
      type: WalletType.OnChain,
      isPublic: true,
      hdIndex: 0,
      authScheme: 'falcon'
    };
    const hydrate = jest.fn(() => new Promise<void>(() => undefined));
    const networkScope = getEffectiveNetworkName();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: account as never });
    useMarketsWatchlistStore.setState({
      hydrated: true,
      storageKey: buildWatchlistStorageKey(account.publicKey, networkScope),
      items: [{ key: 'spot:faucet-miden', kind: 'spot', id: 'faucet-miden', addedAt: 1000 }],
      hydrate
    });
    render(<HomeWatchlistStrip />);
    expect(screen.getByTestId('home-watchlist-card-spot:faucet-miden')).toBeInTheDocument();

    const nextAccount = { ...account, publicKey: 'acct-home-second' };
    act(() => useWalletStore.setState({ currentAccount: nextAccount as never }));

    expect(useMarketsWatchlistStore.getState().items).toEqual([]);
    expect(hydrate).toHaveBeenCalledWith({ accountPublicKey: nextAccount.publicKey, networkScope });
    expect(screen.queryByTestId('home-watchlist-strip')).not.toBeInTheDocument();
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
});
