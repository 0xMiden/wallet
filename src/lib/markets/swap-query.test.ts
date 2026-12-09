import { resolveSwapQueryPair } from './swap-query';

const TOKENS = [
  { symbol: 'MIDEN', faucetId: 'faucet-miden', decimals: 6 },
  { symbol: 'ETH', faucetId: 'faucet-eth', decimals: 8 },
  { symbol: 'USDC', faucetId: 'faucet-usdc', decimals: 6 }
];

const PARTNERS: Record<string, string[]> = {
  'faucet-miden': ['faucet-eth', 'faucet-usdc'],
  'faucet-eth': ['faucet-miden'],
  'faucet-usdc': ['faucet-miden']
};

describe('resolveSwapQueryPair', () => {
  it('resolves ?to= and ?from= combinations using valid swap partners', () => {
    const getPartners = (id: string) => TOKENS.filter(t => (PARTNERS[id] ?? []).includes(t.faucetId));
    const pairExists = (a: string, b: string) => (PARTNERS[a] ?? []).includes(b);

    const toEth = resolveSwapQueryPair('?to=faucet-eth', TOKENS, getPartners, pairExists);
    expect(toEth?.request.faucetId).toBe('faucet-eth');
    expect(toEth?.offer.faucetId).toBe('faucet-miden');

    const explicit = resolveSwapQueryPair('from=faucet-miden&to=faucet-usdc', TOKENS, getPartners, pairExists);
    expect(explicit?.offer.faucetId).toBe('faucet-miden');
    expect(explicit?.request.faucetId).toBe('faucet-usdc');

    expect(resolveSwapQueryPair('', TOKENS, getPartners, pairExists)).toBeNull();
    expect(resolveSwapQueryPair('?to=faucet-eth&from=faucet-eth', TOKENS, getPartners, pairExists)).toBeNull();
    expect(resolveSwapQueryPair('?to=unknown', TOKENS, getPartners, pairExists)).toBeNull();
    expect(resolveSwapQueryPair('?from=faucet-eth&to=faucet-usdc', TOKENS, getPartners, pairExists)).toBeNull();
    expect(
      resolveSwapQueryPair(
        '?to=faucet-eth',
        TOKENS,
        () => [],
        () => false
      )
    ).toBeNull();
    expect(
      resolveSwapQueryPair(
        '?from=faucet-eth',
        TOKENS,
        () => [],
        () => false
      )
    ).toBeNull();
  });
});
