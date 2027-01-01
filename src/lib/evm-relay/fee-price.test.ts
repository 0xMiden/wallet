import { readRelayFeeTokenPriceMicroUsd, relayFeeTokenPriceMicroUsd } from './fee-price';
import { NATIVE, USDC } from './testing';

const mockResolveEvmPriceSymbol = jest.fn();
jest.mock('lib/prices/evm', () => ({
  resolveEvmPriceSymbol: (chainId: number, address: string) => mockResolveEvmPriceSymbol(chainId, address)
}));
const mockGetPriceMicro = jest.fn();
jest.mock('lib/prices/usd', () => ({
  getPriceMicro: (symbol: string) => mockGetPriceMicro(symbol)
}));

beforeEach(() => {
  jest.clearAllMocks();
});

describe('readRelayFeeTokenPriceMicroUsd', () => {
  it('returns the price when the config resolves the symbol and the feed returns a fresh price', async () => {
    mockResolveEvmPriceSymbol.mockReturnValue({ ok: true, symbol: 'USDC' });
    mockGetPriceMicro.mockResolvedValue(999_800n);
    await expect(readRelayFeeTokenPriceMicroUsd(8453, USDC)).resolves.toEqual({ ok: true, priceMicroUsd: 999_800n });
    expect(mockResolveEvmPriceSymbol).toHaveBeenCalledWith(8453, USDC);
    expect(mockGetPriceMicro).toHaveBeenCalledWith('USDC');
  });

  it('propagates the symbol miss reason and skips the price feed', async () => {
    mockResolveEvmPriceSymbol.mockReturnValue({ ok: false, reason: 'agglayer_registry_miss' });
    await expect(readRelayFeeTokenPriceMicroUsd(8453, NATIVE)).resolves.toEqual({
      ok: false,
      cause: 'agglayer_registry_miss'
    });
    expect(mockGetPriceMicro).not.toHaveBeenCalled();
  });

  it('returns price_missing when the feed has no fresh price', async () => {
    mockResolveEvmPriceSymbol.mockReturnValue({ ok: true, symbol: 'ETH' });
    mockGetPriceMicro.mockResolvedValue(undefined);
    await expect(readRelayFeeTokenPriceMicroUsd(1, NATIVE)).resolves.toEqual({ ok: false, cause: 'price_missing' });
  });
});

describe('relayFeeTokenPriceMicroUsd', () => {
  it('gives the price of the symbol that the wallet config names for the token', async () => {
    mockResolveEvmPriceSymbol.mockReturnValue({ ok: true, symbol: 'USDC' });
    mockGetPriceMicro.mockResolvedValue(999_800n);
    expect(await relayFeeTokenPriceMicroUsd(8453, USDC)).toBe(999_800n);
    expect(mockResolveEvmPriceSymbol).toHaveBeenCalledWith(8453, USDC);
    expect(mockGetPriceMicro).toHaveBeenCalledWith('USDC');
  });

  it('gives undefined for a token that the config does not name, and reads no price', async () => {
    mockResolveEvmPriceSymbol.mockReturnValue({ ok: false, reason: 'evm_chain_missing' });
    expect(await relayFeeTokenPriceMicroUsd(8453, NATIVE)).toBeUndefined();
    expect(mockGetPriceMicro).not.toHaveBeenCalled();
  });

  it('gives undefined when the feed has no fresh price', async () => {
    mockResolveEvmPriceSymbol.mockReturnValue({ ok: true, symbol: 'ETH' });
    mockGetPriceMicro.mockResolvedValue(undefined);
    expect(await relayFeeTokenPriceMicroUsd(1, NATIVE)).toBeUndefined();
  });
});
