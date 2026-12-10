/** @jest-environment node */
import {
  assertPredictionsDepositQuoteInBounds,
  computePredictionsMinExpectedReturnBaseUnits,
  computePredictionsWithdrawAmountUsd,
  formatPredictionsNightlySummary,
  parsePredictionsDepositQuote,
  parsePredictionsWithdrawEstimatedReceived,
  PREDICTIONS_MIN_RETURN_FLOOR_BASE_UNITS,
  readHyperliquidPredictionsBurnerState,
  selectLiquidHip4Outcome
} from './mainnet-predictions';

describe('mainnet predictions E2E helpers', () => {
  it('reads withdrawable funds without calling rate-limited unused endpoints', async () => {
    const fetchInfo = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { type } = JSON.parse(String(init?.body));
      if (type === 'clearinghouseState') return Response.json({ withdrawable: '0' });
      if (type === 'spotClearinghouseState') {
        return Response.json({ balances: [{ coin: 'USDC', total: '14.67', hold: '0' }] });
      }
      return new Response(null, { status: 429 });
    });
    try {
      await expect(readHyperliquidPredictionsBurnerState('0x' + '1'.repeat(40))).resolves.toMatchObject({
        spotAvailable: 14.67,
        activeHoldings: []
      });
      expect(fetchInfo).toHaveBeenCalledTimes(2);
    } finally {
      fetchInfo.mockRestore();
    }
  });

  it('parses deposit quote fee, optional activation fee, and Spot USDC credit across minus formats', () => {
    expect(parsePredictionsDepositQuote('Estimated fee -$0.33 Spot USDC credit $14.67')).toEqual({
      feeUsd: 0.33,
      activationFeeUsd: null,
      estimatedSpotCreditUsd: 14.67
    });
    expect(
      parsePredictionsDepositQuote('Estimated fee −$0.41 Account activation fee −$1.00 Spot USDC credit $13.59')
    ).toEqual({
      feeUsd: 0.41,
      activationFeeUsd: 1,
      estimatedSpotCreditUsd: 13.59
    });
  });

  it('rejects out-of-bounds deposit quotes and accepts healthy quotes', () => {
    expect(
      assertPredictionsDepositQuoteInBounds(
        'Estimated fee -$0.41 Account activation fee -$1.00 Spot USDC credit $13.59'
      )
    ).toEqual({
      feeUsd: 0.41,
      activationFeeUsd: 1,
      estimatedSpotCreditUsd: 13.59
    });
    expect(() => assertPredictionsDepositQuoteInBounds('Estimated fee -$2.10 Spot USDC credit $12.90')).toThrow();
    expect(() => assertPredictionsDepositQuoteInBounds('Estimated fee -$0.50 Spot USDC credit $11.90')).toThrow();
    expect(() => assertPredictionsDepositQuoteInBounds('missing fields')).toThrow(
      /Unable to parse Predictions deposit quote/
    );
  });

  it('parses withdraw estimated received and computes falsifiable return bounds', () => {
    expect(parsePredictionsWithdrawEstimatedReceived('Estimated fee -$1.22 Estimated received $12.10')).toBe(12.1);
    expect(parsePredictionsWithdrawEstimatedReceived('unrelated text')).toBeNull();
    expect(computePredictionsMinExpectedReturnBaseUnits('13.32', 12.1)).toBe(9_680_000n);
    expect(computePredictionsMinExpectedReturnBaseUnits('13.32', null)).toBe(9_456_000n);
    expect(computePredictionsMinExpectedReturnBaseUnits('8.10', 7.0)).toBe(PREDICTIONS_MIN_RETURN_FLOOR_BASE_UNITS);
  });

  it('computes withdrawable Spot amount leaving $0.05 dust buffer', () => {
    expect(computePredictionsWithdrawAmountUsd(13.594, 0)).toBe('13.54');
    expect(computePredictionsWithdrawAmountUsd(11.12, 2.47)).toBe('13.54');
    expect(computePredictionsWithdrawAmountUsd(0.02, 0)).toBe('0.00');
  });

  it('selects standalone tight-spread liquid HIP-4 outcome over wide or shallow candidates', async () => {
    const infoFn = jest.fn(async (body: Record<string, unknown>) => {
      if (body.type === 'outcomeMeta') {
        return {
          questions: [{ question: 7, outcomes: [101, 102] }],
          outcomes: [
            { outcome: 101, quoteToken: 'USDC', question: 7 },
            { outcome: 102, quoteToken: 'USDC', question: 7 },
            { outcome: 201, quoteToken: 'USDC', settled: true },
            { outcome: 301, quoteToken: 'USDC' },
            { outcome: 401, quoteToken: 'USDC' }
          ]
        };
      }
      if (body.type === 'allMids') {
        return { '#1010': '0.50', '#1020': '0.50', '#2010': '0.50', '#3010': '0.55', '#4010': '0.51' };
      }
      if (body.type === 'l2Book') {
        if (body.coin === '#3010') {
          // Wide spread > 0.02 -> excluded
          return {
            levels: [[{ px: '0.50', sz: '100', n: 1 }], [{ px: '0.58', sz: '100', n: 1 }]]
          };
        }
        if (body.coin === '#4010') {
          // Tight standalone binary outcome
          return {
            levels: [[{ px: '0.508', sz: '100', n: 1 }], [{ px: '0.509', sz: '100', n: 1 }]]
          };
        }
        if (body.coin === '#1010') {
          // Grouped outcome with even zero spread, but standalone should win
          return {
            levels: [[{ px: '0.50', sz: '100', n: 1 }], [{ px: '0.501', sz: '100', n: 1 }]]
          };
        }
      }
      return {};
    });

    const selected = await selectLiquidHip4Outcome({ infoFn: infoFn as never });
    expect(selected.outcomeId).toBe(401);
    expect(selected.yesEncoding).toBe(4010);
    expect(selected.standalone).toBe(true);
    expect(selected.sharesToBuy).toBe(23);
    expect(selected.estSellNotionalUsd).toBeGreaterThanOrEqual(10.5);
  });

  it('throws diagnostic error when no HIP-4 outcome satisfies liquidity bounds', async () => {
    const infoFn = jest.fn(async (body: Record<string, unknown>) => {
      if (body.type === 'outcomeMeta') return { outcomes: [{ outcome: 500, quoteToken: 'USDC' }], questions: [] };
      if (body.type === 'allMids') return { '#5000': '0.50' };
      if (body.type === 'l2Book') return { levels: [[{ px: '0.50', sz: '5', n: 1 }], [{ px: '0.51', sz: '5', n: 1 }]] };
      return {};
    });

    await expect(selectLiquidHip4Outcome({ infoFn: infoFn as never })).rejects.toThrow(
      /No liquid HIP-4 binary outcome found/
    );
  });

  it('renders a sanitized markdown summary with no secrets', () => {
    const md = formatPredictionsNightlySummary({
      burnerAddress: '0x5678d7E9b9BAE74a3885414a1F6E14DE450AEc94',
      selectedOutcomeId: 62166,
      selectedYesEncoding: 621660,
      sharesTraded: 23,
      initialMidenUsdcxBaseUnits: '44908941',
      preWithdrawMidenUsdcxBaseUnits: '29908829',
      postWithdrawMidenUsdcxBaseUnits: '42305694',
      gainedMidenUsdcxBaseUnits: '12396865',
      minExpectedReturnBaseUnits: '9680000',
      preHlSpotUsd: 13.59,
      postHlSpotUsd: 0.052,
      depositExecuted: true,
      reconcilerSweptAutomatically: true,
      withdrawAmountUsd: '13.54',
      withdrawCompleted: true,
      pendingNotesAfterClaim: '0',
      consumeTxId: '0xabcdef123456',
      fillsCount: 2,
      homeUiVerified: true,
      activityUiVerified: true
    });
    expect(md).toContain('### Mainnet Predictions Round Trip');
    expect(md).toContain('#62166 (YES +621660)');
    expect(md).toContain('+12.396865 USDCx');
    expect(md).toContain('0xabcdef123456');
    expect(md).not.toMatch(/seed|mnemonic|password|keyPair/i);
  });
});
