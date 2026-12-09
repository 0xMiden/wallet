import type { PerpsMarket } from 'lib/perps/types';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';

import {
  buildStarterWatchlistItems,
  computePerpsOpenInterestUsd,
  formatPerpsFundingRate,
  selectPulseMovers,
  selectRelatedMarkets,
  selectUnifiedSearchResults
} from './selectors';
import type { SpotMarketRow } from './types';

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
    change24hPct: 4.2,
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
    priceUsd: 1.25,
    change24hPct: 12.5,
    balance: 100,
    balanceUsd: 125,
    verified: true,
    swappable: true
  }
];

const PERPS: PerpsMarket[] = [
  {
    assetIndex: 0,
    coin: 'ETH',
    szDecimals: 3,
    maxLeverage: 50,
    onlyIsolated: false,
    markPx: '3500',
    oraclePx: '3500',
    midPx: '3500',
    prevDayPx: '3350',
    change24hPct: 4.48,
    dayNtlVlm: '50000000',
    openInterest: '100',
    fundingRate: '0.000125',
    nextFundingTime: 0
  },
  {
    assetIndex: 1,
    coin: 'BTC',
    szDecimals: 4,
    maxLeverage: 50,
    onlyIsolated: false,
    markPx: '95000',
    oraclePx: '95000',
    midPx: '95000',
    prevDayPx: '96000',
    change24hPct: -1.04,
    dayNtlVlm: '100000000',
    openInterest: '50',
    fundingRate: '-0.00005',
    nextFundingTime: 0
  }
];

const PREDICTIONS: PredictionOutcomeMarket[] = [
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 77,
    title: 'Will Ethereum close above $4,000 by Friday?',
    shortLabel: 'ETH > $4k',
    description: 'Resolves Yes if ETH exceeds $4,000.',
    category: 'crypto',
    sideSpecs: [
      { side: 0, label: 'Yes', shortLabel: 'Yes', encoding: 0, coin: '#77Y', balanceCoin: '#77Y', assetId: 1 },
      { side: 1, label: 'No', shortLabel: 'No', encoding: 1, coin: '#77N', balanceCoin: '#77N', assetId: 2 }
    ],
    yesPx: '0.62',
    noPx: '0.38',
    prevYesPx: '0.55',
    change24hPct: 7.0,
    dayNtlVlm: '120000',
    midPx: '0.62',
    markPx: '0.62',
    settled: false
  }
];

describe('markets selectors', () => {
  it('converts base-coin openInterest to USD and formats signed funding rate per 1h', () => {
    expect(computePerpsOpenInterestUsd('100', '3500')).toBe(350_000);
    expect(computePerpsOpenInterestUsd('bad', '3500')).toBe(0);

    expect(formatPerpsFundingRate('0.000125')).toEqual({ label: '+0.0125%/1h', tone: 'positive' });
    expect(formatPerpsFundingRate('-0.00005')).toEqual({ label: '-0.0050%/1h', tone: 'negative' });
    expect(formatPerpsFundingRate('0')).toEqual({ label: '0.0000%/1h', tone: 'neutral' });
  });

  it('filters geo-restricted venues out of search, movers, related links, and starter watchlists', () => {
    const searchAll = selectUnifiedSearchResults('eth', {
      spot: SPOT,
      perps: PERPS,
      predictions: PREDICTIONS,
      perpsAvailable: true,
      predictionsAvailable: true
    });
    expect(searchAll.counts).toEqual({ all: 3, spot: 1, perps: 1, predictions: 1 });

    const spotOnlySearch = selectUnifiedSearchResults('eth', {
      spot: SPOT,
      perps: PERPS,
      predictions: PREDICTIONS,
      perpsAvailable: false,
      predictionsAvailable: false
    });
    expect(spotOnlySearch.counts).toEqual({ all: 1, spot: 1, perps: 0, predictions: 0 });
    expect(spotOnlySearch.results.every(r => r.kind === 'spot')).toBe(true);

    const related = selectRelatedMarkets(
      { kind: 'spot', id: 'faucet-eth', symbol: 'ETH', priceSymbol: 'ETH' },
      { spot: SPOT, perps: PERPS, predictions: PREDICTIONS, perpsAvailable: true, predictionsAvailable: true }
    );
    expect(related.map(r => r.kind)).toEqual(['perps', 'predictions']);
    expect(related[0]).toMatchObject({
      subtitleKind: 'perps',
      maxLeverage: 50,
      metricLabel: '$3,500.00'
    });
    expect(related[1]).toMatchObject({
      subtitleKind: 'predictions',
      metricLabel: '62¢'
    });

    const relatedFromPerp = selectRelatedMarkets(
      { kind: 'perps', id: 'ETH', symbol: 'ETH' },
      { spot: SPOT, perps: PERPS, predictions: PREDICTIONS, perpsAvailable: true, predictionsAvailable: true }
    );
    expect(relatedFromPerp[0]).toMatchObject({
      kind: 'spot',
      subtitleKind: 'spot-swap',
      metricLabel: '$3,500.00'
    });

    const movers = selectPulseMovers(SPOT, PERPS, { perpsAvailable: true, limit: 4 });
    expect(movers.map(m => m.symbol)).toEqual(['MIDEN', 'ETH', 'BTC']);

    const tieMovers = selectPulseMovers(
      SPOT,
      [
        {
          ...PERPS[0]!,
          coin: 'ETH',
          markPx: '3500',
          change24hPct: 4.2
        }
      ],
      { perpsAvailable: true, limit: 4 }
    );
    expect(tieMovers.filter(m => m.symbol === 'ETH').map(m => m.kind)).toEqual(['spot']);

    const venueSearchPerps = selectUnifiedSearchResults('perps', {
      spot: SPOT,
      perps: PERPS,
      predictions: PREDICTIONS,
      perpsAvailable: true,
      predictionsAvailable: true
    });
    expect(venueSearchPerps.counts.perps).toBe(PERPS.length);

    const venueSearchPred = selectUnifiedSearchResults('predict', {
      spot: SPOT,
      perps: PERPS,
      predictions: PREDICTIONS,
      perpsAvailable: true,
      predictionsAvailable: true
    });
    expect(venueSearchPred.counts.predictions).toBe(PREDICTIONS.length);

    const starters = buildStarterWatchlistItems({
      spot: SPOT,
      perps: PERPS,
      predictions: PREDICTIONS,
      perpsAvailable: false,
      predictionsAvailable: false
    });
    expect(starters.every(s => s.kind === 'spot')).toBe(true);
  });
});
