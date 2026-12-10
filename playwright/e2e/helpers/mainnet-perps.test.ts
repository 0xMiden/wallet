/** @jest-environment node */
import {
  assertPerpsDepositQuoteInBounds,
  computeMinExpectedReturnBaseUnits,
  computeWithdrawAmountUsd,
  formatPerpsNightlySummary,
  parsePerpsDepositQuote,
  parsePerpsWithdrawEstimatedArrival,
  PERPS_MIN_RETURN_FLOOR_BASE_UNITS,
  readHyperliquidBurnerState
} from './mainnet-perps';

describe('mainnet perps E2E helpers', () => {
  it('reads funds and active positions without calling rate-limited unused endpoints', async () => {
    const fetchInfo = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { type } = JSON.parse(String(init?.body));
      if (type === 'clearinghouseState') {
        return Response.json({ withdrawable: '2', assetPositions: [{ position: { szi: '1' } }] });
      }
      if (type === 'spotClearinghouseState') {
        return Response.json({ balances: [{ coin: 'USDC', total: '4', hold: '1' }] });
      }
      return new Response(null, { status: 429 });
    });
    try {
      const state = await readHyperliquidBurnerState('0x' + '1'.repeat(40));
      expect(state).toMatchObject({ spotAvailable: 3, withdrawable: 2 });
      expect(state.activePositions).toHaveLength(1);
      expect(fetchInfo).toHaveBeenCalledTimes(2);
    } finally {
      fetchInfo.mockRestore();
    }
  });

  it('parses deposit quote fee and estimated trading margin across minus formats', () => {
    expect(parsePerpsDepositQuote('Bridge fee -$0.33 Estimated trading margin $6.67')).toEqual({
      feeUsd: 0.33,
      estimatedMarginUsd: 6.67
    });
    expect(
      parsePerpsDepositQuote('Bridge fee −$0.41 HyperCore activation fee −$1.00 Estimated trading margin $5.59')
    ).toEqual({
      feeUsd: 0.41,
      estimatedMarginUsd: 5.59
    });
  });

  it('rejects out-of-bounds deposit quotes and accepts healthy quotes', () => {
    expect(assertPerpsDepositQuoteInBounds('Bridge fee -$0.33 Estimated trading margin $6.67')).toEqual({
      feeUsd: 0.33,
      estimatedMarginUsd: 6.67
    });
    expect(() => assertPerpsDepositQuoteInBounds('Bridge fee -$1.60 Estimated trading margin $5.40')).toThrow();
    expect(() => assertPerpsDepositQuoteInBounds('Bridge fee -$0.50 Estimated trading margin $4.20')).toThrow();
    expect(() => assertPerpsDepositQuoteInBounds('missing fields')).toThrow(/Unable to parse Perps deposit quote/);
  });

  it('parses withdraw estimated arrival and computes falsifiable return bounds', () => {
    expect(parsePerpsWithdrawEstimatedArrival('Bridge fee -$1.22 Estimated arrival (USDC) $5.40')).toBe(5.4);
    expect(parsePerpsWithdrawEstimatedArrival('unrelated text')).toBeNull();
    expect(computeMinExpectedReturnBaseUnits('6.62', 5.4)).toBe(4_320_000n);
    expect(computeMinExpectedReturnBaseUnits('6.62', null)).toBe(4_096_000n);
    expect(computeMinExpectedReturnBaseUnits('4.10', 3.1)).toBe(PERPS_MIN_RETURN_FLOOR_BASE_UNITS);
  });

  it('computes withdrawable amount leaving $0.05 dust buffer', () => {
    expect(computeWithdrawAmountUsd(6.6732, 0)).toBe('6.62');
    expect(computeWithdrawAmountUsd(5.12, 1.55)).toBe('6.62');
    expect(computeWithdrawAmountUsd(0.02, 0)).toBe('0.00');
  });

  it('renders a sanitized markdown summary with no secrets', () => {
    const md = formatPerpsNightlySummary({
      burnerAddress: '0x5678d7E9b9BAE74a3885414a1F6E14DE450AEc94',
      initialMidenUsdcxBaseUnits: '44908941',
      preWithdrawMidenUsdcxBaseUnits: '37908829',
      postWithdrawMidenUsdcxBaseUnits: '43305694',
      gainedMidenUsdcxBaseUnits: '5396865',
      minExpectedReturnBaseUnits: '4320000',
      preHlEquityUsd: 6.655,
      postHlEquityUsd: 0.0585,
      depositExecuted: true,
      reconcilerSweptAutomatically: true,
      ethOrderSize: '0.0104',
      withdrawAmountUsd: '6.62',
      withdrawCompleted: true,
      pendingNotesAfterClaim: '0',
      consumeTxId: '0xabcdef123456',
      fillsCount: 2,
      homeUiVerified: true,
      activityUiVerified: true
    });
    expect(md).toContain('### Mainnet Perps Round Trip');
    expect(md).toContain('+5.396865 USDCx');
    expect(md).toContain('0xabcdef123456');
    expect(md).not.toMatch(/seed|mnemonic|password|keyPair/i);
  });
});
