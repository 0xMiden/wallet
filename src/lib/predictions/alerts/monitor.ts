import { deterministicNotificationId } from 'lib/alerts/engine';
import { getMessage } from 'lib/i18n/core';
import type { PerpsUserFill, PredictionAlertPayload, PredictionSettledOutcome } from 'lib/predictions/types';
import { parseOutcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';

const MAX_SEEN_FILL_IDS = 2_000;
const MAX_SEEN_SETTLEMENTS = 500;

export interface PredictionsAlertMonitor {
  evaluateFills: (fills: PerpsUserFill[]) => void;
  evaluateSettlements: (settled: Record<number, PredictionSettledOutcome>, heldOutcomeIds: number[]) => void;
  reset: () => void;
}

function resolveCopy(translate: (key: string) => string, key: string, fallback: string): string {
  const translated = translate(key);
  return translated && translated !== key ? translated : fallback;
}

/**
 * Emits lockscreen-redacted Predictions notifications for fills and market settlements.
 * Never includes market titles, share sizes, USDC amounts, or burner addresses in notification text.
 */
export function buildPredictionsAlertMonitor(deps: {
  notify: (payload: PredictionAlertPayload) => void;
  translate?: (key: string) => string;
}): PredictionsAlertMonitor {
  const translate = deps.translate ?? ((key: string) => getMessage(key));
  const seenFillIds = new Set<number>();
  const seenSettledIds = new Set<number>();

  return {
    evaluateFills(fills) {
      for (const fill of fills) {
        const parsed = parseOutcomeCoin(fill.coin);
        if (!parsed) continue;
        if (seenFillIds.has(fill.tid)) continue;
        seenFillIds.add(fill.tid);
        if (seenFillIds.size > MAX_SEEN_FILL_IDS) {
          const oldest = seenFillIds.values().next();
          if (!oldest.done) seenFillIds.delete(oldest.value);
        }
        deps.notify({
          idOffset: deterministicNotificationId(`predictions:fill:${fill.tid}:${parsed.outcomeId}`) % 1_000_000_000,
          kind: 'fill',
          title: resolveCopy(translate, 'predictionsAlertFillTitle', 'Prediction order updated'),
          body: resolveCopy(translate, 'predictionsAlertFillBody', 'Open Bread to review your outcome activity.'),
          route: `/predictions/event/${parsed.outcomeId}`
        });
      }
    },

    evaluateSettlements(settledMap, heldOutcomeIds) {
      for (const outcomeId of heldOutcomeIds) {
        const outcome = settledMap[outcomeId];
        if (!outcome || seenSettledIds.has(outcomeId)) continue;
        seenSettledIds.add(outcomeId);
        if (seenSettledIds.size > MAX_SEEN_SETTLEMENTS) {
          const oldest = seenSettledIds.values().next();
          if (!oldest.done) seenSettledIds.delete(oldest.value);
        }
        deps.notify({
          idOffset: deterministicNotificationId(`predictions:settled:${outcomeId}`) % 1_000_000_000,
          kind: 'settled',
          title: resolveCopy(translate, 'predictionsAlertSettledTitle', 'Prediction market settled'),
          body: resolveCopy(translate, 'predictionsAlertSettledBody', 'Open Bread to check your settled outcome.'),
          route: `/predictions/event/${outcomeId}`
        });
      }
    },

    reset() {
      seenFillIds.clear();
      seenSettledIds.clear();
    }
  };
}
