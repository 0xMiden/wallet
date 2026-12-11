export const HL_MAINNET_INFO_URL = 'https://api.hyperliquid.xyz/info';
export const PERPS_DEPOSIT_USD = 7;
export const PERPS_DEPOSIT_BASE_UNITS = 7_000_000n;
/** Deposit ($7) plus headroom for Miden network fees and next-night round-trip continuity. */
export const PERPS_MIN_DEPOSIT_RESERVE_BASE_UNITS = 9_000_000n;
export const PERPS_MIN_RETURN_FLOOR_BASE_UNITS = 3_000_000n;
export const PERPS_MIN_WITHDRAW_USD = 4.0;
export const PERPS_MAX_DEPOSIT_FEE_USD = 1.5;
export const PERPS_MIN_DEPOSIT_NET_USD = 4.5;

export interface HlClearinghouseState {
  marginSummary: {
    accountValue: string;
    totalNtlPos: string;
    totalRawUsd: string;
    totalMarginUsed: string;
  };
  withdrawable: string;
  assetPositions: Array<{
    position: {
      coin: string;
      szi: string;
      entryPx: string;
      positionValue: string;
      unrealizedPnl: string;
      leverage: { type: string; value: number };
      liquidationPx: string | null;
      marginUsed: string;
    };
  }>;
}

export interface HlSpotClearinghouseState {
  balances: Array<{
    coin: string;
    token: number;
    total: string;
    hold: string;
  }>;
}

export interface HlFrontendOrder {
  coin: string;
  oid: number;
  side: string;
  sz: string;
  limitPx: string;
  triggerPx?: string;
  isTrigger?: boolean;
  orderType?: string;
  reduceOnly?: boolean;
}

export interface HlFill {
  coin: string;
  px: string;
  sz: string;
  side: string;
  time: number;
  oid: number;
  tid: number;
  fee: string;
  closedPnl: string;
}

export interface HyperliquidBurnerState {
  perp: HlClearinghouseState;
  spot: HlSpotClearinghouseState;
  role: string;
  openOrders: HlFrontendOrder[];
  perpEquity: number;
  withdrawable: number;
  spotAvailable: number;
  totalCombined: number;
  activePositions: HlClearinghouseState['assetPositions'];
}

export interface PerpsNightlySummary {
  burnerAddress: string;
  initialMidenUsdcxBaseUnits: string;
  preWithdrawMidenUsdcxBaseUnits: string;
  postWithdrawMidenUsdcxBaseUnits: string;
  gainedMidenUsdcxBaseUnits: string;
  minExpectedReturnBaseUnits: string;
  preHlEquityUsd: number;
  postHlEquityUsd: number;
  depositExecuted: boolean;
  reconcilerSweptAutomatically: boolean;
  ethOrderSize: string;
  withdrawAmountUsd: string;
  withdrawCompleted: boolean;
  pendingNotesAfterClaim: string;
  consumeTxId: string | null;
  fillsCount: number;
  homeUiVerified: boolean;
  activityUiVerified: boolean;
}

/** Query the public Hyperliquid mainnet `/info` endpoint. */
export async function hlMainnetInfo<T>(body: Record<string, unknown>): Promise<T> {
  const response = await fetch(HL_MAINNET_INFO_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) {
    throw new Error(`Hyperliquid /info ${String(body.type)} failed: HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

/** Read Perp margin, Spot available USDC, account role, open orders, and open positions for `address`. */
export async function readHyperliquidBurnerState(address: string): Promise<HyperliquidBurnerState> {
  const [perp, spot, role, openOrders] = await Promise.all([
    hlMainnetInfo<HlClearinghouseState>({ type: 'clearinghouseState', user: address }),
    hlMainnetInfo<HlSpotClearinghouseState>({ type: 'spotClearinghouseState', user: address }),
    hlMainnetInfo<{ role: string }>({ type: 'userRole', user: address }),
    hlMainnetInfo<HlFrontendOrder[]>({ type: 'frontendOpenOrders', user: address })
  ]);
  const spotUsdc = spot.balances.find(balance => balance.coin.toUpperCase() === 'USDC');
  const perpEquity = Number(perp.marginSummary?.accountValue ?? '0');
  const withdrawable = Number(perp.withdrawable ?? '0');
  const spotAvailable = Math.max(0, Number(spotUsdc?.total ?? '0') - Number(spotUsdc?.hold ?? '0'));
  const activePositions = (perp.assetPositions ?? []).filter(entry => Math.abs(Number(entry.position.szi)) > 0);
  return {
    perp,
    spot,
    role: role.role,
    openOrders,
    perpEquity,
    withdrawable,
    spotAvailable,
    totalCombined: perpEquity + spotAvailable,
    activePositions
  };
}

/** Read the current ETH mark mid price from Hyperliquid mainnet. */
export async function readHyperliquidEthMid(): Promise<number> {
  const mids = await hlMainnetInfo<Record<string, string>>({ type: 'allMids' });
  const ethMid = Number(mids.ETH);
  if (!Number.isFinite(ethMid) || ethMid <= 0) {
    throw new Error(`Invalid live ETH mark price: ${String(mids.ETH)}`);
  }
  return ethMid;
}

/** Read frontend open trigger/limit orders for `address` on Hyperliquid mainnet. */
export async function readHyperliquidOpenOrders(address: string): Promise<HlFrontendOrder[]> {
  return hlMainnetInfo<HlFrontendOrder[]>({ type: 'frontendOpenOrders', user: address });
}

/** Read recent Hyperliquid fills for `address`. */
export async function readHyperliquidRecentFills(address: string, lookbackMs = 24 * 60 * 60_000): Promise<HlFill[]> {
  return hlMainnetInfo<HlFill[]>({
    type: 'userFillsByTime',
    user: address,
    startTime: Math.max(0, Date.now() - lookbackMs)
  });
}

function parseLabeledUsd(text: string, labelPattern: RegExp): number | null {
  const match = text.match(labelPattern);
  if (!match?.[1]) return null;
  const parsed = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parse the rendered Perps Deposit quote summary into bridge fee and estimated trading margin USD. */
export function parsePerpsDepositQuote(summaryText: string): {
  feeUsd: number | null;
  estimatedMarginUsd: number | null;
} {
  return {
    feeUsd: parseLabeledUsd(summaryText, /Bridge fee\s*[-−]?\$?([0-9][0-9,]*(?:\.[0-9]+)?)/i),
    estimatedMarginUsd: parseLabeledUsd(summaryText, /Estimated trading margin\s*\$?([0-9][0-9,]*(?:\.[0-9]+)?)/i)
  };
}

/** Parse the rendered Perps Deposit quote box and throw when fee or net margin violates nightly safety bounds. */
export function assertPerpsDepositQuoteInBounds(summaryText: string): {
  feeUsd: number;
  estimatedMarginUsd: number;
} {
  const { feeUsd, estimatedMarginUsd } = parsePerpsDepositQuote(summaryText);
  if (feeUsd === null || estimatedMarginUsd === null) {
    throw new Error(`Unable to parse Perps deposit quote from: ${summaryText.replace(/\s+/g, ' ').slice(0, 200)}`);
  }
  if (feeUsd < 0 || feeUsd >= PERPS_MAX_DEPOSIT_FEE_USD) {
    throw new Error(`Perps bridge fee $${feeUsd} exceeded $${PERPS_MAX_DEPOSIT_FEE_USD}`);
  }
  if (estimatedMarginUsd <= PERPS_MIN_DEPOSIT_NET_USD) {
    throw new Error(`Estimated trading margin $${estimatedMarginUsd} fell below $${PERPS_MIN_DEPOSIT_NET_USD}`);
  }
  return { feeUsd, estimatedMarginUsd };
}

/** Parse the rendered Perps Withdraw quote summary's estimated arrival USD, or null when unavailable. */
export function parsePerpsWithdrawEstimatedArrival(summaryText: string): number | null {
  return parseLabeledUsd(
    summaryText,
    /Estimated arrival(?:\s*\(USDC\))?\s*[-−]?\$?([0-9][0-9,]*(?:\.[0-9]+)?)/i
  );
}

/**
 * Compute a falsifiable lower bound on Miden USDCx base units gained from a Perps withdrawal.
 * Uses 80% of the quoted estimated arrival (or `(withdrawUsd - 1.50) * 0.80` fallback), floored at 3.00 USDCx.
 */
export function computeMinExpectedReturnBaseUnits(withdrawUsd: string, estimatedArrivalUsd: number | null): bigint {
  const withdrawNum = Number(withdrawUsd);
  if (!Number.isFinite(withdrawNum) || withdrawNum < PERPS_MIN_WITHDRAW_USD) {
    return PERPS_MIN_RETURN_FLOOR_BASE_UNITS;
  }
  const referenceUsd =
    estimatedArrivalUsd !== null && Number.isFinite(estimatedArrivalUsd) && estimatedArrivalUsd > 0
      ? estimatedArrivalUsd
      : Math.max(0, withdrawNum - 1.5);
  const rawBaseUnits = BigInt(Math.floor(referenceUsd * 0.8 * 1_000_000));
  return rawBaseUnits > PERPS_MIN_RETURN_FLOOR_BASE_UNITS ? rawBaseUnits : PERPS_MIN_RETURN_FLOOR_BASE_UNITS;
}

/** Format the withdrawable + spot balance to 2 decimals while leaving a $0.05 dust buffer. */
export function computeWithdrawAmountUsd(withdrawableUsd: number, spotAvailableUsd: number): string {
  const total = Math.max(0, withdrawableUsd) + Math.max(0, spotAvailableUsd);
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
export function formatPerpsNightlySummary(summary: PerpsNightlySummary): string {
  const lines = [
    '### Mainnet Perps Round Trip',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Burner #0 | \`${summary.burnerAddress}\` |`,
    `| Miden USDCx (initial) | \`${formatBaseUnitsSix(summary.initialMidenUsdcxBaseUnits)} USDCx\` (\`${summary.initialMidenUsdcxBaseUnits}\`) |`,
    `| Miden USDCx (pre-withdraw) | \`${formatBaseUnitsSix(summary.preWithdrawMidenUsdcxBaseUnits)} USDCx\` (\`${summary.preWithdrawMidenUsdcxBaseUnits}\`) |`,
    `| Miden USDCx (post-withdraw) | \`${formatBaseUnitsSix(summary.postWithdrawMidenUsdcxBaseUnits)} USDCx\` (\`${summary.postWithdrawMidenUsdcxBaseUnits}\`) |`,
    `| Miden USDCx gained | \`+${formatBaseUnitsSix(summary.gainedMidenUsdcxBaseUnits)} USDCx\` (min \`${formatBaseUnitsSix(summary.minExpectedReturnBaseUnits)} USDCx\`) |`,
    `| HyperCore Perp Equity | \`$${summary.preHlEquityUsd.toFixed(4)}\` -> \`$${summary.postHlEquityUsd.toFixed(4)}\` |`,
    `| Deposit Executed / Auto-swept | \`${summary.depositExecuted}\` / \`${summary.reconcilerSweptAutomatically}\` |`,
    `| ETH 5x Order Size / Recent Fills | \`${summary.ethOrderSize} ETH\` / \`${summary.fillsCount}\` |`,
    `| Withdraw Requested / Completed | \`$${summary.withdrawAmountUsd}\` / \`${summary.withdrawCompleted}\` |`,
    `| Miden Pending Notes After Claim | \`${summary.pendingNotesAfterClaim}\` |`,
    `| Miden Consume Tx ID | \`${summary.consumeTxId ?? 'none'}\` |`,
    `| Home / Activity UI Verified | \`${summary.homeUiVerified}\` / \`${summary.activityUiVerified}\` |`,
    ''
  ];
  return lines.join('\n');
}
