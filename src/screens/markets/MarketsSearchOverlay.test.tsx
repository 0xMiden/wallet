import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import i18n from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';

import { PageActiveContext } from 'app/layouts/page-active';
import { SearchInput } from 'components/ui/SearchInput';
import type { MarketSearchResult } from 'lib/markets/types';
import { buildWatchlistStorageKey, useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';

import { MarketsSearchOverlay } from './MarketsSearchOverlay';
import de from '../../../public/_locales/de/de.json';

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

const RESULTS: MarketSearchResult[] = [
  {
    kind: 'spot',
    key: 'spot:faucet-btc',
    score: 10,
    spot: {
      kind: 'spot',
      tokenId: 'faucet-btc',
      canonicalTokenId: 'faucet-btc',
      symbol: 'BTC',
      title: 'Bitcoin',
      decimals: 8,
      priceSymbol: 'BTC',
      priceUsd: 98420,
      change24hPct: 2.15,
      balance: 0,
      balanceUsd: 0,
      verified: true,
      swappable: true
    }
  },
  {
    kind: 'perps',
    key: 'perps:BTC',
    score: 9,
    perp: {
      assetIndex: 0,
      coin: 'BTC',
      szDecimals: 4,
      maxLeverage: 40,
      onlyIsolated: false,
      markPx: '98420',
      oraclePx: '98420',
      midPx: '98420',
      prevDayPx: '96200',
      change24hPct: 2.31,
      dayNtlVlm: '1000000',
      openInterest: '10',
      fundingRate: '0.0001',
      nextFundingTime: 0
    }
  },
  {
    kind: 'predictions',
    key: 'predictions:101',
    score: 8,
    prediction: {
      venue: 'hyperliquid-hip4',
      outcomeId: 101,
      title: 'Will BTC close above $100,000?',
      shortLabel: 'BTC > $100k',
      description: 'Resolves Yes if BTC exceeds $100k.',
      category: 'crypto',
      sideSpecs: [
        { side: 0, label: 'Yes', shortLabel: 'Yes', encoding: 0, coin: '#101Y', balanceCoin: '#101Y', assetId: 1 },
        { side: 1, label: 'No', shortLabel: 'No', encoding: 1, coin: '#101N', balanceCoin: '#101N', assetId: 2 }
      ],
      yesPx: '0.64',
      noPx: '0.36',
      prevYesPx: '0.58',
      change24hPct: 6.7,
      dayNtlVlm: '500000',
      midPx: '0.64',
      markPx: '0.64',
      settled: false
    }
  }
];

describe('MarketsSearchOverlay', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-search-test' } as never });
    useMarketsWatchlistStore.setState({
      hydrated: true,
      storageKey: buildWatchlistStorageKey('acct-search-test', getEffectiveNetworkName()),
      items: [],
      recentSearches: ['SOL'],
      activeLens: 'pulse'
    });
  });

  it('derives trending chips from live catalog (omitting absent tokens) and supports clearing recents', () => {
    const onPickRecent = jest.fn();
    render(
      <MarketsSearchOverlay
        query=""
        activeLens="pulse"
        results={RESULTS}
        onPickRecent={onPickRecent}
        onClearSearch={jest.fn()}
      />
    );

    expect(screen.getByTestId('markets-trending-chip-BTC')).toBeInTheDocument();
    expect(screen.queryByTestId('markets-trending-chip-MIDEN')).not.toBeInTheDocument();
    expect(screen.getByTestId('markets-recent-chip-SOL')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('markets-trending-chip-BTC'));
    expect(onPickRecent).toHaveBeenCalledWith('BTC');

    fireEvent.click(screen.getByRole('button', { name: 'clear' }));
    expect(useMarketsWatchlistStore.getState().recentSearches).toEqual([]);
  });

  it('displays 24h deltas, localized perp ticker, and supports ArrowDown/ArrowUp/Enter keyboard nav', () => {
    const { unmount } = render(
      <MarketsSearchOverlay
        query="btc"
        activeLens="pulse"
        results={RESULTS}
        onPickRecent={jest.fn()}
        onClearSearch={jest.fn()}
      />
    );

    expect(screen.getByText('+2.15%')).toBeInTheDocument();
    expect(screen.getByTestId('search-result-perps-BTC')).toHaveTextContent('marketsPerpTicker');
    expect(screen.getByText('+2.31%')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(screen.getByTestId('search-result-spot-BTC')).toHaveAttribute('data-highlighted', 'true');

    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(screen.getByTestId('search-result-perps-BTC')).toHaveAttribute('data-highlighted', 'true');

    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(screen.getByTestId('search-result-spot-BTC')).toHaveAttribute('data-highlighted', 'true');

    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledWith('/perps/market/BTC');

    // Interactive buttons outside overlay and open modal dialogs must never be hijacked
    jest.mocked(navigate).mockClear();
    const externalButton = document.createElement('button');
    document.body.appendChild(externalButton);
    externalButton.focus();
    fireEvent.keyDown(externalButton, { key: 'Enter' });
    expect(navigate).not.toHaveBeenCalled();
    externalButton.remove();

    const modalDialog = document.createElement('div');
    modalDialog.setAttribute('role', 'dialog');
    modalDialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(modalDialog);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigate).not.toHaveBeenCalled();
    modalDialog.remove();

    // Non-modal foreground drawer (role="dialog" without aria-modal) and AlertSheet (role="alertdialog") both block navigation.
    const drawerDialog = document.createElement('div');
    drawerDialog.setAttribute('role', 'dialog');
    document.body.appendChild(drawerDialog);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigate).not.toHaveBeenCalled();
    drawerDialog.remove();

    const alertDialog = document.createElement('div');
    alertDialog.setAttribute('role', 'alertdialog');
    document.body.appendChild(alertDialog);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigate).not.toHaveBeenCalled();
    alertDialog.remove();
    unmount();

    // Ancestor role="dialog" (CommandWorkbench) still allows overlay keyboard navigation.
    const workbenchWrapper = render(
      <div role="dialog">
        <MarketsSearchOverlay
          query="btc"
          activeLens="pulse"
          results={RESULTS}
          onPickRecent={jest.fn()}
          onClearSearch={jest.fn()}
        />
      </div>
    );
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledTimes(1);
    workbenchWrapper.unmount();

    // Inactive tab/page pauses window keydown handler cleanly without navigating or preventing default.
    jest.clearAllMocks();
    render(
      <PageActiveContext.Provider value={false}>
        <MarketsSearchOverlay
          query="btc"
          activeLens="pulse"
          results={RESULTS}
          onPickRecent={jest.fn()}
          onClearSearch={jest.fn()}
        />
      </PageActiveContext.Provider>
    );
    const arrowDown = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true });
    window.dispatchEvent(arrowDown);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(arrowDown.defaultPrevented).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('shows the available live Perps price in Search', () => {
    const result = RESULTS.find(entry => entry.kind === 'perps')!;
    const live = { ...result, perp: { ...result.perp, liveMidPrice: '99120' } };
    const props = { query: 'btc', activeLens: 'pulse' as const, onPickRecent: jest.fn(), onClearSearch: jest.fn() };
    const { rerender } = render(<MarketsSearchOverlay {...props} results={[live]} />);

    expect(screen.getByTestId('search-result-perps-BTC')).toHaveTextContent('$99,120.00');

    rerender(<MarketsSearchOverlay {...props} results={[result]} />);
    expect(screen.getByTestId('search-result-perps-BTC')).toHaveTextContent('$98,420.00');
  });

  it('renders empty-match state with Clear Search and 1-tap Search all venues CTA when scoped', () => {
    const onClearSearch = jest.fn();
    const onShowAllVenues = jest.fn();
    render(
      <MarketsSearchOverlay
        query="btc"
        activeLens="spot"
        results={[RESULTS[1]!]}
        onPickRecent={jest.fn()}
        onClearSearch={onClearSearch}
        onShowAllVenues={onShowAllVenues}
      />
    );

    expect(screen.getByTestId('markets-search-empty')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('markets-search-all-venues'));
    expect(onShowAllVenues).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'marketsClearSearch' }));
    expect(onClearSearch).toHaveBeenCalled();
  });

  it('interpolates results count for non-en locales in Search all venues CTA', async () => {
    const testI18n = i18n.createInstance();
    await testI18n.use(initReactI18next).init({
      lng: 'de',
      fallbackLng: 'en',
      interpolation: { escapeValue: false, prefix: '$', suffix: '$' },
      resources: { de: { translation: de } }
    });

    render(
      <I18nextProvider i18n={testI18n}>
        <MarketsSearchOverlay
          query="btc"
          activeLens="spot"
          results={[RESULTS[1]!]}
          onPickRecent={jest.fn()}
          onClearSearch={jest.fn()}
          onShowAllVenues={jest.fn()}
        />
      </I18nextProvider>
    );

    expect(screen.getByTestId('markets-search-all-venues')).toHaveTextContent('Alle Märkte durchsuchen (1)');
  });

  it('orders trending perps by finite dayNtlVlm ahead of invalid and Infinity entries', () => {
    const onPickRecent = jest.fn();
    const basePerp = (RESULTS[1] as Extract<MarketSearchResult, { kind: 'perps' }>).perp;
    const perpsOnly: MarketSearchResult[] = [
      { kind: 'perps', key: 'perps:BAD', score: 4, perp: { ...basePerp, coin: 'BAD', dayNtlVlm: 'invalid' } },
      { kind: 'perps', key: 'perps:INF', score: 3, perp: { ...basePerp, coin: 'INF', dayNtlVlm: 'Infinity' } },
      { kind: 'perps', key: 'perps:FIN100K', score: 2, perp: { ...basePerp, coin: 'FIN100K', dayNtlVlm: '100000' } },
      { kind: 'perps', key: 'perps:FIN2M', score: 1, perp: { ...basePerp, coin: 'FIN2M', dayNtlVlm: '2000000' } }
    ];

    render(
      <MarketsSearchOverlay
        query=""
        activeLens="pulse"
        results={perpsOnly}
        onPickRecent={onPickRecent}
        onClearSearch={jest.fn()}
      />
    );

    const chips = screen
      .getAllByRole('button')
      .filter(btn => ['FIN2M', 'FIN100K', 'INF', 'BAD'].includes(btn.textContent?.trim() ?? ''));
    expect(chips.map(c => c.textContent?.trim())).toEqual(['FIN2M', 'FIN100K', 'BAD', 'INF']);
  });

  it('keeps the highlighted market selected when a live result above it disappears', () => {
    const view = (results: MarketSearchResult[]) => (
      <MarketsSearchOverlay
        query="btc"
        activeLens="pulse"
        results={results}
        onPickRecent={jest.fn()}
        onClearSearch={jest.fn()}
      />
    );
    const { rerender } = render(view(RESULTS));
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(screen.getByTestId('search-result-perps-BTC')).toHaveAttribute('data-highlighted', 'true');

    rerender(view(RESULTS.slice(1)));
    fireEvent.keyDown(window, { key: 'Enter' });

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/perps/market/BTC');
  });

  it('keeps Enter available to the input method while composing a query', () => {
    render(
      <>
        <SearchInput
          onChange={jest.fn()}
          onEscape={jest.fn()}
          placeholder="Search markets"
          value="btc"
          data-testid="markets-search-input"
        />
        <MarketsSearchOverlay
          query="btc"
          activeLens="pulse"
          results={RESULTS}
          onPickRecent={jest.fn()}
          onClearSearch={jest.fn()}
        />
      </>
    );
    const input = screen.getByPlaceholderText('Search markets');

    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledWith('/token-detail/faucet-btc?from=markets');
  });
});
