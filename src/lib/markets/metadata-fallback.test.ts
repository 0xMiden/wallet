import { findMapValueByFaucetId, resolveSpotTokenMetadata } from './metadata-fallback';

jest.mock('lib/token-list/runtime', () => ({
  peekTokenSymbols: jest.fn((network: string) => (network === 'mainnet' ? new Map([['faucet-sol', 'SOL']]) : null)),
  peekTokenDecimals: jest.fn((network: string) => (network === 'mainnet' ? new Map([['faucet-sol', 9]]) : null))
}));

describe('resolveSpotTokenMetadata', () => {
  it('keeps token metadata explicitly unscaled when verified decimals are unusable', () => {
    const tokenList = {
      symbols: new Map([['faucet-eth', 'ETH']]),
      decimals: new Map([['faucet-eth', Number.POSITIVE_INFINITY]])
    };
    expect(resolveSpotTokenMetadata('faucet-eth', { tokenList, network: 'mainnet' })).toEqual({
      symbol: 'ETH',
      name: 'ETH',
      decimals: 6,
      scaleIsUnknown: true
    });
    expect(resolveSpotTokenMetadata('', { tokenList, network: 'mainnet' })).toBeUndefined();
    expect(findMapValueByFaucetId(tokenList.decimals, 'faucet-eth', 'faucet-other')).toBe(Number.POSITIVE_INFINITY);
  });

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

    // Preserves held balanceMeta even when scaleIsUnknown so TokenDetail matches balance base units,
    // while unknown-scale allTokensMetadata (with no balanceMeta) yields to token-list
    expect(
      resolveSpotTokenMetadata('faucet-sol', {
        balanceMeta: { symbol: 'ETH', name: 'Unknown Held', decimals: 6, scaleIsUnknown: true },
        allTokensMetadata: {},
        swapTokens: [],
        network: 'mainnet'
      })
    ).toEqual({ symbol: 'ETH', name: 'Unknown Held', decimals: 6, scaleIsUnknown: true });

    expect(
      resolveSpotTokenMetadata('faucet-sol', {
        allTokensMetadata: { 'faucet-sol': { symbol: 'SOL', name: 'Stored SOL', decimals: 0, scaleIsUnknown: true } },
        swapTokens: [],
        network: 'mainnet'
      })
    ).toEqual({ symbol: 'SOL', name: 'SOL', decimals: 9 });

    expect(
      resolveSpotTokenMetadata('faucet-sol', {
        allTokensMetadata: { 'faucet-sol': { symbol: 'SOL', name: 'Stored SOL', decimals: 0, scaleIsUnknown: true } },
        swapTokens: [],
        network: 'mainnet',
        tokenList: {
          symbols: new Map([['faucet-sol', 'SOL-SNAP']]),
          decimals: new Map([['faucet-sol', 6]])
        }
      })
    ).toEqual({ symbol: 'SOL-SNAP', name: 'SOL-SNAP', decimals: 6 });

    const map = new Map([['faucet-canonical', 8]]);
    expect(findMapValueByFaucetId(map, 'faucet-raw', 'faucet-canonical')).toBe(8);
  });
});
