import type { Address } from 'viem';

import {
  isOutcomeAssetId,
  parseFeeRateTenthsOfBps,
  validatePredictionsL1Action,
  validatePredictionsUserAction
} from './sign-rules';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const OTHER: Address = '0x2222222222222222222222222222222222222222';
const BUILDER: Address = '0x3333333333333333333333333333333333333333';
const SPOT_USDC_TOKEN_ID = '0x6d1e7cde53ba9467b783cb7c530ce054';

describe('isOutcomeAssetId', () => {
  it('accepts valid HIP-4 outcome asset IDs (>= 100_000_000, side 0 or 1)', () => {
    expect(isOutcomeAssetId(100_000_000)).toBe(true);
    expect(isOutcomeAssetId(100_000_001)).toBe(true);
    expect(isOutcomeAssetId(100_000_120)).toBe(true);
    expect(isOutcomeAssetId(100_000_121)).toBe(true);
  });

  it('rejects perp/spot asset IDs and invalid side digits', () => {
    expect(isOutcomeAssetId(0)).toBe(false);
    expect(isOutcomeAssetId(99_999_999)).toBe(false);
    expect(isOutcomeAssetId(100_000_002)).toBe(false);
    expect(isOutcomeAssetId(100_000_009)).toBe(false);
    expect(isOutcomeAssetId(100_000_000.5)).toBe(false);
  });
});

describe('validatePredictionsL1Action', () => {
  const validBuyOrder = {
    type: 'order',
    orders: [
      {
        a: 100_000_050,
        b: true,
        p: '0.625',
        s: '10',
        r: false,
        t: { limit: { tif: 'Gtc' } },
        c: `0x${'ab'.repeat(16)}`
      }
    ],
    grouping: 'na',
    builder: { b: BUILDER, f: 10 }
  };

  const validSellOrder = {
    type: 'order',
    orders: [
      {
        a: 100_000_050,
        b: false,
        p: '0.6',
        s: '5',
        r: false,
        t: { limit: { tif: 'Ioc' } }
      }
    ],
    grouping: 'na'
  };

  it('accepts valid HIP-4 buy/sell orders and cancels when trading is enabled', () => {
    expect(
      validatePredictionsL1Action(validBuyOrder, { closeOnly: false, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 })
    ).toEqual({ ok: true });
    expect(validatePredictionsL1Action(validSellOrder, { closeOnly: false })).toEqual({ ok: true });
    expect(
      validatePredictionsL1Action({ type: 'cancel', cancels: [{ a: 100_000_050, o: 7 }] }, { closeOnly: false })
    ).toEqual({ ok: true });
  });

  it('rejects disallowed cancelByCloid and scheduleCancel L1 actions', () => {
    expect(
      validatePredictionsL1Action(
        { type: 'cancelByCloid', cancels: [{ asset: 100_000_051, cloid: `0x${'aa'.repeat(16)}` }] },
        { closeOnly: true }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action({ type: 'scheduleCancel', time: 1_800_000_000_000 }, { closeOnly: true }).ok
    ).toBe(false);
  });

  it('rejects perp/leverage/vault actions, non-HIP4 asset IDs, reduceOnly=true, and bad price/size formats', () => {
    expect(
      validatePredictionsL1Action(
        { type: 'updateLeverage', asset: 0, isCross: true, leverage: 2 },
        { closeOnly: false }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(
        { type: 'updateIsolatedMargin', asset: 0, isBuy: true, ntli: 100 },
        { closeOnly: false }
      ).ok
    ).toBe(false);
    expect(validatePredictionsL1Action({ ...validSellOrder, vaultAddress: OTHER }, { closeOnly: false }).ok).toBe(
      false
    );
    expect(validatePredictionsL1Action({ ...validSellOrder, grouping: 'normalTpsl' }, { closeOnly: false }).ok).toBe(
      false
    );

    for (const badOrder of [
      { ...validSellOrder.orders[0], a: 0 },
      { ...validSellOrder.orders[0], a: 100_000_002 },
      { ...validSellOrder.orders[0], r: true },
      { ...validSellOrder.orders[0], p: '0' },
      { ...validSellOrder.orders[0], p: '1' },
      { ...validSellOrder.orders[0], p: '0.50' },
      { ...validSellOrder.orders[0], p: '0.123456' },
      { ...validSellOrder.orders[0], s: '0' },
      { ...validSellOrder.orders[0], s: '1.5' },
      { ...validSellOrder.orders[0], t: { trigger: { isMarket: true, triggerPx: '0.5', tpsl: 'tp' } } },
      { ...validSellOrder.orders[0], t: { limit: { tif: 'Gtc', extra: 1 } } }
    ]) {
      expect(
        validatePredictionsL1Action({ type: 'order', orders: [badOrder], grouping: 'na' }, { closeOnly: false }).ok
      ).toBe(false);
    }
  });

  it('enforces Close-Only sell-only and builder-free invariants', () => {
    expect(
      validatePredictionsL1Action(validBuyOrder, { closeOnly: true, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 }).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(
        { ...validSellOrder, builder: { b: BUILDER, f: 10 } },
        { closeOnly: true, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(
        { ...validSellOrder, builder: { b: BUILDER, f: 10 } },
        { closeOnly: false, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(validBuyOrder, {
        closeOnly: false,
        allowedBuilder: BUILDER,
        maxBuilderFeeBps: undefined
      }).ok
    ).toBe(false);
    expect(validatePredictionsL1Action(validSellOrder, { closeOnly: true }).ok).toBe(true);
  });
});

describe('validatePredictionsUserAction & tenths-of-bps precision', () => {
  it('enforces self-withdraw destination and allows both usdClassTransfer directions in Close-Only', () => {
    expect(
      validatePredictionsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: BURNER,
          amount: '15',
          time: 1
        },
        {
          network: 'mainnet',
          closeOnly: true,
          burnerAddress: BURNER,
          spotUsdcTokenId: SPOT_USDC_TOKEN_ID,
          maxBuilderFeeBps: 1
        }
      ).ok
    ).toBe(true);

    expect(
      validatePredictionsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: OTHER,
          amount: '15',
          time: 1
        },
        {
          network: 'mainnet',
          closeOnly: true,
          burnerAddress: BURNER,
          spotUsdcTokenId: SPOT_USDC_TOKEN_ID,
          maxBuilderFeeBps: 1
        }
      ).ok
    ).toBe(false);

    expect(
      validatePredictionsUserAction(
        {
          type: 'usdClassTransfer',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          amount: '10',
          toPerp: true,
          nonce: 1
        },
        { network: 'mainnet', closeOnly: true, burnerAddress: BURNER, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(true);
  });

  it('fails closed on spotSend without configured spotUsdcTokenId and enforces exact token match', () => {
    const spotPayload = {
      type: 'spotSend' as const,
      hyperliquidChain: 'Mainnet' as const,
      signatureChainId: '0x66eee' as const,
      destination: OTHER,
      token: `USDC:${SPOT_USDC_TOKEN_ID}`,
      amount: '12.5',
      time: 1
    };

    expect(
      validatePredictionsUserAction(spotPayload, {
        network: 'mainnet',
        closeOnly: true,
        burnerAddress: BURNER,
        spotUsdcTokenId: undefined,
        maxBuilderFeeBps: 0
      }).ok
    ).toBe(false);

    expect(
      validatePredictionsUserAction(
        { ...spotPayload, token: 'USDC:0xeb62eee3685fc4c43992febcd9e75443' },
        {
          network: 'mainnet',
          closeOnly: true,
          burnerAddress: BURNER,
          spotUsdcTokenId: SPOT_USDC_TOKEN_ID,
          maxBuilderFeeBps: 0
        }
      ).ok
    ).toBe(false);

    expect(
      validatePredictionsUserAction(spotPayload, {
        network: 'mainnet',
        closeOnly: true,
        burnerAddress: BURNER,
        spotUsdcTokenId: SPOT_USDC_TOKEN_ID,
        maxBuilderFeeBps: 0
      }).ok
    ).toBe(true);
  });

  it('rejects cross-network hyperliquidChain and disallowed signatureChainId in user actions', () => {
    expect(
      validatePredictionsUserAction(
        {
          type: 'usdClassTransfer',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          amount: '10',
          toPerp: true,
          nonce: 1
        },
        { network: 'testnet', closeOnly: false, burnerAddress: BURNER, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsUserAction(
        {
          type: 'usdClassTransfer',
          hyperliquidChain: 'Testnet',
          signatureChainId: '0xa4b1',
          amount: '10',
          toPerp: true,
          nonce: 1
        },
        { network: 'testnet', closeOnly: false, burnerAddress: BURNER, maxBuilderFeeBps: 0 }
      ).ok
    ).toBe(false);
  });

  it('validates approveBuilderFee using exact integer tenths-of-bps math and rejects rounding bypasses', () => {
    expect(parseFeeRateTenthsOfBps('0%')).toBe(0);
    expect(parseFeeRateTenthsOfBps('0.01%')).toBe(10);
    expect(parseFeeRateTenthsOfBps('0.005%')).toBe(5);
    expect(parseFeeRateTenthsOfBps('0.0101%')).toBeNull();
    expect(parseFeeRateTenthsOfBps('-0.01%')).toBeNull();

    expect(
      validatePredictionsUserAction(
        {
          type: 'approveBuilderFee',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          builder: BUILDER,
          maxFeeRate: '0.01%',
          nonce: 1
        },
        { network: 'mainnet', closeOnly: false, burnerAddress: BURNER, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(true);

    expect(
      validatePredictionsUserAction(
        {
          type: 'approveBuilderFee',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          builder: BUILDER,
          maxFeeRate: '0.011%',
          nonce: 1
        },
        { network: 'mainnet', closeOnly: false, burnerAddress: BURNER, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);

    expect(
      validatePredictionsUserAction(
        {
          type: 'approveBuilderFee',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          builder: BUILDER,
          maxFeeRate: '0%',
          nonce: 1
        },
        { network: 'mainnet', closeOnly: true, burnerAddress: BURNER, allowedBuilder: BUILDER, maxBuilderFeeBps: 10 }
      ).ok
    ).toBe(false);

    expect(
      validatePredictionsUserAction(
        {
          type: 'approveAgent',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          agentAddress: BURNER,
          agentName: 'x',
          nonce: 1
        },
        { network: 'mainnet', closeOnly: false, burnerAddress: BURNER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
  });

  it('rejects malformed L1 orders, cancels, and user action fields across every validation guard', () => {
    expect(validatePredictionsL1Action(null, { closeOnly: false }).ok).toBe(false);
    expect(validatePredictionsL1Action({ type: 'order', grouping: 'na', orders: [] }, { closeOnly: false }).ok).toBe(
      false
    );
    expect(
      validatePredictionsL1Action({ type: 'order', grouping: 'na', orders: [null] }, { closeOnly: false }).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(
        {
          type: 'order',
          grouping: 'na',
          orders: [{ a: 100_000_050, b: 'yes', r: false, p: '0.5', s: '1', t: { limit: { tif: 'Gtc' } } }]
        },
        { closeOnly: false }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(
        {
          type: 'order',
          grouping: 'na',
          orders: [{ a: 100_000_050, b: true, r: false, p: '0.5', s: '1', t: { market: {} } }]
        },
        { closeOnly: false }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(
        {
          type: 'order',
          grouping: 'na',
          orders: [{ a: 100_000_050, b: true, r: false, p: '0.5', s: '1', t: { limit: { tif: 'Gtc' } }, c: 'bad' }]
        },
        { closeOnly: false }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(
        {
          type: 'order',
          grouping: 'na',
          orders: [{ a: 100_000_050, b: true, r: false, p: '0.5', s: '1', t: { limit: { tif: 'Gtc' } } }],
          builder: 'bad'
        },
        { closeOnly: false, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(
        {
          type: 'order',
          grouping: 'na',
          orders: [{ a: 100_000_050, b: true, r: false, p: '0.5', s: '1', t: { limit: { tif: 'Gtc' } } }],
          builder: { b: OTHER, f: 1 }
        },
        { closeOnly: false, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsL1Action(
        {
          type: 'order',
          grouping: 'na',
          orders: [{ a: 100_000_050, b: true, r: false, p: '0.5', s: '1', t: { limit: { tif: 'Gtc' } } }],
          builder: { b: BUILDER, f: 99 }
        },
        { closeOnly: false, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(validatePredictionsL1Action({ type: 'cancel', cancels: [] }, { closeOnly: false }).ok).toBe(false);
    expect(validatePredictionsL1Action({ type: 'cancel', cancels: [{ a: 10, o: -1 }] }, { closeOnly: false }).ok).toBe(
      false
    );

    expect(
      validatePredictionsUserAction(
        {
          type: 'usdClassTransfer',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          amount: 'bad',
          toPerp: false,
          nonce: 1
        },
        { network: 'mainnet', closeOnly: false, burnerAddress: BURNER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: 'bad' as Address,
          amount: '5',
          time: 1
        },
        { network: 'mainnet', closeOnly: false, burnerAddress: BURNER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsUserAction(
        {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: BURNER,
          amount: '0',
          time: 1
        },
        { network: 'mainnet', closeOnly: false, burnerAddress: BURNER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsUserAction(
        {
          type: 'spotSend',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          destination: 'bad' as Address,
          token: `USDC:${SPOT_USDC_TOKEN_ID}`,
          amount: '5',
          time: 1
        },
        {
          network: 'mainnet',
          closeOnly: false,
          burnerAddress: BURNER,
          spotUsdcTokenId: SPOT_USDC_TOKEN_ID,
          maxBuilderFeeBps: 1
        }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsUserAction(
        {
          type: 'approveBuilderFee',
          hyperliquidChain: 'Mainnet',
          signatureChainId: '0x66eee',
          builder: OTHER,
          maxFeeRate: '0.01%',
          nonce: 1
        },
        { network: 'mainnet', closeOnly: false, burnerAddress: BURNER, allowedBuilder: BUILDER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);
    expect(
      validatePredictionsUserAction(
        { type: 'unknown' } as unknown as Parameters<typeof validatePredictionsUserAction>[0],
        { network: 'mainnet', closeOnly: false, burnerAddress: BURNER, maxBuilderFeeBps: 1 }
      ).ok
    ).toBe(false);

    // Zero or discounted builder tenths: f: 0 must be omitted rather than accepted.
    expect(
      validatePredictionsL1Action(
        {
          type: 'order',
          orders: [
            {
              a: 100_000_050,
              b: true,
              p: '0.5',
              s: '10',
              r: false,
              t: { limit: { tif: 'Gtc' } },
              c: `0x${'ab'.repeat(16)}`
            }
          ],
          grouping: 'na',
          builder: { b: BUILDER, f: 0 }
        },
        { closeOnly: false, allowedBuilder: BUILDER, maxBuilderFeeBps: 5 }
      ).ok
    ).toBe(false);

    // Non-finite or negative maxBuilderFeeBps fails closed on approveBuilderFee.
    for (const badCap of [NaN, -1, undefined]) {
      expect(
        validatePredictionsUserAction(
          {
            type: 'approveBuilderFee',
            hyperliquidChain: 'Mainnet',
            signatureChainId: '0x66eee',
            builder: BUILDER,
            maxFeeRate: '0.01%',
            nonce: 1
          },
          {
            network: 'mainnet',
            closeOnly: false,
            burnerAddress: BURNER,
            allowedBuilder: BUILDER,
            maxBuilderFeeBps: badCap as unknown as number
          }
        ).ok
      ).toBe(false);
    }
  });
});
