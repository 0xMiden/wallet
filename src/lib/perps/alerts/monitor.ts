import { deterministicNotificationId } from 'lib/alerts/engine';
import { getMessage } from 'lib/i18n/core';
import { computeDistanceToLiqPct, lookupPerpsMid } from 'lib/perps/margin';
import type { ClearinghouseState, PerpsUserFill } from 'lib/perps/types';

export interface PerpsAlertPayload {
  idOffset: number;
  kind: 'liquidation-caution' | 'liquidation-urgent' | 'fill';
  title: string;
  body: string;
  route: string;
  /** Trading address for local dedup only. Callers must not copy it onto the route, title, or body. */
  burnerAddress?: string;
}

export interface PerpsAlertMonitor {
  evaluateClearinghouse: (state: ClearinghouseState, mids: Record<string, string>, burnerScope?: string) => void;
  evaluateFills: (fills: PerpsUserFill[]) => void;
  reset: () => void;
}

const CAUTION_DISTANCE_PCT = 15;
const URGENT_DISTANCE_PCT = 8;
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_SEEN_FILL_IDS = 2_000;

function resolveAlertCopy(translate: (key: string) => string, key: string, fallback: string): string {
  const translated = translate(key);
  return translated && translated !== key ? translated : fallback;
}

export function buildPerpsAlertMonitor(deps: {
  notify: (payload: PerpsAlertPayload) => void;
  cooldownMs?: number;
  getNow?: () => number;
  translate?: (key: string) => string;
}): PerpsAlertMonitor {
  const cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const getNow = deps.getNow ?? (() => Date.now());
  const translate = deps.translate ?? ((key: string) => getMessage(key));
  const lastAlertByKey = new Map<string, { tier: 'caution' | 'urgent'; at: number }>();
  const seenFillIds = new Set<number>();

  return {
    evaluateClearinghouse(state, mids, burnerScope = 'default') {
      const now = getNow();
      for (const entry of state.assetPositions) {
        const pos = entry.position;
        const szi = Number(pos.szi);
        if (!Number.isFinite(szi) || szi === 0) continue;
        const mark = lookupPerpsMid(mids, pos.coin);
        if (mark === undefined) continue;
        const distPct = computeDistanceToLiqPct(mark, pos.liquidationPx, szi > 0);
        if (distPct === null) continue;

        const key = `${burnerScope}:${pos.coin}`;
        const tier: 'caution' | 'urgent' | null =
          distPct < URGENT_DISTANCE_PCT ? 'urgent' : distPct < CAUTION_DISTANCE_PCT ? 'caution' : null;
        if (!tier) {
          lastAlertByKey.delete(key);
          continue;
        }

        const prev = lastAlertByKey.get(key);
        const escalated = prev?.tier === 'caution' && tier === 'urgent';
        if (prev && !escalated && now - prev.at < cooldownMs) {
          continue;
        }

        lastAlertByKey.set(key, { tier, at: now });
        // Privacy lockscreen redaction: ZERO dollar amounts, percentages, or addresses.
        deps.notify({
          idOffset: deterministicNotificationId(`perps:${tier}:${burnerScope}:${pos.coin}`) % 1_000_000_000,
          kind: tier === 'urgent' ? 'liquidation-urgent' : 'liquidation-caution',
          title:
            tier === 'urgent'
              ? resolveAlertCopy(translate, 'perpsAlertUrgentTitle', 'Urgent position alert')
              : resolveAlertCopy(translate, 'perpsAlertCautionTitle', 'Position health warning'),
          body: resolveAlertCopy(translate, 'perpsAlertMarginBody', 'Open Bread to review margin health.'),
          route: `/perps/position/${pos.coin}`,
          ...(burnerScope !== 'default' ? { burnerAddress: burnerScope } : {})
        });
      }
    },

    evaluateFills(fills) {
      for (const fill of fills) {
        if (seenFillIds.has(fill.tid)) continue;
        seenFillIds.add(fill.tid);
        if (seenFillIds.size > MAX_SEEN_FILL_IDS) {
          const oldest = seenFillIds.values().next();
          if (!oldest.done) {
            seenFillIds.delete(oldest.value);
          }
        }
        deps.notify({
          idOffset: deterministicNotificationId(`perps:fill:${fill.tid}:${fill.coin}`) % 1_000_000_000,
          kind: 'fill',
          title: resolveAlertCopy(translate, 'perpsAlertFillTitle', 'Order executed'),
          body: resolveAlertCopy(translate, 'perpsAlertFillBody', 'Open Bread to view updated activity.'),
          route: `/perps/market/${fill.coin}`
        });
      }
    },

    reset() {
      lastAlertByKey.clear();
      seenFillIds.clear();
    }
  };
}
