import {
  ALERT_FILL_COALESCE_WINDOW_MS,
  ALERT_HYSTERESIS_RATIO,
  PERPS_ALERT_COOLDOWN_MS,
  PERPS_CAUTION_DISTANCE_PCT,
  PERPS_URGENT_DISTANCE_PCT
} from './constants';
import { tAlert } from './copy';
import { sanitizeAlertRoute } from './deep-link';
import type {
  AlertDispatchInput,
  AlertRuleBase,
  PerpsPctMoveParams,
  PerpsPriceTargetParams,
  PredictionOddsTargetParams,
  SpotPctMoveParams,
  SpotPriceTargetParams
} from './types';

export interface ThresholdCrossingInput {
  direction: 'above' | 'below';
  target: number;
  currentPrice: number;
  armed: boolean;
  repeat: boolean;
  /** Prediction odds pass this so a real 0% can cross and rearm. Spot and perps stay strictly positive. */
  allowZero?: boolean;
}

export interface ThresholdCrossingResult {
  triggered: boolean;
  nextArmed: boolean;
}

export interface RuleEvaluationOutput {
  dispatch: AlertDispatchInput | null;
  nextArmed: boolean;
  nextStatus?: 'active' | 'expired' | 'triggered';
  observedPrice?: number;
}

const MAX_DEFAULT_QUOTE_AGE_MS = 60_000;

/**
 * Deterministic positive 31-bit notification ID in [100_000, 2_099_999_999].
 * Uses FNV-1a so independent assets/markets never collide (unlike fixed slot offsets).
 */
export function deterministicNotificationId(entityKey: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < entityKey.length; i += 1) {
    hash ^= entityKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const positive = hash >>> 0;
  return 100_000 + (positive % 2_000_000_000);
}

export function isQuoteStale(
  quoteUpdatedAtMs: number | undefined,
  nowMs: number,
  maxAgeMs = MAX_DEFAULT_QUOTE_AGE_MS
): boolean {
  if (quoteUpdatedAtMs === undefined) return false;
  if (!Number.isFinite(quoteUpdatedAtMs) || quoteUpdatedAtMs <= 0) return true;
  return nowMs - quoteUpdatedAtMs > maxAgeMs;
}

/**
 * Hysteresis deadband prevents repetitive oscillation alerts around a target threshold.
 * For `above` targets, once triggered with `repeat=true`, price must pull back at least 0.5%
 * below `target` before re-arming. Symmetrically for `below`, price must bounce 0.5% above `target`.
 */
export function evaluateThresholdCrossing({
  direction,
  target,
  currentPrice,
  armed,
  repeat,
  allowZero = false
}: ThresholdCrossingInput): ThresholdCrossingResult {
  const currentValid = Number.isFinite(currentPrice) && (allowZero ? currentPrice >= 0 : currentPrice > 0);
  if (!Number.isFinite(target) || target <= 0 || !currentValid) {
    return { triggered: false, nextArmed: armed };
  }

  if (armed) {
    const crossed = direction === 'above' ? currentPrice >= target : currentPrice <= target;
    if (!crossed) return { triggered: false, nextArmed: true };
    return { triggered: true, nextArmed: false };
  }

  if (!repeat) {
    return { triggered: false, nextArmed: false };
  }

  const rearmed =
    direction === 'above'
      ? currentPrice <= target * (1 - ALERT_HYSTERESIS_RATIO)
      : currentPrice >= target * (1 + ALERT_HYSTERESIS_RATIO);
  return { triggered: false, nextArmed: rearmed };
}

export function formatAlertPrice(price: number): string {
  if (!Number.isFinite(price)) return '0';
  if (price >= 1000) return price.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (price >= 1) return price.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return price.toLocaleString('en-US', { maximumSignificantDigits: 4 });
}

function isRuleInactiveOrSnoozed(rule: AlertRuleBase, nowMs: number): 'active' | 'expired' | 'skip' {
  if (typeof rule.expiresAt === 'number' && nowMs >= rule.expiresAt) return 'expired';
  if (rule.status !== 'active') return 'skip';
  if (typeof rule.snoozedUntilMs === 'number' && nowMs < rule.snoozedUntilMs) return 'skip';
  return 'active';
}

function thresholdDedupKey(entityKey: string, armRevision: number | undefined): string {
  return armRevision === undefined ? entityKey : `${entityKey}:arm:${armRevision}`;
}

export function evaluateSpotPriceRule(
  rule: AlertRuleBase<'spot_price_target'>,
  quote: { price: number; updatedAtMs?: number } | undefined,
  armed: boolean,
  nowMs = Date.now()
): RuleEvaluationOutput {
  const lifecycle = isRuleInactiveOrSnoozed(rule, nowMs);
  if (lifecycle === 'expired') return { dispatch: null, nextArmed: armed, nextStatus: 'expired' };
  if (lifecycle === 'skip' || !quote || isQuoteStale(quote.updatedAtMs, nowMs)) {
    return { dispatch: null, nextArmed: armed };
  }

  const params: SpotPriceTargetParams = rule.params;
  const target = Number(params.targetPrice);
  const repeat = Boolean(params.repeat);
  const crossing = evaluateThresholdCrossing({
    direction: params.direction,
    target,
    currentPrice: quote.price,
    armed,
    repeat
  });

  if (!crossing.triggered) {
    return { dispatch: null, nextArmed: crossing.nextArmed, observedPrice: quote.price };
  }

  const symbol = params.symbol.toUpperCase();
  const route = params.tokenId
    ? sanitizeAlertRoute(`/token-detail/${params.tokenId}?action=trade&alertId=${rule.id}`)
    : sanitizeAlertRoute(`/swap?alertId=${rule.id}`);
  const formattedTarget = formatAlertPrice(target);
  const formattedCurrent = formatAlertPrice(quote.price);
  const verb = params.direction === 'above' ? 'crossed above' : 'dropped below';
  const titleKey = params.direction === 'above' ? 'alertsEnginePriceAboveTitle' : 'alertsEnginePriceBelowTitle';
  const entityKey = `spot_price:${rule.id}`;

  return {
    dispatch: {
      entityKey,
      dedupKey: thresholdDedupKey(entityKey, rule.armRevision),
      ruleId: rule.id,
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      accountPublicKey: rule.accountPublicKey,
      network: rule.network,
      redactedTitle: tAlert('alertsEngineRedactedTitle', 'Bread Alert'),
      redactedBody: tAlert('alertsEngineRedactedPriceBody', 'A price alert you set just triggered.'),
      detailedTitle: tAlert(titleKey, `${symbol} ${verb} ${formattedTarget}`, {
        symbol,
        target: formattedTarget
      }),
      detailedBody: tAlert(
        'alertsEnginePriceBody',
        `${symbol} is now ${formattedCurrent} (target ${formattedTarget} USD).`,
        { symbol, current: formattedCurrent, target: formattedTarget }
      ),
      route,
      primaryAction: {
        id: 'trade',
        labelKey: 'alertsActionTrade',
        fallbackLabel: 'Trade',
        route
      },
      cooldownMs: rule.cooldownSec * 1000,
      isPublicMarketAlert: true
    },
    nextArmed: crossing.nextArmed,
    nextStatus: repeat ? 'active' : 'triggered',
    observedPrice: quote.price
  };
}

export function evaluateSpotPctRule(
  rule: AlertRuleBase<'spot_pct_move_24h'>,
  quote: { price: number; percentageChange24h?: number; updatedAtMs?: number } | undefined,
  nowMs = Date.now()
): RuleEvaluationOutput {
  const lifecycle = isRuleInactiveOrSnoozed(rule, nowMs);
  if (lifecycle === 'expired') return { dispatch: null, nextArmed: true, nextStatus: 'expired' };
  if (
    lifecycle === 'skip' ||
    !quote ||
    typeof quote.percentageChange24h !== 'number' ||
    !Number.isFinite(quote.percentageChange24h) ||
    isQuoteStale(quote.updatedAtMs, nowMs)
  ) {
    return { dispatch: null, nextArmed: true };
  }

  const params: SpotPctMoveParams = rule.params;
  const pct = quote.percentageChange24h;
  const threshold = Math.abs(params.thresholdPct);
  if (!Number.isFinite(threshold) || threshold <= 0) return { dispatch: null, nextArmed: true };

  const matches =
    (params.direction === 'up' && pct >= threshold) ||
    (params.direction === 'down' && pct <= -threshold) ||
    (params.direction === 'either' && Math.abs(pct) >= threshold);

  if (!matches) return { dispatch: null, nextArmed: true, observedPrice: quote.price };

  const symbol = params.symbol.toUpperCase();
  const route = params.tokenId
    ? sanitizeAlertRoute(`/token-detail/${params.tokenId}?action=trade&alertId=${rule.id}`)
    : sanitizeAlertRoute(`/swap?alertId=${rule.id}`);
  const signedPct = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
  const formattedCurrent = formatAlertPrice(quote.price);
  const entityKey = `spot_pct:${rule.id}`;

  return {
    dispatch: {
      entityKey,
      dedupKey: thresholdDedupKey(entityKey, rule.armRevision),
      ruleId: rule.id,
      kind: 'pct_move',
      category: 'prices',
      severity: 'normal',
      accountPublicKey: rule.accountPublicKey,
      network: rule.network,
      redactedTitle: tAlert('alertsEngineRedactedTitle', 'Bread Alert'),
      redactedBody: tAlert('alertsEngineRedactedMoveBody', 'A 24h market move alert triggered.'),
      detailedTitle: tAlert('alertsEnginePctMoveTitle', `${symbol} moved ${signedPct} in 24h`, {
        symbol,
        pct: signedPct
      }),
      detailedBody: tAlert('alertsEnginePctMoveBody', `${symbol} is at ${formattedCurrent} USD (${signedPct} 24h).`, {
        symbol,
        current: formattedCurrent,
        pct: signedPct
      }),
      route,
      primaryAction: {
        id: 'trade',
        labelKey: 'alertsActionTrade',
        fallbackLabel: 'Trade',
        route
      },
      cooldownMs: Math.max(rule.cooldownSec * 1000, 60 * 60 * 1000),
      isPublicMarketAlert: true
    },
    nextArmed: true,
    observedPrice: quote.price
  };
}

export function evaluatePerpsPriceRule(
  rule: AlertRuleBase<'perps_price_target'>,
  observedPrice: number | undefined,
  quoteUpdatedAtMs: number | undefined,
  armed: boolean,
  nowMs = Date.now()
): RuleEvaluationOutput {
  const lifecycle = isRuleInactiveOrSnoozed(rule, nowMs);
  if (lifecycle === 'expired') return { dispatch: null, nextArmed: armed, nextStatus: 'expired' };
  if (lifecycle === 'skip' || observedPrice === undefined || isQuoteStale(quoteUpdatedAtMs, nowMs)) {
    return { dispatch: null, nextArmed: armed };
  }

  const params: PerpsPriceTargetParams = rule.params;
  const coin = params.coin.trim();
  const target = Number(params.targetPrice);
  const repeat = Boolean(params.repeat);
  const crossing = evaluateThresholdCrossing({
    direction: params.direction,
    target,
    currentPrice: observedPrice,
    armed,
    repeat
  });

  if (!crossing.triggered) {
    return { dispatch: null, nextArmed: crossing.nextArmed, observedPrice };
  }

  const route = sanitizeAlertRoute(`/perps/market/${coin}?action=trade&alertId=${rule.id}`);
  const verb = params.direction === 'above' ? 'crossed above' : 'dropped below';
  const formattedTarget = formatAlertPrice(target);
  const formattedObserved = formatAlertPrice(observedPrice);
  const perpsTitleKey = params.direction === 'above' ? 'alertsEnginePerpsAboveTitle' : 'alertsEnginePerpsBelowTitle';
  const entityKey = `perps_price:${rule.id}`;

  return {
    dispatch: {
      entityKey,
      dedupKey: thresholdDedupKey(entityKey, rule.armRevision),
      ruleId: rule.id,
      kind: 'price_target',
      category: 'perps',
      severity: 'normal',
      accountPublicKey: rule.accountPublicKey,
      network: rule.network,
      redactedTitle: tAlert('alertsEngineRedactedTitle', 'Bread Alert'),
      redactedBody: tAlert('alertsEngineRedactedMarketBody', 'A market price alert triggered.'),
      detailedTitle: tAlert(perpsTitleKey, `${coin}-PERP ${verb} ${formattedTarget}`, {
        coin,
        target: formattedTarget
      }),
      detailedBody:
        params.priceBasis === 'mark'
          ? tAlert('alertsEnginePerpsPriceBody', `${coin}-PERP mark price is ${formattedObserved} USD.`, {
              coin,
              price: formattedObserved
            })
          : tAlert(
              'alertsEnginePriceBody',
              `${coin}-PERP is now ${formattedObserved} (target ${formattedTarget} USD).`,
              { symbol: `${coin}-PERP`, current: formattedObserved, target: formattedTarget }
            ),
      route,
      primaryAction: {
        id: 'trade',
        labelKey: 'alertsActionTrade',
        fallbackLabel: 'Trade',
        route
      },
      cooldownMs: rule.cooldownSec * 1000,
      isPublicMarketAlert: true
    },
    nextArmed: crossing.nextArmed,
    nextStatus: repeat ? 'active' : 'triggered',
    observedPrice
  };
}

export function evaluatePerpsPctRule(
  rule: AlertRuleBase<'perps_pct_move_24h'>,
  price: number | undefined,
  pct24h: number | undefined,
  quoteUpdatedAtMs: number | undefined,
  nowMs = Date.now()
): RuleEvaluationOutput {
  const lifecycle = isRuleInactiveOrSnoozed(rule, nowMs);
  if (lifecycle === 'expired') return { dispatch: null, nextArmed: true, nextStatus: 'expired' };
  if (
    lifecycle === 'skip' ||
    price === undefined ||
    pct24h === undefined ||
    !Number.isFinite(pct24h) ||
    isQuoteStale(quoteUpdatedAtMs, nowMs)
  ) {
    return { dispatch: null, nextArmed: true };
  }

  const params: PerpsPctMoveParams = rule.params;
  const threshold = Math.abs(params.thresholdPct);
  if (!Number.isFinite(threshold) || threshold <= 0) return { dispatch: null, nextArmed: true };

  const matches =
    (params.direction === 'up' && pct24h >= threshold) ||
    (params.direction === 'down' && pct24h <= -threshold) ||
    (params.direction === 'either' && Math.abs(pct24h) >= threshold);

  if (!matches) return { dispatch: null, nextArmed: true, observedPrice: price };

  const coin = params.coin.trim();
  const route = sanitizeAlertRoute(`/perps/market/${coin}?action=trade&alertId=${rule.id}`);
  const signedPct = `${pct24h >= 0 ? '+' : ''}${pct24h.toFixed(1)}%`;
  const formattedPrice = formatAlertPrice(price);
  const entityKey = `perps_pct:${rule.id}`;

  return {
    dispatch: {
      entityKey,
      dedupKey: thresholdDedupKey(entityKey, rule.armRevision),
      ruleId: rule.id,
      kind: 'pct_move',
      category: 'perps',
      severity: 'normal',
      accountPublicKey: rule.accountPublicKey,
      network: rule.network,
      redactedTitle: tAlert('alertsEngineRedactedTitle', 'Bread Alert'),
      redactedBody: tAlert('alertsEngineRedactedVolBody', 'A market volatility alert triggered.'),
      detailedTitle: tAlert('alertsEnginePerpsPctTitle', `${coin}-PERP moved ${signedPct} in 24h`, {
        coin,
        pct: signedPct
      }),
      detailedBody: tAlert(
        'alertsEnginePerpsPctBody',
        `${coin}-PERP is trading around ${formattedPrice} USD (${signedPct}).`,
        { coin, price: formattedPrice, pct: signedPct }
      ),
      route,
      primaryAction: {
        id: 'trade',
        labelKey: 'alertsActionTrade',
        fallbackLabel: 'Trade',
        route
      },
      cooldownMs: Math.max(rule.cooldownSec * 1000, 60 * 60 * 1000),
      isPublicMarketAlert: true
    },
    nextArmed: true,
    observedPrice: price
  };
}

/** Accepts decimal or legacy percentage targets, expressed as a percentage. */
export function predictionOddsTargetPercent(targetProbability: string): number | undefined {
  const rawTarget = Number(targetProbability);
  const target = Number.isFinite(rawTarget) && rawTarget > 0 && rawTarget <= 1 ? rawTarget * 100 : rawTarget;
  return Number.isFinite(target) && target > 0 && target < 100 ? target : undefined;
}

export function evaluatePredictionOddsRule(
  rule: AlertRuleBase<'prediction_odds_target'>,
  yesProbPct: number | undefined,
  quoteUpdatedAtMs: number | undefined,
  armed: boolean,
  nowMs = Date.now()
): RuleEvaluationOutput {
  const lifecycle = isRuleInactiveOrSnoozed(rule, nowMs);
  if (lifecycle === 'expired') return { dispatch: null, nextArmed: armed, nextStatus: 'expired' };
  if (
    lifecycle === 'skip' ||
    yesProbPct === undefined ||
    !Number.isFinite(yesProbPct) ||
    yesProbPct < 0 ||
    yesProbPct > 100 ||
    isQuoteStale(quoteUpdatedAtMs, nowMs)
  ) {
    return { dispatch: null, nextArmed: armed };
  }

  const params: PredictionOddsTargetParams = rule.params;
  const sideOddsPct = params.side === 0 ? yesProbPct : 100 - yesProbPct;
  const target = predictionOddsTargetPercent(params.targetProbability);
  if (target === undefined) {
    return { dispatch: null, nextArmed: armed };
  }
  const repeat = Boolean(params.repeat);
  const crossing = evaluateThresholdCrossing({
    direction: params.direction,
    target,
    currentPrice: sideOddsPct,
    armed,
    repeat,
    allowZero: true
  });

  if (!crossing.triggered) {
    return { dispatch: null, nextArmed: crossing.nextArmed, observedPrice: sideOddsPct };
  }

  const sideLabel = params.side === 0 ? tAlert('predictionsYes', 'Yes') : tAlert('predictionsNo', 'No');
  const label = params.title?.trim() || `Market #${params.outcomeId}`;
  const eventTarget = typeof params.eventId === 'number' ? params.eventId : params.outcomeId;
  const route = sanitizeAlertRoute(
    `/predictions/event/${eventTarget}?action=trade&side=${params.side}&alertId=${rule.id}`
  );
  const roundedTarget = Math.round(target);
  const roundedOdds = Math.round(sideOddsPct);
  const entityKey = `prediction_odds:${rule.id}`;

  return {
    dispatch: {
      entityKey,
      dedupKey: thresholdDedupKey(entityKey, rule.armRevision),
      ruleId: rule.id,
      kind: 'prediction_odds',
      category: 'predictions',
      severity: 'normal',
      accountPublicKey: rule.accountPublicKey,
      network: rule.network,
      redactedTitle: tAlert('alertsEngineRedactedTitle', 'Bread Alert'),
      redactedBody: tAlert('alertsEngineRedactedPredictionBody', 'A prediction market odds alert triggered.'),
      detailedTitle: tAlert('alertsEnginePredictionTitle', `${sideLabel} odds crossed ${roundedTarget}%`, {
        side: sideLabel,
        pct: roundedTarget
      }),
      detailedBody: tAlert('alertsEnginePredictionBody', `${label}: ${sideLabel} is now ${roundedOdds}%.`, {
        label,
        side: sideLabel,
        pct: roundedOdds
      }),
      route,
      primaryAction: {
        id: 'trade',
        labelKey: 'alertsActionTrade',
        fallbackLabel: 'Trade',
        route
      },
      cooldownMs: rule.cooldownSec * 1000,
      isPublicMarketAlert: true
    },
    nextArmed: crossing.nextArmed,
    nextStatus: repeat ? 'active' : 'triggered',
    observedPrice: sideOddsPct
  };
}

export interface FillAlertSummaryItem {
  coinOrTitle: string;
  route: string;
  dedupToken: string;
  detailedLine: string;
}

export function buildFillAlertDispatch(
  domain: 'perps' | 'predictions',
  items: FillAlertSummaryItem[],
  context: { accountPublicKey?: string; network: string }
): AlertDispatchInput {
  const first = items[0]!;
  const isBatch = items.length > 1;
  const defaultRoute = domain === 'perps' ? '/perps' : '/predictions';
  const route = sanitizeAlertRoute(isBatch ? defaultRoute : first.route);
  const kind = domain === 'perps' ? 'perps_fill' : 'prediction_fill';
  const entityKey = isBatch
    ? `${kind}:batch:${context.accountPublicKey ?? 'anon'}:${context.network}`
    : `${kind}:${context.accountPublicKey ?? 'anon'}:${context.network}:${first.dedupToken}`;

  return {
    entityKey,
    dedupKey: isBatch
      ? `${entityKey}:${items
          .map(i => i.dedupToken)
          .sort()
          .join('|')}`
      : `${kind}:${first.dedupToken}`,
    kind,
    category: domain,
    severity: 'normal',
    accountPublicKey: context.accountPublicKey,
    network: context.network,
    redactedTitle: tAlert('alertsEngineFillRedactedTitle', 'Bread'),
    redactedBody: tAlert(
      isBatch ? 'alertsEngineFillBatchRedactedBody' : 'alertsEngineFillSingleRedactedBody',
      isBatch ? 'Multiple orders filled.' : 'An order was filled.'
    ),
    detailedTitle: isBatch
      ? tAlert(
          domain === 'perps' ? 'alertsEnginePerpsBatchFillTitle' : 'alertsEnginePredictionsBatchFillTitle',
          `${items.length} ${domain === 'perps' ? 'Perps' : 'Prediction'} orders filled`,
          { count: items.length }
        )
      : tAlert('alertsEngineFillSingleDetailedTitle', `${first.coinOrTitle} order filled`, {
          asset: first.coinOrTitle
        }),
    detailedBody: isBatch
      ? items
          .map(i => i.detailedLine)
          .slice(0, 3)
          .join(' · ')
      : first.detailedLine,
    route,
    primaryAction: {
      id: 'review',
      labelKey: 'alertsActionReview',
      fallbackLabel: 'Review',
      route
    },
    cooldownMs: ALERT_FILL_COALESCE_WINDOW_MS,
    bypassCooldown: isBatch,
    isPublicMarketAlert: false
  };
}

export function buildMarginHealthDispatchKey(
  accountPublicKey: string | undefined,
  network: string,
  coin: string,
  burnerAddress?: string
): string {
  const marketKey = `perps_margin:${accountPublicKey || 'anon'}:${network}:${coin.trim().toUpperCase()}`;
  const burnerKey = burnerAddress?.trim().toLowerCase();
  return burnerKey ? `${marketKey}:${burnerKey}` : marketKey;
}

export function buildMarginHealthDispatch(params: {
  coin: string;
  distancePct: number;
  urgent: boolean;
  accountPublicKey?: string;
  network: string;
  burnerAddress?: string;
  cautionPct?: number;
  urgentPct?: number;
}): AlertDispatchInput {
  const coin = params.coin.trim();
  const key = buildMarginHealthDispatchKey(params.accountPublicKey, params.network, coin, params.burnerAddress);
  const urgentThreshold = params.urgentPct ?? PERPS_URGENT_DISTANCE_PCT;
  const cautionThreshold = params.cautionPct ?? PERPS_CAUTION_DISTANCE_PCT;
  const level = params.urgent ? 'urgent' : 'caution';
  const addMarginRoute = sanitizeAlertRoute(`/perps/position/${coin}?action=add-margin`);
  const roundedDist = Math.max(0, params.distancePct).toFixed(1);

  return {
    entityKey: key,
    dedupKey: key,
    kind: level === 'urgent' ? 'liquidation_urgent' : 'liquidation_caution',
    category: 'perps',
    severity: level,
    accountPublicKey: params.accountPublicKey,
    network: params.network,
    ...(params.burnerAddress ? { burnerAddress: params.burnerAddress } : {}),
    redactedTitle: tAlert(
      level === 'urgent' ? 'alertsEngineUrgentPositionTitle' : 'alertsEngineCautionPositionTitle',
      level === 'urgent' ? 'Urgent position alert' : 'Position health alert'
    ),
    redactedBody: tAlert(
      level === 'urgent' ? 'alertsEngineUrgentPositionRedactedBody' : 'alertsEngineCautionPositionRedactedBody',
      level === 'urgent'
        ? 'A leveraged position needs immediate margin review.'
        : 'A leveraged position is approaching its margin threshold.'
    ),
    detailedTitle: tAlert(
      level === 'urgent' ? 'alertsEngineUrgentPositionDetailedTitle' : 'alertsEngineCautionPositionDetailedTitle',
      level === 'urgent'
        ? `${coin} liquidation danger (${roundedDist}% away)`
        : `${coin} position margin caution (${roundedDist}% away)`,
      { coin, distance: roundedDist }
    ),
    detailedBody: tAlert(
      level === 'urgent' ? 'alertsEngineUrgentPositionDetailedBody' : 'alertsEngineCautionPositionDetailedBody',
      level === 'urgent'
        ? `${coin} mark price is ${roundedDist}% from liquidation (threshold ${urgentThreshold}%). Add margin or reduce exposure.`
        : `${coin} mark price moved within ${cautionThreshold}% of liquidation (${roundedDist}% away).`,
      { coin, distance: roundedDist, threshold: level === 'urgent' ? urgentThreshold : cautionThreshold }
    ),
    route: addMarginRoute,
    primaryAction: {
      id: 'add_margin',
      labelKey: 'alertsActionAddMargin',
      fallbackLabel: 'Add Margin',
      route: addMarginRoute
    },
    cooldownMs: PERPS_ALERT_COOLDOWN_MS,
    isPublicMarketAlert: false
  };
}

/**
 * Coalesces bursts of fills arriving across back-to-back ticks inside a 4s window:
 * emits the first item immediately so single fills feel instant, and batches any follow-ups
 * arriving during the 4s window into one summary emission.
 */
export class FillCoalescer<T> {
  private readonly buckets = new Map<
    string,
    {
      windowExpiresAt: number;
      buffered: T[];
      timer: ReturnType<typeof setTimeout> | null;
      onEmit: (items: T[]) => void;
    }
  >();

  constructor(private readonly windowMs = ALERT_FILL_COALESCE_WINDOW_MS) {}

  push(key: string, item: T, onEmit: (items: T[]) => void, now = Date.now()): void {
    const existing = this.buckets.get(key);
    if (!existing) {
      this.buckets.set(key, {
        windowExpiresAt: now + this.windowMs,
        buffered: [],
        timer: null,
        onEmit
      });
      onEmit([item]);
      return;
    }

    if (now >= existing.windowExpiresAt && existing.buffered.length === 0) {
      existing.windowExpiresAt = now + this.windowMs;
      existing.onEmit = onEmit;
      onEmit([item]);
      return;
    }

    existing.buffered.push(item);
    existing.onEmit = onEmit;
    if (!existing.timer) {
      const remaining = Math.max(0, existing.windowExpiresAt - now);
      existing.timer = setTimeout(() => {
        this.flush(key);
      }, remaining);
    }
  }

  flush(key: string): void {
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    const items = bucket.buffered;
    this.buckets.delete(key);
    if (items.length > 0) {
      bucket.onEmit(items);
    }
  }

  flushAll(): void {
    for (const key of [...this.buckets.keys()]) {
      this.flush(key);
    }
  }

  clear(key?: string): void {
    if (key !== undefined) {
      const bucket = this.buckets.get(key);
      if (bucket?.timer) clearTimeout(bucket.timer);
      this.buckets.delete(key);
      return;
    }
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }
}

export const sharedFillCoalescer = new FillCoalescer<FillAlertSummaryItem>();
