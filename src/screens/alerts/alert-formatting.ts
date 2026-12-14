import type { TFunction } from 'i18next';

import { predictionOddsTargetPercent } from 'lib/alerts/engine';
import type { AlertRule } from 'lib/alerts/types';

export function formatRulePriceDisplay(raw: string | number): string {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return String(raw);
  if (Math.abs(num) >= 1000) {
    return num.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
  if (Math.abs(num) >= 1) {
    return num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  }
  return num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

export function formatPredictionThresholdPercent(percent: number): string {
  return `${Number(percent.toFixed(2))}%`;
}

export function formatAlertRuleTitle(rule: AlertRule, t: TFunction): string {
  switch (rule.kind) {
    case 'spot_price_target':
      return `${rule.params.symbol} ${
        rule.params.direction === 'above' ? t('alertsDirectionAboveShort') : t('alertsDirectionBelowShort')
      } $${formatRulePriceDisplay(rule.params.targetPrice)}`;
    case 'spot_pct_move_24h':
      return `${rule.params.symbol} ${
        rule.params.direction === 'up'
          ? t('alertsPctUpLabel', { pct: rule.params.thresholdPct })
          : rule.params.direction === 'down'
            ? t('alertsPctDownLabel', { pct: rule.params.thresholdPct })
            : t('alertsPctEitherLabel', { pct: rule.params.thresholdPct })
      }`;
    case 'perps_price_target':
      return `${rule.params.coin}-USD ${
        rule.params.direction === 'above' ? t('alertsDirectionAboveShort') : t('alertsDirectionBelowShort')
      } $${formatRulePriceDisplay(rule.params.targetPrice)}`;
    case 'perps_pct_move_24h':
      return `${rule.params.coin}-USD ${
        rule.params.direction === 'up'
          ? t('alertsPctUpLabel', { pct: rule.params.thresholdPct })
          : rule.params.direction === 'down'
            ? t('alertsPctDownLabel', { pct: rule.params.thresholdPct })
            : t('alertsPctEitherLabel', { pct: rule.params.thresholdPct })
      }`;
    case 'perps_margin_health':
      return t('alertsMarginGuardrailTitle', {
        caution: rule.params.cautionDistancePct ?? 15,
        urgent: rule.params.urgentDistancePct ?? 8
      });
    case 'perps_fill':
      return t('alertsPerpsFillsRuleTitle');
    case 'prediction_odds_target': {
      const pct = predictionOddsTargetPercent(rule.params.targetProbability);
      const label = rule.params.title || `#${rule.params.outcomeId}`;
      const sideText = rule.params.side === 0 ? t('predictionsYes') : t('predictionsNo');
      return `${label} (${sideText}) ${
        rule.params.direction === 'above' ? t('alertsDirectionAboveShort') : t('alertsDirectionBelowShort')
      }${pct === undefined ? '' : ` ${formatPredictionThresholdPercent(pct)}`}`;
    }
    case 'prediction_fill':
      return t('alertsPredictionFillsRuleTitle');
    case 'prediction_settlement':
      return t('alertsPredictionSettlementRuleTitle');
    case 'one_click_settlement':
      return t('alertsBridgeSettlementRuleTitle');
    case 'miden_notetag_wakeup':
      return t('alertsNoteWakeupRuleTitle');
  }
}

export function formatAlertTimestamp(createdAt: number, t: TFunction, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - createdAt) / 1000));
  if (diffSec < 60) return t('alertsTimeJustNow');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t('alertsTimeMinutesAgo', { count: diffMin });
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return t('alertsTimeHoursAgo', { count: diffHours });
  const diffDays = Math.floor(diffHours / 24);
  return t('alertsTimeDaysAgo', { count: diffDays });
}
