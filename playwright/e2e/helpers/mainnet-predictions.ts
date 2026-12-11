import {
  hlMainnetInfo,
  type HlClearinghouseState,
  type HlFill,
  type HlFrontendOrder,
  type HlSpotClearinghouseState
} from './mainnet-perps';

export const PREDICTIONS_DEPOSIT_USD = 15;
export const PREDICTIONS_DEPOSIT_BASE_UNITS = 15_000_000n;
/** Deposit ($15) plus headroom for Miden network fees and next-night round-trip continuity. */
export const PREDICTIONS_MIN_DEPOSIT_RESERVE_BASE_UNITS = 17_000_000n;
export const PREDICTIONS_MIN_RETURN_FLOOR_BASE_UNITS = 6_000_000n;
export const PREDICTIONS_MIN_WITHDRAW_USD = 8.0;
export const PREDICTIONS_MAX_DEPOSIT_FEE_USD = 2.0;
export const PREDICTIONS_MIN_DEPOSIT_NET_USD = 12.5;
export const PREDICTIONS_MIN_FUNDED_SPOT_USD = 12.0;
export const PREDICTIONS_TARGET_BUY_NOTIONAL_USD = 11.5;
export const PREDICTIONS_MAX_BUY_NOTIONAL_USD = 13.0;
export const PREDICTIONS_MIN_SELL_NOTIONAL_USD = 10.5;
export const PREDICTIONS_MAX_SPREAD = 0.02;
export const PREDICTIONS_MIN_TOP_OF_BOOK_USD = 20;

export interface RawOutcomeMeta {
  outcomes?: Array<{
    outcome?: number;
    name?: string;
    quoteToken?: string;
    settled?: boolean;
    question?: number;
  }>;
  questions?: Array<{
    question?: number;
    outcomes?: number[];
    namedOutcomes?: number[];
    fallbackOutcome?: number;
    settledNamedOutcomes?: number[];
  }>;
}

export interface RawL2BookResponse {
  coin?: string;
  levels?: [Array<{ px: string; sz: string; n: number }>, Array<{ px: string; sz: string; n: number }>];
}

export interface Hip4OutcomeHolding {
  coin: string;
  encoding: number;
  outcomeId: number;
  side: 0 | 1;
  total: string;
  hold: string;
}

export interface HyperliquidPredictionsBurnerState {
  perp: HlClearinghouseState;
  spot: HlSpotClearinghouseState;
  role: string;
  openOrders: HlFrontendOrder[];
  perpWithdrawable: number;
  spotAvailable: number;
  totalCombined: number;
  activeHoldings: Hip4OutcomeHolding[];
}

export interface SelectedHip4Outcome {
  outcomeId: number;
  yesEncoding: number;
  yesCoin: string;
  yesBalanceCoin: string;
  bestBid: number;
  bestAsk: number;
  spread: number;
  bidDepthUsd: number;
  askDepthUsd: number;
  sharesToBuy: number;
  estBuyNotionalUsd: number;
  estSellNotionalUsd: number;
  standalone: boolean;
}

export interface PredictionsNightlySummary {
  burnerAddress: string;
  selectedOutcomeId: number | null;
  selectedYesEncoding: number | null;
  sharesTraded: number;
  initialMidenUsdcxBaseUnits: string;
  preWithdrawMidenUsdcxBaseUnits: string;
  postWithdrawMidenUsdcxBaseUnits: string;
  gainedMidenUsdcxBaseUnits: string;
  minExpectedReturnBaseUnits: string;
  preHlSpotUsd: number;
  postHlSpotUsd: number;
  depositExecuted: boolean;
  reconcilerSweptAutomatically: boolean;
  withdrawAmountUsd: string;
  withdrawCompleted: boolean;
  pendingNotesAfterClaim: string;
  consumeTxId: string | null;
  fillsCount: number;
  homeUiVerified: boolean;
  activityUiVerified: boolean;
}

function parseOutcomeBalance(coin: string): { encoding: number; outcomeId: number; side: 0 | 1 } | null {
  if (!/^\+\d+$/.test(coin)) return null;
  const encoding = Number(coin.slice(1));
  if (!Number.isSafeInteger(encoding) || encoding < 0) return null;
  const side = encoding % 10;
  if (side !== 0 && side !== 1) return null;
  return {
    encoding,
    outcomeId: Math.floor(encoding / 10),
    side
  };
}

/** Read Spot USDC, active HIP-4 outcome holdings, Perp withdrawable, role, and open orders for `address`. */
export async function readHyperliquidPredictionsBurnerState(
  address: string
): Promise<HyperliquidPredictionsBurnerState> {
  const [perp, spot, role, openOrders] = await Promise.all([
    hlMainnetInfo<HlClearinghouseState>({ type: 'clearinghouseState', user: address }),
    hlMainnetInfo<HlSpotClearinghouseState>({ type: 'spotClearinghouseState', user: address }),
    hlMainnetInfo<{ role: string }>({ type: 'userRole', user: address }),
    hlMainnetInfo<HlFrontendOrder[]>({ type: 'frontendOpenOrders', user: address })
  ]);
  const spotUsdc = spot.balances.find(balance => balance.coin.toUpperCase() === 'USDC');
  const perpWithdrawable = Number(perp.withdrawable ?? '0');
  const spotAvailable = Math.max(0, Number(spotUsdc?.total ?? '0') - Number(spotUsdc?.hold ?? '0'));
  const activeHoldings: Hip4OutcomeHolding[] = [];
  for (const balance of spot.balances) {
    const parsed = parseOutcomeBalance(balance.coin);
    if (!parsed) continue;
    if (Number(balance.total) <= 0) continue;
    activeHoldings.push({
      coin: balance.coin,
      ...parsed,
      total: balance.total,
      hold: balance.hold
    });
  }
  return {
    perp,
    spot,
    role: role.role,
    openOrders,
    perpWithdrawable,
    spotAvailable,
    totalCombined: perpWithdrawable + spotAvailable,
    activeHoldings
  };
}

/** Read recent HIP-4 outcome fills for `address`. */
export async function readHyperliquidPredictionsRecentFills(
  address: string,
  lookbackMs = 24 * 60 * 60_000
): Promise<HlFill[]> {
  const all = await hlMainnetInfo<HlFill[]>({
    type: 'userFillsByTime',
    user: address,
    startTime: Math.max(0, Date.now() - lookbackMs)
  });
  return all.filter(fill => /^#\d+$/.test(fill.coin));
}

/** Select an active, liquid mainnet HIP-4 binary outcome whose YES ask/bid depth supports a >= $10 round trip. */
export async function selectLiquidHip4Outcome(opts?: {
  maxBuyNotionalUsd?: number;
  infoFn?: <T>(body: Record<string, unknown>) => Promise<T>;
}): Promise<SelectedHip4Outcome> {
  const query = opts?.infoFn ?? hlMainnetInfo;
  const maxBuyNotional = opts?.maxBuyNotionalUsd ?? PREDICTIONS_MAX_BUY_NOTIONAL_USD;

  const [meta, mids] = await Promise.all([
    query<RawOutcomeMeta>({ type: 'outcomeMeta' }),
    query<Record<string, string>>({ type: 'allMids' })
  ]);

  const groupedOutcomeIds = new Set<number>();
  const settledOutcomeIds = new Set<number>();
  for (const question of meta.questions ?? []) {
    const bucket = new Set<number>();
    for (const id of question.namedOutcomes ?? []) bucket.add(id);
    for (const id of question.outcomes ?? []) bucket.add(id);
    if (typeof question.fallbackOutcome === 'number' && Number.isSafeInteger(question.fallbackOutcome)) {
      bucket.add(question.fallbackOutcome);
    }
    if (bucket.size > 1) {
      for (const id of bucket) groupedOutcomeIds.add(id);
    }
    for (const id of question.settledNamedOutcomes ?? []) settledOutcomeIds.add(id);
  }

  interface CandidateMeta {
    outcomeId: number;
    yesEncoding: number;
    yesCoin: string;
    yesBalanceCoin: string;
    standalone: boolean;
  }

  const candidates: CandidateMeta[] = [];
  for (const raw of meta.outcomes ?? []) {
    const outcomeId = raw?.outcome;
    if (typeof outcomeId !== 'number' || !Number.isSafeInteger(outcomeId) || outcomeId < 0) continue;
    if (raw.settled === true || settledOutcomeIds.has(outcomeId)) continue;
    if (raw.quoteToken && raw.quoteToken.toUpperCase() !== 'USDC') continue;
    const yesEncoding = 10 * outcomeId;
    const yesCoin = `#${yesEncoding}`;
    const mid = Number(mids[yesCoin]);
    if (!Number.isFinite(mid) || mid < 0.15 || mid > 0.85) continue;
    candidates.push({
      outcomeId,
      yesEncoding,
      yesCoin,
      yesBalanceCoin: `+${yesEncoding}`,
      standalone: raw.question === undefined && !groupedOutcomeIds.has(outcomeId)
    });
  }

  // Prefer standalone outcomes first so PredictionsRoot renders a top-level binary card for direct clicks.
  candidates.sort((a, b) => Number(b.standalone) - Number(a.standalone));

  const qualifying: SelectedHip4Outcome[] = [];
  const probeBatchSize = 5;
  const maxProbeCount = Math.min(candidates.length, 40);

  for (let offset = 0; offset < maxProbeCount; offset += probeBatchSize) {
    const slice = candidates.slice(offset, offset + probeBatchSize);
    const books = await Promise.all(
      slice.map(c => query<RawL2BookResponse>({ type: 'l2Book', coin: c.yesCoin }).catch(() => null))
    );
    for (let i = 0; i < slice.length; i += 1) {
      const candidate = slice[i]!;
      const book = books[i];
      const topBid = book?.levels?.[0]?.[0];
      const topAsk = book?.levels?.[1]?.[0];
      if (!topBid || !topAsk) continue;

      const bestBid = Number(topBid.px);
      const bestAsk = Number(topAsk.px);
      const bidSz = Number(topBid.sz);
      const askSz = Number(topAsk.sz);
      if (
        !Number.isFinite(bestBid) ||
        !Number.isFinite(bestAsk) ||
        !Number.isFinite(bidSz) ||
        !Number.isFinite(askSz) ||
        bestBid < 0.15 ||
        bestAsk > 0.85 ||
        bestAsk <= bestBid
      ) {
        continue;
      }

      const spread = bestAsk - bestBid;
      const bidDepthUsd = bestBid * bidSz;
      const askDepthUsd = bestAsk * askSz;
      if (spread > PREDICTIONS_MAX_SPREAD) continue;
      if (bidDepthUsd < PREDICTIONS_MIN_TOP_OF_BOOK_USD || askDepthUsd < PREDICTIONS_MIN_TOP_OF_BOOK_USD) continue;

      const sharesToBuy = Math.ceil(PREDICTIONS_TARGET_BUY_NOTIONAL_USD / bestAsk);
      const estBuyNotionalUsd = sharesToBuy * bestAsk;
      const estSellNotionalUsd = sharesToBuy * bestBid;
      if (estBuyNotionalUsd > maxBuyNotional || estSellNotionalUsd < PREDICTIONS_MIN_SELL_NOTIONAL_USD) continue;

      qualifying.push({
        ...candidate,
        bestBid,
        bestAsk,
        spread,
        bidDepthUsd,
        askDepthUsd,
        sharesToBuy,
        estBuyNotionalUsd,
        estSellNotionalUsd
      });
    }
    if (qualifying.length >= 3 && qualifying.some(item => item.standalone)) {
      break;
    }
  }

  if (qualifying.length === 0) {
    throw new Error(
      `No liquid HIP-4 binary outcome found among ${candidates.length} candidates (probed ${maxProbeCount})`
    );
  }

  qualifying.sort((a, b) => {
    if (a.standalone !== b.standalone) return Number(b.standalone) - Number(a.standalone);
    if (Math.abs(a.spread - b.spread) > 1e-6) return a.spread - b.spread;
    return Math.min(b.bidDepthUsd, b.askDepthUsd) - Math.min(a.bidDepthUsd, a.askDepthUsd);
  });

  return qualifying[0]!;
}

function parseLabeledUsd(text: string, labelPattern: RegExp): number | null {
  const match = text.match(labelPattern);
  if (!match?.[1]) return null;
  const parsed = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parse the rendered Predictions Deposit quote summary into bridge fee, activation fee, and Spot USDC credit. */
export function parsePredictionsDepositQuote(summaryText: string): {
  feeUsd: number | null;
  activationFeeUsd: number | null;
  estimatedSpotCreditUsd: number | null;
} {
  return {
    feeUsd: parseLabeledUsd(summaryText, /Estimated fee\s*[-−]?\$?([0-9][0-9,]*(?:\.[0-9]+)?)/i),
    activationFeeUsd: parseLabeledUsd(summaryText, /Account activation fee\s*[-−]?\$?([0-9][0-9,]*(?:\.[0-9]+)?)/i),
    estimatedSpotCreditUsd: parseLabeledUsd(summaryText, /Spot USDC credit\s*\$?([0-9][0-9,]*(?:\.[0-9]+)?)/i)
  };
}

/** Parse the rendered Predictions Deposit quote box and throw when fee or net Spot credit violates safety bounds. */
export function assertPredictionsDepositQuoteInBounds(summaryText: string): {
  feeUsd: number;
  activationFeeUsd: number | null;
  estimatedSpotCreditUsd: number;
} {
  const { feeUsd, activationFeeUsd, estimatedSpotCreditUsd } = parsePredictionsDepositQuote(summaryText);
  if (feeUsd === null || estimatedSpotCreditUsd === null) {
    throw new Error(
      `Unable to parse Predictions deposit quote from: ${summaryText.replace(/\s+/g, ' ').slice(0, 200)}`
    );
  }
  if (feeUsd < 0 || feeUsd >= PREDICTIONS_MAX_DEPOSIT_FEE_USD) {
    throw new Error(`Predictions bridge fee $${feeUsd} exceeded $${PREDICTIONS_MAX_DEPOSIT_FEE_USD}`);
  }
  if (estimatedSpotCreditUsd < PREDICTIONS_MIN_DEPOSIT_NET_USD) {
    throw new Error(
      `Estimated Spot USDC credit $${estimatedSpotCreditUsd} fell below $${PREDICTIONS_MIN_DEPOSIT_NET_USD}`
    );
  }
  return { feeUsd, activationFeeUsd, estimatedSpotCreditUsd };
}

/** Parse the rendered Predictions Withdraw quote summary's estimated received USD, or null when unavailable. */
export function parsePredictionsWithdrawEstimatedReceived(summaryText: string): number | null {
  return parseLabeledUsd(summaryText, /Estimated received\s*[-−]?\$?([0-9][0-9,]*(?:\.[0-9]+)?)/i);
}

/**
 * Compute a falsifiable lower bound on Miden USDCx base units gained from a Predictions withdrawal.
 * Uses 80% of the quoted estimated received (or `(withdrawUsd - 1.50) * 0.80` fallback), floored at 6.00 USDCx.
 */
export function computePredictionsMinExpectedReturnBaseUnits(
  withdrawUsd: string,
  estimatedReceivedUsd: number | null
): bigint {
  const withdrawNum = Number(withdrawUsd);
  if (!Number.isFinite(withdrawNum) || withdrawNum < PREDICTIONS_MIN_WITHDRAW_USD) {
    return PREDICTIONS_MIN_RETURN_FLOOR_BASE_UNITS;
  }
  const referenceUsd =
    estimatedReceivedUsd !== null && Number.isFinite(estimatedReceivedUsd) && estimatedReceivedUsd > 0
      ? estimatedReceivedUsd
      : Math.max(0, withdrawNum - 1.5);
  const rawBaseUnits = BigInt(Math.floor(referenceUsd * 0.8 * 1_000_000));
  return rawBaseUnits > PREDICTIONS_MIN_RETURN_FLOOR_BASE_UNITS
    ? rawBaseUnits
    : PREDICTIONS_MIN_RETURN_FLOOR_BASE_UNITS;
}

/** Format Spot available balance to 2 decimals while leaving a $0.05 dust buffer. */
export function computePredictionsWithdrawAmountUsd(spotAvailableUsd: number, perpWithdrawableUsd = 0): string {
  const total = Math.max(0, spotAvailableUsd) + Math.max(0, perpWithdrawableUsd);
  const buffered = Math.max(0, Math.floor((total - 0.05) * 100) / 100);
  return buffered.toFixed(2);
}

function formatBaseUnitsSix(baseUnitsText: string): string {
  const value = BigInt(baseUnitsText);
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/** Render a sanitized public Markdown summary for GitHub step summaries and artifacts (never includes secrets). */
export function formatPredictionsNightlySummary(summary: PredictionsNightlySummary): string {
  const outcomeLabel =
    summary.selectedOutcomeId !== null && summary.selectedYesEncoding !== null
      ? `#${summary.selectedOutcomeId} (YES +${summary.selectedYesEncoding})`
      : 'none';
  const lines = [
    '### Mainnet Predictions Round Trip',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Burner #0 | \`${summary.burnerAddress}\` |`,
    `| Selected Outcome | \`${outcomeLabel}\` |`,
    `| Miden USDCx (initial) | \`${formatBaseUnitsSix(summary.initialMidenUsdcxBaseUnits)} USDCx\` (\`${summary.initialMidenUsdcxBaseUnits}\`) |`,
    `| Miden USDCx (pre-withdraw) | \`${formatBaseUnitsSix(summary.preWithdrawMidenUsdcxBaseUnits)} USDCx\` (\`${summary.preWithdrawMidenUsdcxBaseUnits}\`) |`,
    `| Miden USDCx (post-withdraw) | \`${formatBaseUnitsSix(summary.postWithdrawMidenUsdcxBaseUnits)} USDCx\` (\`${summary.postWithdrawMidenUsdcxBaseUnits}\`) |`,
    `| Miden USDCx gained | \`+${formatBaseUnitsSix(summary.gainedMidenUsdcxBaseUnits)} USDCx\` (min \`${formatBaseUnitsSix(summary.minExpectedReturnBaseUnits)} USDCx\`) |`,
    `| HyperCore Spot USDC | \`$${summary.preHlSpotUsd.toFixed(4)}\` -> \`$${summary.postHlSpotUsd.toFixed(4)}\` |`,
    `| Deposit Executed / Auto-swept | \`${summary.depositExecuted}\` / \`${summary.reconcilerSweptAutomatically}\` |`,
    `| YES Shares Bought & Sold / Fills | \`${summary.sharesTraded}\` / \`${summary.fillsCount}\` |`,
    `| Withdraw Requested / Completed | \`$${summary.withdrawAmountUsd}\` / \`${summary.withdrawCompleted}\` |`,
    `| Miden Pending Notes After Claim | \`${summary.pendingNotesAfterClaim}\` |`,
    `| Miden Consume Tx ID | \`${summary.consumeTxId ?? 'none'}\` |`,
    `| Home / Activity UI Verified | \`${summary.homeUiVerified}\` / \`${summary.activityUiVerified}\` |`,
    ''
  ];
  return lines.join('\n');
}
