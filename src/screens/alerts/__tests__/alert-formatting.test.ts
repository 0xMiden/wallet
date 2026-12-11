import i18next from 'i18next';

import { tAlert } from 'lib/alerts/copy';
import type { AlertRule } from 'lib/alerts/types';
import { formatAlertRuleTitle, formatAlertTimestamp, formatRulePriceDisplay } from 'screens/alerts/alert-formatting';

const tMock = ((key: string, opts?: Record<string, unknown>) => {
  if (!opts) return key;
  return `${key}:${JSON.stringify(opts)}`;
}) as unknown as Parameters<typeof formatAlertRuleTitle>[1];

describe('alert-formatting & tAlert', () => {
  it('formats prices across magnitude tiers and non-finite fallback', () => {
    expect(formatRulePriceDisplay('not-a-number')).toBe('not-a-number');
    expect(formatRulePriceDisplay(95000.123)).toBe('95,000.12');
    expect(formatRulePriceDisplay('12.34567')).toBe('12.3457');
    expect(formatRulePriceDisplay(0.0045678)).toBe('0.004568');
  });

  it('renders the saved fractional prediction threshold in the rule title', () => {
    const rule: AlertRule = {
      id: 'fractional-target',
      kind: 'prediction_odds_target',
      category: 'predictions',
      network: 'testnet',
      status: 'active',
      cooldownSec: 0,
      triggerCount: 0,
      createdAt: 100,
      updatedAt: 100,
      params: {
        venue: 'hyperliquid-hip4',
        outcomeId: 42,
        side: 0,
        direction: 'above',
        targetProbability: '0.6543'
      }
    };
    expect(formatAlertRuleTitle(rule, tMock)).toBe('#42 (predictionsYes) alertsDirectionAboveShort 65.43%');
  });

  it('formats all AlertRule kinds and directions', () => {
    const base = {
      id: 'r1',
      network: 'testnet',
      status: 'active' as const,
      cooldownSec: 60,
      triggerCount: 0,
      createdAt: 1000,
      updatedAt: 1000
    };

    const cases: Array<[AlertRule, string]> = [
      [
        {
          ...base,
          kind: 'spot_price_target',
          category: 'prices',
          params: { symbol: 'MIDEN', targetPrice: '2.5', direction: 'above' }
        },
        'MIDEN alertsDirectionAboveShort $2.50'
      ],
      [
        {
          ...base,
          kind: 'spot_price_target',
          category: 'prices',
          params: { symbol: 'MIDEN', targetPrice: '0.5', direction: 'below' }
        },
        'MIDEN alertsDirectionBelowShort $0.50'
      ],
      [
        {
          ...base,
          kind: 'spot_pct_move_24h',
          category: 'prices',
          params: { symbol: 'BTC', thresholdPct: 5, direction: 'up' }
        },
        'BTC alertsPctUpLabel:{"pct":5}'
      ],
      [
        {
          ...base,
          kind: 'spot_pct_move_24h',
          category: 'prices',
          params: { symbol: 'BTC', thresholdPct: 5, direction: 'down' }
        },
        'BTC alertsPctDownLabel:{"pct":5}'
      ],
      [
        {
          ...base,
          kind: 'spot_pct_move_24h',
          category: 'prices',
          params: { symbol: 'BTC', thresholdPct: 5, direction: 'either' }
        },
        'BTC alertsPctEitherLabel:{"pct":5}'
      ],
      [
        {
          ...base,
          kind: 'perps_price_target',
          category: 'perps',
          params: { coin: 'ETH', targetPrice: '3500', direction: 'above' }
        },
        'ETH-USD alertsDirectionAboveShort $3,500'
      ],
      [
        {
          ...base,
          kind: 'perps_price_target',
          category: 'perps',
          params: { coin: 'ETH', targetPrice: '2100', direction: 'below' }
        },
        'ETH-USD alertsDirectionBelowShort $2,100'
      ],
      [
        {
          ...base,
          kind: 'perps_pct_move_24h',
          category: 'perps',
          params: { coin: 'SOL', thresholdPct: 8, direction: 'up' }
        },
        'SOL-USD alertsPctUpLabel:{"pct":8}'
      ],
      [
        {
          ...base,
          kind: 'perps_pct_move_24h',
          category: 'perps',
          params: { coin: 'SOL', thresholdPct: 8, direction: 'down' }
        },
        'SOL-USD alertsPctDownLabel:{"pct":8}'
      ],
      [
        {
          ...base,
          kind: 'perps_pct_move_24h',
          category: 'perps',
          params: { coin: 'SOL', thresholdPct: 8, direction: 'either' }
        },
        'SOL-USD alertsPctEitherLabel:{"pct":8}'
      ],
      [
        {
          ...base,
          kind: 'perps_margin_health',
          category: 'perps',
          params: { burnerAddress: '0x0', cautionDistancePct: 18, urgentDistancePct: 6 }
        },
        'alertsMarginGuardrailTitle:{"caution":18,"urgent":6}'
      ],
      [
        {
          ...base,
          kind: 'perps_margin_health',
          category: 'perps',
          params: { burnerAddress: '0x0' }
        },
        'alertsMarginGuardrailTitle:{"caution":15,"urgent":8}'
      ],
      [
        { ...base, kind: 'perps_fill', category: 'perps', params: { burnerAddress: '0x0' } },
        'alertsPerpsFillsRuleTitle'
      ],
      [
        {
          ...base,
          kind: 'prediction_odds_target',
          category: 'predictions',
          params: {
            venue: 'hyperliquid-hip4',
            outcomeId: 42,
            side: 0,
            targetProbability: '0.72',
            direction: 'above',
            title: 'BTC > 100k'
          }
        },
        'BTC > 100k (predictionsYes) alertsDirectionAboveShort 72%'
      ],
      [
        {
          ...base,
          kind: 'prediction_odds_target',
          category: 'predictions',
          params: {
            venue: 'hyperliquid-hip4',
            outcomeId: 42,
            side: 1,
            targetProbability: '0.3',
            direction: 'below'
          }
        },
        '#42 (predictionsNo) alertsDirectionBelowShort 30%'
      ],
      [
        {
          ...base,
          kind: 'prediction_fill',
          category: 'predictions',
          params: { venue: 'hyperliquid-hip4', burnerAddress: '0x0' }
        },
        'alertsPredictionFillsRuleTitle'
      ],
      [
        { ...base, kind: 'prediction_settlement', category: 'predictions', params: { venue: 'hyperliquid-hip4' } },
        'alertsPredictionSettlementRuleTitle'
      ],
      [
        { ...base, kind: 'one_click_settlement', category: 'wallet', params: { depositAddress: '0xdep' } },
        'alertsBridgeSettlementRuleTitle'
      ],
      [
        { ...base, kind: 'miden_notetag_wakeup', category: 'wallet', params: { prefix: 0x1234, bitLength: 16 } },
        'alertsNoteWakeupRuleTitle'
      ]
    ];

    for (const [rule, expected] of cases) {
      expect(formatAlertRuleTitle(rule, tMock)).toBe(expected);
    }
  });

  it('formats relative alert timestamps for seconds, minutes, hours, and days', () => {
    const now = 1_700_000_000_000;
    expect(formatAlertTimestamp(now - 30_000, tMock, now)).toBe('alertsTimeJustNow');
    expect(formatAlertTimestamp(now - 12 * 60_000, tMock, now)).toBe('alertsTimeMinutesAgo:{"count":12}');
    expect(formatAlertTimestamp(now - 5 * 3600_000, tMock, now)).toBe('alertsTimeHoursAgo:{"count":5}');
    expect(formatAlertTimestamp(now - 3 * 86400_000, tMock, now)).toBe('alertsTimeDaysAgo:{"count":3}');
  });

  it('resolves i18next translations when initialized and falls back otherwise', () => {
    const origIsInit = i18next.isInitialized;
    const existsSpy = jest.spyOn(i18next, 'exists');
    const tSpy = jest.spyOn(i18next, 't');

    Object.defineProperty(i18next, 'isInitialized', { configurable: true, value: false });
    expect(tAlert('anyKey', 'Fallback Text')).toBe('Fallback Text');

    Object.defineProperty(i18next, 'isInitialized', { configurable: true, value: true });
    existsSpy.mockReturnValue(true);
    tSpy.mockReturnValue('Localized Text' as never);
    expect(tAlert('anyKey', 'Fallback Text', { count: 2 })).toBe('Localized Text');
    expect(tSpy).toHaveBeenCalledWith('anyKey', { count: 2, defaultValue: 'Fallback Text' });

    existsSpy.mockImplementation(() => {
      throw new Error('i18n broken');
    });
    expect(tAlert('anyKey', 'Fallback Text')).toBe('Fallback Text');

    existsSpy.mockRestore();
    tSpy.mockRestore();
    Object.defineProperty(i18next, 'isInitialized', { configurable: true, value: origIsInit });
  });
});
