import {
  FillCoalescer,
  buildFillAlertDispatch,
  buildMarginHealthDispatch,
  evaluatePerpsPctRule,
  evaluatePerpsPriceRule,
  evaluatePredictionOddsRule,
  evaluateSpotPctRule,
  evaluateSpotPriceRule,
  evaluateThresholdCrossing,
  formatAlertPrice,
  isQuoteStale,
  deterministicNotificationId
} from './engine';
import type { AlertRuleBase } from './types';

describe('alerts evaluation engine', () => {
  const thresholdTime = 2_000_000;
  const thresholdRule = {
    id: 'threshold_arm',
    network: 'mainnet',
    status: 'active',
    cooldownSec: 300,
    triggerCount: 0,
    createdAt: thresholdTime,
    updatedAt: thresholdTime
  } as const;
  const spotQuote = { price: 125, percentageChange24h: 25, updatedAtMs: thresholdTime };

  it.each(['mid', 'oracle', undefined] as const)('keeps the Perps %s Inbox quote basis-neutral', priceBasis => {
    const result = evaluatePerpsPriceRule(
      {
        ...thresholdRule,
        kind: 'perps_price_target',
        category: 'perps',
        params: { coin: 'BTC', direction: 'above', targetPrice: '100', priceBasis }
      },
      101,
      thresholdTime,
      true,
      thresholdTime
    );
    expect(result.dispatch?.detailedBody).toContain('101');
    expect(result.dispatch?.detailedBody).not.toContain('mark price');
  });

  it.each([
    [
      'spot_price',
      (armRevision: number) =>
        evaluateSpotPriceRule(
          {
            ...thresholdRule,
            armRevision,
            kind: 'spot_price_target',
            category: 'prices',
            params: { symbol: 'MIDEN', direction: 'above', targetPrice: '100' }
          },
          spotQuote,
          true,
          thresholdTime
        )
    ],
    [
      'spot_pct',
      (armRevision: number) =>
        evaluateSpotPctRule(
          {
            ...thresholdRule,
            armRevision,
            kind: 'spot_pct_move_24h',
            category: 'prices',
            params: { symbol: 'MIDEN', direction: 'up', thresholdPct: 20 }
          },
          spotQuote,
          thresholdTime
        )
    ],
    [
      'perps_price',
      (armRevision: number) =>
        evaluatePerpsPriceRule(
          {
            ...thresholdRule,
            armRevision,
            kind: 'perps_price_target',
            category: 'perps',
            params: { coin: 'BTC', direction: 'above', targetPrice: '100' }
          },
          125,
          thresholdTime,
          true,
          thresholdTime
        )
    ],
    [
      'perps_pct',
      (armRevision: number) =>
        evaluatePerpsPctRule(
          {
            ...thresholdRule,
            armRevision,
            kind: 'perps_pct_move_24h',
            category: 'perps',
            params: { coin: 'BTC', direction: 'up', thresholdPct: 20 }
          },
          125,
          25,
          thresholdTime,
          thresholdTime
        )
    ],
    [
      'prediction_odds',
      (armRevision: number) =>
        evaluatePredictionOddsRule(
          {
            ...thresholdRule,
            armRevision,
            kind: 'prediction_odds_target',
            category: 'predictions',
            params: { venue: 'hyperliquid-hip4', outcomeId: 5, side: 0, direction: 'above', targetProbability: '0.6' }
          },
          65,
          thresholdTime,
          true,
          thresholdTime
        )
    ]
  ] as const)('%s changes the dedup key on rearm while keeping the notification identity', (prefix, evaluate) => {
    const first = evaluate(3).dispatch;
    const replay = evaluate(3).dispatch;
    const rearmed = evaluate(4).dispatch;
    const entityKey = `${prefix}:threshold_arm`;
    expect(first?.entityKey).toBe(entityKey);
    expect(rearmed?.entityKey).toBe(entityKey);
    expect(replay?.dedupKey).toBe(first?.dedupKey);
    expect(rearmed?.dedupKey).not.toBe(first?.dedupKey);
  });

  it.each([
    [0, 0],
    [1, 100]
  ] as const)('crosses and rearms prediction side %s at zero odds', (side, yesPct) => {
    const now = Date.now();
    const rule: AlertRuleBase<'prediction_odds_target'> = {
      id: 'prediction_endpoint',
      kind: 'prediction_odds_target',
      category: 'predictions',
      network: 'mainnet',
      status: 'active',
      cooldownSec: 0,
      triggerCount: 0,
      createdAt: now,
      updatedAt: now,
      params: {
        venue: 'hyperliquid-hip4',
        outcomeId: 5,
        side,
        direction: 'below',
        targetProbability: '0.4',
        repeat: true
      }
    };
    const triggered = evaluatePredictionOddsRule(rule, yesPct, now, true, now);
    expect(triggered.dispatch?.kind).toBe('prediction_odds');
    expect(triggered.nextArmed).toBe(false);

    const above = { ...rule, params: { ...rule.params, direction: 'above' as const } };
    expect(evaluatePredictionOddsRule(above, yesPct, now, false, now)).toMatchObject({
      dispatch: null,
      nextArmed: true
    });
  });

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

    // Canonical mixed-case Hyperliquid coin (kPEPE) preserved in rules, routes, and titles
    const kPepePrice = evaluatePerpsPriceRule(
      { ...perpsRule, id: 'pp_kpepe', params: { coin: 'kPEPE', direction: 'above', targetPrice: '0.02' } },
      0.025,
      now,
      true,
      now
    );
    expect(kPepePrice.dispatch?.route).toBe('/perps/market/kPEPE?action=trade&alertId=pp_kpepe');
    expect(kPepePrice.dispatch?.detailedTitle).toContain('kPEPE-PERP');
    const kPepePct = evaluatePerpsPctRule(
      { ...perpsPctRule, id: 'ppct_kpepe', params: { coin: 'kPEPE', direction: 'up', thresholdPct: 5 } },
      0.025,
      8.1,
      now,
      now
    );
    expect(kPepePct.dispatch?.route).toBe('/perps/market/kPEPE?action=trade&alertId=ppct_kpepe');
    const kPepeMargin = buildMarginHealthDispatch({
      coin: 'kPEPE',
      distancePct: 4.5,
      urgent: true,
      accountPublicKey: 'pk_1',
      network: 'mainnet'
    });
    expect(kPepeMargin.route).toBe('/perps/position/kPEPE?action=add-margin');
    expect(kPepeMargin.primaryAction?.route).toBe('/perps/position/kPEPE?action=add-margin');
    expect(kPepeMargin.detailedTitle).toContain('kPEPE');
    const burnerAddress = '0x1111111111111111111111111111111111111111';
    const namedBurner = buildMarginHealthDispatch({
      coin: 'kPEPE',
      distancePct: 4.5,
      urgent: true,
      accountPublicKey: 'pk_1',
      network: 'mainnet',
      burnerAddress
    });
    expect(namedBurner.burnerAddress).toBe(burnerAddress);
    expect(namedBurner.route).toBe('/perps/position/kPEPE?action=add-margin');
    expect(namedBurner.primaryAction?.route).toBe(namedBurner.route);
    expect(
      `${namedBurner.route} ${namedBurner.redactedTitle} ${namedBurner.redactedBody} ${namedBurner.detailedTitle} ${namedBurner.detailedBody}`
    ).not.toContain(burnerAddress);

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

  it('covers all rule lifecycle, edge inputs, directions, price formatting, and FillCoalescer paths', () => {
    const now = 2_000_000;
    expect(isQuoteStale(undefined, now)).toBe(false);
    expect(isQuoteStale(0, now)).toBe(true);
    expect(isQuoteStale(Number.NaN, now)).toBe(true);

    expect(formatAlertPrice(Number.NaN)).toBe('0');
    expect(formatAlertPrice(1500.256)).toBe('1,500.26');
    expect(formatAlertPrice(12.34567)).toBe('12.3457');
    expect(formatAlertPrice(0.00123456)).toBe('0.001235');

    // Invalid threshold crossing & repeat=false unarmed
    expect(
      evaluateThresholdCrossing({ direction: 'above', target: 0, currentPrice: 100, armed: true, repeat: true })
    ).toEqual({ triggered: false, nextArmed: true });
    expect(
      evaluateThresholdCrossing({ direction: 'above', target: 100, currentPrice: 50, armed: false, repeat: false })
    ).toEqual({ triggered: false, nextArmed: false });

    const baseRule: AlertRuleBase<'spot_price_target'> = {
      id: 's1',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'testnet',
      status: 'active',
      params: { symbol: 'ETH', direction: 'below', targetPrice: '2000', repeat: true },
      cooldownSec: 60,
      triggerCount: 0,
      createdAt: 1,
      updatedAt: 1
    };

    // Expired, paused, snoozed, missing quote, below trigger without tokenId, non-crossed
    expect(evaluateSpotPriceRule({ ...baseRule, expiresAt: now - 1 }, { price: 1900 }, true, now).nextStatus).toBe(
      'expired'
    );
    expect(evaluateSpotPriceRule({ ...baseRule, status: 'paused' }, { price: 1900 }, true, now).dispatch).toBeNull();
    expect(
      evaluateSpotPriceRule({ ...baseRule, snoozedUntilMs: now + 5000 }, { price: 1900 }, true, now).dispatch
    ).toBeNull();
    expect(evaluateSpotPriceRule(baseRule, { price: 2500, updatedAtMs: now }, true, now).dispatch).toBeNull();
    const spotBelow = evaluateSpotPriceRule(baseRule, { price: 1900, updatedAtMs: now }, true, now);
    expect(spotBelow.nextStatus).toBe('active');
    expect(spotBelow.dispatch?.route).toBe('/alerts?tab=inbox');
    expect(spotBelow.dispatch?.primaryAction).toBeUndefined();
    expect(spotBelow.dispatch?.detailedTitle).toContain('dropped below');

    // Spot pct move: expired, paused, invalid threshold, up/either/no-match
    const pctBase: AlertRuleBase<'spot_pct_move_24h'> = {
      ...baseRule,
      id: 'sp1',
      kind: 'spot_pct_move_24h',
      params: { symbol: 'MIDEN', tokenId: 'MIDEN', thresholdPct: 5, direction: 'up' }
    };
    expect(
      evaluateSpotPctRule({ ...pctBase, expiresAt: now }, { price: 1, percentageChange24h: 10 }, now).nextStatus
    ).toBe('expired');
    expect(evaluateSpotPctRule(pctBase, undefined, now).dispatch).toBeNull();
    expect(
      evaluateSpotPctRule(
        { ...pctBase, params: { ...pctBase.params, thresholdPct: 0 } },
        { price: 1, percentageChange24h: 10 },
        now
      ).dispatch
    ).toBeNull();
    expect(
      evaluateSpotPctRule(pctBase, { price: 1.2, percentageChange24h: 2, updatedAtMs: now }, now).dispatch
    ).toBeNull();
    expect(
      evaluateSpotPctRule(pctBase, { price: 1.2, percentageChange24h: 6.5, updatedAtMs: now }, now).dispatch
        ?.detailedTitle
    ).toContain('+6.5%');
    const tickerMove = evaluateSpotPctRule(
      { ...pctBase, params: { ...pctBase.params, tokenId: undefined, direction: 'either' } },
      { price: 1.2, percentageChange24h: -7.5, updatedAtMs: now },
      now
    ).dispatch;
    expect(tickerMove?.route).toBe('/alerts?tab=inbox');
    expect(tickerMove?.primaryAction).toBeUndefined();

    // Perps price & pct rules
    const perpsPrice: AlertRuleBase<'perps_price_target'> = {
      ...baseRule,
      id: 'pp1',
      kind: 'perps_price_target',
      category: 'perps',
      params: { coin: 'btc', direction: 'above', targetPrice: '100000', repeat: true }
    };
    expect(evaluatePerpsPriceRule({ ...perpsPrice, expiresAt: now }, 100_001, now, true, now).nextStatus).toBe(
      'expired'
    );
    expect(evaluatePerpsPriceRule(perpsPrice, undefined, now, true, now).dispatch).toBeNull();
    expect(evaluatePerpsPriceRule(perpsPrice, 90_000, now, true, now).dispatch).toBeNull();
    expect(evaluatePerpsPriceRule(perpsPrice, 100_500, now, true, now).nextStatus).toBe('active');

    const perpsPct: AlertRuleBase<'perps_pct_move_24h'> = {
      ...baseRule,
      id: 'ppct1',
      kind: 'perps_pct_move_24h',
      category: 'perps',
      params: { coin: 'eth', thresholdPct: 5, direction: 'down' }
    };
    expect(evaluatePerpsPctRule({ ...perpsPct, expiresAt: now }, 3000, -10, now, now).nextStatus).toBe('expired');
    expect(evaluatePerpsPctRule(perpsPct, undefined, -10, now, now).dispatch).toBeNull();
    expect(
      evaluatePerpsPctRule(
        { ...perpsPct, params: { coin: 'eth', thresholdPct: 0, direction: 'up' } },
        3000,
        10,
        now,
        now
      ).dispatch
    ).toBeNull();
    expect(evaluatePerpsPctRule(perpsPct, 3000, -1, now, now).dispatch).toBeNull();
    expect(evaluatePerpsPctRule(perpsPct, 3000, -8.5, now, now).dispatch?.detailedTitle).toContain('-8.5%');
    expect(
      evaluatePerpsPctRule(
        { ...perpsPct, params: { coin: 'eth', thresholdPct: 5, direction: 'up' } },
        3000,
        8.5,
        now,
        now
      ).dispatch?.detailedTitle
    ).toContain('+8.5%');

    // Prediction odds: expired, invalid target, miss, repeat without eventId/title, side=0
    const pred: AlertRuleBase<'prediction_odds_target'> = {
      ...baseRule,
      id: 'po1',
      kind: 'prediction_odds_target',
      category: 'predictions',
      params: {
        venue: 'hyperliquid-hip4',
        outcomeId: 99,
        side: 0,
        direction: 'below',
        targetProbability: '0.4',
        repeat: true
      }
    };
    expect(evaluatePredictionOddsRule({ ...pred, expiresAt: now }, 35, now, true, now).nextStatus).toBe('expired');
    expect(evaluatePredictionOddsRule(pred, undefined, now, true, now).dispatch).toBeNull();
    expect(
      evaluatePredictionOddsRule({ ...pred, params: { ...pred.params, targetProbability: '150' } }, 35, now, true, now)
        .dispatch
    ).toBeNull();
    const predFired = evaluatePredictionOddsRule(pred, 35, now, true, now);
    expect(predFired.nextStatus).toBe('active');
    expect(predFired.dispatch?.route).toBe('/predictions/event/99?action=trade&side=0&alertId=po1');

    // Caution margin + batch prediction fills + anon scope
    const marginCaution = buildMarginHealthDispatch({
      coin: 'sol',
      distancePct: 12,
      urgent: false,
      network: 'testnet',
      cautionPct: 15,
      urgentPct: 8
    });
    expect(marginCaution.severity).toBe('caution');

    const predBatch = buildFillAlertDispatch(
      'predictions',
      [
        { coinOrTitle: 'M1', route: '/predictions/event/1', dedupToken: 'b', detailedLine: 'Line B' },
        { coinOrTitle: 'M2', route: '/predictions/event/2', dedupToken: 'a', detailedLine: 'Line A' }
      ],
      { network: 'testnet' }
    );
    expect(predBatch.bypassCooldown).toBe(true);
    expect(predBatch.route).toBe('/predictions');
    expect(predBatch.detailedTitle).toContain('2 Prediction');

    // FillCoalescer expired-window immediate re-emit & flushAll/clear edge paths
    jest.useFakeTimers();
    try {
      const coalescer = new FillCoalescer<string>(1_000);
      const out: string[][] = [];
      coalescer.push('a', '1', x => out.push(x), 100);
      coalescer.push('a', '2', x => out.push(x), 2000); // window expired with empty buffer
      coalescer.push('b', '3', x => out.push(x), 2100);
      coalescer.push('b', '4', x => out.push(x), 2200);
      coalescer.flush('missing');
      coalescer.flushAll();
      expect(out).toEqual([['1'], ['2'], ['3'], ['4']]);
      coalescer.push('c', '5', x => out.push(x), 2300);
      coalescer.push('c', '6', x => out.push(x), 2400);
      coalescer.clear('missing');
      coalescer.clear('c');
      coalescer.push('d', '7', x => out.push(x), 2500);
      coalescer.push('d', '8', x => out.push(x), 2600);
      coalescer.clear();
    } finally {
      jest.useRealTimers();
    }
  });
});

it('uses the same margin identity for one burner across casing and distinct identities for two burners', () => {
  const input = {
    coin: 'BTC',
    distancePct: 4.5,
    urgent: true,
    accountPublicKey: 'pk_1',
    network: 'mainnet'
  } as const;
  const burnerAddress = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const first = buildMarginHealthDispatch({ ...input, burnerAddress });
  const same = buildMarginHealthDispatch({
    ...input,
    burnerAddress: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  });
  const other = buildMarginHealthDispatch({
    ...input,
    burnerAddress: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  });

  expect(same).toMatchObject({ dedupKey: first.dedupKey, entityKey: first.entityKey });
  expect(other.dedupKey).not.toBe(first.dedupKey);
  expect(other.entityKey).not.toBe(first.entityKey);
});
