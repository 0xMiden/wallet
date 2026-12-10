import { isSwapEnabled } from 'lib/feature-flags';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { buildSpotCatalog, filterSpotCatalog } from './spot-catalog';

jest.mock('lib/miden/swap/tokens', () => {
  const actual = jest.requireActual('lib/miden/swap/tokens');
  return {
    ...actual,
    getSwapPartners: jest.fn((id: string) =>
      id === 'faucet-eth' ? [{ symbol: 'MIDEN', faucetId: 'faucet-miden', decimals: 6 }] : []
    ),
    priceSymbolFor: jest.fn((_id: string, sym: string) => (sym === 'UNKNOWN' ? undefined : sym))
  };
});

jest.mock('lib/token-list/runtime', () => ({
  peekVerifiedFaucetIds: jest.fn(() => new Set(['faucet-miden', 'faucet-eth'])),
  peekTokenLogos: jest.fn(() => new Map([['faucet-eth', 'https://example.com/eth.png']])),
  peekTokenSymbols: jest.fn(
    () =>
      new Map([
        ['faucet-miden', 'MIDEN'],
        ['faucet-eth', 'ETH']
      ])
  ),
  peekTokenDecimals: jest.fn(
    () =>
      new Map([
        ['faucet-miden', 6],
        ['faucet-eth', 8]
      ])
  )
}));
jest.mock('lib/feature-flags', () => ({ isSwapEnabled: jest.fn(() => true) }));

const BRIDGE_CONFIG: BridgeConfigSnapshot = {
  network: 'mainnet',
  status: 'ready',
  config: null,
  derived: null,
  lastFetch: null
};

describe('spot catalog', () => {
  beforeEach(() => {
    jest.mocked(isSwapEnabled).mockReturnValue(true);
  });

  it('only marks tokens swappable when Swap is enabled and the token has partners', () => {
    const build = (swapEnabled: boolean) => {
      jest.mocked(isSwapEnabled).mockReturnValue(swapEnabled);
      return buildSpotCatalog({
        swapTokens: [
          { symbol: 'ETH', faucetId: 'faucet-eth', decimals: 8 },
          { symbol: 'UNPAIRED', faucetId: 'faucet-unpaired', decimals: 8 }
        ],
        tokenPrices: {},
        bridgeConfig: BRIDGE_CONFIG,
        network: 'mainnet'
      });
    };

    expect(build(true).find(row => row.symbol === 'UNPAIRED')?.swappable).toBe(false);
    expect(build(false).find(row => row.symbol === 'ETH')?.swappable).toBe(false);
  });

  it('marks tokens non-swappable when swap is blocked or pending by geo policy', () => {
    const buildWithGeo = (geo: BridgeConfigSnapshot['geo']) =>
      buildSpotCatalog({
        swapTokens: [{ symbol: 'ETH', faucetId: 'faucet-eth', decimals: 8 }],
        tokenPrices: {},
        bridgeConfig: { ...BRIDGE_CONFIG, geo },
        network: 'mainnet'
      });

    expect(
      buildWithGeo({
        state: 'ready',
        network: 'mainnet',
        version: 1,
        allowed: { wallet: true, earn: true, swap: false, perps: true, predictions: true }
      }).find(row => row.symbol === 'ETH')?.swappable
    ).toBe(false);
    expect(buildWithGeo({ state: 'loading' }).find(row => row.symbol === 'ETH')?.swappable).toBe(false);
    expect(buildWithGeo({ state: 'failed' }).find(row => row.symbol === 'ETH')?.swappable).toBe(false);
    expect(
      buildWithGeo({
        state: 'ready',
        network: 'mainnet',
        version: 1,
        allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true }
      }).find(row => row.symbol === 'ETH')?.swappable
    ).toBe(true);
  });

  it('merges balances, swap pairs, verified tokens, and display quotes sorted held-first', () => {
    const rows = buildSpotCatalog({
      balances: [
        {
          tokenId: 'faucet-miden',
          tokenSlug: 'miden',
          metadata: { symbol: 'MIDEN', name: 'Miden', decimals: 6 },
          balance: 10,
          fiatPrice: 2,
          change24h: 5
        }
      ],
      swapTokens: [{ symbol: 'ETH', faucetId: 'faucet-eth', decimals: 8, priceSymbol: 'ETH' }],
      tokenPrices: {
        MIDEN: { price: 2, change24h: 0.1, percentageChange24h: 5, kind: 'market', provider: 'binance' },
        ETH: { price: 3000, change24h: -60, percentageChange24h: -2, kind: 'market', provider: 'binance' }
      },
      bridgeConfig: BRIDGE_CONFIG,
      network: 'mainnet',
      now: 1_000_000
    });

    expect(rows.map(r => r.symbol)).toEqual(['MIDEN', 'ETH']);
    expect(rows[0]).toMatchObject({ balance: 10, balanceUsd: 20, verified: true });
    expect(rows[1]).toMatchObject({
      balance: 0,
      swappable: true,
      verified: true,
      logoUrl: 'https://example.com/eth.png'
    });

    expect(filterSpotCatalog(rows, 'held', () => false).map(r => r.symbol)).toEqual(['MIDEN']);
    expect(filterSpotCatalog(rows, 'gainers', () => false).map(r => r.symbol)).toEqual(['MIDEN']);
    expect(filterSpotCatalog(rows, 'losers', () => false).map(r => r.symbol)).toEqual(['ETH']);
    expect(filterSpotCatalog(rows, 'watchlist', id => id === 'faucet-eth').map(r => r.symbol)).toEqual(['ETH']);
  });

  it('tracks unknown scaleKnown and computes basket 24h change without fabricating USD holdings', () => {
    const rows = buildSpotCatalog({
      balances: [
        {
          tokenId: 'faucet-unk',
          tokenSlug: 'unk',
          metadata: { symbol: 'UNK', name: 'Unknown Scale', decimals: 0, scaleIsUnknown: true },
          balance: 50,
          fiatPrice: 2,
          change24h: 0
        },
        {
          tokenId: 'faucet-bsk',
          tokenSlug: 'bsk',
          metadata: { symbol: 'BSK', name: 'Basket Token', decimals: 6 },
          balance: 10,
          fiatPrice: 1.5,
          change24h: 0
        }
      ],
      allTokensMetadata: {
        'faucet-unk': { symbol: 'UNK', name: 'Unknown Scale', decimals: 0, scaleIsUnknown: true },
        'faucet-bsk': { symbol: 'BSK', name: 'Basket Token', decimals: 6 }
      },
      swapTokens: [],
      tokenPrices: {
        ETH: { price: 3000, change24h: 150, percentageChange24h: 5, kind: 'market', provider: 'binance' },
        BSK: {
          price: 1.5,
          change24h: 0,
          percentageChange24h: 0,
          observedAt: 1_000_000,
          kind: 'basket',
          composition: [{ faucetId: 'faucet-eth', symbol: 'ETH', priceSymbol: 'ETH', weight: 1 }]
        }
      },
      bridgeConfig: BRIDGE_CONFIG,
      network: 'mainnet',
      now: 1_000_000
    });

    const unk = rows.find(r => r.symbol === 'UNK');
    expect(unk).toMatchObject({ scaleKnown: false, balanceUsd: null, verified: false });

    const bsk = rows.find(r => r.symbol === 'BSK');
    expect(bsk).toMatchObject({ isBasket: true, scaleKnown: true, balanceUsd: 15 });
    expect(bsk?.change24hPct).toBeCloseTo(5, 5);

    const noCompBasket = buildSpotCatalog({
      balances: [
        {
          tokenId: 'faucet-empty-bsk',
          tokenSlug: 'ebsk',
          metadata: { symbol: 'EBSK', name: 'Empty Basket', decimals: 0, scaleIsUnknown: true },
          balance: 2,
          fiatPrice: 1,
          change24h: 0
        }
      ],
      swapTokens: [],
      tokenPrices: {
        EBSK: {
          price: 1,
          change24h: 0.2,
          percentageChange24h: 20,
          observedAt: 1_000_000,
          kind: 'basket',
          composition: []
        }
      },
      bridgeConfig: BRIDGE_CONFIG,
      network: 'mainnet',
      now: 1_000_000
    });
    const ebsk = noCompBasket.find(r => r.symbol === 'EBSK');
    expect(ebsk?.isBasket).toBe(true);
    expect(ebsk?.change24hPct).toBeUndefined();
    expect(ebsk?.scaleKnown).toBe(false);

    // Held balance row with scaleIsUnknown=true must NOT adopt listDecimals scaleKnown/decimals without rescaling balance.
    const unknownHeldWithListDecimals = buildSpotCatalog({
      balances: [
        {
          tokenId: 'faucet-eth',
          tokenSlug: 'eth',
          metadata: { symbol: 'ETH', name: 'Ether', decimals: 6, scaleIsUnknown: true },
          balance: 100,
          fiatPrice: 3000,
          change24h: 0
        }
      ],
      swapTokens: [],
      tokenPrices: {
        ETH: { price: 3000, change24h: 150, percentageChange24h: 5, kind: 'market', provider: 'binance' }
      },
      bridgeConfig: BRIDGE_CONFIG,
      network: 'mainnet',
      now: 1_000_000
    });
    const unkListed = unknownHeldWithListDecimals.find(r => r.tokenId === 'faucet-eth');
    expect(unkListed).toMatchObject({ scaleKnown: false, decimals: 6, balanceUsd: null });
  });

  it('orders non-finite balanceUsd cleanly in buildSpotCatalog and excludes Infinity from gainers/losers/held', () => {
    const built = buildSpotCatalog({
      balances: [
        {
          tokenId: 'faucet-inf-bal',
          tokenSlug: 'infb',
          metadata: { symbol: 'INFB', name: 'Inf Bal', decimals: 6 },
          balance: Number.POSITIVE_INFINITY,
          fiatPrice: 10,
          change24h: 0
        },
        {
          tokenId: 'faucet-nan-bal',
          tokenSlug: 'nanb',
          metadata: { symbol: 'NANB', name: 'NaN Bal', decimals: 6 },
          balance: Number.NaN,
          fiatPrice: 10,
          change24h: 0
        },
        {
          tokenId: 'faucet-zero',
          tokenSlug: 'zero',
          metadata: { symbol: 'ZERO', name: 'Zero Bal', decimals: 6 },
          balance: 0,
          fiatPrice: 10,
          change24h: 0
        },
        {
          tokenId: 'faucet-finite',
          tokenSlug: 'fin',
          metadata: { symbol: 'FIN', name: 'Finite Bal', decimals: 6 },
          balance: 4,
          fiatPrice: 5,
          change24h: 0
        }
      ],
      swapTokens: [],
      tokenPrices: {
        INFB: { price: 10, change24h: 0, percentageChange24h: 0, kind: 'market', provider: 'binance' },
        NANB: { price: 10, change24h: 0, percentageChange24h: 0, kind: 'market', provider: 'binance' },
        ZERO: { price: 10, change24h: 0, percentageChange24h: 0, kind: 'market', provider: 'binance' },
        FIN: { price: 5, change24h: 0, percentageChange24h: 0, kind: 'market', provider: 'binance' }
      },
      bridgeConfig: BRIDGE_CONFIG,
      network: 'mainnet'
    });

    expect(built.map(r => r.symbol)).toEqual(['FIN', 'ETH', 'MIDEN', 'INFB', 'NANB', 'ZERO']);
    expect(built.find(r => r.symbol === 'INFB')).toMatchObject({ balance: null, balanceUsd: null });
    expect(built.find(r => r.symbol === 'NANB')).toMatchObject({ balance: null, balanceUsd: null });
    expect(built.find(r => r.symbol === 'FIN')).toMatchObject({ balance: 4, balanceUsd: 20 });
    expect(filterSpotCatalog(built, 'held', () => false).map(r => r.symbol)).toEqual(['FIN']);

    const infRow = {
      kind: 'spot' as const,
      tokenId: 'faucet-inf',
      canonicalTokenId: 'faucet-inf',
      symbol: 'INF',
      title: 'Infinite Delta',
      decimals: 6,
      change24hPct: Number.POSITIVE_INFINITY,
      balance: 1,
      balanceUsd: Number.POSITIVE_INFINITY,
      verified: true,
      swappable: false
    };
    const negInfRow = {
      ...infRow,
      tokenId: 'faucet-ninf',
      canonicalTokenId: 'faucet-ninf',
      symbol: 'NINF',
      change24hPct: Number.NEGATIVE_INFINITY
    };
    const finiteGain = {
      ...infRow,
      tokenId: 'faucet-gain',
      canonicalTokenId: 'faucet-gain',
      symbol: 'GAIN',
      change24hPct: 4.5,
      balanceUsd: 10
    };
    const finiteLose = {
      ...infRow,
      tokenId: 'faucet-lose',
      canonicalTokenId: 'faucet-lose',
      symbol: 'LOSE',
      change24hPct: -2.5,
      balanceUsd: 5
    };

    expect(
      filterSpotCatalog([infRow, negInfRow, finiteGain, finiteLose], 'gainers', () => false).map(r => r.symbol)
    ).toEqual(['GAIN']);
    expect(
      filterSpotCatalog([infRow, negInfRow, finiteGain, finiteLose], 'losers', () => false).map(r => r.symbol)
    ).toEqual(['LOSE']);
  });

  it('prefers explicit tokenList snapshot values over synchronous runtime peeks', () => {
    const rows = buildSpotCatalog({
      swapTokens: [],
      tokenPrices: {},
      bridgeConfig: BRIDGE_CONFIG,
      network: 'mainnet',
      tokenList: {
        verifiedFaucetIds: new Set(['faucet-override']),
        logos: new Map([['faucet-override', 'https://example.test/override.png']]),
        symbols: new Map([['faucet-override', 'OVR']]),
        decimals: new Map([['faucet-override', 7]])
      }
    });
    const row = rows.find(item => item.tokenId === 'faucet-override');
    expect(row).toMatchObject({
      symbol: 'OVR',
      decimals: 7,
      logoUrl: 'https://example.test/override.png',
      verified: true
    });
  });
});
