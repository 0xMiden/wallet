/** @jest-environment node */
import {
  assertMainnetSwapReverseCap,
  assertMainnetSwapReverseReceipt,
  attributedForwardProceeds,
  attributeSwapUsdtAfter,
  chooseMainnetSwapLoop,
  planMainnetSwapLoop,
  swapSearchAmounts,
  SWAP_MIN_BASE_UNITS,
  realizedSwapLoss,
  type SwapHolding,
  type SwapLoopCandidate
} from '../playwright/e2e/helpers/mainnet-swap-plan';

const holding = (faucetId: string, balance = 10_000_000n): SwapHolding => ({
  faucetId,
  symbol: faucetId,
  decimals: 6,
  balance,
  usdMicros: 1_000_000n
});
const candidate = (): SwapLoopCandidate => {
  const a = holding('a');
  const b = holding('b');
  return {
    forward: {
      offered: a,
      requested: b,
      offer: 1_010_000n,
      minimumReceive: 1_009_000n,
      full: true,
      settlementsRunning: true
    },
    reverse: {
      offered: b,
      requested: a,
      offer: 1_009_000n,
      minimumReceive: 1_008_000n,
      full: true,
      settlementsRunning: true
    },
    native: holding('fee'),
    baseFee: 1n,
    recoveryTxs: 2n
  };
};

describe('realized swap loss', () => {
  it('counts native intermediate fees only once, including their effect on returned principal', () => {
    expect(
      realizedSwapLoss([
        { before: holding('a'), after: 9_998_000n },
        { before: holding('b'), after: 9_999_940n },
        { before: holding('b'), after: 9_999_940n }
      ])
    ).toBe(2_060n);
  });
  it('counts a native offered asset once even though it is also the fee holding', () => {
    expect(
      realizedSwapLoss([
        { before: holding('a'), after: 9_998_000n },
        { before: holding('b'), after: 10_000_000n },
        { before: holding('a'), after: 9_998_000n }
      ])
    ).toBe(2_000n);
  });
});

describe('nightly swap cost gate', () => {
  it('budgets six transactions and retains tomorrow plus recovery headroom', () => {
    expect(planMainnetSwapLoop(candidate())).toMatchObject({ worstCaseLossUsdMicros: 2_180n, nativeReserve: 360n });
  });
  it('accepts the exact $2 boundary and rejects one micro-dollar over it', () => {
    const c = candidate();
    c.forward.offer = 3_000_000n;
    c.forward.minimumReceive = 2_000_000n;
    c.reverse.offer = 2_000_000n;
    c.reverse.minimumReceive = 1_000_180n;
    expect(planMainnetSwapLoop(c).worstCaseLossUsdMicros).toBe(2_000_000n);
    c.reverse.minimumReceive--;
    expect(() => planMainnetSwapLoop(c)).toThrow(/cap/);
  });
  it('rejects forward proceeds below the return minimum even with existing B funds', () => {
    const c = candidate();
    c.forward.minimumReceive = c.reverse.offer = 999_999n;
    expect(() => planMainnetSwapLoop(c)).toThrow(/minimum/);
  });
  it('cannot use preexisting B to fund a larger return', () => {
    const c = candidate();
    c.reverse.offer++;
    expect(() => planMainnetSwapLoop(c)).toThrow(/proceeds/);
  });
  it('adds the native offer to the reserve rather than spending tomorrow fees', () => {
    const c = candidate();
    c.native = c.forward.offered = c.reverse.requested = holding('a', 1_010_359n);
    expect(() => planMainnetSwapLoop(c)).toThrow(/reserve/);
    c.native.balance++;
    expect(planMainnetSwapLoop(c).nativeReserve).toBe(360n);
  });
  it.each(['partial', 'paused', 'wrong pair', 'unfunded', 'zero fee', 'negative', 'bad decimals', 'unpriced'])(
    'rejects %s input',
    mode => {
      const c = candidate();
      if (mode === 'partial') c.forward.full = false;
      if (mode === 'paused') c.reverse.settlementsRunning = false;
      if (mode === 'wrong pair') c.reverse.requested = holding('other');
      if (mode === 'unfunded') c.forward.offered.balance = 1n;
      if (mode === 'zero fee') c.baseFee = 0n;
      if (mode === 'negative') c.reverse.minimumReceive = -1n;
      if (mode === 'bad decimals') c.forward.offered.decimals = 13;
      if (mode === 'unpriced') c.native.usdMicros = 0n;
      expect(() => planMainnetSwapLoop(c)).toThrow();
    }
  );
  it('reserves forward create and claim fees out of native intermediate proceeds', () => {
    const c = candidate();
    c.native = c.forward.requested = c.reverse.offered = holding('b');
    c.reverse.offer = 1_008_940n;
    expect(planMainnetSwapLoop(c).worstCaseLossUsdMicros).toBe(2_120n);
    c.reverse.offer = 1_009_000n;
    expect(() => planMainnetSwapLoop(c)).toThrow(/proceeds/);
  });
  it('rounds each network fee up conservatively', () => {
    const c = candidate();
    c.native.decimals = 12;
    expect(planMainnetSwapLoop(c).worstCaseLossUsdMicros).toBe(2_006n);
  });
  it('rejects the dust-sized WBTC loop that left the return leg unquotable', () => {
    const usdc = { ...holding('usdc'), decimals: 6, usdMicros: 1_000_000n };
    const wbtc = { ...holding('wbtc'), decimals: 8, usdMicros: 57_952_000_000n };
    const c = candidate();
    c.forward = { ...c.forward, offered: usdc, requested: wbtc, offer: 1_000_549n, minimumReceive: 1_728n };
    c.reverse = { ...c.reverse, offered: wbtc, requested: usdc, offer: 1_728n, minimumReceive: 996_298n };
    expect(() => planMainnetSwapLoop(c)).toThrow(/dust/);
  });
  it('never searches amounts under the dust floor', () => {
    const wbtc = { ...holding('wbtc'), decimals: 8, usdMicros: 57_952_000_000n };
    expect(swapSearchAmounts(wbtc)).toEqual([]);
    expect(swapSearchAmounts(holding('a')).every(amount => amount >= SWAP_MIN_BASE_UNITS)).toBe(true);
  });
  it('selects the lowest loss then the lowest principal, independent of registry order', () => {
    const costly = planMainnetSwapLoop(candidate());
    const c = candidate();
    c.reverse.minimumReceive = 1_008_500n;
    const cheap = planMainnetSwapLoop(c);
    expect(chooseMainnetSwapLoop([costly, cheap])).toBe(cheap);
    expect(chooseMainnetSwapLoop([])).toBeUndefined();
  });
  it('searches only bounded near-minimum amounts, never exceeding balance or $2 principal', () => {
    expect(swapSearchAmounts(holding('a'))).toEqual([
      1_000_000n,
      1_010_000n,
      1_020_000n,
      1_050_000n,
      1_100_000n,
      1_250_000n,
      1_500_000n,
      2_000_000n
    ]);
    expect(swapSearchAmounts(holding('a', 1_015_000n))).toEqual([1_000_000n, 1_010_000n]);
  });
});

describe('reverse swap loss and receipt guards', () => {
  it('caps attributed forward proceeds against concurrent inbound deposits', () => {
    expect(attributedForwardProceeds(1_050_000n, 1_000_000n)).toBe(1_050_000n);
    expect(attributedForwardProceeds(2_000_001n, 1_000_000n)).toBe(1_000_000n);
    expect(() => attributedForwardProceeds(999_999n, 1_000_000n)).toThrow(/below minimum/);
  });

  it('refuses a degraded reverse quote above the $2 loss cap before submitting', () => {
    const usdcx = holding('usdcx', 10_000_000n);
    const usdt = holding('usdt', 10_000_000n);
    expect(
      assertMainnetSwapReverseCap({
        forwardOffer: { ...usdcx, amount: 3_000_000n },
        reverseOffer: { ...usdt, amount: 2_990_000n },
        reverseMinimumReceive: 1_000_180n,
        native: usdcx,
        baseFee: 1n,
        recoveryTxs: 2n
      })
    ).toBe(2_000_000n);
    expect(() =>
      assertMainnetSwapReverseCap({
        forwardOffer: { ...usdcx, amount: 3_000_000n },
        reverseOffer: { ...usdt, amount: 2_990_000n },
        reverseMinimumReceive: 1_000_179n,
        native: usdcx,
        baseFee: 1n,
        recoveryTxs: 2n
      })
    ).toThrow(/cap/);
    // Concurrent inbound USDT inflating reverseOffer up to 2x forward minimum cannot burn past $2.
    expect(() =>
      assertMainnetSwapReverseCap({
        forwardOffer: { ...usdcx, amount: 2_000_000n },
        reverseOffer: { ...usdt, amount: 3_960_000n },
        reverseMinimumReceive: 100_000n,
        native: usdcx,
        baseFee: 1n,
        recoveryTxs: 2n
      })
    ).toThrow(/cap/);
    expect(() =>
      assertMainnetSwapReverseCap({
        forwardOffer: { ...usdcx, amount: 0n },
        reverseOffer: { ...usdt, amount: 1_000_000n },
        reverseMinimumReceive: 1_000_000n,
        native: usdcx,
        baseFee: 1n,
        recoveryTxs: 2n
      })
    ).toThrow(/principal/);
  });

  it('fails a $1 round trip when reverse USDCx proceeds never arrive or a forward deposit masks a missing reverse receipt', () => {
    expect(() =>
      assertMainnetSwapReverseReceipt({
        usdcxBefore: 10_000_000n,
        usdcxAfterForward: 8_999_940n,
        usdcxAfter: 8_999_940n,
        principal: 1_000_000n,
        roundTripFeeBudget: 180n,
        reverseFeeReserve: 60n,
        reverseMinimumReceive: 995_000n
      })
    ).toThrow(/reverse floor/);
    // Unrelated 1_000_000n USDCx deposit swept during the forward leg cannot mask a missing reverse receipt.
    expect(() =>
      assertMainnetSwapReverseReceipt({
        usdcxBefore: 10_000_000n,
        usdcxAfterForward: 9_999_940n,
        usdcxAfter: 9_999_940n,
        principal: 1_000_000n,
        roundTripFeeBudget: 180n,
        reverseFeeReserve: 60n,
        reverseMinimumReceive: 995_000n
      })
    ).toThrow(/reverse floor/);
    // When reverseFloor passes due to a large forward debit, roundTripFloor still catches the overall shortfall.
    expect(() =>
      assertMainnetSwapReverseReceipt({
        usdcxBefore: 10_000_000n,
        usdcxAfterForward: 8_999_000n,
        usdcxAfter: 9_993_940n,
        principal: 1_000_000n,
        roundTripFeeBudget: 180n,
        reverseFeeReserve: 60n,
        reverseMinimumReceive: 995_000n
      })
    ).toThrow(/expected floor/);
    expect(() =>
      assertMainnetSwapReverseReceipt({
        usdcxBefore: 10_000_000n,
        usdcxAfterForward: 8_999_940n,
        usdcxAfter: 9_994_880n,
        principal: 1_000_000n,
        roundTripFeeBudget: 180n,
        reverseFeeReserve: 60n,
        reverseMinimumReceive: 995_000n
      })
    ).not.toThrow();
  });

  it('excludes excess concurrent inbound USDT deposits via attributeSwapUsdtAfter', () => {
    expect(attributeSwapUsdtAfter(5_100_000n, 5_000_000n)).toBe(100_000n);
    expect(attributeSwapUsdtAfter(100_000n, 5_000_000n)).toBe(0n);
    expect(
      realizedSwapLoss([
        { before: holding('usdcx', 10_000_000n), after: 7_500_000n },
        { before: holding('usdt', 100_000n), after: attributeSwapUsdtAfter(5_100_000n, 5_000_000n) }
      ])
    ).toBe(2_500_000n);
  });
});
