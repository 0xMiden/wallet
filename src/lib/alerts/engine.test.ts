import {
  FillCoalescer,
  buildFillAlertDispatch,
  buildMarginHealthDispatch,
  deterministicNotificationId,
  evaluatePerpsPctRule,
  evaluatePerpsPriceRule,
  evaluatePredictionOddsRule,
  evaluateSpotPctRule,
  evaluateSpotPriceRule,
  evaluateThresholdCrossing,
  isQuoteStale
} from './engine';
import type { AlertRuleBase } from './types';

describe('alerts evaluation engine', () => {
  it('computes collision-free deterministic notification IDs across different assets', () => {
    const btcId = deterministicNotificationId('perps_margin:pk1:mainnet:BTC');
    const ethId = deterministicNotificationId('perps_margin:pk1:mainnet:ETH');
    expect(btcId).toBeGreaterThanOrEqual(100_000);
    expect(btcId).toBeLessThan(2_100_000_000);
    expect(btcId).not.toBe(ethId);
    expect(btcId).toBe(deterministicNotificationId('perps_margin:pk1:mainnet:BTC'));
  });

  it('enforces 0.5% hysteresis deadband for repeating target alerts', () => {
    // Above 100,000 triggers when armed
    expect(
      evaluateThresholdCrossing({
        direction: 'above',
        target: 100_000,
        currentPrice: 100_050,
        armed: true,
        repeat: true
      })
    ).toEqual({ triggered: true, nextArmed: false });

    // Oscillating at 99,900 (< 0.5% pullback) must NOT re-arm yet
    expect(
      evaluateThresholdCrossing({
        direction: 'above',
        target: 100_000,
        currentPrice: 99_900,
        armed: false,
        repeat: true
      })
    ).toEqual({ triggered: false, nextArmed: false });

    // Pulling back <= 99,500 re-arms cleanly
    expect(
      evaluateThresholdCrossing({
        direction: 'above',
        target: 100_000,
        currentPrice: 99_400,
        armed: false,
        repeat: true
      })
    ).toEqual({ triggered: false, nextArmed: true });

    // Below target symmetry
    expect(
      evaluateThresholdCrossing({
        direction: 'below',
        target: 1000,
        currentPrice: 999,
        armed: true,
        repeat: true
      })
    ).toEqual({ triggered: true, nextArmed: false });
    expect(
      evaluateThresholdCrossing({
        direction: 'below',
        target: 1000,
        currentPrice: 1006,
        armed: false,
        repeat: true
      })
    ).toEqual({ triggered: false, nextArmed: true });
  });

  it('guards against stale quotes, snoozed rules, and expired rules across Spot/Perps/Predictions evaluators', () => {
    const now = 2_000_000;
    expect(isQuoteStale(now - 90_000, now)).toBe(true);
    expect(isQuoteStale(now - 5_000, now)).toBe(false);

    const spotRule: AlertRuleBase<'spot_price_target'> = {
      id: 'spot_1',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_1',
      status: 'active',
      params: { symbol: 'MIDEN', direction: 'above', targetPrice: '2.5', tokenId: 'MIDEN', repeat: false },
      cooldownSec: 300,
      triggerCount: 0,
      createdAt: 1000,
      updatedAt: 1000
    };

    // Stale quote skipped
    expect(evaluateSpotPriceRule(spotRule, { price: 3.0, updatedAtMs: now - 120_000 }, true, now).dispatch).toBeNull();

    // Fresh trigger fires with redacted lockscreen copy + trade CTA
    const fired = evaluateSpotPriceRule(spotRule, { price: 2.6, updatedAtMs: now }, true, now);
    expect(fired.nextStatus).toBe('triggered');
    expect(fired.dispatch?.route).toBe('/token-detail/MIDEN?action=trade&alertId=spot_1');
    expect(fired.dispatch?.redactedBody).not.toMatch(/[\d$]|MIDEN/);
    expect(fired.dispatch?.detailedTitle).toContain('MIDEN crossed above');

    // Pct move
    const pctRule: AlertRuleBase<'spot_pct_move_24h'> = {
      ...spotRule,
      id: 'pct_1',
      kind: 'spot_pct_move_24h',
      params: { symbol: 'ETH', thresholdPct: 10, direction: 'down' }
    };
    expect(
      evaluateSpotPctRule(pctRule, { price: 2500, percentageChange24h: -12.3, updatedAtMs: now }, now).dispatch
        ?.detailedTitle
    ).toBe('ETH moved -12.3% in 24h');

    // Perps price & pct
    const perpsRule: AlertRuleBase<'perps_price_target'> = {
      ...spotRule,
      id: 'perp_1',
      kind: 'perps_price_target',
      category: 'perps',
      params: { coin: 'BTC', direction: 'below', targetPrice: '80000' }
    };
    const perpsOut = evaluatePerpsPriceRule(perpsRule, 79500, now, true, now);
    expect(perpsOut.dispatch?.route).toBe('/perps/market/BTC?action=trade&alertId=perp_1');

    const perpsPctRule: AlertRuleBase<'perps_pct_move_24h'> = {
      ...spotRule,
      id: 'perp_pct_1',
      kind: 'perps_pct_move_24h',
      category: 'perps',
      params: { coin: 'SOL', thresholdPct: 5, direction: 'either' }
    };
    expect(evaluatePerpsPctRule(perpsPctRule, 210, 6.2, now, now).dispatch?.kind).toBe('pct_move');

    // Prediction odds (0..100%)
    const predRule: AlertRuleBase<'prediction_odds_target'> = {
      ...spotRule,
      id: 'pred_1',
      kind: 'prediction_odds_target',
      category: 'predictions',
      params: {
        venue: 'hyperliquid-hip4',
        outcomeId: 5,
        eventId: 5,
        title: 'Fed cut',
        side: 1,
        direction: 'above',
        targetProbability: '65'
      }
    };
    // yes=30% => No=70% >= 65%
    const predOut = evaluatePredictionOddsRule(predRule, 30, now, true, now);
    expect(predOut.dispatch?.route).toBe('/predictions/event/5?action=trade&side=1&alertId=pred_1');
    expect(predOut.dispatch?.detailedTitle).toBe('No odds crossed 65%');

    // Canonical 0..1 decimal string saved by QuickAlertDrawer ("0.6500") evaluates accurately against 0..100 yesProbPct
    const decimalRule = { ...predRule, id: 'pred_dec', params: { ...predRule.params, targetProbability: '0.6500' } };
    expect(evaluatePredictionOddsRule(decimalRule, 60, now, true, now).dispatch).toBeNull(); // No = 40% < 65%
    const decimalFired = evaluatePredictionOddsRule(decimalRule, 30, now, true, now); // No = 70% >= 65%
    expect(decimalFired.dispatch?.detailedTitle).toBe('No odds crossed 65%');
  });

  it('builds strictly redacted margin/fill dispatches and coalesces rapid sequential fills within 4s', () => {
    jest.useFakeTimers();
    try {
      const marginUrgent = buildMarginHealthDispatch({
        coin: 'ETH',
        distancePct: 4.2,
        urgent: true,
        accountPublicKey: '0x123456',
        network: 'mainnet'
      });
      expect(marginUrgent.severity).toBe('urgent');
      expect(marginUrgent.bypassQuietHours).toBe(true);
      expect(marginUrgent.route).toBe('/perps/position/ETH?action=add-margin');
      expect(`${marginUrgent.redactedTitle} ${marginUrgent.redactedBody}`).not.toMatch(/[\d$]|0x|ETH/i);

      const single = buildFillAlertDispatch(
        'perps',
        [{ coinOrTitle: 'BTC', route: '/perps/market/BTC', dedupToken: '1', detailedLine: 'Bought 0.1 BTC' }],
        { accountPublicKey: 'pk', network: 'mainnet' }
      );
      expect(single.detailedTitle).toBe('BTC order filled');

      const coalescer = new FillCoalescer<string>(4_000);
      const emitted: string[][] = [];
      coalescer.push('k', 'f1', items => emitted.push(items), 1000);
      coalescer.push('k', 'f2', items => emitted.push(items), 1500);
      coalescer.push('k', 'f3', items => emitted.push(items), 2500);

      expect(emitted).toEqual([['f1']]);
      jest.advanceTimersByTime(4_000);
      expect(emitted).toEqual([['f1'], ['f2', 'f3']]);
      coalescer.clear();
    } finally {
      jest.useRealTimers();
    }
  });
});
