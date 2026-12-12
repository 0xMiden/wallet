import {
  buildUsdcSpotCtxMap,
  readBoundedUnitInterval,
  readObservedYesProbability,
  type RawSpotAssetCtx,
  type RawSpotMetaAndAssetCtxsResponse
} from '../../../src/lib/predictions/venues/hyperliquid-hip4/spot-context';

import { encryptEnvelopeForDevice } from './crypto';
import { sendApnsPush, type ApnsTransport } from './push/apns';
import { sendFcmPush, type FcmCredentialFlight, type FcmTransport } from './push/fcm';
import { assertRedactedPushBanner } from './push/redact';
import type { AlertSeverity, DeviceRecord, Env, QuietHoursConfig, RuleRecord } from './types';
import { sanitizeServerRoute, type AlertsAccountScope } from './validation';

interface PerpsMarketPrices {
  mid?: number;
  mark?: number;
  oracle?: number;
}

export interface MarketEvalOverrides {
  spotPrices?: Record<string, { price: number; pct24h?: number }>;
  perpsMids?: Record<string, number>;
  perpsPct24h?: Record<string, number>;
  perpsMidsByNetwork?: Record<string, Record<string, number>>;
  perpsPricesByNetwork?: Record<string, Record<string, PerpsMarketPrices>>;
  perpsPct24hByNetwork?: Record<string, Record<string, number>>;
  perpsCanonicalCoinsByNetwork?: Record<string, Record<string, string>>;
  perpsPositions?: Record<string, Array<{ coin: string; distancePct: number }>>;
  perpsPositionsByNetwork?: Record<string, Record<string, Array<{ coin: string; distancePct: number }>>>;
  perpsFills?: Record<string, Array<{ coin: string; tid: number }>>;
  perpsFillsByNetwork?: Record<string, Record<string, Array<{ coin: string; tid: number }>>>;
  predictionOdds?: Record<number, number>;
  predictionOddsByNetwork?: Record<string, Record<number, number>>;
  predictionFills?: Record<string, Array<{ outcomeId: number; tid: number }>>;
  predictionFillsByNetwork?: Record<string, Record<string, Array<{ outcomeId: number; tid: number }>>>;
  settledOutcomes?: number[];
  settledOutcomesByNetwork?: Record<string, number[]>;
  oneClickStatuses?: Record<string, 'PENDING_DEPOSIT' | 'PROCESSING' | 'SUCCESS' | 'REFUNDED' | 'FAILED'>;
  matchedNoteTagPrefixes?: number[];
}

export interface DispatchEventCandidate {
  profileId: string;
  ruleId?: string;
  kind: string;
  category: string;
  severity: AlertSeverity;
  redactedTitle: string;
  redactedBody: string;
  detailedTitle: string;
  detailedBody: string;
  richPublicTitle?: string;
  richPublicBody?: string;
  isPublicMarketAlert?: boolean;
  route: string;
  primaryAction?: Record<string, unknown>;
  /** Copied into the encrypted detail only. Never a route or push-data field. */
  burnerAddress?: string;
  testPushScope?: RegisteredTestPushScope;
}

interface RegisteredTestPushScope extends AlertsAccountScope {
  deviceId: string;
  registrationId: string;
}

const TEST_PUSH_REGISTRATION_SCOPE = 'registration_id = ? AND account_ref = ? AND origin_network = ?';
const testPushScopeBindings = (scope: RegisteredTestPushScope) => [scope.registrationId, scope.accountRef, scope.network];

function spotMarketSymbol(params: Record<string, unknown>): string {
  if (params.quoteState === 'unlisted' || params.quoteState === 'unknown') return '';
  return String(params.symbol ?? '').trim().toUpperCase();
}

function spotAlertDestination(
  ruleId: string, tokenId: unknown
): Pick<DispatchEventCandidate, 'route' | 'primaryAction'> {
  if (typeof tokenId !== 'string' || !tokenId) return { route: '/alerts?tab=inbox' };
  const route = `/token-detail/${tokenId}?action=trade&alertId=${ruleId}`;
  return { route, primaryAction: { id: 'trade', labelKey: 'alertsActionTrade', fallbackLabel: 'Trade', route } };
}

const HYSTERESIS_RATIO = 0.005;
const TERMINAL_ONE_CLICK = new Set(['SUCCESS', 'REFUNDED', 'FAILED']);
const BINANCE_VISION_API = 'https://data-api.binance.vision/api/v3/ticker/24hr';
const KRAKEN_PRICE_API = 'https://api.kraken.com/0/public/Ticker';
const INBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DELIVERY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SETTLEMENT_DELIVERY_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const CRON_LEASE_MS = 55_000;
const SPOT_FALLBACK_BUDGET_MS = 12_000;
const CRON_MARKET_BUDGET_MS = 25_000;
const CRON_SOFT_BUDGET_MS = 45_000;
const ACTIVE_RULES_BATCH_LIMIT = 500;
const PUSH_DISPATCH_CONCURRENCY = 8;
const SPOT_FETCH_CONCURRENCY = 6;
const MARKET_FETCH_TIMEOUT_MS = 8_000;

interface BinanceTickerEntry {
  symbol?: string;
  lastPrice?: string;
  priceChangePercent?: string;
}

function ingestBinanceSpotPayload(
  target: Record<string, { price: number; pct24h?: number }>,
  payload: unknown
): void {
  const list = (Array.isArray(payload) ? payload : payload && typeof payload === 'object' ? [payload] : []) as BinanceTickerEntry[];
  for (const entry of list) {
    const base = String(entry.symbol ?? '').replace(/USDT$/, '');
    const price = Number(entry.lastPrice);
    const pct24h = Number(entry.priceChangePercent);
    if (base && Number.isFinite(price) && price > 0) {
      target[base] = { price, ...(Number.isFinite(pct24h) ? { pct24h } : {}) };
    }
  }
}

const KRAKEN_BASE_ALIASES: Record<string, string> = {
  BTC: 'XBT',
  DOGE: 'XDG'
};

function toKrakenBaseSymbol(sym: string): string {
  const upper = sym.trim().toUpperCase();
  return KRAKEN_BASE_ALIASES[upper] ?? upper;
}

interface KrakenTickerPayload {
  error?: unknown[];
  result?: Record<string, { c?: [string, string]; o?: string }>;
}

function ingestKrakenSpotPayload(
  target: Record<string, { price: number; pct24h?: number }>,
  body: KrakenTickerPayload,
  symbols: readonly string[]
): void {
  if (!body.result || typeof body.result !== 'object') return;
  for (const sym of symbols) {
    const krakenSym = toKrakenBaseSymbol(sym);
    const entry =
      body.result[`${krakenSym}USD`] ??
      body.result[`${krakenSym}ZUSD`] ??
      body.result[`X${krakenSym}ZUSD`] ??
      body.result[`Z${krakenSym}ZUSD`];
    const last = Number(entry?.c?.[0]);
    const open = Number(entry?.o);
    if (Number.isFinite(last) && last > 0) {
      const pct24h = Number.isFinite(open) && open > 0 ? ((last - open) / open) * 100 : undefined;
      target[sym] = { price: last, ...(pct24h !== undefined ? { pct24h } : {}) };
    }
  }
}

async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  deadlineMs?: number
): Promise<void> {
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (idx < items.length) {
        if (deadlineMs !== undefined && Date.now() >= deadlineMs) break;
        const item = items[idx++]!;
        await fn(item);
      }
    })
  );
}

function readPositivePerpsPrice(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : undefined;
}

function lookupCaseInsensitive<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  if (!map) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
  const upper = key.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(map, upper)) return map[upper];
  return Object.entries(map).find(([entryKey]) => entryKey.toUpperCase() === upper)?.[1];
}

function hyperliquidInfoUrl(network: string): string {
  return network === 'testnet' ? 'https://api.hyperliquid-testnet.xyz/info' : 'https://api.hyperliquid.xyz/info';
}

function channelFor(category: string, severity: AlertSeverity): string {
  if (category === 'perps') return severity === 'urgent' ? 'miden_perps_urgent' : 'miden_perps_alerts';
  if (category === 'predictions') return 'miden_predictions_alerts';
  if (category === 'prices') return 'miden_price_alerts';
  return 'miden_notes';
}

function localMinutesInTz(nowMs: number, timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit'
    }).formatToParts(new Date(nowMs));
    const h = Number(parts.find(p => p.type === 'hour')?.value ?? '0') % 24;
    const m = Number(parts.find(p => p.type === 'minute')?.value ?? '0') % 60;
    return h * 60 + m;
  } catch {
    const d = new Date(nowMs);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
}

export function isDeviceSuppressedByQuietHours(
  quietHoursJson: string | null,
  severity: AlertSeverity,
  nowMs: number
): boolean {
  if (!quietHoursJson) return false;
  let q: Partial<QuietHoursConfig>;
  try {
    q = JSON.parse(quietHoursJson) as Partial<QuietHoursConfig>;
  } catch {
    return false;
  }
  if (!q.enabled || typeof q.startMin !== 'number' || typeof q.endMin !== 'number') return false;
  if (severity === 'urgent' && q.allowUrgent !== false) return false;
  if (q.startMin === q.endMin) return true;
  const cur = localMinutesInTz(nowMs, typeof q.timezone === 'string' && q.timezone ? q.timezone : 'UTC');
  return q.startMin < q.endMin ? cur >= q.startMin && cur < q.endMin : cur >= q.startMin || cur < q.endMin;
}

/** Null column and a missing key stay enabled. Explicit false is the only opt-out. */
function deviceCategoryAllowedSql(): string {
  return '(category_prefs_json IS NULL OR json_extract(category_prefs_json, ?) IS NOT 0)';
}

function categoryPrefPath(category: string): string {
  return `$.${category}`;
}

class MarketBudgetDeferred extends Error {}

interface LookupSignals {
  providerFailure: boolean;
  budgetDeferred: boolean;
}

function createLookupSignals(): LookupSignals {
  return { providerFailure: false, budgetDeferred: false };
}

function noteKrakenProviderError(signals: LookupSignals, error: unknown): void {
  if (!Array.isArray(error) || error.some(entry => /unknown asset pair/i.test(String(entry)))) return;
  if (error.some(entry => /rate limit/i.test(String(entry)))) signals.providerFailure = true;
}

function recordLookup(counts: { providerFailures: number; budgetDeferrals: number }, signals: LookupSignals): void {
  if (signals.budgetDeferred) counts.budgetDeferrals += 1;
  if (signals.providerFailure) counts.providerFailures += 1;
}

async function boundedMarketJson<T>(
  fetchImpl: typeof fetch,
  signals: LookupSignals,
  url: string,
  init: RequestInit,
  deadlineMs = Infinity
): Promise<{ status: number; body: T | undefined }> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) throw new MarketBudgetDeferred();
  const signal = AbortSignal.timeout(Math.max(1, Math.min(MARKET_FETCH_TIMEOUT_MS, remainingMs)));
  try {
    const response = await fetchImpl(url, { redirect: 'manual', ...init, signal });
    if (response.status >= 500 || response.status === 429) signals.providerFailure = true;
    return { status: response.status, body: response.ok ? await response.json<T>() : undefined };
  } catch (error) {
    if (
      remainingMs <= MARKET_FETCH_TIMEOUT_MS &&
      signal.aborted &&
      (error === signal.reason || (error instanceof Error && error.name === 'AbortError'))
    ) {
      throw new MarketBudgetDeferred();
    }
    signals.providerFailure = true;
    throw error;
  }
}

async function runSpotPerSymbolFallback(
  symbols: readonly string[],
  deadlineMs: number,
  deferredSymbols: Set<string>,
  fn: (sym: string) => Promise<void>,
  signals: LookupSignals
): Promise<void> {
  const pendingSymbols = new Set(symbols);
  await runBoundedPool(
    symbols,
    SPOT_FETCH_CONCURRENCY,
    async sym => {
      try {
        await fn(sym);
      } catch (error) {
        if (error instanceof MarketBudgetDeferred) return;
      }
      pendingSymbols.delete(sym);
    },
    deadlineMs
  );
  if (pendingSymbols.size > 0) signals.budgetDeferred = true;
  for (const sym of pendingSymbols) deferredSymbols.add(sym);
}

export interface CronMarketResolution {
  marketData: MarketEvalOverrides;
  isRuleUnresolved: (rule: RuleRecord) => boolean;
  providerFailures: number;
  budgetDeferrals: number;
}

function recordPriorityTask(
  seen: Map<string, number>,
  key: string,
  idx: number
): boolean {
  if (seen.has(key)) return false;
  seen.set(key, idx);
  return true;
}

function ruleLifecycle(rule: RuleRecord, nowMs: number): 'expired' | 'snoozed' | 'ready' {
  if (typeof rule.expires_at === 'number' && nowMs >= rule.expires_at) return 'expired';
  if (typeof rule.snoozed_until === 'number' && nowMs < rule.snoozed_until) return 'snoozed';
  return 'ready';
}

async function resolveCronMarketDataInternal(
  rules: RuleRecord[],
  fetchImpl: typeof fetch = fetch,
  env: Partial<Env> = {},
  nowMs = Date.now(),
  fallbackDeadlineMs = Date.now() + SPOT_FALLBACK_BUDGET_MS,
  marketDeadlineMs?: number
): Promise<CronMarketResolution> {
  const spotSymbols = new Set<string>();
  const noteTagPrefixes = new Set<number>();
  const seenKeys = new Map<string, number>();

  const out: MarketEvalOverrides = {};
  const unresolvedSpotSymbols = new Set<string>();
  const unresolvedHyperCoreNets = new Set<string>();
  const unresolvedMarginBurners = new Set<string>();
  const unresolvedFillBurners = new Set<string>();
  const unresolvedPredNets = new Set<string>();
  const unresolvedPredictionOdds = new Set<string>();
  const unresolvedOneClickAddrs = new Set<string>();
  let unresolvedNoteTag = false;
  const lookupCounts = { providerFailures: 0, budgetDeferrals: 0 };

  type ScheduledTask = { priority: number; subPriority: number; run: () => Promise<void> };
  const tasks: ScheduledTask[] = [];

  for (let idx = 0; idx < rules.length; idx += 1) {
    const rule = rules[idx]!;
    if (ruleLifecycle(rule, nowMs) !== 'ready') continue;
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(rule.params_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const net = rule.network === 'testnet' ? 'testnet' : 'mainnet';
    if (rule.kind === 'spot_price_target' || rule.kind === 'spot_pct_move_24h') {
      const sym = spotMarketSymbol(p);
      if (sym) {
        spotSymbols.add(sym);
        recordPriorityTask(seenKeys, 'spot', idx);
      }
    } else if (rule.kind === 'perps_price_target' || rule.kind === 'perps_pct_move_24h') {
      if (recordPriorityTask(seenKeys, `hc:${net}`, idx)) {
        tasks.push({ priority: idx, subPriority: 0, run: () => fetchHyperCoreNet(net) });
      }
    } else if (rule.kind === 'perps_margin_health') {
      const burner = String(p.burnerAddress ?? '').trim().toLowerCase();
      if (burner) {
        if (recordPriorityTask(seenKeys, `hc:${net}`, idx)) {
          tasks.push({ priority: idx, subPriority: 0, run: () => fetchHyperCoreNet(net) });
        }
        const key = `${net}:${burner}`;
        if (recordPriorityTask(seenKeys, `margin:${key}`, idx)) {
          tasks.push({ priority: idx, subPriority: 1, run: () => fetchMarginBurner(net, burner, key) });
        }
      }
    } else if (rule.kind === 'perps_fill' || rule.kind === 'prediction_fill') {
      const burner = String(p.burnerAddress ?? '').trim().toLowerCase();
      if (burner) {
        const key = `${net}:${burner}`;
        if (recordPriorityTask(seenKeys, `fill:${key}`, idx)) {
          tasks.push({ priority: idx, subPriority: 1, run: () => fetchFillBurner(net, burner, key) });
        }
      }
    } else if (rule.kind === 'prediction_odds_target' || rule.kind === 'prediction_settlement') {
      if (recordPriorityTask(seenKeys, `pred:${net}`, idx)) {
        tasks.push({ priority: idx, subPriority: 0, run: () => fetchPredNet(net) });
      }
    } else if (rule.kind === 'one_click_settlement') {
      const addr = String(p.depositAddress ?? '').trim();
      if (addr && recordPriorityTask(seenKeys, `oc:${addr}`, idx)) {
        tasks.push({ priority: idx, subPriority: 1, run: () => fetchOneClickAddr(addr) });
      }
    } else if (rule.kind === 'miden_notetag_wakeup') {
      const prefix = Number(p.prefix);
      if (Number.isInteger(prefix) && prefix >= 0 && prefix < 2 ** 14) {
        noteTagPrefixes.add(prefix);
        recordPriorityTask(seenKeys, 'notetag', idx);
      }
    }
  }

  async function fetchHyperCoreNet(net: string): Promise<void> {
    const signals = createLookupSignals();
    try {
      const { body: data } = await boundedMarketJson<[
        { universe?: Array<{ name?: string }> },
        Array<{ midPx?: string | null; markPx?: string; oraclePx?: string; prevDayPx?: string }>
      ]>(
        fetchImpl,
        signals,
        hyperliquidInfoUrl(net),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'metaAndAssetCtxs' })
        },
        marketDeadlineMs
      );
      if (!data) return;
      const universe = data[0]?.universe ?? [];
      const ctxs = data[1] ?? [];
      out.perpsMidsByNetwork = out.perpsMidsByNetwork ?? {};
      out.perpsPricesByNetwork = out.perpsPricesByNetwork ?? {};
      out.perpsPct24hByNetwork = out.perpsPct24hByNetwork ?? {};
      out.perpsCanonicalCoinsByNetwork = out.perpsCanonicalCoinsByNetwork ?? {};
      const netMarks: Record<string, number> = {};
      const netPrices: Record<string, PerpsMarketPrices> = {};
      const netPct: Record<string, number> = {};
      const netCanonical: Record<string, string> = {};
      for (let i = 0; i < universe.length; i += 1) {
        const rawCoin = universe[i]?.name?.trim();
        if (!rawCoin) continue;
        const upperCoin = rawCoin.toUpperCase();
        const context = ctxs[i];
        const mid = readPositivePerpsPrice(context?.midPx);
        const mark = readPositivePerpsPrice(context?.markPx);
        const oracle = readPositivePerpsPrice(context?.oraclePx);
        if (mid === undefined && mark === undefined && oracle === undefined) continue;
        netCanonical[upperCoin] = rawCoin;
        netPrices[upperCoin] = {
          ...(mid === undefined ? {} : { mid }),
          ...(mark === undefined ? {} : { mark }),
          ...(oracle === undefined ? {} : { oracle })
        };
        if (mark !== undefined) {
          netMarks[upperCoin] = mark;
          const prev = readPositivePerpsPrice(context?.prevDayPx);
          if (prev !== undefined) netPct[upperCoin] = ((mark - prev) / prev) * 100;
        }
      }
      out.perpsMidsByNetwork[net] = netMarks;
      out.perpsPricesByNetwork[net] = netPrices;
      out.perpsPct24hByNetwork[net] = netPct;
      out.perpsCanonicalCoinsByNetwork[net] = netCanonical;
    } catch (error) {
      if (error instanceof MarketBudgetDeferred) {
        signals.budgetDeferred = true;
        unresolvedHyperCoreNets.add(net);
      }
    } finally {
      recordLookup(lookupCounts, signals);
    }
  }

  async function fetchMarginBurner(net: string, burner: string, key: string): Promise<void> {
    out.perpsPositionsByNetwork = out.perpsPositionsByNetwork ?? {};
    out.perpsPositionsByNetwork[net] = out.perpsPositionsByNetwork[net] ?? {};
    const signals = createLookupSignals();
    try {
      const { body: ch } = await boundedMarketJson<{
        assetPositions?: Array<{ position?: { coin?: string; szi?: string; liquidationPx?: string | null } }>;
      }>(
        fetchImpl,
        signals,
        hyperliquidInfoUrl(net),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'clearinghouseState', user: burner })
        },
        marketDeadlineMs
      );
      if (!ch) return;
      const list: Array<{ coin: string; distancePct: number }> = [];
      for (const item of ch.assetPositions ?? []) {
        const pos = item.position;
        const coin = pos?.coin?.trim();
        if (!coin) continue;
        const szi = Number(pos?.szi);
        const liq = Number(pos?.liquidationPx);
        const markPx = out.perpsPricesByNetwork?.[net]?.[coin.toUpperCase()]?.mark;
        if (markPx === undefined || !Number.isFinite(szi) || szi === 0 || !Number.isFinite(liq) || liq <= 0) {
          continue;
        }
        const diff = szi > 0 ? markPx - liq : liq - markPx;
        list.push({ coin, distancePct: Math.max(0, (diff / markPx) * 100) });
      }
      out.perpsPositionsByNetwork[net]![burner] = list;
    } catch (error) {
      if (error instanceof MarketBudgetDeferred) {
        signals.budgetDeferred = true;
        unresolvedMarginBurners.add(key);
      }
    } finally {
      recordLookup(lookupCounts, signals);
    }
  }

  async function fetchFillBurner(net: string, burner: string, key: string): Promise<void> {
    out.perpsFillsByNetwork = out.perpsFillsByNetwork ?? {};
    out.perpsFillsByNetwork[net] = out.perpsFillsByNetwork[net] ?? {};
    out.predictionFillsByNetwork = out.predictionFillsByNetwork ?? {};
    out.predictionFillsByNetwork[net] = out.predictionFillsByNetwork[net] ?? {};
    const signals = createLookupSignals();
    try {
      const { body: rawFills } = await boundedMarketJson<Array<{ coin?: string; tid?: number }>>(
        fetchImpl,
        signals,
        hyperliquidInfoUrl(net),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'userFillsByTime', user: burner, startTime: nowMs - 5 * 60_000 })
        },
        marketDeadlineMs
      );
      if (!rawFills) return;
      out.perpsFillsByNetwork[net]![burner] = rawFills
        .filter(f => typeof f.coin === 'string' && !f.coin.startsWith('#') && typeof f.tid === 'number')
        .map(f => ({ coin: f.coin!, tid: f.tid! }));
      out.predictionFillsByNetwork[net]![burner] = rawFills
        .filter(f => typeof f.coin === 'string' && f.coin.startsWith('#') && typeof f.tid === 'number')
        .map(f => ({ outcomeId: Math.floor(Number(f.coin!.slice(1)) / 10), tid: f.tid! }))
        .filter(f => Number.isFinite(f.outcomeId) && f.outcomeId >= 0);
    } catch (error) {
      if (error instanceof MarketBudgetDeferred) {
        signals.budgetDeferred = true;
        unresolvedFillBurners.add(key);
      }
    } finally {
      recordLookup(lookupCounts, signals);
    }
  }

  async function fetchPredNet(net: string): Promise<void> {
    const signals = createLookupSignals();
    try {
      const { body: meta } = await boundedMarketJson<{
        outcomes?: Array<{ outcome?: number; quoteToken?: string; settled?: boolean; yesPx?: string }>;
        questions?: Array<{ settledNamedOutcomes?: number[] }>;
      }>(
        fetchImpl,
        signals,
        hyperliquidInfoUrl(net),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'outcomeMeta' })
        },
        marketDeadlineMs
      );
      if (!meta) return;
      let spotContexts: ReadonlyMap<string, RawSpotAssetCtx> | undefined;
      let spotDeferred = false;
      try {
        const { body: spotData } = await boundedMarketJson<RawSpotMetaAndAssetCtxsResponse>(
          fetchImpl,
          signals,
          hyperliquidInfoUrl(net),
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'spotMetaAndAssetCtxs' })
          },
          marketDeadlineMs
        );
        if (spotData) spotContexts = buildUsdcSpotCtxMap(spotData);
      } catch (error) {
        spotDeferred = error instanceof MarketBudgetDeferred;
        if (spotDeferred) signals.budgetDeferred = true;
      }
      out.predictionOddsByNetwork = out.predictionOddsByNetwork ?? {};
      out.predictionOddsByNetwork[net] = out.predictionOddsByNetwork[net] ?? {};
      out.settledOutcomesByNetwork = out.settledOutcomesByNetwork ?? {};
      out.settledOutcomesByNetwork[net] = out.settledOutcomesByNetwork[net] ?? [];
      const settled = new Set((meta.questions ?? []).flatMap(question => question.settledNamedOutcomes ?? []));
      for (const item of meta.outcomes ?? []) {
        if (typeof item.outcome !== 'number' || !Number.isSafeInteger(item.outcome) || item.outcome < 0) continue;
        if (item.quoteToken && item.quoteToken.toUpperCase() !== 'USDC') continue;
        if (item.settled || settled.has(item.outcome)) {
          out.settledOutcomesByNetwork[net]!.push(item.outcome);
          continue;
        }
        const yes =
          readObservedYesProbability(spotContexts?.get(`#${item.outcome * 10}`)) ?? readBoundedUnitInterval(item.yesPx);
        if (yes !== null) {
          out.predictionOddsByNetwork[net]![item.outcome] = yes * 100;
        } else if (spotDeferred) {
          unresolvedPredictionOdds.add(`${net}:${item.outcome}`);
        }
      }
    } catch (error) {
      if (error instanceof MarketBudgetDeferred) {
        signals.budgetDeferred = true;
        unresolvedPredNets.add(net);
      }
    } finally {
      recordLookup(lookupCounts, signals);
    }
  }

  async function fetchOneClickAddr(addr: string): Promise<void> {
    out.oneClickStatuses = out.oneClickStatuses ?? {};
    if (!env.ONE_CLICK_API_URL) return;
    const base = env.ONE_CLICK_API_URL.replace(/\/+$/, '');
    const signals = createLookupSignals();
    try {
      const { body } = await boundedMarketJson<{ status?: string }>(
        fetchImpl,
        signals,
        `${base}/v0/status?depositAddress=${encodeURIComponent(addr)}`,
        {},
        marketDeadlineMs
      );
      const status = body?.status;
      if (
        status === 'PENDING_DEPOSIT' ||
        status === 'PROCESSING' ||
        status === 'SUCCESS' ||
        status === 'REFUNDED' ||
        status === 'FAILED'
      ) {
        out.oneClickStatuses[addr] = status;
      }
    } catch (error) {
      if (error instanceof MarketBudgetDeferred) {
        signals.budgetDeferred = true;
        unresolvedOneClickAddrs.add(addr);
      }
    } finally {
      recordLookup(lookupCounts, signals);
    }
  }

  const spotPri = seenKeys.get('spot');
  if (spotSymbols.size > 0 && spotPri !== undefined) {
    tasks.push({
      priority: spotPri,
      subPriority: 0,
      run: async () => {
        const signals = createLookupSignals();
        try {
          const allSpotSymbols = [...spotSymbols];
          const effectiveSpotDeadline = Math.min(fallbackDeadlineMs, marketDeadlineMs ?? Infinity);
          const spotPrices: Record<string, { price: number; pct24h?: number }> = {};
          let binanceSymbolRejection = false;

          try {
            const pairs = allSpotSymbols.map(s => `${s}USDT`);
            const { status, body } = await boundedMarketJson<unknown>(
              fetchImpl,
              signals,
              `${BINANCE_VISION_API}?symbols=${encodeURIComponent(JSON.stringify(pairs))}`,
              {},
              marketDeadlineMs
            );
            binanceSymbolRejection = status === 400;
            ingestBinanceSpotPayload(spotPrices, body);
          } catch (error) {
            if (error instanceof MarketBudgetDeferred) {
              signals.budgetDeferred = true;
              for (const sym of allSpotSymbols) unresolvedSpotSymbols.add(sym);
            }
          }

          if (binanceSymbolRejection && allSpotSymbols.length > 1) {
            await runSpotPerSymbolFallback(
              allSpotSymbols,
              effectiveSpotDeadline,
              unresolvedSpotSymbols,
              async sym => {
                const { body } = await boundedMarketJson<unknown>(
                  fetchImpl,
                  signals,
                  `${BINANCE_VISION_API}?symbol=${encodeURIComponent(`${sym}USDT`)}`,
                  {},
                  effectiveSpotDeadline
                );
                ingestBinanceSpotPayload(spotPrices, body);
              },
              signals
            );
          }

          const missingAfterBinance = allSpotSymbols.filter(sym => !spotPrices[sym]);
          if (missingAfterBinance.length > 0) {
            let krakenSymbolRejection = false;
            try {
              const krakenPairs = missingAfterBinance.map(s => `${toKrakenBaseSymbol(s)}USD`).join(',');
              const { body } = await boundedMarketJson<KrakenTickerPayload>(
                fetchImpl,
                signals,
                `${KRAKEN_PRICE_API}?pair=${encodeURIComponent(krakenPairs)}`,
                {},
                marketDeadlineMs
              );
              if (body) {
                if (!Array.isArray(body.error) || body.error.length === 0) {
                  ingestKrakenSpotPayload(spotPrices, body, missingAfterBinance);
                } else if (body.error.some(err => /unknown asset pair/i.test(String(err)))) {
                  krakenSymbolRejection = true;
                } else {
                  noteKrakenProviderError(signals, body.error);
                }
              }
            } catch (error) {
              if (error instanceof MarketBudgetDeferred) {
                signals.budgetDeferred = true;
                for (const sym of missingAfterBinance) unresolvedSpotSymbols.add(sym);
              }
            }

            if (krakenSymbolRejection && missingAfterBinance.length > 1) {
              await runSpotPerSymbolFallback(
                missingAfterBinance,
                effectiveSpotDeadline,
                unresolvedSpotSymbols,
                async sym => {
                  const pair = `${toKrakenBaseSymbol(sym)}USD`;
                  const { body } = await boundedMarketJson<KrakenTickerPayload>(
                    fetchImpl,
                    signals,
                    `${KRAKEN_PRICE_API}?pair=${encodeURIComponent(pair)}`,
                    {},
                    effectiveSpotDeadline
                  );
                  if (body && (!Array.isArray(body.error) || body.error.length === 0)) {
                    ingestKrakenSpotPayload(spotPrices, body, [sym]);
                  } else {
                    noteKrakenProviderError(signals, body?.error);
                  }
                },
                signals
              );
            }
          }

          if (Object.keys(spotPrices).length > 0) {
            out.spotPrices = spotPrices;
          }
        } finally {
          recordLookup(lookupCounts, signals);
        }
      }
    });
  }

  const ntPri = seenKeys.get('notetag');
  if (noteTagPrefixes.size > 0 && env.MIDEN_NOTE_TAG_API_URL && ntPri !== undefined) {
    tasks.push({
      priority: ntPri,
      subPriority: 0,
      run: async () => {
        const signals = createLookupSignals();
        try {
          const base = env.MIDEN_NOTE_TAG_API_URL!.replace(/\/+$/, '');
          const prefixes = [...noteTagPrefixes].sort((a, b) => a - b).join(',');
          const { body } = await boundedMarketJson<{ matchedPrefixes?: unknown }>(
            fetchImpl,
            signals,
            `${base}/v1/matched-notetags?prefixes=${encodeURIComponent(prefixes)}`,
            {},
            marketDeadlineMs
          );
          if (body) {
            const validPrefixes = new Set(noteTagPrefixes);
            out.matchedNoteTagPrefixes = Array.isArray(body.matchedPrefixes)
              ? body.matchedPrefixes.filter(
                  (prefix): prefix is number => typeof prefix === 'number' && validPrefixes.has(prefix)
                )
              : [];
          }
        } catch (error) {
          if (error instanceof MarketBudgetDeferred) {
            signals.budgetDeferred = true;
            unresolvedNoteTag = true;
          }
        } finally {
          recordLookup(lookupCounts, signals);
        }
      }
    });
  }

  // Execute tasks in earliest-rule priority order so trailing slow work cannot starve leading rules.
  tasks.sort((a, b) => a.priority - b.priority || a.subPriority - b.subPriority);
  for (const task of tasks) {
    await task.run();
  }

  const isRuleUnresolved = (rule: RuleRecord): boolean => {
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(rule.params_json) as Record<string, unknown>;
    } catch {
      return false;
    }
    const net = rule.network === 'testnet' ? 'testnet' : 'mainnet';
    if (rule.kind === 'spot_price_target' || rule.kind === 'spot_pct_move_24h') {
      const sym = spotMarketSymbol(p);
      const quote = out.spotPrices?.[sym];
      const hasQuote = rule.kind === 'spot_price_target' ? quote?.price !== undefined : quote?.pct24h !== undefined;
      return unresolvedSpotSymbols.has(sym) && !hasQuote;
    }
    if (rule.kind === 'perps_price_target' || rule.kind === 'perps_pct_move_24h') {
      return unresolvedHyperCoreNets.has(net);
    }
    if (rule.kind === 'perps_margin_health') {
      const burner = String(p.burnerAddress ?? '').trim().toLowerCase();
      return Boolean(
        burner && (unresolvedHyperCoreNets.has(net) || unresolvedMarginBurners.has(`${net}:${burner}`))
      );
    }
    if (rule.kind === 'perps_fill' || rule.kind === 'prediction_fill') {
      const burner = String(p.burnerAddress ?? '').trim().toLowerCase();
      return Boolean(burner && unresolvedFillBurners.has(`${net}:${burner}`));
    }
    if (rule.kind === 'prediction_odds_target') {
      return unresolvedPredNets.has(net) || unresolvedPredictionOdds.has(`${net}:${Number(p.outcomeId)}`);
    }
    if (rule.kind === 'prediction_settlement') {
      return unresolvedPredNets.has(net);
    }
    if (rule.kind === 'one_click_settlement') {
      const addr = String(p.depositAddress ?? '').trim();
      return Boolean(addr && unresolvedOneClickAddrs.has(addr));
    }
    if (rule.kind === 'miden_notetag_wakeup') {
      return unresolvedNoteTag;
    }
    return false;
  };

  return {
    marketData: out,
    isRuleUnresolved,
    providerFailures: lookupCounts.providerFailures,
    budgetDeferrals: lookupCounts.budgetDeferrals
  };
}

export async function resolveCronMarketData(
  rules: RuleRecord[],
  fetchImpl: typeof fetch = fetch,
  env: Partial<Env> = {},
  nowMs = Date.now(),
  fallbackDeadlineMs = Date.now() + SPOT_FALLBACK_BUDGET_MS
): Promise<MarketEvalOverrides> {
  const { marketData } = await resolveCronMarketDataInternal(rules, fetchImpl, env, nowMs, fallbackDeadlineMs);
  return marketData;
}

interface PreparedDispatchPayload {
  eventId: string;
  profileGeneration: number;
  safeBanner: { title: string; body: string };
  safeRoute: string;
  devices: DeviceRecord[];
  envelopesByDevice: Record<string, string>;
}

async function prepareDispatchEnvelopes(
  db: D1Database,
  candidate: DispatchEventCandidate,
  expectedGeneration?: number,
  targetDeviceId?: string
): Promise<PreparedDispatchPayload | null> {
  const profileRow = await db
    .prepare('SELECT generation FROM profiles WHERE profile_id = ?')
    .bind(candidate.profileId)
    .first<{ generation: number }>();
  if (!profileRow || (expectedGeneration !== undefined && profileRow.generation !== expectedGeneration)) {
    return null;
  }
  const profileGeneration = profileRow.generation;

  const safeBanner = assertRedactedPushBanner({
    title: candidate.redactedTitle,
    body: candidate.redactedBody
  });
  const safeRoute = sanitizeServerRoute(candidate.route);
  const eventId = `evt_${crypto.randomUUID()}`;
  const testScope = candidate.testPushScope;
  const deviceId = testScope?.deviceId ?? targetDeviceId;
  const devicesRes = deviceId
    ? await db
        .prepare(
          `SELECT * FROM devices WHERE profile_id = ? AND device_id = ? AND profile_generation = ?
           ${testScope ? `AND ${TEST_PUSH_REGISTRATION_SCOPE}` : ''}`
        )
        .bind(candidate.profileId, deviceId, profileGeneration, ...(testScope ? testPushScopeBindings(testScope) : []))
        .all<DeviceRecord>()
    : await db
        .prepare('SELECT * FROM devices WHERE profile_id = ? AND profile_generation = ?')
        .bind(candidate.profileId, profileGeneration)
        .all<DeviceRecord>();
  const devices = devicesRes.results ?? [];

  const envelopesByDevice: Record<string, string> = {};
  for (const device of devices) {
    try {
      envelopesByDevice[device.device_id] = encryptEnvelopeForDevice(
        {
          detailedTitle: candidate.detailedTitle,
          detailedBody: candidate.detailedBody,
          route: safeRoute,
          ...(candidate.primaryAction ? { primaryAction: candidate.primaryAction } : {}),
          ...(candidate.burnerAddress ? { burnerAddress: candidate.burnerAddress } : {}),
          ...(testScope ? { accountRef: testScope.accountRef, originNetwork: testScope.network } : {})
        },
        device.e2ee_public_key,
        { profileId: candidate.profileId, deviceId: device.device_id, eventId }
      );
    } catch {
      // Isolate per-device crypto errors so healthy devices remain unaffected
    }
  }

  return { eventId, profileGeneration, safeBanner, safeRoute, devices, envelopesByDevice };
}

function buildInboxInsertStatement(
  db: D1Database,
  prepared: PreparedDispatchPayload,
  candidate: DispatchEventCandidate,
  nowMs: number,
  guardSql: string,
  guardBinds: unknown[],
  armRevision: number | null = null,
  origin: { network: string | null; accountRef: string | null } = { network: null, accountRef: null }
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO inbox_events (event_id, profile_id, rule_id, kind, category, severity, redacted_title, redacted_body, route, e2ee_envelope, created_at, expires_at, rule_arm_rev, origin_network, account_ref, target_device_id, target_registration_id)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ${guardSql}`
    )
    .bind(
      prepared.eventId,
      candidate.profileId,
      candidate.ruleId ?? null,
      candidate.kind,
      candidate.category,
      candidate.severity,
      prepared.safeBanner.title,
      prepared.safeBanner.body,
      prepared.safeRoute,
      Object.keys(prepared.envelopesByDevice).length > 0 ? JSON.stringify(prepared.envelopesByDevice) : null,
      nowMs,
      nowMs + INBOX_RETENTION_MS,
      armRevision,
      origin.network,
      origin.accountRef,
      candidate.testPushScope?.deviceId ?? null,
      candidate.testPushScope?.registrationId ?? null,
      ...guardBinds
    );
}

async function deliverPreparedPushes(
  db: D1Database,
  env: Env,
  prepared: PreparedDispatchPayload,
  candidate: DispatchEventCandidate,
  nowMs: number,
  transports?: { apns?: ApnsTransport; fcm?: FcmTransport }
): Promise<{ deliveredDevices: number; deliveryFailures: number; quietHoursSuppressed: number }> {
  const { eventId, profileGeneration, safeBanner, safeRoute, devices, envelopesByDevice } = prepared;
  const testScope = candidate.testPushScope;
  let deliveredDevices = 0;
  let deliveryFailures = 0;
  let quietHoursSuppressed = 0;
  let nextDeviceIndex = 0;
  // A pending provider request belongs to this dispatch's Worker invocation.
  const fcmCredentialFlight: FcmCredentialFlight = {};

  const dispatchDevice = async (device: DeviceRecord): Promise<void> => {
    let failed = false;
    try {
      const envelope = envelopesByDevice[device.device_id];
      const pushToken = device.push_token;
      if (!envelope || !pushToken || (device.platform !== 'ios' && device.platform !== 'android')) return;
      if (isDeviceSuppressedByQuietHours(device.quiet_hours_json, candidate.severity, nowMs)) {
        quietHoursSuppressed += 1;
        return;
      }

      const canSend = async () => {
        const live = await db
          .prepare(
            `SELECT 1 AS ok FROM devices
             WHERE profile_id = ? AND device_id = ? AND profile_generation = ?
               AND platform = ? AND push_token = ? AND privacy_mode = ? AND e2ee_public_key = ?
               AND quiet_hours_json IS ?
               ${testScope ? `AND ${TEST_PUSH_REGISTRATION_SCOPE}` : ''}
               AND ${deviceCategoryAllowedSql()}
               AND EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)`
          )
          .bind(
            device.profile_id,
            device.device_id,
            profileGeneration,
            device.platform,
            pushToken,
            device.privacy_mode,
            device.e2ee_public_key,
            device.quiet_hours_json,
            ...(testScope ? testPushScopeBindings(testScope) : []),
            categoryPrefPath(candidate.category),
            device.profile_id,
            profileGeneration
          )
          .first<{ ok: number }>();
        return live?.ok === 1;
      };

      // Even in 'rich' mode, NEVER include numeric USD amounts, balances, sizes, PnL, or addresses on OS banners.
      const banner =
        device.privacy_mode === 'rich' &&
        candidate.isPublicMarketAlert &&
        candidate.richPublicTitle &&
        candidate.richPublicBody
          ? assertRedactedPushBanner({ title: candidate.richPublicTitle, body: candidate.richPublicBody })
          : safeBanner;
      // Keep specific asset/position routes strictly inside the E2EE envelope unless Rich Public Alert is opted in.
      const wireRoute = device.privacy_mode === 'rich' && candidate.isPublicMarketAlert ? safeRoute : '/alerts';
      const wirePrimaryRoute =
        device.privacy_mode === 'rich' && candidate.isPublicMarketAlert
          ? sanitizeServerRoute(
              typeof candidate.primaryAction?.route === 'string' ? candidate.primaryAction.route : safeRoute
            )
          : '/alerts';

      const message = {
        eventId,
        alertId: eventId,
        ...(candidate.ruleId ? { ruleId: candidate.ruleId } : {}),
        title: banner.title,
        body: banner.body,
        severity: candidate.severity,
        route: wireRoute,
        primaryRoute: wirePrimaryRoute,
        category: candidate.category,
        e2eeEnvelope: envelope
      };
      const res =
        device.platform === 'ios'
          ? await sendApnsPush(
              env,
              { ...message, deviceToken: pushToken, kind: candidate.kind },
              transports?.apns,
              canSend
            )
          : await sendFcmPush(
              env,
              { ...message, fcmToken: pushToken, channelId: channelFor(candidate.category, candidate.severity) },
              transports?.fcm,
              canSend,
              fcmCredentialFlight
            );
      if (res.delivered) deliveredDevices += 1;
      // Status 0 means no provider request was sent.
      failed = !res.delivered && res.status !== 0;
      if (res.deadToken) {
        await db
          .prepare(
            `UPDATE devices SET push_token = NULL, push_token_hash = NULL, updated_at = ?
             WHERE profile_id = ? AND device_id = ? AND profile_generation = ? AND platform = ? AND push_token = ?`
          )
          .bind(nowMs, device.profile_id, device.device_id, profileGeneration, device.platform, pushToken)
          .run();
      }
    } catch {
      failed = true;
    }
    if (failed) deliveryFailures += 1;
  };
  await Promise.all(
    Array.from({ length: Math.min(PUSH_DISPATCH_CONCURRENCY, devices.length) }, async () => {
      while (nextDeviceIndex < devices.length) {
        const device = devices[nextDeviceIndex++]!;
        await dispatchDevice(device);
      }
    })
  );

  return { deliveredDevices, deliveryFailures, quietHoursSuppressed };
}

export async function dispatchEventToProfileDevices(
  db: D1Database,
  env: Env,
  candidate: DispatchEventCandidate,
  nowMs = Date.now(),
  transports?: { apns?: ApnsTransport; fcm?: FcmTransport },
  targetDeviceId?: string,
  expectedGeneration?: number
): Promise<{ eventId: string; deliveredDevices: number }> {
  const prepared = await prepareDispatchEnvelopes(db, candidate, expectedGeneration, targetDeviceId);
  if (!prepared) {
    return { eventId: '', deliveredDevices: 0 };
  }

  const scope = candidate.testPushScope;
  const recipient = prepared.devices[0];
  if (scope && (!recipient || !prepared.envelopesByDevice[scope.deviceId])) {
    return { eventId: '', deliveredDevices: 0 };
  }

  const { deliveredDevices } = await deliverPreparedPushes(db, env, prepared, candidate, nowMs, transports);

  const liveProfile = 'EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)';
  const liveRegistration = `EXISTS (
    SELECT 1 FROM devices WHERE profile_id = ? AND device_id = ? AND profile_generation = ?
      AND ${TEST_PUSH_REGISTRATION_SCOPE} AND e2ee_public_key = ?
  )`;
  const registrationBindings =
    scope && recipient
      ? [
          candidate.profileId,
          scope.deviceId,
          prepared.profileGeneration,
          ...testPushScopeBindings(scope),
          recipient.e2ee_public_key
        ]
      : [];
  const inboxRes = await buildInboxInsertStatement(
    db,
    prepared,
    candidate,
    nowMs,
    scope ? `${liveProfile} AND ${liveRegistration}` : liveProfile,
    [candidate.profileId, prepared.profileGeneration, ...registrationBindings],
    undefined,
    scope ? { network: scope.network, accountRef: scope.accountRef } : undefined
  ).run();

  if ((inboxRes.meta?.changes ?? 0) === 0) {
    return { eventId: '', deliveredDevices: 0 };
  }

  return { eventId: prepared.eventId, deliveredDevices };
}

function evaluateCrossing(
  direction: string,
  target: number,
  current: number,
  armed: boolean,
  repeat: boolean,
  allowZero = false
): {
  triggered: boolean;
  nextArmed: boolean;
} {
  const currentValid = Number.isFinite(current) && (allowZero ? current >= 0 : current > 0);
  if (!Number.isFinite(target) || target <= 0 || !currentValid) {
    return { triggered: false, nextArmed: armed };
  }
  if (armed) {
    const crossed = direction === 'above' ? current >= target : current <= target;
    return crossed ? { triggered: true, nextArmed: false } : { triggered: false, nextArmed: true };
  }
  if (!repeat) return { triggered: false, nextArmed: false };
  const rearmed =
    direction === 'above' ? current <= target * (1 - HYSTERESIS_RATIO) : current >= target * (1 + HYSTERESIS_RATIO);
  return { triggered: false, nextArmed: rearmed };
}

function matchesPctThreshold(direction: string, pct: number, threshold: number): boolean {
  if (!Number.isFinite(pct) || !Number.isFinite(threshold) || threshold <= 0) return false;
  return (
    (direction === 'up' && pct >= threshold) ||
    (direction === 'down' && pct <= -threshold) ||
    (direction === 'either' && Math.abs(pct) >= threshold)
  );
}

async function acquireCronLease(db: D1Database, nowMs: number): Promise<string | null> {
  const leaseToken = crypto.randomUUID();
  const row = await db
    .prepare(
      `INSERT INTO cron_locks (lock_name, locked_until, lease_token) VALUES ('evaluator', ?, ?)
       ON CONFLICT(lock_name) DO UPDATE SET locked_until = excluded.locked_until, lease_token = excluded.lease_token
       WHERE cron_locks.locked_until <= ?
       RETURNING lease_token`
    )
    .bind(nowMs + CRON_LEASE_MS, leaseToken, nowMs)
    .first<{ lease_token: string }>();
  return row?.lease_token ?? null;
}

async function releaseCronLease(db: D1Database, leaseToken: string): Promise<void> {
  await db
    .prepare("DELETE FROM cron_locks WHERE lock_name = 'evaluator' AND lease_token = ?")
    .bind(leaseToken)
    .run()
    .catch(() => {});
}

async function hasValidCronLease(db: D1Database, leaseToken: string, nowMs: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM cron_locks WHERE lock_name = 'evaluator' AND lease_token = ? AND locked_until > ?")
    .bind(leaseToken, nowMs)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
}

async function loadCronCursor(db: D1Database): Promise<{ profileId: string; ruleId: string } | null> {
  const row = await db
    .prepare("SELECT cursor_profile_id, cursor_rule_id FROM cron_progress WHERE job_name = 'evaluator'")
    .first<{ cursor_profile_id: string; cursor_rule_id: string }>();
  return row ? { profileId: row.cursor_profile_id, ruleId: row.cursor_rule_id } : null;
}

async function saveCronCursor(
  db: D1Database,
  cursor: { profileId: string; ruleId: string },
  leaseToken: string,
  nowMs: number
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO cron_progress (job_name, cursor_profile_id, cursor_rule_id, updated_at)
       SELECT 'evaluator', ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM cron_locks WHERE lock_name = 'evaluator' AND lease_token = ? AND locked_until > ?)
       ON CONFLICT(job_name) DO UPDATE SET
         cursor_profile_id = excluded.cursor_profile_id,
         cursor_rule_id = excluded.cursor_rule_id,
         updated_at = excluded.updated_at`
    )
    .bind(cursor.profileId, cursor.ruleId, nowMs, leaseToken, nowMs)
    .run();
}

async function clearCronCursor(db: D1Database, leaseToken: string, nowMs: number): Promise<void> {
  await db
    .prepare(
      "DELETE FROM cron_progress WHERE job_name = 'evaluator' AND EXISTS (SELECT 1 FROM cron_locks WHERE lock_name = 'evaluator' AND lease_token = ? AND locked_until > ?)"
    )
    .bind(leaseToken, nowMs)
    .run();
}

export async function evaluateActiveRules(
  db: D1Database,
  env: Env,
  overrides?: MarketEvalOverrides,
  nowMs = Date.now(),
  transports?: { apns?: ApnsTransport; fcm?: FcmTransport },
  fetchImpl: typeof fetch = fetch
): Promise<{
  evaluated: number;
  triggered: number;
  hardDeleted: number;
  failed: number;
  deliveryFailures: number;
  quietHoursSuppressed: number;
  providerFailures: number;
  budgetDeferrals: number;
  skippedLock?: boolean;
}> {
  const counts = {
    failed: 0,
    deliveryFailures: 0,
    quietHoursSuppressed: 0,
    providerFailures: 0,
    budgetDeferrals: 0
  };
  const isManualOverrideRun = overrides !== undefined;
  let leaseToken: string | null = null;
  if (!isManualOverrideRun) {
    leaseToken = await acquireCronLease(db, nowMs);
    if (!leaseToken) {
      return { evaluated: 0, triggered: 0, hardDeleted: 0, ...counts, skippedLock: true };
    }
  }

  type ActiveRuleRow = RuleRecord & { profile_generation: number };
  const startedWallMs = Date.now();
  const currentEvalNowMs = () => nowMs + Math.max(0, Date.now() - startedWallMs);
  const spotFallbackDeadlineMs = startedWallMs + SPOT_FALLBACK_BUDGET_MS;
  const cronMarketDeadlineMs = startedWallMs + CRON_MARKET_BUDGET_MS;
  const cronSoftDeadlineWallMs = startedWallMs + CRON_SOFT_BUDGET_MS;
  const guardPredicateSql = leaseToken
    ? "EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?) AND EXISTS (SELECT 1 FROM cron_locks WHERE lock_name = 'evaluator' AND lease_token = ? AND locked_until > ?)"
    : 'EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)';
  const guardBindings = (rule: ActiveRuleRow) =>
    leaseToken
      ? [rule.profile_id, rule.profile_generation, leaseToken, currentEvalNowMs()]
      : [rule.profile_id, rule.profile_generation];
  const currentRuleSql = `EXISTS (
    SELECT 1 FROM rules WHERE profile_id = ? AND rule_id = ? AND status = 'active'
      AND armed = ? AND params_json = ? AND snoozed_until IS ? AND client_rev IS ? AND client_updated_at IS ?
      AND last_fired_at IS ? AND network = ? AND account_ref IS ?
  )`;
  const currentRuleBindings = (rule: ActiveRuleRow) => [
    rule.profile_id,
    rule.rule_id,
    rule.armed,
    rule.params_json,
    rule.snoozed_until,
    rule.client_rev ?? null,
    rule.client_updated_at ?? null,
    rule.last_fired_at ?? null,
    rule.network,
    rule.account_ref ?? null
  ];

  const writeGuarded = async (sql: string, binds: unknown[], rule: ActiveRuleRow): Promise<boolean> => {
    const res = await db
      .prepare(`${sql} AND ${guardPredicateSql} AND ${currentRuleSql}`)
      .bind(...binds, ...guardBindings(rule), ...currentRuleBindings(rule))
      .run();
    return (res.meta?.changes ?? 0) > 0;
  };

  const commitCronRuleEvent = async (
    rule: ActiveRuleRow,
    candidate: DispatchEventCandidate,
    transitionStmt: D1PreparedStatement,
    extraPreGuardSql = '',
    extraPreGuardBinds: unknown[] = []
  ): Promise<boolean> => {
    if (leaseToken && !(await hasValidCronLease(db, leaseToken, currentEvalNowMs()))) {
      return false;
    }
    const prepared = await prepareDispatchEnvelopes(db, candidate, rule.profile_generation);
    if (!prepared) {
      return false;
    }
    const gBinds = guardBindings(rule);
    const assertStmt = db
      .prepare(
        `INSERT INTO batch_assert (code)
         SELECT 'cron_commit_guard_failed'
         WHERE NOT (
           ${guardPredicateSql}
           AND ${currentRuleSql}
           ${extraPreGuardSql}
           AND EXISTS (
             SELECT 1 FROM devices
             WHERE profile_id = ? AND profile_generation = ?
               AND ${deviceCategoryAllowedSql()}
           )
         )`
      )
      .bind(
        ...gBinds,
        ...currentRuleBindings(rule),
        ...extraPreGuardBinds,
        rule.profile_id,
        rule.profile_generation,
        categoryPrefPath(candidate.category)
      );
    const inboxStmt = buildInboxInsertStatement(
      db,
      prepared,
      candidate,
      nowMs,
      guardPredicateSql,
      gBinds,
      rule.arm_rev ?? null,
      {
        network: rule.network,
        accountRef: rule.account_ref ?? null
      }
    );
    try {
      await db.batch([assertStmt, transitionStmt, inboxStmt]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('cron_commit_guard_failed')) {
        return false;
      }
      throw err;
    }
    const delivery = await deliverPreparedPushes(db, env, prepared, candidate, nowMs, transports);
    counts.deliveryFailures += delivery.deliveryFailures;
    counts.quietHoursSuppressed += delivery.quietHoursSuppressed;
    return true;
  };

  const buildRuleTransitionStmt = (sql: string, binds: unknown[], rule: ActiveRuleRow): D1PreparedStatement =>
    db.prepare(`${sql} AND ${guardPredicateSql}`).bind(...binds, ...guardBindings(rule));

  const buildDeliveryTransitionStmt = (
    rule: ActiveRuleRow,
    dedupKey: string,
    severity: AlertSeverity,
    onConflictUpdate = false
  ): D1PreparedStatement =>
    db
      .prepare(
        `INSERT INTO deliveries (delivery_key, profile_id, rule_id, severity, delivered_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?
         WHERE ${guardPredicateSql}${
           onConflictUpdate
             ? ' ON CONFLICT(delivery_key) DO UPDATE SET profile_id = excluded.profile_id, rule_id = excluded.rule_id, severity = excluded.severity, delivered_at = excluded.delivered_at, expires_at = excluded.expires_at'
             : ''
         }`
      )
      .bind(
        dedupKey,
        rule.profile_id,
        rule.rule_id,
        severity,
        nowMs,
        nowMs + (rule.kind === 'prediction_settlement' ? SETTLEMENT_DELIVERY_RETENTION_MS : DELIVERY_RETENTION_MS),
        ...guardBindings(rule)
      );

  try {
    let triggered = 0;
    let hardDeleted = 0;
    let evaluated = 0;
    let stoppedEarly = false;
    let cursor: { profileId: string; ruleId: string } | null = isManualOverrideRun ? null : await loadCronCursor(db);
    let usedSavedCursor = cursor !== null;
    while (true) {
      if (leaseToken && (Date.now() >= cronSoftDeadlineWallMs || (cursor && Date.now() >= cronMarketDeadlineMs))) {
        if (cursor) await saveCronCursor(db, cursor, leaseToken, currentEvalNowMs());
        stoppedEarly = true;
        break;
      }
      const queryPage = async (pageCursor: { profileId: string; ruleId: string } | null) => {
        const res: { results?: ActiveRuleRow[] } = pageCursor
          ? await db
              .prepare(
                "SELECT rules.*, profiles.generation AS profile_generation FROM rules JOIN profiles ON profiles.profile_id = rules.profile_id WHERE rules.status = 'active' AND EXISTS (SELECT 1 FROM devices WHERE devices.profile_id = rules.profile_id AND devices.profile_generation = profiles.generation) AND (rules.profile_id > ? OR (rules.profile_id = ? AND rules.rule_id > ?)) ORDER BY rules.profile_id, rules.rule_id LIMIT ?"
              )
              .bind(pageCursor.profileId, pageCursor.profileId, pageCursor.ruleId, ACTIVE_RULES_BATCH_LIMIT)
              .all<ActiveRuleRow>()
          : await db
              .prepare(
                "SELECT rules.*, profiles.generation AS profile_generation FROM rules JOIN profiles ON profiles.profile_id = rules.profile_id WHERE rules.status = 'active' AND EXISTS (SELECT 1 FROM devices WHERE devices.profile_id = rules.profile_id AND devices.profile_generation = profiles.generation) ORDER BY rules.profile_id, rules.rule_id LIMIT ?"
              )
              .bind(ACTIVE_RULES_BATCH_LIMIT)
              .all<ActiveRuleRow>();
        return res.results ?? [];
      };
      let rules = await queryPage(cursor);
      if (rules.length === 0 && usedSavedCursor && cursor !== null) {
        cursor = null;
        if (leaseToken) await clearCronCursor(db, leaseToken, currentEvalNowMs());
        rules = await queryPage(null);
      }
      usedSavedCursor = false;
      if (rules.length === 0) break;
      const lastRule = rules[rules.length - 1]!;
      const resolution = overrides
        ? { marketData: overrides, isRuleUnresolved: () => false, providerFailures: 0, budgetDeferrals: 0 }
        : await resolveCronMarketDataInternal(
            rules,
            fetchImpl,
            env,
            nowMs,
            spotFallbackDeadlineMs,
            cronMarketDeadlineMs
          );
      counts.providerFailures += resolution.providerFailures;
      counts.budgetDeferrals += resolution.budgetDeferrals;
      const marketData = resolution.marketData;
      if (leaseToken && !(await hasValidCronLease(db, leaseToken, currentEvalNowMs()))) {
        stoppedEarly = true;
        break;
      }
      evaluated += rules.length;

      let pageStoppedEarly = false;
      for (let ruleIdx = 0; ruleIdx < rules.length; ruleIdx += 1) {
        const rule = rules[ruleIdx]!;
        const lifecycle = ruleLifecycle(rule, nowMs);
        const unresolved = Boolean(leaseToken && lifecycle === 'ready' && resolution.isRuleUnresolved(rule));
        if (
          leaseToken &&
          (unresolved ||
            (ruleIdx > 0 && Date.now() >= cronSoftDeadlineWallMs) ||
            !(await hasValidCronLease(db, leaseToken, currentEvalNowMs())))
        ) {
          if (cursor) await saveCronCursor(db, cursor, leaseToken, currentEvalNowMs());
          pageStoppedEarly = true;
          stoppedEarly = true;
          break;
        }
        try {
          if (lifecycle === 'expired') {
            if (rule.kind === 'one_click_settlement') {
              if (await writeGuarded('DELETE FROM rules WHERE profile_id = ? AND rule_id = ?', [rule.profile_id, rule.rule_id], rule)) {
                hardDeleted += 1;
              }
            } else {
              await writeGuarded("UPDATE rules SET status = 'expired', updated_at = ? WHERE profile_id = ? AND rule_id = ?", [nowMs, rule.profile_id, rule.rule_id], rule);
            }
            continue;
          }

          if (lifecycle === 'snoozed') continue;

          const params = JSON.parse(rule.params_json) as Record<string, unknown>;
          const insideCooldown =
            typeof rule.last_fired_at === 'number' && nowMs - rule.last_fired_at < rule.cooldown_sec * 1000;
          const net = rule.network === 'testnet' ? 'testnet' : 'mainnet';

          if (rule.kind === 'one_click_settlement') {
            const addr = String(params.depositAddress ?? '');
            const status = marketData.oneClickStatuses?.[addr];
            if (!status) continue;
            if (TERMINAL_ONE_CLICK.has(status)) {
              const route = params.rowId ? `/receive/near-intents/${String(params.rowId)}` : '/history?filter=pending';
              if (
                await commitCronRuleEvent(
                  rule,
                  {
                    profileId: rule.profile_id,
                    ruleId: rule.rule_id,
                    kind: 'bridge_status',
                    category: 'wallet',
                    severity: status === 'FAILED' ? 'caution' : 'normal',
                    redactedTitle: 'Bread',
                    redactedBody: 'A cross-chain transfer update is ready.',
                    detailedTitle: `Transfer ${status.toLowerCase()}`,
                    detailedBody: 'Tap to view status in Activity.',
                    route,
                    primaryAction: { id: 'review', labelKey: 'alertsActionReview', fallbackLabel: 'Review', route }
                  },
                  buildRuleTransitionStmt('DELETE FROM rules WHERE profile_id = ? AND rule_id = ?', [rule.profile_id, rule.rule_id], rule)
                )
              ) {
                triggered += 1;
                hardDeleted += 1;
              }
            }
            continue;
          }

          if (rule.kind === 'miden_notetag_wakeup') {
            const prefix = Number(params.prefix);
            if (marketData.matchedNoteTagPrefixes?.includes(prefix) && !insideCooldown) {
              if (
                await commitCronRuleEvent(
                  rule,
                  {
                    profileId: rule.profile_id,
                    ruleId: rule.rule_id,
                    kind: 'wallet_note',
                    category: 'wallet',
                    severity: 'silent',
                    redactedTitle: 'Bread',
                    redactedBody: 'Syncing wallet state.',
                    detailedTitle: 'New incoming note',
                    detailedBody: 'Open Bread to sync and claim incoming notes.',
                    route: '/receive'
                  },
                  buildRuleTransitionStmt(
                    'UPDATE rules SET last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?',
                    [nowMs, nowMs, rule.profile_id, rule.rule_id],
                    rule
                  )
                )
              ) {
                triggered += 1;
              }
            }
            continue;
          }

          if (rule.kind === 'spot_price_target') {
            const sym = spotMarketSymbol(params);
            if (!sym) continue;
            const quote = marketData.spotPrices?.[sym];
            if (!quote) continue;
            const target = Number(params.targetPrice);
            const repeat = Boolean(params.repeat);
            const crossing = evaluateCrossing(String(params.direction ?? 'above'), target, quote.price, rule.armed === 1, repeat);
            if (!crossing.triggered) {
              if (crossing.nextArmed !== (rule.armed === 1)) {
                await writeGuarded('UPDATE rules SET armed = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [crossing.nextArmed ? 1 : 0, nowMs, rule.profile_id, rule.rule_id], rule);
              }
              continue;
            }
            if (insideCooldown) continue;
            const destination = spotAlertDestination(rule.rule_id, params.tokenId);
            if (
              await commitCronRuleEvent(
                rule,
                {
                  profileId: rule.profile_id,
                  ruleId: rule.rule_id,
                  kind: 'price_target',
                  category: 'prices',
                  severity: 'normal',
                  redactedTitle: 'Bread Alert',
                  redactedBody: 'A price alert you set just triggered.',
                  detailedTitle: `${sym} crossed ${params.direction === 'below' ? 'below' : 'above'} ${target}`,
                  detailedBody: `${sym} is now ${quote.price} USD.`,
                  richPublicTitle: `${sym} price alert`,
                  richPublicBody: `${sym} crossed your configured threshold.`,
                  isPublicMarketAlert: true,
                  ...destination
                },
                buildRuleTransitionStmt(
                  'UPDATE rules SET status = ?, armed = ?, last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?',
                  [repeat ? 'active' : 'triggered', crossing.nextArmed ? 1 : 0, nowMs, nowMs, rule.profile_id, rule.rule_id],
                  rule
                )
              )
            ) {
              triggered += 1;
            }
            continue;
          }

          if (rule.kind === 'spot_pct_move_24h') {
            const sym = spotMarketSymbol(params);
            if (!sym) continue;
            const quote = marketData.spotPrices?.[sym];
            if (!quote || quote.pct24h === undefined || insideCooldown) continue;
            if (!matchesPctThreshold(String(params.direction ?? 'either'), quote.pct24h, Number(params.thresholdPct))) continue;
            const destination = spotAlertDestination(rule.rule_id, params.tokenId);
            if (
              await commitCronRuleEvent(
                rule,
                {
                  profileId: rule.profile_id,
                  ruleId: rule.rule_id,
                  kind: 'pct_move',
                  category: 'prices',
                  severity: 'normal',
                  redactedTitle: 'Bread Alert',
                  redactedBody: 'A 24h market move alert triggered.',
                  detailedTitle: `${sym} moved ${quote.pct24h >= 0 ? '+' : ''}${quote.pct24h.toFixed(1)}% in 24h`,
                  detailedBody: `${sym} is trading around ${quote.price} USD.`,
                  richPublicTitle: `${sym} 24h move alert`,
                  richPublicBody: `${sym} exceeded your 24h volatility threshold.`,
                  isPublicMarketAlert: true,
                  ...destination
                },
                buildRuleTransitionStmt(
                  'UPDATE rules SET last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?',
                  [nowMs, nowMs, rule.profile_id, rule.rule_id],
                  rule
                )
              )
            ) {
              triggered += 1;
            }
            continue;
          }

          if (rule.kind === 'perps_price_target') {
            const rawCoin = String(params.coin ?? '').trim();
            const coin =
              lookupCaseInsensitive(marketData.perpsCanonicalCoinsByNetwork?.[net], rawCoin) ?? rawCoin;
            const basis = params.priceBasis;
            if (basis !== undefined && basis !== 'mid' && basis !== 'mark' && basis !== 'oracle') continue;
            const prices = lookupCaseInsensitive(marketData.perpsPricesByNetwork?.[net], rawCoin);
            const overrideMid = isManualOverrideRun
              ? (lookupCaseInsensitive(marketData.perpsMidsByNetwork?.[net], rawCoin) ??
                (net === 'mainnet' ? lookupCaseInsensitive(marketData.perpsMids, rawCoin) : undefined))
              : undefined;
            const mid = prices?.mid ?? overrideMid;
            const price = basis === undefined ? (mid ?? prices?.mark) : basis === 'mid' ? mid : prices?.[basis];
            if (price === undefined) continue;
            const target = Number(params.targetPrice);
            const repeat = Boolean(params.repeat);
            const crossing = evaluateCrossing(
              String(params.direction ?? 'above'),
              target,
              price,
              rule.armed === 1,
              repeat
            );
            if (!crossing.triggered) {
              if (crossing.nextArmed !== (rule.armed === 1)) {
                await writeGuarded('UPDATE rules SET armed = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [crossing.nextArmed ? 1 : 0, nowMs, rule.profile_id, rule.rule_id], rule);
              }
              continue;
            }
            if (insideCooldown) continue;
            const priceLabel = basis === undefined ? 'price' : `${basis} price`;
            const route = `/perps/market/${coin}?action=trade&alertId=${rule.rule_id}`;
            if (
              await commitCronRuleEvent(
                rule,
                {
                  profileId: rule.profile_id,
                  ruleId: rule.rule_id,
                  kind: 'price_target',
                  category: 'perps',
                  severity: 'normal',
                  redactedTitle: 'Bread Alert',
                  redactedBody: 'A market price alert triggered.',
                  detailedTitle: `${coin}-PERP crossed ${target}`,
                  detailedBody: `${coin}-PERP ${priceLabel} is ${price} USD.`,
                  richPublicTitle: `${coin} market alert`,
                  richPublicBody: `${coin} crossed your target price.`,
                  isPublicMarketAlert: true,
                  route,
                  primaryAction: { id: 'trade', labelKey: 'alertsActionTrade', fallbackLabel: 'Trade', route }
                },
                buildRuleTransitionStmt(
                  'UPDATE rules SET status = ?, armed = ?, last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?',
                  [repeat ? 'active' : 'triggered', crossing.nextArmed ? 1 : 0, nowMs, nowMs, rule.profile_id, rule.rule_id],
                  rule
                )
              )
            ) {
              triggered += 1;
            }
            continue;
          }

          if (rule.kind === 'perps_pct_move_24h') {
            const rawCoin = String(params.coin ?? '').trim();
            const coin =
              lookupCaseInsensitive(marketData.perpsCanonicalCoinsByNetwork?.[net], rawCoin) ?? rawCoin;
            const pct24h =
              lookupCaseInsensitive(marketData.perpsPct24hByNetwork?.[net], rawCoin) ??
              (net === 'mainnet' ? lookupCaseInsensitive(marketData.perpsPct24h, rawCoin) : undefined);
            if (pct24h === undefined || insideCooldown) continue;
            if (!matchesPctThreshold(String(params.direction ?? 'either'), pct24h, Number(params.thresholdPct))) continue;
            const route = `/perps/market/${coin}?action=trade&alertId=${rule.rule_id}`;
            if (
              await commitCronRuleEvent(
                rule,
                {
                  profileId: rule.profile_id,
                  ruleId: rule.rule_id,
                  kind: 'pct_move',
                  category: 'perps',
                  severity: 'normal',
                  redactedTitle: 'Bread Alert',
                  redactedBody: 'A market volatility alert triggered.',
                  detailedTitle: `${coin}-PERP moved ${pct24h >= 0 ? '+' : ''}${pct24h.toFixed(1)}% in 24h`,
                  detailedBody: 'Tap to inspect perp market.',
                  richPublicTitle: `${coin} 24h move alert`,
                  richPublicBody: `${coin} exceeded your 24h move threshold.`,
                  isPublicMarketAlert: true,
                  route,
                  primaryAction: { id: 'trade', labelKey: 'alertsActionTrade', fallbackLabel: 'Trade', route }
                },
                buildRuleTransitionStmt(
                  'UPDATE rules SET last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?',
                  [nowMs, nowMs, rule.profile_id, rule.rule_id],
                  rule
                )
              )
            ) {
              triggered += 1;
            }
            continue;
          }

          if (rule.kind === 'perps_margin_health') {
            const burner = String(params.burnerAddress ?? '').toLowerCase();
            const positions =
              marketData.perpsPositionsByNetwork?.[net]?.[burner] ??
              (net === 'mainnet' ? marketData.perpsPositions?.[burner] : undefined) ??
              [];
            for (const pos of positions) {
              const coin = pos.coin.trim();
              const urgentPct = Number(params.urgentDistancePct ?? 8);
              const cautionPct = Number(params.cautionDistancePct ?? 15);
              const dedupKey = `${rule.profile_id}:${net}:margin:${burner}:${coin.toUpperCase()}`;
              if (pos.distancePct >= cautionPct) {
                await writeGuarded('DELETE FROM deliveries WHERE delivery_key = ?', [dedupKey], rule);
                continue;
              }
              const urgent = pos.distancePct < urgentPct;
              const severity: AlertSeverity = urgent ? 'urgent' : 'caution';
              const prev = await db
                .prepare('SELECT severity, delivered_at FROM deliveries WHERE delivery_key = ?')
                .bind(dedupKey)
                .first<{ severity: AlertSeverity; delivered_at: number }>();
              const escalated = prev?.severity === 'caution' && severity === 'urgent';
              if (prev && !escalated && nowMs - prev.delivered_at < rule.cooldown_sec * 1000) continue;
              const route = `/perps/position/${coin}?action=add-margin`;
              if (
                await commitCronRuleEvent(
                  rule,
                  {
                    profileId: rule.profile_id,
                    ruleId: rule.rule_id,
                    kind: urgent ? 'liquidation_urgent' : 'liquidation_caution',
                    category: 'perps',
                    severity,
                    redactedTitle: urgent ? 'Urgent position alert' : 'Position health alert',
                    redactedBody: urgent
                      ? 'A leveraged position needs immediate margin review.'
                      : 'A leveraged position is approaching its margin threshold.',
                    detailedTitle: `${coin} liquidation ${urgent ? 'danger' : 'caution'} (${pos.distancePct.toFixed(1)}% away)`,
                    detailedBody: 'Tap Add Margin to protect your position.',
                    route,
                    ...(burner ? { burnerAddress: burner } : {}),
                    primaryAction: { id: 'add_margin', labelKey: 'alertsActionAddMargin', fallbackLabel: 'Add Margin', route }
                  },
                  buildDeliveryTransitionStmt(rule, dedupKey, severity, true),
                  "AND NOT EXISTS (SELECT 1 FROM deliveries WHERE delivery_key = ? AND delivered_at > ? AND NOT (severity = 'caution' AND ? = 'urgent'))",
                  [dedupKey, nowMs - rule.cooldown_sec * 1000, severity]
                )
              ) {
                triggered += 1;
              }
            }
            continue;
          }

          if (rule.kind === 'perps_fill') {
            const burner = String(params.burnerAddress ?? '').toLowerCase();
            const fills =
              marketData.perpsFillsByNetwork?.[net]?.[burner] ??
              (net === 'mainnet' ? marketData.perpsFills?.[burner] : undefined) ??
              [];
            for (const fill of fills) {
              const coin = fill.coin.trim();
              const dedupKey = `${rule.profile_id}:${net}:perps_fill:${fill.tid}`;
              const prev = await db.prepare('SELECT 1 AS ok FROM deliveries WHERE delivery_key = ?').bind(dedupKey).first();
              if (prev) continue;
              const route = `/perps/market/${coin}`;
              if (
                await commitCronRuleEvent(
                  rule,
                  {
                    profileId: rule.profile_id,
                    ruleId: rule.rule_id,
                    kind: 'perps_fill',
                    category: 'perps',
                    severity: 'normal',
                    redactedTitle: 'Bread',
                    redactedBody: 'Open Bread to view updated activity.',
                    detailedTitle: `${coin} order executed`,
                    detailedBody: 'Tap Review to inspect fill details.',
                    route,
                    primaryAction: { id: 'review', labelKey: 'alertsActionReview', fallbackLabel: 'Review', route }
                  },
                  buildDeliveryTransitionStmt(rule, dedupKey, 'normal'),
                  'AND NOT EXISTS (SELECT 1 FROM deliveries WHERE delivery_key = ?)',
                  [dedupKey]
                )
              ) {
                triggered += 1;
              }
            }
            continue;
          }

          if (rule.kind === 'prediction_odds_target') {
            const outcomeId = Number(params.outcomeId);
            const yesProb =
              marketData.predictionOddsByNetwork?.[net]?.[outcomeId] ??
              (net === 'mainnet' ? marketData.predictionOdds?.[outcomeId] : undefined);
            if (yesProb === undefined || !Number.isFinite(yesProb) || yesProb < 0 || yesProb > 100) continue;
            const side = Number(params.side ?? 0);
            const sideProb = side === 0 ? yesProb : 100 - yesProb;
            const rawTarget = Number(params.targetProbability);
            const target = Number.isFinite(rawTarget)
              ? rawTarget > 0 && rawTarget <= 1
                ? rawTarget * 100
                : rawTarget
              : NaN;
            const repeat = Boolean(params.repeat);
            const crossing = evaluateCrossing(String(params.direction ?? 'above'), target, sideProb, rule.armed === 1, repeat, true);
            if (!crossing.triggered) {
              if (crossing.nextArmed !== (rule.armed === 1)) {
                await writeGuarded('UPDATE rules SET armed = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [crossing.nextArmed ? 1 : 0, nowMs, rule.profile_id, rule.rule_id], rule);
              }
              continue;
            }
            if (insideCooldown) continue;
            const eventId = Number(params.eventId ?? outcomeId);
            const route = `/predictions/event/${eventId}?action=trade&side=${side}&alertId=${rule.rule_id}`;
            if (
              await commitCronRuleEvent(
                rule,
                {
                  profileId: rule.profile_id,
                  ruleId: rule.rule_id,
                  kind: 'prediction_odds',
                  category: 'predictions',
                  severity: 'normal',
                  redactedTitle: 'Bread Alert',
                  redactedBody: 'A prediction market odds alert triggered.',
                  detailedTitle: `${side === 0 ? 'Yes' : 'No'} odds crossed ${Math.round(target)}%`,
                  detailedBody: `Current probability: ${Math.round(sideProb)}%.`,
                  route,
                  primaryAction: { id: 'trade', labelKey: 'alertsActionTrade', fallbackLabel: 'Trade', route }
                },
                buildRuleTransitionStmt(
                  'UPDATE rules SET status = ?, armed = ?, last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?',
                  [repeat ? 'active' : 'triggered', crossing.nextArmed ? 1 : 0, nowMs, nowMs, rule.profile_id, rule.rule_id],
                  rule
                )
              )
            ) {
              triggered += 1;
            }
            continue;
          }

          if (rule.kind === 'prediction_fill') {
            const burner = String(params.burnerAddress ?? '').toLowerCase();
            const fills =
              marketData.predictionFillsByNetwork?.[net]?.[burner] ??
              (net === 'mainnet' ? marketData.predictionFills?.[burner] : undefined) ??
              [];
            for (const fill of fills) {
              const dedupKey = `${rule.profile_id}:${net}:pred_fill:${fill.tid}`;
              if (await db.prepare('SELECT 1 AS ok FROM deliveries WHERE delivery_key = ?').bind(dedupKey).first()) continue;
              const route = `/predictions/event/${fill.outcomeId}`;
              if (
                await commitCronRuleEvent(
                  rule,
                  {
                    profileId: rule.profile_id,
                    ruleId: rule.rule_id,
                    kind: 'prediction_fill',
                    category: 'predictions',
                    severity: 'normal',
                    redactedTitle: 'Bread',
                    redactedBody: 'Open Bread to review your outcome activity.',
                    detailedTitle: `Prediction #${fill.outcomeId} order filled`,
                    detailedBody: 'Tap Review to inspect outcome details.',
                    route,
                    primaryAction: { id: 'review', labelKey: 'alertsActionReview', fallbackLabel: 'Review', route }
                  },
                  buildDeliveryTransitionStmt(rule, dedupKey, 'normal'),
                  'AND NOT EXISTS (SELECT 1 FROM deliveries WHERE delivery_key = ?)',
                  [dedupKey]
                )
              ) {
                triggered += 1;
              }
            }
            continue;
          }

          if (rule.kind === 'prediction_settlement') {
            const held = Array.isArray(params.outcomeIds) ? params.outcomeIds.map(Number) : [];
            for (const outcomeId of held) {
              const settledOutcomes =
                marketData.settledOutcomesByNetwork?.[net] ??
                (net === 'mainnet' ? marketData.settledOutcomes : undefined) ??
                [];
              if (!settledOutcomes.includes(outcomeId)) continue;
              const dedupKey = `${rule.profile_id}:${net}:pred_settled:${outcomeId}`;
              if (await db.prepare('SELECT 1 AS ok FROM deliveries WHERE delivery_key = ?').bind(dedupKey).first()) continue;
              const route = `/predictions/event/${outcomeId}`;
              if (
                await commitCronRuleEvent(
                  rule,
                  {
                    profileId: rule.profile_id,
                    ruleId: rule.rule_id,
                    kind: 'prediction_settled',
                    category: 'predictions',
                    severity: 'normal',
                    redactedTitle: 'Bread',
                    redactedBody: 'Open Bread to check your settled outcome.',
                    detailedTitle: `Outcome #${outcomeId} settled`,
                    detailedBody: 'Tap to review settlement status.',
                    route,
                    primaryAction: { id: 'claim', labelKey: 'alertsActionViewMarket', fallbackLabel: 'View Market', route }
                  },
                  buildDeliveryTransitionStmt(rule, dedupKey, 'normal'),
                  'AND NOT EXISTS (SELECT 1 FROM deliveries WHERE delivery_key = ?)',
                  [dedupKey]
                )
              ) {
                triggered += 1;
              }
            }
          }
        } catch {
          counts.failed += 1;
        } finally {
          cursor = { profileId: rule.profile_id, ruleId: rule.rule_id };
        }
      }
      if (pageStoppedEarly) break;
      cursor = { profileId: lastRule.profile_id, ruleId: lastRule.rule_id };
      if (rules.length < ACTIVE_RULES_BATCH_LIMIT) break;
      if (leaseToken) {
        await saveCronCursor(db, cursor, leaseToken, currentEvalNowMs());
      }
    }

    if (!stoppedEarly && leaseToken) {
      await clearCronCursor(db, leaseToken, currentEvalNowMs());
    }

    // Bounded retention sweeps for inbox_events, deliveries, and rate_limits
    if (!stoppedEarly && (!leaseToken || (await hasValidCronLease(db, leaseToken, currentEvalNowMs())))) {
      await db
        .prepare(
          'DELETE FROM inbox_event_acks WHERE (profile_id, event_id) IN (SELECT profile_id, event_id FROM inbox_events WHERE expires_at <= ? LIMIT 200)'
        )
        .bind(nowMs)
        .run();
      await db
        .prepare('DELETE FROM inbox_events WHERE event_id IN (SELECT event_id FROM inbox_events WHERE expires_at <= ? LIMIT 200)')
        .bind(nowMs)
        .run();
      await db
        .prepare('DELETE FROM deliveries WHERE delivery_key IN (SELECT delivery_key FROM deliveries WHERE expires_at <= ? LIMIT 200)')
        .bind(nowMs)
        .run();
      await db
        .prepare('DELETE FROM rate_limits WHERE bucket IN (SELECT bucket FROM rate_limits WHERE reset_at <= ? LIMIT 200)')
        .bind(nowMs)
        .run();
    }

    return { evaluated, triggered, hardDeleted, ...counts };
  } finally {
    if (leaseToken) {
      await releaseCronLease(db, leaseToken);
    }
  }
}
