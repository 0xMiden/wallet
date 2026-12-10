import { encryptEnvelopeForDevice } from './crypto';
import { sendApnsPush, type ApnsTransport } from './push/apns';
import { sendFcmPush, type FcmTransport } from './push/fcm';
import { assertRedactedPushBanner } from './push/redact';
import type { AlertSeverity, DeviceRecord, Env, QuietHoursConfig, RuleRecord } from './types';
import { sanitizeServerRoute } from './validation';

export interface MarketEvalOverrides {
  spotPrices?: Record<string, { price: number; pct24h?: number }>;
  perpsMids?: Record<string, number>;
  perpsPct24h?: Record<string, number>;
  perpsMidsByNetwork?: Record<string, Record<string, number>>;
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
}

const HYSTERESIS_RATIO = 0.005;
const TERMINAL_ONE_CLICK = new Set(['SUCCESS', 'REFUNDED', 'FAILED']);
const BINANCE_VISION_API = 'https://data-api.binance.vision/api/v3/ticker/24hr';
const KRAKEN_PRICE_API = 'https://api.kraken.com/0/public/Ticker';
const INBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DELIVERY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CRON_LEASE_MS = 55_000;
const SPOT_FALLBACK_BUDGET_MS = 12_000;
const CRON_SOFT_BUDGET_MS = 45_000;
const ACTIVE_RULES_BATCH_LIMIT = 500;
const PUSH_DISPATCH_CONCURRENCY = 8;
const SPOT_FETCH_CONCURRENCY = 6;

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

function ingestKrakenSpotPayload(
  target: Record<string, { price: number; pct24h?: number }>,
  body: { error?: unknown[]; result?: Record<string, { c?: [string, string]; o?: string }> },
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

function boundedFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs = 8_000
): Promise<Response> {
  return fetchImpl(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(Math.max(1, Math.min(8_000, timeoutMs))),
    ...init
  });
}

async function runSpotPerSymbolFallback(
  symbols: readonly string[],
  deadlineMs: number,
  fn: (sym: string, remainingMs: number) => Promise<void>
): Promise<void> {
  await runBoundedPool(
    symbols,
    SPOT_FETCH_CONCURRENCY,
    async sym => {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) return;
      await fn(sym, remainingMs);
    },
    deadlineMs
  );
}

export async function resolveCronMarketData(
  rules: RuleRecord[],
  fetchImpl: typeof fetch = fetch,
  env: Partial<Env> = {},
  nowMs = Date.now(),
  fallbackDeadlineMs = Date.now() + SPOT_FALLBACK_BUDGET_MS
): Promise<MarketEvalOverrides> {
  const spotSymbols = new Set<string>();
  const hyperCoreNetworks = new Set<string>();
  const marginBurnersByNet = new Map<string, Set<string>>();
  const fillBurnersByNet = new Map<string, Set<string>>();
  const predNetworks = new Set<string>();
  const oneClickAddrs = new Set<string>();
  const noteTagPrefixes = new Set<number>();

  for (const rule of rules) {
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(rule.params_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const net = rule.network === 'testnet' ? 'testnet' : 'mainnet';
    if (rule.kind === 'spot_price_target' || rule.kind === 'spot_pct_move_24h') {
      const sym = String(p.symbol ?? '').trim().toUpperCase();
      if (sym) spotSymbols.add(sym);
    } else if (rule.kind === 'perps_price_target' || rule.kind === 'perps_pct_move_24h') {
      hyperCoreNetworks.add(net);
    } else if (rule.kind === 'perps_margin_health') {
      const burner = String(p.burnerAddress ?? '').trim().toLowerCase();
      if (burner) {
        hyperCoreNetworks.add(net);
        if (!marginBurnersByNet.has(net)) marginBurnersByNet.set(net, new Set());
        marginBurnersByNet.get(net)!.add(burner);
      }
    } else if (rule.kind === 'perps_fill') {
      const burner = String(p.burnerAddress ?? '').trim().toLowerCase();
      if (burner) {
        if (!fillBurnersByNet.has(net)) fillBurnersByNet.set(net, new Set());
        fillBurnersByNet.get(net)!.add(burner);
      }
    } else if (rule.kind === 'prediction_odds_target' || rule.kind === 'prediction_settlement') {
      predNetworks.add(net);
    } else if (rule.kind === 'prediction_fill') {
      const burner = String(p.burnerAddress ?? '').trim().toLowerCase();
      if (burner) {
        if (!fillBurnersByNet.has(net)) fillBurnersByNet.set(net, new Set());
        fillBurnersByNet.get(net)!.add(burner);
      }
    } else if (rule.kind === 'one_click_settlement') {
      const addr = String(p.depositAddress ?? '').trim();
      if (addr) oneClickAddrs.add(addr);
    } else if (rule.kind === 'miden_notetag_wakeup') {
      const prefix = Number(p.prefix);
      if (Number.isInteger(prefix) && prefix >= 0 && prefix < 2 ** 14) noteTagPrefixes.add(prefix);
    }
  }

  const out: MarketEvalOverrides = {};

  if (spotSymbols.size > 0) {
    const allSpotSymbols = [...spotSymbols];
    const spotPrices: Record<string, { price: number; pct24h?: number }> = {};
    let binanceBatchSucceeded = false;
    let binanceSymbolRejection = false;

    try {
      const pairs = allSpotSymbols.map(s => `${s}USDT`);
      const res = await boundedFetch(
        fetchImpl,
        `${BINANCE_VISION_API}?symbols=${encodeURIComponent(JSON.stringify(pairs))}`
      );
      if (res.ok) {
        ingestBinanceSpotPayload(spotPrices, await res.json());
        binanceBatchSucceeded = true;
      } else if (res.status === 400) {
        binanceSymbolRejection = true;
      }
    } catch {
      // Fall back to isolated per-symbol Binance lookups below
    }

    if (!binanceBatchSucceeded && binanceSymbolRejection && allSpotSymbols.length > 1) {
      await runSpotPerSymbolFallback(allSpotSymbols, fallbackDeadlineMs, async (sym, remainingMs) => {
        try {
          const res = await boundedFetch(
            fetchImpl,
            `${BINANCE_VISION_API}?symbol=${encodeURIComponent(`${sym}USDT`)}`,
            {},
            remainingMs
          );
          if (res.ok) {
            ingestBinanceSpotPayload(spotPrices, await res.json());
          }
        } catch {
          // Skip unlisted or failing individual symbol without affecting other symbols
        }
      });
    }

    const missingAfterBinance = allSpotSymbols.filter(sym => !spotPrices[sym]);
    if (missingAfterBinance.length > 0) {
      let krakenBatchSucceeded = false;
      let krakenSymbolRejection = false;
      try {
        const krakenPairs = missingAfterBinance.map(s => `${toKrakenBaseSymbol(s)}USD`).join(',');
        const res = await boundedFetch(fetchImpl, `${KRAKEN_PRICE_API}?pair=${encodeURIComponent(krakenPairs)}`);
        if (res.ok) {
          const body = (await res.json()) as {
            error?: unknown[];
            result?: Record<string, { c?: [string, string]; o?: string }>;
          };
          if (!Array.isArray(body.error) || body.error.length === 0) {
            ingestKrakenSpotPayload(spotPrices, body, missingAfterBinance);
            krakenBatchSucceeded = true;
          } else if (body.error.some(err => /unknown asset pair/i.test(String(err)))) {
            krakenSymbolRejection = true;
          }
        }
      } catch {
        // Fall back to isolated per-symbol Kraken lookups below
      }

      if (!krakenBatchSucceeded && krakenSymbolRejection && missingAfterBinance.length > 1) {
        await runSpotPerSymbolFallback(missingAfterBinance, fallbackDeadlineMs, async (sym, remainingMs) => {
          try {
            const pair = `${toKrakenBaseSymbol(sym)}USD`;
            const res = await boundedFetch(fetchImpl, `${KRAKEN_PRICE_API}?pair=${encodeURIComponent(pair)}`, {}, remainingMs);
            if (res.ok) {
              const body = (await res.json()) as {
                error?: unknown[];
                result?: Record<string, { c?: [string, string]; o?: string }>;
              };
              if (!Array.isArray(body.error) || body.error.length === 0) {
                ingestKrakenSpotPayload(spotPrices, body, [sym]);
              }
            }
          } catch {
            // Skip unlisted or failing individual Kraken pair
          }
        });
      }
    }

    if (Object.keys(spotPrices).length > 0) {
      out.spotPrices = spotPrices;
    }
  }

  for (const net of hyperCoreNetworks) {
    try {
      const res = await boundedFetch(fetchImpl, hyperliquidInfoUrl(net), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'metaAndAssetCtxs' })
      });
      if (res.ok) {
        const data = (await res.json()) as [
          { universe?: Array<{ name?: string }> },
          Array<{ markPx?: string; prevDayPx?: string }>
        ];
        const universe = data?.[0]?.universe ?? [];
        const ctxs = data?.[1] ?? [];
        out.perpsMidsByNetwork = out.perpsMidsByNetwork ?? {};
        out.perpsPct24hByNetwork = out.perpsPct24hByNetwork ?? {};
        out.perpsCanonicalCoinsByNetwork = out.perpsCanonicalCoinsByNetwork ?? {};
        const netMids: Record<string, number> = {};
        const netPct: Record<string, number> = {};
        const netCanonical: Record<string, string> = {};
        for (let i = 0; i < universe.length; i += 1) {
          const rawCoin = universe[i]?.name?.trim();
          const upperCoin = rawCoin?.toUpperCase();
          const mark = Number(ctxs[i]?.markPx);
          const prev = Number(ctxs[i]?.prevDayPx);
          if (rawCoin && upperCoin && Number.isFinite(mark) && mark > 0) {
            netMids[upperCoin] = mark;
            netCanonical[upperCoin] = rawCoin;
            if (Number.isFinite(prev) && prev > 0) {
              netPct[upperCoin] = ((mark - prev) / prev) * 100;
            }
          }
        }
        out.perpsMidsByNetwork[net] = netMids;
        out.perpsPct24hByNetwork[net] = netPct;
        out.perpsCanonicalCoinsByNetwork[net] = netCanonical;
      }
    } catch {
      // Non-fatal HyperCore market failure
    }
  }

  for (const [net, burners] of marginBurnersByNet.entries()) {
    out.perpsPositionsByNetwork = out.perpsPositionsByNetwork ?? {};
    out.perpsPositionsByNetwork[net] = out.perpsPositionsByNetwork[net] ?? {};
    for (const burner of burners) {
      try {
        const res = await boundedFetch(fetchImpl, hyperliquidInfoUrl(net), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'clearinghouseState', user: burner })
        });
        if (!res.ok) continue;
        const ch = (await res.json()) as {
          assetPositions?: Array<{ position?: { coin?: string; szi?: string; entryPx?: string; liquidationPx?: string | null } }>;
        };
        const list: Array<{ coin: string; distancePct: number }> = [];
        for (const item of ch.assetPositions ?? []) {
          const pos = item.position;
          const coin = pos?.coin?.trim();
          const upperCoin = coin?.toUpperCase();
          const szi = Number(pos?.szi);
          const liq = Number(pos?.liquidationPx);
          const refPx = out.perpsMidsByNetwork?.[net]?.[upperCoin ?? ''] ?? Number(pos?.entryPx);
          if (!coin || !Number.isFinite(szi) || szi === 0 || !Number.isFinite(liq) || liq <= 0 || !Number.isFinite(refPx) || refPx <= 0) {
            continue;
          }
          const diff = szi > 0 ? refPx - liq : liq - refPx;
          list.push({ coin, distancePct: Math.max(0, (diff / refPx) * 100) });
        }
        out.perpsPositionsByNetwork[net]![burner] = list;
      } catch {
        // Non-fatal burner fetch error
      }
    }
  }

  for (const [net, burners] of fillBurnersByNet.entries()) {
    out.perpsFillsByNetwork = out.perpsFillsByNetwork ?? {};
    out.perpsFillsByNetwork[net] = out.perpsFillsByNetwork[net] ?? {};
    out.predictionFillsByNetwork = out.predictionFillsByNetwork ?? {};
    out.predictionFillsByNetwork[net] = out.predictionFillsByNetwork[net] ?? {};
    for (const burner of burners) {
      try {
        const res = await boundedFetch(fetchImpl, hyperliquidInfoUrl(net), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'userFillsByTime', user: burner, startTime: nowMs - 5 * 60_000 })
        });
        if (!res.ok) continue;
        const rawFills = (await res.json()) as Array<{ coin?: string; tid?: number }>;
        out.perpsFillsByNetwork[net]![burner] = rawFills
          .filter(f => typeof f.coin === 'string' && !f.coin.startsWith('#') && typeof f.tid === 'number')
          .map(f => ({ coin: f.coin!, tid: f.tid! }));
        out.predictionFillsByNetwork[net]![burner] = rawFills
          .filter(f => typeof f.coin === 'string' && f.coin.startsWith('#') && typeof f.tid === 'number')
          .map(f => ({ outcomeId: Math.floor(Number(f.coin!.slice(1)) / 10), tid: f.tid! }))
          .filter(f => Number.isFinite(f.outcomeId) && f.outcomeId >= 0);
      } catch {
        // Non-fatal fills error
      }
    }
  }

  for (const net of predNetworks) {
    try {
      const res = await boundedFetch(fetchImpl, hyperliquidInfoUrl(net), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'outcomeMeta' })
      });
      if (res.ok) {
        const meta = (await res.json()) as {
          outcomes?: Array<{ outcome?: number; quoteToken?: string; settled?: boolean; yesPx?: string }>;
          questions?: Array<{ settledNamedOutcomes?: number[] }>;
        };
        const spotRes = await boundedFetch(fetchImpl, hyperliquidInfoUrl(net), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'spotMetaAndAssetCtxs' })
        });
        const spotPrices = new Map<string, number>();
        if (spotRes.ok) {
          const spotData = (await spotRes.json()) as [
            {
              tokens?: Array<{ index: number; name: string }>;
              universe?: Array<{ index: number; tokens: [number, number] }>;
            },
            Array<{ coin?: string; midPx?: string | null; markPx?: string | null }>
          ];
          const ctxs = spotData?.[1] ?? [];
          const tokensByIndex = new Map((spotData?.[0]?.tokens ?? []).map(token => [token.index, token.name]));
          for (const asset of spotData?.[0]?.universe ?? []) {
            const tokenName = tokensByIndex.get(asset.tokens[0]);
            const coin = tokenName?.startsWith('+') ? `#${tokenName.slice(1)}` : tokenName;
            const ctx = ctxs[asset.index];
            const price = Number(ctx?.midPx ?? ctx?.markPx);
            if (coin?.startsWith('#') && Number.isFinite(price) && price >= 0 && price <= 1) {
              spotPrices.set(coin, price);
            }
          }
          for (const ctx of ctxs) {
            const price = Number(ctx.midPx ?? ctx.markPx);
            if (ctx.coin && Number.isFinite(price) && price >= 0 && price <= 1) spotPrices.set(ctx.coin, price);
          }
        }
        out.predictionOddsByNetwork = out.predictionOddsByNetwork ?? {};
        out.predictionOddsByNetwork[net] = out.predictionOddsByNetwork[net] ?? {};
        out.settledOutcomesByNetwork = out.settledOutcomesByNetwork ?? {};
        out.settledOutcomesByNetwork[net] = out.settledOutcomesByNetwork[net] ?? [];
        const settled = new Set((meta.questions ?? []).flatMap(question => question.settledNamedOutcomes ?? []));
        for (const item of meta.outcomes ?? []) {
          if (typeof item.outcome !== 'number' || !Number.isSafeInteger(item.outcome) || item.outcome < 0) continue;
          if (item.quoteToken && item.quoteToken.toUpperCase() !== 'USDC') continue;
          const yes = Number(spotPrices.get(`#${item.outcome * 10}`) ?? item.yesPx);
          if (Number.isFinite(yes) && yes >= 0 && yes <= 1) out.predictionOddsByNetwork[net]![item.outcome] = yes * 100;
          if (item.settled || settled.has(item.outcome)) out.settledOutcomesByNetwork[net]!.push(item.outcome);
        }
      }
    } catch {
      // Non-fatal HIP-4 error
    }
  }

  if (oneClickAddrs.size > 0 && env.ONE_CLICK_API_URL) {
    out.oneClickStatuses = {};
    const base = env.ONE_CLICK_API_URL.replace(/\/+$/, '');
    for (const addr of oneClickAddrs) {
      try {
        const res = await boundedFetch(fetchImpl, `${base}/v0/status?depositAddress=${encodeURIComponent(addr)}`);
        if (!res.ok) continue;
        const body = (await res.json()) as { status?: string };
        if (
          body.status === 'PENDING_DEPOSIT' ||
          body.status === 'PROCESSING' ||
          body.status === 'SUCCESS' ||
          body.status === 'REFUNDED' ||
          body.status === 'FAILED'
        ) {
          out.oneClickStatuses[addr] = body.status;
        }
      } catch {
        // Non-fatal 1Click status error
      }
    }
  }

  if (noteTagPrefixes.size > 0 && env.MIDEN_NOTE_TAG_API_URL) {
    try {
      const base = env.MIDEN_NOTE_TAG_API_URL.replace(/\/+$/, '');
      const prefixes = [...noteTagPrefixes].sort((a, b) => a - b).join(',');
      const res = await boundedFetch(
        fetchImpl,
        `${base}/v1/matched-notetags?prefixes=${encodeURIComponent(prefixes)}`
      );
      if (res.ok) {
        const body = (await res.json()) as { matchedPrefixes?: unknown };
        const validPrefixes = new Set(noteTagPrefixes);
        out.matchedNoteTagPrefixes = Array.isArray(body.matchedPrefixes)
          ? body.matchedPrefixes.filter(
              (prefix): prefix is number => typeof prefix === 'number' && validPrefixes.has(prefix)
            )
          : [];
      }
    } catch {
      // Non-fatal NoteTag indexer error
    }
  }

  return out;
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
  const profileRow = await db
    .prepare('SELECT generation FROM profiles WHERE profile_id = ?')
    .bind(candidate.profileId)
    .first<{ generation: number }>();
  if (!profileRow || (expectedGeneration !== undefined && profileRow.generation !== expectedGeneration)) {
    return { eventId: '', deliveredDevices: 0 };
  }
  const profileGeneration = profileRow.generation;

  const safeBanner = assertRedactedPushBanner({
    title: candidate.redactedTitle,
    body: candidate.redactedBody
  });
  const safeRoute = sanitizeServerRoute(candidate.route);
  const eventId = `evt_${crypto.randomUUID()}`;
  const devicesRes = targetDeviceId
    ? await db
        .prepare('SELECT * FROM devices WHERE profile_id = ? AND device_id = ? AND profile_generation = ?')
        .bind(candidate.profileId, targetDeviceId, profileGeneration)
        .all<DeviceRecord>()
    : await db
        .prepare('SELECT * FROM devices WHERE profile_id = ? AND profile_generation = ?')
        .bind(candidate.profileId, profileGeneration)
        .all<DeviceRecord>();
  const devices = devicesRes.results ?? [];

  const envelopesByDevice: Record<string, string> = {};
  let deliveredDevices = 0;

  let nextDeviceIndex = 0;
  const dispatchDevice = async (device: DeviceRecord): Promise<void> => {
    try {
      const envelope = encryptEnvelopeForDevice(
        {
          detailedTitle: candidate.detailedTitle,
          detailedBody: candidate.detailedBody,
          route: safeRoute,
          ...(candidate.primaryAction ? { primaryAction: candidate.primaryAction } : {})
        },
        device.e2ee_public_key,
        { profileId: candidate.profileId, deviceId: device.device_id, eventId }
      );
      envelopesByDevice[device.device_id] = envelope;

      if (!device.push_token) return;
      if (isDeviceSuppressedByQuietHours(device.quiet_hours_json, candidate.severity, nowMs)) {
        return;
      }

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

      if (device.platform === 'ios') {
        const res = await sendApnsPush(
          env,
          {
            deviceToken: device.push_token,
            eventId,
            alertId: eventId,
            ...(candidate.ruleId ? { ruleId: candidate.ruleId } : {}),
            kind: candidate.kind,
            title: banner.title,
            body: banner.body,
            severity: candidate.severity,
            route: wireRoute,
            primaryRoute: wirePrimaryRoute,
            category: candidate.category,
            e2eeEnvelope: envelope
          },
          transports?.apns
        );
        if (res.delivered) deliveredDevices += 1;
        if (res.deadToken) {
          await db
            .prepare(
              'UPDATE devices SET push_token = NULL, push_token_hash = NULL, updated_at = ? WHERE profile_id = ? AND device_id = ? AND profile_generation = ?'
            )
            .bind(nowMs, device.profile_id, device.device_id, profileGeneration)
            .run();
        }
      } else if (device.platform === 'android') {
        const res = await sendFcmPush(
          env,
          {
            fcmToken: device.push_token,
            eventId,
            alertId: eventId,
            ...(candidate.ruleId ? { ruleId: candidate.ruleId } : {}),
            title: banner.title,
            body: banner.body,
            severity: candidate.severity,
            route: wireRoute,
            primaryRoute: wirePrimaryRoute,
            category: candidate.category,
            channelId: channelFor(candidate.category, candidate.severity),
            e2eeEnvelope: envelope
          },
          transports?.fcm
        );
        if (res.delivered) deliveredDevices += 1;
        if (res.deadToken) {
          await db
            .prepare(
              'UPDATE devices SET push_token = NULL, push_token_hash = NULL, updated_at = ? WHERE profile_id = ? AND device_id = ? AND profile_generation = ?'
            )
            .bind(nowMs, device.profile_id, device.device_id, profileGeneration)
            .run();
        }
      }
    } catch {
      // Isolate per-device crypto/transport errors so healthy devices and other rules are unaffected
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PUSH_DISPATCH_CONCURRENCY, devices.length) }, async () => {
      while (nextDeviceIndex < devices.length) {
        const device = devices[nextDeviceIndex++]!;
        await dispatchDevice(device);
      }
    })
  );

  const inboxRes = await db
    .prepare(
      'INSERT INTO inbox_events (event_id, profile_id, rule_id, kind, category, severity, redacted_title, redacted_body, route, e2ee_envelope, created_at, expires_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)'
    )
    .bind(
      eventId,
      candidate.profileId,
      candidate.ruleId ?? null,
      candidate.kind,
      candidate.category,
      candidate.severity,
      safeBanner.title,
      safeBanner.body,
      safeRoute,
      Object.keys(envelopesByDevice).length > 0 ? JSON.stringify(envelopesByDevice) : null,
      nowMs,
      nowMs + INBOX_RETENTION_MS,
      candidate.profileId,
      profileGeneration
    )
    .run();

  if ((inboxRes.meta?.changes ?? 0) === 0) {
    return { eventId: '', deliveredDevices: 0 };
  }

  return { eventId, deliveredDevices };
}

function evaluateCrossing(direction: string, target: number, current: number, armed: boolean, repeat: boolean): {
  triggered: boolean;
  nextArmed: boolean;
} {
  if (!Number.isFinite(target) || target <= 0 || !Number.isFinite(current) || current <= 0) {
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
): Promise<{ evaluated: number; triggered: number; hardDeleted: number; skippedLock?: boolean }> {
  const isManualOverrideRun = overrides !== undefined;
  let leaseToken: string | null = null;
  if (!isManualOverrideRun) {
    leaseToken = await acquireCronLease(db, nowMs);
    if (!leaseToken) {
      return { evaluated: 0, triggered: 0, hardDeleted: 0, skippedLock: true };
    }
  }

  type ActiveRuleRow = RuleRecord & { profile_generation: number };
  const startedWallMs = Date.now();
  const currentEvalNowMs = () => nowMs + Math.max(0, Date.now() - startedWallMs);
  const spotFallbackDeadlineMs = startedWallMs + SPOT_FALLBACK_BUDGET_MS;
  const cronSoftDeadlineWallMs = startedWallMs + CRON_SOFT_BUDGET_MS;
  const guardPredicateSql = leaseToken
    ? "EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?) AND EXISTS (SELECT 1 FROM cron_locks WHERE lock_name = 'evaluator' AND lease_token = ? AND locked_until > ?)"
    : 'EXISTS (SELECT 1 FROM profiles WHERE profile_id = ? AND generation = ?)';
  const guardBindings = (rule: ActiveRuleRow) =>
    leaseToken
      ? [rule.profile_id, rule.profile_generation, leaseToken, currentEvalNowMs()]
      : [rule.profile_id, rule.profile_generation];

  const dispatchForRule = async (rule: ActiveRuleRow, candidate: DispatchEventCandidate): Promise<boolean> => {
    if (leaseToken && !(await hasValidCronLease(db, leaseToken, currentEvalNowMs()))) {
      return false;
    }
    const dispatched = await dispatchEventToProfileDevices(
      db,
      env,
      candidate,
      nowMs,
      transports,
      undefined,
      rule.profile_generation
    );
    return Boolean(dispatched.eventId);
  };

  const writeGuarded = async (sql: string, binds: unknown[], rule: ActiveRuleRow): Promise<boolean> => {
    const res = await db
      .prepare(`${sql} AND ${guardPredicateSql}`)
      .bind(...binds, ...guardBindings(rule))
      .run();
    return (res.meta?.changes ?? 0) > 0;
  };

  const upsertDelivery = async (
    rule: ActiveRuleRow,
    dedupKey: string,
    severity: AlertSeverity,
    onConflictUpdate = false
  ): Promise<boolean> => {
    const res = await db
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
        nowMs + DELIVERY_RETENTION_MS,
        ...guardBindings(rule)
      )
      .run();
    return (res.meta?.changes ?? 0) > 0;
  };

  try {
    let triggered = 0;
    let hardDeleted = 0;
    let evaluated = 0;
    let stoppedEarly = false;
    let cursor: { profileId: string; ruleId: string } | null = isManualOverrideRun ? null : await loadCronCursor(db);
    let usedSavedCursor = cursor !== null;
    while (true) {
      if (leaseToken && Date.now() >= cronSoftDeadlineWallMs) {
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
      const marketData = overrides ?? (await resolveCronMarketData(rules, fetchImpl, env, nowMs, spotFallbackDeadlineMs));
      if (leaseToken && !(await hasValidCronLease(db, leaseToken, currentEvalNowMs()))) {
        stoppedEarly = true;
        break;
      }
      evaluated += rules.length;

      let pageStoppedEarly = false;
      for (const rule of rules) {
        if (leaseToken && (Date.now() >= cronSoftDeadlineWallMs || !(await hasValidCronLease(db, leaseToken, currentEvalNowMs())))) {
          if (cursor) await saveCronCursor(db, cursor, leaseToken, currentEvalNowMs());
          pageStoppedEarly = true;
          stoppedEarly = true;
          break;
        }
        try {
          if (typeof rule.expires_at === 'number' && nowMs >= rule.expires_at) {
            if (rule.kind === 'one_click_settlement') {
              if (await writeGuarded('DELETE FROM rules WHERE profile_id = ? AND rule_id = ?', [rule.profile_id, rule.rule_id], rule)) {
                hardDeleted += 1;
              }
            } else {
              await writeGuarded("UPDATE rules SET status = 'expired', updated_at = ? WHERE profile_id = ? AND rule_id = ?", [nowMs, rule.profile_id, rule.rule_id], rule);
            }
            continue;
          }

          if (typeof rule.snoozed_until === 'number' && nowMs < rule.snoozed_until) {
            continue;
          }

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
                !(await dispatchForRule(rule, {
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
                }))
              ) {
                continue;
              }
              if (await writeGuarded('DELETE FROM rules WHERE profile_id = ? AND rule_id = ?', [rule.profile_id, rule.rule_id], rule)) {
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
                !(await dispatchForRule(rule, {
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
                }))
              ) {
                continue;
              }
              if (await writeGuarded('UPDATE rules SET last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [nowMs, nowMs, rule.profile_id, rule.rule_id], rule)) {
                triggered += 1;
              }
            }
            continue;
          }

          if (rule.kind === 'spot_price_target') {
            const sym = String(params.symbol ?? '').toUpperCase();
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
            const tokenId = typeof params.tokenId === 'string' && params.tokenId ? params.tokenId : sym;
            const route = `/token-detail/${tokenId}?action=trade&alertId=${rule.rule_id}`;
            if (
              !(await dispatchForRule(rule, {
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
                route,
                primaryAction: { id: 'trade', labelKey: 'alertsActionTrade', fallbackLabel: 'Trade', route }
              }))
            ) {
              continue;
            }
            if (await writeGuarded('UPDATE rules SET status = ?, armed = ?, last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [repeat ? 'active' : 'triggered', crossing.nextArmed ? 1 : 0, nowMs, nowMs, rule.profile_id, rule.rule_id], rule)) {
              triggered += 1;
            }
            continue;
          }

          if (rule.kind === 'spot_pct_move_24h') {
            const sym = String(params.symbol ?? '').toUpperCase();
            const quote = marketData.spotPrices?.[sym];
            if (!quote || quote.pct24h === undefined || insideCooldown) continue;
            if (!matchesPctThreshold(String(params.direction ?? 'either'), quote.pct24h, Number(params.thresholdPct))) continue;
            const tokenId = typeof params.tokenId === 'string' && params.tokenId ? params.tokenId : sym;
            const route = `/token-detail/${tokenId}?action=trade&alertId=${rule.rule_id}`;
            if (
              !(await dispatchForRule(rule, {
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
                route,
                primaryAction: { id: 'trade', labelKey: 'alertsActionTrade', fallbackLabel: 'Trade', route }
              }))
            ) {
              continue;
            }
            if (await writeGuarded('UPDATE rules SET last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [nowMs, nowMs, rule.profile_id, rule.rule_id], rule)) {
              triggered += 1;
            }
            continue;
          }

          if (rule.kind === 'perps_price_target') {
            const rawCoin = String(params.coin ?? '').trim();
            const coin =
              lookupCaseInsensitive(marketData.perpsCanonicalCoinsByNetwork?.[net], rawCoin) ?? rawCoin;
            const mid =
              lookupCaseInsensitive(marketData.perpsMidsByNetwork?.[net], rawCoin) ??
              (net === 'mainnet' ? lookupCaseInsensitive(marketData.perpsMids, rawCoin) : undefined);
            if (mid === undefined) continue;
            const target = Number(params.targetPrice);
            const repeat = Boolean(params.repeat);
            const crossing = evaluateCrossing(String(params.direction ?? 'above'), target, mid, rule.armed === 1, repeat);
            if (!crossing.triggered) {
              if (crossing.nextArmed !== (rule.armed === 1)) {
                await writeGuarded('UPDATE rules SET armed = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [crossing.nextArmed ? 1 : 0, nowMs, rule.profile_id, rule.rule_id], rule);
              }
              continue;
            }
            if (insideCooldown) continue;
            const route = `/perps/market/${coin}?action=trade&alertId=${rule.rule_id}`;
            if (
              !(await dispatchForRule(rule, {
                profileId: rule.profile_id,
                ruleId: rule.rule_id,
                kind: 'price_target',
                category: 'perps',
                severity: 'normal',
                redactedTitle: 'Bread Alert',
                redactedBody: 'A market price alert triggered.',
                detailedTitle: `${coin}-PERP crossed ${target}`,
                detailedBody: `${coin}-PERP mark price is ${mid} USD.`,
                richPublicTitle: `${coin} market alert`,
                richPublicBody: `${coin} crossed your target price.`,
                isPublicMarketAlert: true,
                route,
                primaryAction: { id: 'trade', labelKey: 'alertsActionTrade', fallbackLabel: 'Trade', route }
              }))
            ) {
              continue;
            }
            if (await writeGuarded('UPDATE rules SET status = ?, armed = ?, last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [repeat ? 'active' : 'triggered', crossing.nextArmed ? 1 : 0, nowMs, nowMs, rule.profile_id, rule.rule_id], rule)) {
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
              !(await dispatchForRule(rule, {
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
              }))
            ) {
              continue;
            }
            if (await writeGuarded('UPDATE rules SET last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [nowMs, nowMs, rule.profile_id, rule.rule_id], rule)) {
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
                !(await dispatchForRule(rule, {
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
                  primaryAction: { id: 'add_margin', labelKey: 'alertsActionAddMargin', fallbackLabel: 'Add Margin', route }
                }))
              ) {
                continue;
              }
              if (await upsertDelivery(rule, dedupKey, severity, true)) triggered += 1;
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
                !(await dispatchForRule(rule, {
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
                }))
              ) {
                continue;
              }
              if (await upsertDelivery(rule, dedupKey, 'normal')) triggered += 1;
            }
            continue;
          }

          if (rule.kind === 'prediction_odds_target') {
            const outcomeId = Number(params.outcomeId);
            const yesProb =
              marketData.predictionOddsByNetwork?.[net]?.[outcomeId] ??
              (net === 'mainnet' ? marketData.predictionOdds?.[outcomeId] : undefined);
            if (yesProb === undefined) continue;
            const side = Number(params.side ?? 0);
            const sideProb = side === 0 ? yesProb : 100 - yesProb;
            const rawTarget = Number(params.targetProbability);
            const target = Number.isFinite(rawTarget)
              ? rawTarget > 0 && rawTarget <= 1
                ? rawTarget * 100
                : rawTarget
              : NaN;
            const repeat = Boolean(params.repeat);
            const crossing = evaluateCrossing(String(params.direction ?? 'above'), target, sideProb, rule.armed === 1, repeat);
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
              !(await dispatchForRule(rule, {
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
              }))
            ) {
              continue;
            }
            if (await writeGuarded('UPDATE rules SET status = ?, armed = ?, last_fired_at = ?, updated_at = ? WHERE profile_id = ? AND rule_id = ?', [repeat ? 'active' : 'triggered', crossing.nextArmed ? 1 : 0, nowMs, nowMs, rule.profile_id, rule.rule_id], rule)) {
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
                !(await dispatchForRule(rule, {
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
                }))
              ) {
                continue;
              }
              if (await upsertDelivery(rule, dedupKey, 'normal')) triggered += 1;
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
                !(await dispatchForRule(rule, {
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
                }))
              ) {
                continue;
              }
              if (await upsertDelivery(rule, dedupKey, 'normal')) triggered += 1;
            }
          }
        } catch {
          // Isolate malformed or failing individual rules so one bad rule never breaks cron evaluation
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

    return { evaluated, triggered, hardDeleted };
  } finally {
    if (leaseToken) {
      await releaseCronLease(db, leaseToken);
    }
  }
}
