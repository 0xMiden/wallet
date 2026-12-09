import { resolveSpotTokenMetadata } from './metadata-fallback';

jest.mock('lib/token-list/runtime', () => ({
  peekTokenSymbols: jest.fn((network: string) => (network === 'mainnet' ? new Map([['faucet-sol', 'SOL']]) : null)),
  peekTokenDecimals: jest.fn((network: string) => (network === 'mainnet' ? new Map([['faucet-sol', 9]]) : null))
}));

describe('resolveSpotTokenMetadata', () => {
  it('prefers held balance metadata, then allTokensMetadata, swapTokens, then token-list', () => {
    expect(
      resolveSpotTokenMetadata('faucet-eth', {
        balanceMeta: { symbol: 'ETH', name: 'Ethereum', decimals: 8 },
        allTokensMetadata: {},
        swapTokens: [],
        network: 'mainnet'
      })?.symbol
    ).toBe('ETH');

    expect(
      resolveSpotTokenMetadata('faucet-btc', {
        allTokensMetadata: { 'faucet-btc': { symbol: 'BTC', name: 'Bitcoin', decimals: 8 } },
        swapTokens: [],
        network: 'mainnet'
      })?.symbol
    ).toBe('BTC');

    expect(
      resolveSpotTokenMetadata('faucet-swap', {
        allTokensMetadata: {},
        swapTokens: [{ symbol: 'MIDEN', faucetId: 'faucet-swap', decimals: 6 }],
        network: 'mainnet'
      })
    ).toEqual({ symbol: 'MIDEN', name: 'MIDEN', decimals: 6 });

    expect(
      resolveSpotTokenMetadata('faucet-sol', {
        allTokensMetadata: {},
        swapTokens: [],
        network: 'mainnet'
      })
    ).toEqual({ symbol: 'SOL', name: 'SOL', decimals: 9 });

    expect(
      resolveSpotTokenMetadata('faucet-missing', {
        allTokensMetadata: {},
        swapTokens: [],
        network: 'mainnet'
      })
    ).toBeUndefined();
  });
});
