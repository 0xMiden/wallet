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

const BRIDGE_CONFIG: BridgeConfigSnapshot = {
  network: 'mainnet',
  status: 'ready',
  config: null,
  derived: null,
  lastFetch: null
};

describe('spot catalog', () => {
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
});
