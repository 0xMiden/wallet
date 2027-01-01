import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { evmPriceSymbolFor, evmQuote, resolveEvmPriceSymbol } from './evm';

const ZERO = '0x0000000000000000000000000000000000000000';

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => ({
    config: {
      supportedEvmChains: {
        ethereum: { chainId: 1, bridges: { usdcx: { tokens: { USDC: { contractAddress: '0xaabb' } } } } },
        base: {
          chainId: 8453,
          bridges: { epoch: { tokens: { ETH: { contractAddress: '0x0000000000000000000000000000000000000000' } } } }
        }
      }
    },
    derived: {
      chains: {
        8453: {
          epoch: {
            tokens: { ETH: { state: 'ok', value: { symbol: 'ETH', decimals: 18, midenFaucetId: 'verified-eth' } } }
          }
        },
        1: {
          agglayer: {
            evmNetworkId: { state: 'ok', value: 0 },
            tokens: {
              state: 'ok',
              value: [
                {
                  originToken: '0x0000000000000000000000000000000000000000',
                  midenFaucetId: 'verified-eth',
                  originNetwork: 0
                },
                { originToken: '0xcccc', midenFaucetId: 'unpriced-token', originNetwork: 0 }
              ]
            }
          }
        }
      }
    }
  })
}));
jest.mock('lib/miden/swap/tokens', () => ({
  priceSymbolFor: (id: string) => (id === 'verified-eth' ? 'ETH' : undefined)
}));

describe('EVM quote identity', () => {
  it('matches Circle USDC by configured chain and contract case-insensitively', () => {
    expect(evmPriceSymbolFor(1, '0xAABB')).toBe('USDC');
    expect(resolveEvmPriceSymbol(1, '0xAABB')).toEqual({ ok: true, symbol: 'USDC' });
    expect(evmPriceSymbolFor(2, '0xaabb')).toBeUndefined();
    expect(resolveEvmPriceSymbol(2, '0xaabb')).toEqual({ ok: false, reason: 'evm_chain_missing' });
    expect(evmPriceSymbolFor(1, '0xforged')).toBeUndefined();
    expect(resolveEvmPriceSymbol(1, '0xforged')).toEqual({ ok: false, reason: 'agglayer_registry_miss' });
  });
  it('requires a priced registry faucet for native and arbitrary assets', () => {
    expect(evmPriceSymbolFor(1, ZERO)).toBe('ETH');
    expect(resolveEvmPriceSymbol(1, ZERO)).toEqual({ ok: true, symbol: 'ETH' });
    expect(evmPriceSymbolFor(1, '0xcccc')).toBeUndefined();
    expect(resolveEvmPriceSymbol(1, '0xcccc')).toEqual({ ok: false, reason: 'faucet_unlisted' });
    expect(evmPriceSymbolFor(undefined, '0xaabb')).toBeUndefined();
    expect(resolveEvmPriceSymbol(undefined, '0xaabb')).toEqual({ ok: false, reason: 'evm_chain_missing' });
    expect(resolveEvmPriceSymbol(1, undefined)).toEqual({ ok: false, reason: 'evm_chain_missing' });
  });
  it("prices an Epoch route's native coin at the zero address as the Miden token it settles into", () => {
    expect(evmPriceSymbolFor(8453, ZERO)).toBe('ETH');
    expect(resolveEvmPriceSymbol(8453, ZERO)).toEqual({ ok: true, symbol: 'ETH' });
  });
  it('reports closed miss reasons for Epoch and Agglayer config gaps', () => {
    const epochUnresolved = {
      config: {
        supportedEvmChains: {
          base: { chainId: 8453, bridges: { epoch: { tokens: { ETH: { contractAddress: ZERO } } } } }
        }
      },
      derived: { chains: { 8453: { epoch: { tokens: {} } } } }
    } as unknown as BridgeConfigSnapshot;
    expect(resolveEvmPriceSymbol(8453, ZERO, epochUnresolved)).toEqual({ ok: false, reason: 'epoch_asset_unresolved' });
    expect(evmPriceSymbolFor(8453, ZERO, epochUnresolved)).toBeUndefined();

    const epochUsdc = {
      config: {
        supportedEvmChains: {
          base: { chainId: 8453, bridges: { epoch: { tokens: { USDC: { contractAddress: '0xdddd' } } } } }
        }
      },
      derived: null
    } as unknown as BridgeConfigSnapshot;
    expect(resolveEvmPriceSymbol(8453, '0xDDDD', epochUsdc)).toEqual({ ok: true, symbol: 'USDC' });

    const epochFaucetUnlisted = {
      config: {
        supportedEvmChains: {
          base: { chainId: 8453, bridges: { epoch: { tokens: { ETH: { contractAddress: ZERO } } } } }
        }
      },
      derived: {
        chains: {
          8453: {
            epoch: {
              tokens: { ETH: { state: 'ok', value: { symbol: 'ETH', decimals: 18, midenFaucetId: 'unlisted' } } }
            }
          }
        }
      }
    } as unknown as BridgeConfigSnapshot;
    expect(resolveEvmPriceSymbol(8453, ZERO, epochFaucetUnlisted)).toEqual({ ok: false, reason: 'faucet_unlisted' });

    const agglayerNotOk = {
      config: { supportedEvmChains: { ethereum: { chainId: 1, bridges: {} } } },
      derived: { chains: { 1: { agglayer: { tokens: { state: 'error' } } } } }
    } as unknown as BridgeConfigSnapshot;
    expect(resolveEvmPriceSymbol(1, '0xeeee', agglayerNotOk)).toEqual({
      ok: false,
      reason: 'agglayer_registry_not_ok'
    });

    const agglayerNetworkMissing = {
      config: { supportedEvmChains: { ethereum: { chainId: 1, bridges: {} } } },
      derived: {
        chains: {
          1: {
            agglayer: {
              tokens: { state: 'ok', value: [] },
              evmNetworkId: { state: 'error' }
            }
          }
        }
      }
    } as unknown as BridgeConfigSnapshot;
    expect(resolveEvmPriceSymbol(1, '0xeeee', agglayerNetworkMissing)).toEqual({
      ok: false,
      reason: 'agglayer_network_id_not_ok'
    });
  });
  it('uses the actual USDC feed instead of assuming a dollar', () => {
    const quote = {
      price: 0.97,
      change24h: 0,
      percentageChange24h: 0,
      observedAt: Date.now(),
      kind: 'market' as const
    };
    expect(evmQuote({ USDC: quote }, 1, '0xaabb')).toBe(quote);
    expect(evmQuote({}, 1, '0xaabb')).toBeUndefined();
  });
});
