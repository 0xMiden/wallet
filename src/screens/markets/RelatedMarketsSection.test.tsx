import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { useEnsurePublicMarketQuotes, usePublicMarketsCatalog } from 'lib/markets/hooks';
import { usePerpsStore } from 'lib/perps/store';
import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

import { RelatedMarketsSection } from './RelatedMarketsSection';

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

jest.mock('lib/markets/hooks', () => ({
  useMarketsCatalog: jest.fn(),
  usePublicMarketsCatalog: jest.fn(),
  useEnsurePublicMarketQuotes: jest.fn()
}));

const SPOT_ROWS = [
  {
    kind: 'spot' as const,
    tokenId: 'faucet-eth',
    canonicalTokenId: 'faucet-eth',
    symbol: 'ETH',
    title: 'Ethereum',
    decimals: 8,
    priceSymbol: 'ETH',
    priceUsd: 3520,
    change24hPct: 4.85,
    balance: 0,
    balanceUsd: 0,
    verified: true,
    swappable: true
  }
];

describe('RelatedMarketsSection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    usePerpsStore.setState({
      markets: [
        {
          assetIndex: 0,
          coin: 'ETH',
          szDecimals: 3,
          maxLeverage: 40,
          onlyIsolated: false,
          markPx: '3520',
          oraclePx: '3520',
          midPx: '3520',
          prevDayPx: '3357',
          change24hPct: 4.86,
          dayNtlVlm: '1000000',
          openInterest: '50',
          fundingRate: '0.0001',
          nextFundingTime: 0
        }
      ]
    });
    usePredictionsStore.setState({
      markets: [
        {
          venue: 'hyperliquid-hip4',
          outcomeId: 77,
          title: 'Will ETH hit $4,200 this month?',
          shortLabel: 'ETH > $4.2k',
          description: 'Resolves Yes if ETH exceeds $4,200.',
          category: 'crypto',
          sideSpecs: [
            { side: 0, label: 'Yes', shortLabel: 'Yes', encoding: 0, coin: '#77Y', balanceCoin: '#77Y', assetId: 1 },
            { side: 1, label: 'No', shortLabel: 'No', encoding: 1, coin: '#77N', balanceCoin: '#77N', assetId: 2 }
          ],
          yesPx: '0.46',
          noPx: '0.54',
          prevYesPx: '0.44',
          change24hPct: 2.0,
          dayNtlVlm: '620000',
          midPx: '0.46',
          markPx: '0.46',
          settled: false
        }
      ]
    });
    jest.mocked(usePublicMarketsCatalog).mockReturnValue({
      spotRows: SPOT_ROWS,
      perpsMarkets: usePerpsStore.getState().markets,
      predictionMarkets: usePredictionsStore.getState().markets,
      perpsAvailable: true,
      predictionsAvailable: true
    });
  });

  it('renders localized related markets from spot context, calls public REST quotes, and navigates cross-venue', () => {
    render(<RelatedMarketsSection kind="spot" id="faucet-eth" symbol="ETH" priceSymbol="ETH" spotRows={SPOT_ROWS} />);

    expect(useEnsurePublicMarketQuotes).toHaveBeenCalledWith({ needsPerps: true, needsPredictions: true });
    const perpCard = screen.getByTestId('related-market-perps:ETH');
    expect(perpCard).toHaveTextContent('marketsPerpTicker');
    expect(perpCard).toHaveTextContent('marketsRelatedUpToLev');

    const predCard = screen.getByTestId('related-market-predictions:77');
    expect(predCard).toHaveTextContent('marketsVenuePredict');

    fireEvent.click(perpCard);
    expect(navigate).toHaveBeenCalledWith('/perps/market/ETH');
  });

  it('uses the current public catalog for the related venue cards on Spot detail', () => {
    jest.mocked(usePublicMarketsCatalog).mockReturnValue({
      spotRows: SPOT_ROWS,
      perpsMarkets: [],
      predictionMarkets: [],
      perpsAvailable: true,
      predictionsAvailable: true
    });

    render(<RelatedMarketsSection kind="spot" id="faucet-eth" symbol="ETH" priceSymbol="ETH" spotRows={SPOT_ROWS} />);

    expect(screen.queryByTestId('related-market-perps:ETH')).not.toBeInTheDocument();
    expect(screen.queryByTestId('related-market-predictions:77')).not.toBeInTheDocument();
  });

  it.each(['explicit', 'default'] as const)('uses verified spot identity before loading venues for %s rows', source => {
    const spotRows = [
      ...SPOT_ROWS,
      { ...SPOT_ROWS[0], tokenId: 'faucet-other-eth', canonicalTokenId: 'faucet-other-eth', verified: false }
    ];
    jest.mocked(usePublicMarketsCatalog).mockReturnValue({
      spotRows,
      perpsMarkets: usePerpsStore.getState().markets,
      predictionMarkets: usePredictionsStore.getState().markets,
      perpsAvailable: true,
      predictionsAvailable: true
    });
    render(
      <RelatedMarketsSection
        kind="spot"
        id="faucet-other-eth"
        symbol="ETH"
        spotRows={source === 'explicit' ? spotRows : undefined}
      />
    );

    expect(screen.queryByTestId('related-markets-section')).not.toBeInTheDocument();
    expect(useEnsurePublicMarketQuotes).toHaveBeenCalledWith({ needsPerps: false, needsPredictions: false });
  });

  it('refreshes a Spot detail from its verified catalog identity when explicit rows stay stale', () => {
    const explicitRows = [{ ...SPOT_ROWS[0]!, verified: false }];
    const catalog = {
      spotRows: explicitRows,
      perpsMarkets: usePerpsStore.getState().markets,
      predictionMarkets: usePredictionsStore.getState().markets,
      perpsAvailable: true,
      predictionsAvailable: true
    };
    jest.mocked(usePublicMarketsCatalog).mockReturnValue(catalog);
    const view = () => (
      <RelatedMarketsSection kind="spot" id="faucet-eth" symbol="ETH" spotRows={explicitRows} />
    );
    const { rerender } = render(view());

    expect(screen.queryByTestId('related-markets-section')).not.toBeInTheDocument();
    expect(useEnsurePublicMarketQuotes).toHaveBeenLastCalledWith({ needsPerps: false, needsPredictions: false });

    jest.mocked(usePublicMarketsCatalog).mockReturnValue({ ...catalog, spotRows: SPOT_ROWS });
    rerender(view());

    expect(screen.getByTestId('related-market-perps:ETH')).toBeInTheDocument();
    expect(screen.getByTestId('related-market-predictions:77')).toBeInTheDocument();
    expect(useEnsurePublicMarketQuotes).toHaveBeenLastCalledWith({ needsPerps: true, needsPredictions: true });
  });

  it('respects geo availability gating and hides restricted venues', () => {
    jest.mocked(usePublicMarketsCatalog).mockReturnValue({
      spotRows: SPOT_ROWS,
      perpsMarkets: usePerpsStore.getState().markets,
      predictionMarkets: usePredictionsStore.getState().markets,
      perpsAvailable: false,
      predictionsAvailable: false
    });

    const { container } = render(
      <RelatedMarketsSection kind="spot" id="faucet-eth" symbol="ETH" priceSymbol="ETH" spotRows={SPOT_ROWS} />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
