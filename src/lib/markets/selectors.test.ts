import type { PerpsMarket } from 'lib/perps/types';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';

import {
  buildStarterWatchlistItems,
  computePerpsOpenInterestUsd,
  formatPerpsFundingRate,
  resolveWatchlistEntries,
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
  it('shows Perps mids without replacing the stored watchlist price or mover basis', () => {
    const perps = [{ ...PERPS[0]!, liveMidPrice: '3600' }];
    expect(selectPulseMovers([], perps, { perpsAvailable: true })).toEqual([
      expect.objectContaining({ priceUsd: 3500, displayPriceUsd: 3600, change24hPct: 4.48 })
    ]);
    const related = selectRelatedMarkets(
      { kind: 'spot', id: 'faucet-eth', symbol: 'ETH' },
      { spot: [], perps, predictions: [], perpsAvailable: true, predictionsAvailable: false }
    );
    expect(related[0]?.metricLabel).toBe('$3,600.00');
    const { entries, liveSnapshots } = resolveWatchlistEntries({
      items: [{ key: 'perps:ETH', id: 'ETH', kind: 'perps', addedAt: 1 }],
      spotRows: [],
      perpsMarkets: perps,
      predictionMarkets: [],
      perpsAvailable: true,
      predictionsAvailable: false,
      venueLabels: { spot: 'Spot', perps: 'Perps', predictions: 'Predictions' },
      formatPerpTitle: coin => coin,
      formatPerpLeverage: leverage => `${leverage}x`
    });
    expect(entries[0]?.priceLabel).toBe('$3,600.00');
    expect(liveSnapshots['perps:ETH']?.priceText).toBe('$3,500.00');
  });

  it('converts base-coin openInterest to USD and formats signed funding rate per 1h', () => {
    expect(computePerpsOpenInterestUsd('100', '3500')).toBe(350_000);
    expect(computePerpsOpenInterestUsd('bad', '3500')).toBe(0);

    expect(formatPerpsFundingRate('0.000125')).toEqual({ label: '+0.0125%/1h', tone: 'positive' });
    expect(formatPerpsFundingRate('-0.00005')).toEqual({ label: '-0.0050%/1h', tone: 'negative' });
    expect(formatPerpsFundingRate('0')).toEqual({ label: '0.0000%/1h', tone: 'neutral' });
  });

  it('offers only verified Spot destinations when related ticker keywords overlap', () => {
    const trusted = SPOT[0]!;
    const unverified = { ...trusted, tokenId: 'unverified-eth', canonicalTokenId: 'unverified-eth', verified: false };
    expect(
      selectRelatedMarkets(
        { kind: 'perps', id: 'ETH' },
        {
          spot: [unverified, trusted],
          perps: PERPS,
          predictions: PREDICTIONS,
          perpsAvailable: true,
          predictionsAvailable: false
        }
      ).map(item => item.id)
    ).toEqual([trusted.tokenId]);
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
    expect(spotOnlySearch.results.map(r => r.kind)).toEqual(['spot']);

    const related = selectRelatedMarkets(
      { kind: 'spot', id: 'faucet-eth', symbol: 'ETH', priceSymbol: 'ETH' },
      { spot: SPOT, perps: PERPS, predictions: PREDICTIONS, perpsAvailable: true, predictionsAvailable: true }
    );
    expect(related.map(r => r.kind)).toEqual(['perps', 'predictions']);
    expect(related).toHaveLength(2);
    expect(related[0]).toMatchObject({
      subtitleKind: 'perps',
      maxLeverage: 50,
      metricLabel: '$3,500.00'
    });
    expect(related[1]).toMatchObject({
      subtitleKind: 'predictions',
      metricLabel: '62¢'
    });
    expect(related[0]!.metricLabel).toBe('$3,500.00');
    expect(related[1]!.metricLabel).toBe('62¢');

    const relatedFromPerp = selectRelatedMarkets(
      { kind: 'perps', id: 'ETH', symbol: 'ETH' },
      { spot: SPOT, perps: PERPS, predictions: PREDICTIONS, perpsAvailable: true, predictionsAvailable: true }
    );
    expect(relatedFromPerp[0]).toMatchObject({
      kind: 'spot',
      subtitleKind: 'spot-swap',
      metricLabel: '$3,500.00'
    });
    expect(relatedFromPerp).toHaveLength(2);

    const relatedNoPerps = selectRelatedMarkets(
      { kind: 'spot', id: 'faucet-eth', symbol: 'ETH', priceSymbol: 'ETH' },
      { spot: SPOT, perps: PERPS, predictions: PREDICTIONS, perpsAvailable: false, predictionsAvailable: true }
    );
    expect(relatedNoPerps.map(r => r.kind)).toEqual(['predictions']);
    expect(relatedNoPerps).toHaveLength(1);

    const relatedNoPredictions = selectRelatedMarkets(
      { kind: 'spot', id: 'faucet-eth', symbol: 'ETH', priceSymbol: 'ETH' },
      { spot: SPOT, perps: PERPS, predictions: PREDICTIONS, perpsAvailable: true, predictionsAvailable: false }
    );
    expect(relatedNoPredictions.map(r => r.kind)).toEqual(['perps']);
    expect(relatedNoPredictions).toHaveLength(1);

    const movers = selectPulseMovers(SPOT, PERPS, { perpsAvailable: true, limit: 4 });
    expect(movers.map(m => m.symbol)).toEqual(['MIDEN', 'ETH', 'BTC']);
    expect(movers).toHaveLength(3);

    const spotOnlyMovers = selectPulseMovers(SPOT, PERPS, { perpsAvailable: false, limit: 4 });
    expect(spotOnlyMovers.map(m => `${m.kind}:${m.symbol}`)).toEqual(['spot:MIDEN', 'spot:ETH']);
    expect(spotOnlyMovers).toHaveLength(2);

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
    const tiedEthMovers = tieMovers.filter(m => m.symbol === 'ETH');
    expect(tiedEthMovers.map(m => m.kind)).toEqual(['spot']);
    expect(tiedEthMovers).toHaveLength(1);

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
      predictions: [...PREDICTIONS, { ...PREDICTIONS[0]!, outcomeId: 99, dayNtlVlm: 'not-a-number', yesPx: '' }],
      perpsAvailable: false,
      predictionsAvailable: true
    });
    expect(starters.map(s => s.kind)).toEqual(['spot', 'spot', 'predictions']);

    const startersNoPredictions = buildStarterWatchlistItems({
      spot: SPOT,
      perps: PERPS,
      predictions: PREDICTIONS,
      perpsAvailable: true,
      predictionsAvailable: false
    });
    expect(startersNoPredictions.map(s => `${s.kind}:${s.id}`)).toEqual([
      'spot:faucet-eth',
      'spot:faucet-miden',
      'perps:BTC',
      'perps:ETH'
    ]);

    // Empty yesPx in Predictions is ignored by selectRelatedMarkets rather than formatting as 0c
    const relatedNoZeroPx = selectRelatedMarkets(
      { kind: 'spot', id: 'eth', symbol: 'ETH', priceSymbol: 'ETH' },
      {
        spot: SPOT,
        perps: PERPS,
        predictions: [{ ...PREDICTIONS[0]!, yesPx: '' }],
        perpsAvailable: true,
        predictionsAvailable: true
      }
    );
    expect(relatedNoZeroPx.map(r => r.kind)).toEqual(['perps', 'predictions']);
    expect(relatedNoZeroPx).toHaveLength(2);
    expect(relatedNoZeroPx[1]!.metricLabel).toBeUndefined();

    const { entries: pulseEntries, liveSnapshots } = resolveWatchlistEntries({
      items: [
        { key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 },
        { key: 'perps:ETH', kind: 'perps', id: 'ETH', addedAt: 2 },
        {
          key: 'predictions:77',
          kind: 'predictions',
          id: '77',
          addedAt: 3,
          snapshot: { title: 'Cached Pred', subtitle: 'Predict', priceText: '60¢' }
        },
        {
          key: 'spot:faucet-offline',
          kind: 'spot',
          id: 'faucet-offline',
          addedAt: 4,
          snapshot: { title: 'Offline Spot', priceText: '$1.00', changePct: 0.5 }
        }
      ],
      spotRows: SPOT,
      perpsMarkets: PERPS,
      predictionMarkets: PREDICTIONS,
      perpsAvailable: true,
      predictionsAvailable: false,
      venueLabels: { spot: 'Spot', perps: 'Perp', predictions: 'Predict' },
      formatPerpTitle: coin => `${coin}-PERP`,
      formatPerpLeverage: lev => `${lev}x`,
      spotTitleMode: 'title'
    });
    expect(pulseEntries.map(e => e.key)).toEqual(['spot:faucet-eth', 'perps:ETH', 'spot:faucet-offline']);
    expect(pulseEntries).toHaveLength(3);
    expect(pulseEntries[1]!.subtitle).toBe('50x');
    expect(liveSnapshots['perps:ETH']!.subtitle).toBe('50x Perp');

    const { entries: perpsUnavailableEntries, liveSnapshots: perpsUnavailableSnapshots } = resolveWatchlistEntries({
      items: [
        { key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 },
        {
          key: 'perps:ETH',
          kind: 'perps',
          id: 'ETH',
          addedAt: 2,
          snapshot: {
            title: 'ETH-PERP',
            subtitle: '50x Perp',
            priceText: '$3,500.00'
          }
        },
        { key: 'predictions:77', kind: 'predictions', id: '77', addedAt: 3 }
      ],
      spotRows: SPOT,
      perpsMarkets: PERPS,
      predictionMarkets: PREDICTIONS,
      perpsAvailable: false,
      predictionsAvailable: true,
      venueLabels: { spot: 'Spot', perps: 'Perp', predictions: 'Predict' },
      formatPerpTitle: coin => `${coin}-PERP`,
      formatPerpLeverage: lev => `${lev}x`,
      spotTitleMode: 'title'
    });
    expect(perpsUnavailableEntries.map(e => e.key)).toEqual(['spot:faucet-eth', 'predictions:77']);
    expect(perpsUnavailableEntries).toHaveLength(2);
    expect(perpsUnavailableSnapshots['perps:ETH']).toBeUndefined();

    const { entries: homeEntries } = resolveWatchlistEntries({
      items: [
        { key: 'spot:faucet-miden', kind: 'spot', id: 'faucet-miden', addedAt: 1 },
        { key: 'perps:ETH', kind: 'perps', id: 'ETH', addedAt: 2 },
        { key: 'predictions:77', kind: 'predictions', id: '77', addedAt: 3 }
      ],
      spotRows: SPOT,
      perpsMarkets: PERPS,
      predictionMarkets: PREDICTIONS,
      perpsAvailable: true,
      predictionsAvailable: true,
      venueLabels: { spot: 'Spot', perps: 'Perp', predictions: 'Predict' },
      formatPerpTitle: coin => `${coin}-PERP`,
      formatPerpLeverage: lev => `${lev}x`,
      spotTitleMode: 'symbol',
      formatSpotHeldSubtitle: r => `$${r.balanceUsd}`,
      includePerpsVenueInSubtitle: true,
      limit: 2
    });
    expect(homeEntries).toHaveLength(2);
    expect(homeEntries[0]).toMatchObject({ title: 'MIDEN', subtitle: '$125' });
    expect(homeEntries[1]!.subtitle).toBe('50x Perp');

    const starterWithBadVol = buildStarterWatchlistItems({
      spot: [],
      perps: [],
      predictions: [
        { ...PREDICTIONS[0]!, outcomeId: 801, dayNtlVlm: 'Infinity', settled: false },
        { ...PREDICTIONS[0]!, outcomeId: 802, dayNtlVlm: 'bad', settled: false },
        { ...PREDICTIONS[0]!, outcomeId: 803, dayNtlVlm: '2500', settled: false }
      ],
      perpsAvailable: false,
      predictionsAvailable: true
    });
    expect(starterWithBadVol).toEqual([{ kind: 'predictions', id: '803' }]);
  });

  it('covers normalization, invalid rows, search fallbacks, related fallbacks, and offline snapshots', () => {
    const spotNoPriceSymbol: SpotMarketRow = {
      ...SPOT[0]!,
      tokenId: 'faucet-eth-unpriced',
      canonicalTokenId: 'faucet-eth-unpriced',
      symbol: 'ETH',
      title: 'Ethereum Classic',
      priceSymbol: undefined,
      priceUsd: undefined,
      change24hPct: Number.NaN,
      swappable: false,
      verified: false
    };
    const spotVerifiedNoPrice: SpotMarketRow = {
      ...spotNoPriceSymbol,
      tokenId: 'faucet-eth-verified',
      canonicalTokenId: 'faucet-eth-verified',
      verified: true
    };
    const perpsZeroPx = {
      ...PERPS[0]!,
      coin: 'dex:ETH-PERP',
      markPx: '0',
      prevDayPx: '0',
      change24hPct: Number.NaN
    };
    const perpsOther = {
      ...PERPS[1]!,
      coin: 'xyz:DOGE-PERP',
      markPx: '0.25',
      prevDayPx: '0.20',
      change24hPct: 25
    };

    const limitedMovers = selectPulseMovers([spotNoPriceSymbol, ...SPOT], [perpsZeroPx, perpsOther], {
      perpsAvailable: true,
      limit: 1
    });
    expect(limitedMovers).toHaveLength(1);
    expect(limitedMovers[0]).toMatchObject({ kind: 'perps', symbol: 'DOGE' });

    const prefixSearch = selectUnifiedSearchResults('et', {
      spot: [spotNoPriceSymbol, SPOT[0]!],
      perps: PERPS,
      predictions: PREDICTIONS,
      perpsAvailable: true,
      predictionsAvailable: true
    });
    expect(prefixSearch.counts.spot).toBe(2);

    const includesSearch = selectUnifiedSearchResults('th', {
      spot: [SPOT[0]!],
      perps: PERPS,
      predictions: PREDICTIONS,
      perpsAvailable: true,
      predictionsAvailable: true
    });
    expect(includesSearch.counts.spot).toBe(1);

    const emptySearch = selectUnifiedSearchResults('', {
      spot: [SPOT[0]!, spotNoPriceSymbol],
      perps: PERPS,
      predictions: PREDICTIONS,
      perpsAvailable: true,
      predictionsAvailable: true
    });
    expect(emptySearch.counts).toEqual({ all: 5, spot: 2, perps: 2, predictions: 1 });
    expect(emptySearch.results.find(r => r.key === 'spot:faucet-eth-unpriced')?.score).toBe(20);

    const idSearch = selectUnifiedSearchResults('77', {
      spot: [],
      perps: [],
      predictions: PREDICTIONS,
      perpsAvailable: false,
      predictionsAvailable: true
    });
    expect(idSearch.results[0]?.score).toBe(90);

    const relatedFromPerpEdge = selectRelatedMarkets(
      { kind: 'perps', id: 'ETH' },
      {
        spot: [spotVerifiedNoPrice],
        perps: [],
        predictions: [
          { ...PREDICTIONS[0]!, outcomeId: 1, settled: true },
          { ...PREDICTIONS[0]!, outcomeId: 2, title: 'Unrelated event', shortLabel: 'Unrelated' },
          { ...PREDICTIONS[0]!, outcomeId: 3, shortLabel: '', change24hPct: Number.NaN }
        ],
        perpsAvailable: true,
        predictionsAvailable: true
      }
    );
    expect(relatedFromPerpEdge).toHaveLength(2);
    expect(relatedFromPerpEdge[0]).toMatchObject({
      kind: 'spot',
      subtitle: 'Spot',
      subtitleKind: 'spot',
      metricLabel: undefined
    });
    expect(relatedFromPerpEdge[1]).toMatchObject({
      kind: 'predictions',
      title: PREDICTIONS[0]!.title,
      deltaPct: undefined
    });

    const relatedBadPerp = selectRelatedMarkets(
      { kind: 'spot', id: 'faucet-eth', symbol: 'ETH' },
      { spot: [], perps: [perpsZeroPx], predictions: [], perpsAvailable: true, predictionsAvailable: false }
    );
    expect(relatedBadPerp[0]?.metricLabel).toBeUndefined();

    const fallbackStarters = buildStarterWatchlistItems({
      spot: [spotNoPriceSymbol],
      perps: [perpsOther],
      predictions: [],
      perpsAvailable: true,
      predictionsAvailable: false
    });
    expect(fallbackStarters).toEqual([
      { kind: 'spot', id: spotNoPriceSymbol.tokenId },
      { kind: 'perps', id: 'xyz:DOGE-PERP' }
    ]);

    const { entries: fallbackEntries } = resolveWatchlistEntries({
      items: [
        { key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 },
        { key: 'spot:missing', kind: 'spot', id: 'missing', addedAt: 2, snapshot: { title: 'Missing Spot' } },
        { key: 'perps:MISSING', kind: 'perps', id: 'MISSING', addedAt: 3, snapshot: { title: 'Missing Perp' } },
        {
          key: 'predictions:999',
          kind: 'predictions',
          id: '999',
          addedAt: 4,
          snapshot: { title: 'Missing Pred' }
        }
      ],
      spotRows: SPOT,
      perpsMarkets: [],
      predictionMarkets: [],
      perpsAvailable: true,
      predictionsAvailable: true,
      venueLabels: { spot: 'Spot', perps: 'Perp', predictions: 'Predict' },
      formatPerpTitle: coin => `${coin}-PERP`,
      formatPerpLeverage: lev => `${lev}x`,
      spotTitleMode: 'symbol'
    });
    expect(fallbackEntries).toEqual([
      expect.objectContaining({ key: 'spot:faucet-eth', title: 'ETH', subtitle: 'Spot' }),
      expect.objectContaining({ key: 'spot:missing', subtitle: 'Spot', priceLabel: '—' }),
      expect.objectContaining({ key: 'perps:MISSING', subtitle: 'Perp', priceLabel: '—' }),
      expect.objectContaining({ key: 'predictions:999', subtitle: 'Predict', priceLabel: '—' })
    ]);
  });
});
