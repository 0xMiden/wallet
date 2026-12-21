import React from 'react';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { EMPTY_METRIC_DASH } from 'lib/markets/sparkline';
import type { SpotMarketRow } from 'lib/markets/types';
import { buildWatchlistStorageKey, useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import type { PerpsMarket } from 'lib/perps/types';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';

import { MarketsPulseView } from './MarketsPulseView';

jest.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

jest.mock('lib/markets/kline-cache-read', () => ({
  useCachedSpotSparklines: jest.fn(() => undefined)
}));

const SPOT: SpotMarketRow[] = [
  {
    kind: 'spot',
    tokenId: 'faucet-eth',
    canonicalTokenId: 'faucet-eth',
    symbol: 'ETH',
    title: 'Ethereum',
    decimals: 8,
    priceSymbol: 'ETH',
    priceUsd: 3500,
    change24hPct: 5.5,
    balance: 0,
    balanceUsd: 0,
    verified: true,
    swappable: true
  },
  {
    kind: 'spot',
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
  },
  {
    kind: 'spot',
    tokenId: 'faucet-sol',
    canonicalTokenId: 'faucet-sol',
    symbol: 'SOL',
    title: 'Solana',
    decimals: 8,
    priceSymbol: 'SOL',
    priceUsd: 214.6,
    change24hPct: -3.4,
    balance: 0,
    balanceUsd: 0,
    verified: true,
    swappable: true
  },
  {
    kind: 'spot',
    tokenId: 'faucet-sui',
    canonicalTokenId: 'faucet-sui',
    symbol: 'SUI',
    title: 'Sui',
    decimals: 8,
    priceSymbol: 'SUI',
    priceUsd: 4.18,
    change24hPct: 8.9,
    balance: 0,
    balanceUsd: 0,
    verified: true,
    swappable: true
  },
  {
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
];

const PERPS: PerpsMarket[] = [
  {
    assetIndex: 0,
    coin: 'FARTCOIN',
    szDecimals: 2,
    maxLeverage: 10,
    onlyIsolated: false,
    markPx: '1.25',
    oraclePx: '1.25',
    midPx: '1.25',
    prevDayPx: '1.00',
    change24hPct: 25.0,
    dayNtlVlm: '15000000',
    openInterest: '1000',
    fundingRate: '0.0001',
    nextFundingTime: 0
  },
  {
    assetIndex: 1,
    coin: 'BTC',
    szDecimals: 4,
    maxLeverage: 40,
    onlyIsolated: false,
    markPx: '98420',
    oraclePx: '98420',
    midPx: '98420',
    prevDayPx: '96200',
    change24hPct: 2.31,
    dayNtlVlm: '40000000',
    openInterest: '500',
    fundingRate: '0.0001',
    nextFundingTime: 0
  }
];

const PREDICTIONS: PredictionOutcomeMarket[] = [
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 101,
    title: 'Will BTC close above $100,000 on Dec 31?',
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
    dayNtlVlm: '1300000',
    midPx: '0.64',
    markPx: '0.64',
    settled: false
  }
];

describe('MarketsPulseView', () => {
  beforeEach(() => {
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-pulse-test' } as never });
    useMarketsWatchlistStore.getState().resetPrefs();
  });

  it('does not replace a newer watchlist snapshot while Pulse is inactive', async () => {
    useMarketsWatchlistStore.setState({
      hydrated: true,
      storageKey: buildWatchlistStorageKey('acct-pulse-test', getEffectiveNetworkName()),
      items: [
        {
          key: 'spot:faucet-eth',
          kind: 'spot',
          id: 'faucet-eth',
          addedAt: 1,
          snapshot: { title: 'Ethereum', priceText: '$4,200' }
        }
      ]
    });

    const pulse = (
      <MarketsPulseView
        spotRows={SPOT}
        perpsMarkets={[]}
        predictionMarkets={[]}
        perpsAvailable={false}
        predictionsAvailable={false}
        onSelectLens={jest.fn()}
      />
    );
    const { rerender } = render(<PageActiveContext.Provider value={false}>{pulse}</PageActiveContext.Provider>);

    expect(useMarketsWatchlistStore.getState().items[0]?.snapshot?.priceText).toBe('$4,200');
    rerender(<PageActiveContext.Provider value={true}>{pulse}</PageActiveContext.Provider>);
    await waitFor(() => {
      expect(useMarketsWatchlistStore.getState().items[0]?.snapshot?.priceText).toBe('$3,500.00');
    });
  });

  it('seeds starter watchlist in 1 tap and hides restricted venues when unavailable', async () => {
    const onSelectLens = jest.fn();
    render(
      <MarketsPulseView
        spotRows={SPOT}
        perpsMarkets={[]}
        predictionMarkets={[]}
        perpsAvailable={false}
        predictionsAvailable={false}
        onSelectLens={onSelectLens}
      />
    );

    expect(screen.queryByTestId('pulse-jump-perps')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pulse-jump-predictions')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('markets-build-starter-watchlist'));
    await waitFor(() => expect(useMarketsWatchlistStore.getState().items.length).toBeGreaterThan(0));
  });

  it('expands watchlist Show all/Show less, dedupes Top Movers, truncates 4-char chips, renders telemetry, and routes quick Yes/No', () => {
    useMarketsWatchlistStore.setState({
      hydrated: true,
      storageKey: buildWatchlistStorageKey('acct-pulse-test', getEffectiveNetworkName()),
      items: [
        { key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 },
        { key: 'spot:faucet-miden', kind: 'spot', id: 'faucet-miden', addedAt: 2 },
        { key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: 3 },
        { key: 'spot:faucet-btc', kind: 'spot', id: 'faucet-btc', addedAt: 4 },
        { key: 'predictions:101', kind: 'predictions', id: '101', addedAt: 5 }
      ]
    });

    render(
      <MarketsPulseView
        spotRows={SPOT}
        perpsMarkets={PERPS}
        predictionMarkets={PREDICTIONS}
        perpsAvailable
        predictionsAvailable
        onSelectLens={jest.fn()}
      />
    );

    // Watchlist preview defaults to 4 items and expands to all 5 on Show all click
    expect(screen.getByTestId('pulse-watchlist-row-spot:faucet-eth')).toBeInTheDocument();
    expect(screen.queryByTestId('pulse-watchlist-row-predictions:101')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('pulse-watchlist-show-all'));
    expect(screen.getByTestId('pulse-watchlist-row-predictions:101')).toBeInTheDocument();
    expect(screen.getByTestId('pulse-watchlist-show-all')).toHaveTextContent('marketsShowLess');

    // Top Movers dedupes watchlisted items (ETH/MIDEN excluded, FARTCOIN/SUI/SOL remain) and renders 4-char ticker chip
    expect(screen.queryByTestId('pulse-mover-spot:faucet-miden')).not.toBeInTheDocument();
    const fartMover = screen.getByTestId('pulse-mover-perps:FARTCOIN');
    expect(fartMover).toHaveTextContent('FART');

    // Venue telemetry uses localized telemetry key
    expect(screen.getByTestId('pulse-jump-spot')).toHaveTextContent('marketsTelemetryCount');
    expect(screen.getByTestId('pulse-jump-perps')).toHaveTextContent('marketsTelemetryCount');
    expect(screen.getByTestId('pulse-jump-predictions')).toHaveTextContent('marketsTelemetryCount');

    // Featured prediction quick Yes / No & open buttons
    fireEvent.click(screen.getByTestId('pulse-featured-quick-yes'));
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/101?side=0&action=buy');

    fireEvent.click(screen.getByTestId('pulse-featured-quick-no'));
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/101?side=1&action=buy');

    fireEvent.click(screen.getByTestId('pulse-featured-prediction-open'));
    expect(navigate).toHaveBeenCalledWith('/predictions/event/101');
  });

  it('keeps a Top Mover visible when its saved row is outside the collapsed watchlist', () => {
    useMarketsWatchlistStore.setState({
      hydrated: true,
      storageKey: buildWatchlistStorageKey('acct-pulse-test', getEffectiveNetworkName()),
      items: [
        { key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 },
        { key: 'spot:faucet-miden', kind: 'spot', id: 'faucet-miden', addedAt: 2 },
        { key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: 3 },
        { key: 'predictions:101', kind: 'predictions', id: '101', addedAt: 4 },
        { key: 'perps:FARTCOIN', kind: 'perps', id: 'FARTCOIN', addedAt: 5 }
      ]
    });
    render(
      <MarketsPulseView
        spotRows={[
          ...SPOT,
          {
            ...SPOT[3]!,
            tokenId: 'faucet-doge',
            canonicalTokenId: 'faucet-doge',
            symbol: 'DOGE',
            title: 'Dogecoin',
            priceSymbol: 'DOGE',
            change24hPct: 1
          }
        ]}
        perpsMarkets={PERPS}
        predictionMarkets={PREDICTIONS}
        perpsAvailable
        predictionsAvailable
        onSelectLens={jest.fn()}
      />
    );

    expect(screen.queryByTestId('pulse-watchlist-row-perps:FARTCOIN')).not.toBeInTheDocument();
    expect(screen.getByTestId('pulse-mover-perps:FARTCOIN')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('pulse-watchlist-show-all'));
    expect(screen.getByTestId('pulse-watchlist-row-perps:FARTCOIN')).toBeInTheDocument();
    expect(screen.queryByTestId('pulse-mover-perps:FARTCOIN')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('pulse-watchlist-show-all'));
    expect(screen.getByTestId('pulse-mover-perps:FARTCOIN')).toBeInTheDocument();
  });

  it('safely sorts featured prediction with invalid volumes and avoids 0c/NaNc or negative pill on missing quotes', () => {
    const markets: PredictionOutcomeMarket[] = [
      {
        ...PREDICTIONS[0]!,
        outcomeId: 201,
        title: 'Invalid Volume Market',
        dayNtlVlm: 'invalid',
        yesPx: '0.70',
        noPx: '0.30',
        change24hPct: 4.5,
        settled: false
      },
      {
        ...PREDICTIONS[0]!,
        outcomeId: 202,
        title: 'Blank Quote Market',
        dayNtlVlm: '500000',
        yesPx: '',
        noPx: 'bad',
        change24hPct: Number.NaN,
        settled: false
      }
    ];

    render(
      <MarketsPulseView
        spotRows={SPOT}
        perpsMarkets={PERPS}
        predictionMarkets={markets}
        perpsAvailable
        predictionsAvailable
        onSelectLens={jest.fn()}
      />
    );

    const card = screen.getByTestId('pulse-featured-prediction');
    expect(card).toHaveTextContent('Blank Quote Market');
    expect(screen.getByTestId('pulse-featured-quick-yes')).not.toHaveTextContent('0¢');
    expect(screen.getByTestId('pulse-featured-quick-yes')).not.toHaveTextContent('NaN');
    expect(screen.getByTestId('pulse-featured-quick-no')).not.toHaveTextContent('0¢');
    expect(screen.getByTestId('pulse-featured-quick-no')).not.toHaveTextContent('NaN');
    expect(screen.getByTestId('pulse-featured-quick-yes')).toHaveTextContent(EMPTY_METRIC_DASH);
    expect(screen.getByTestId('pulse-featured-quick-no')).toHaveTextContent(EMPTY_METRIC_DASH);
    const pill = within(screen.getByTestId('pulse-featured-prediction-open')).getByText(EMPTY_METRIC_DASH);
    expect(pill.className).not.toContain('negative');
  });

  it('renders neutral dash for undefined featured delta and neutral pill for flat 0% delta', () => {
    const undefinedDeltaMarket: PredictionOutcomeMarket = {
      ...PREDICTIONS[0]!,
      outcomeId: 203,
      title: 'Undefined Delta Market',
      dayNtlVlm: '900000',
      change24hPct: undefined as unknown as number,
      settled: false
    };

    const { rerender } = render(
      <MarketsPulseView
        spotRows={SPOT}
        perpsMarkets={PERPS}
        predictionMarkets={[undefinedDeltaMarket]}
        perpsAvailable
        predictionsAvailable
        onSelectLens={jest.fn()}
      />
    );

    const openBtn = screen.getByTestId('pulse-featured-prediction-open');
    const undefPill = within(openBtn).getByText(EMPTY_METRIC_DASH).parentElement!;
    expect(undefPill.className).toContain('bg-fill');
    expect(undefPill.className).not.toContain('positive');
    expect(openBtn).not.toHaveTextContent('0.0%');

    rerender(
      <MarketsPulseView
        spotRows={SPOT}
        perpsMarkets={PERPS}
        predictionMarkets={[{ ...undefinedDeltaMarket, change24hPct: 0 }]}
        perpsAvailable
        predictionsAvailable
        onSelectLens={jest.fn()}
      />
    );

    const zeroPill = within(screen.getByTestId('pulse-featured-prediction-open')).getByText('0.0%').parentElement!;
    expect(zeroPill.className).toContain('bg-fill');
    expect(zeroPill.className).not.toContain('positive');
  });
});
