// Pure formatting and parsing for the operator dashboard. No DOM access.
// Money math uses BigInt only. A float is used only for a display value that never goes back to the API.

/** A base-unit amount on the wire: a decimal string of digits. 78 digits hold any uint256. */
const BASE_UNITS = /^\d{1,78}$/;
export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const PRICE_RE = /^\d{1,30}(\.\d{1,30})?$/;
/** The minus sign of a negative value (U+2212), not a hyphen. */
export const MINUS = '−';

/** Read a base-unit amount from the API. Null when the value is not a decimal string of base units. */
export function toBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string' || !BASE_UNITS.test(value)) return null;
  return BigInt(value);
}

function group(value: bigint): string {
  return value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export type ParseResult = { ok: true; value: bigint } | { ok: false; reason: 'empty' | 'format' | 'precision' };

/** Parse an amount that the operator typed. It accepts digits and one dot only, so `1,5` cannot mean two values. */
export function parseAmount(text: string, decimals: number): ParseResult {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, reason: 'empty' };
  const match = /^(\d*)(?:\.(\d*))?$/.exec(trimmed);
  const wholeText = match?.[1] ?? '';
  const fraction = match?.[2] ?? '';
  if (!match || (wholeText === '' && fraction === '')) return { ok: false, reason: 'format' };
  const whole = wholeText === '' ? '0' : wholeText;
  if (fraction.length > decimals) return { ok: false, reason: 'precision' };
  if (whole.length + decimals > 78) return { ok: false, reason: 'format' };
  const value = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
  return { ok: true, value };
}

/** The exact decimal text of an amount, with no grouping and no trailing zeros. The amount field takes it. */
export function formatExact(value: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}

export interface FixedOptions {
  /** Drop the trailing zeros of the fraction. */
  trim?: boolean;
}

/** An amount with a fixed count of fraction digits, rounded down, grouped by thousands. */
export function formatFixed(
  value: bigint,
  decimals: number,
  fractionDigits: number,
  options: FixedOptions = {}
): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  let fraction = (abs % scale).toString().padStart(decimals, '0').slice(0, fractionDigits).padEnd(fractionDigits, '0');
  if (options.trim) fraction = fraction.replace(/0+$/, '');
  const text = fraction === '' ? group(whole) : `${group(whole)}.${fraction}`;
  return negative && abs !== 0n ? `${MINUS}${text}` : text;
}

export interface AmountOptions {
  /** At least this many significant digits. Default 4. */
  significant?: number;
  /** At most this many fraction digits. Default 6. */
  maxFraction?: number;
  /** At least this many fraction digits. Default 0. */
  minFraction?: number;
}

/**
 * An amount for display, with at least `significant` significant digits and at most `maxFraction` fraction digits,
 * rounded down. A non-zero amount under the smallest shown step reads `< 0.000001`, never `0`.
 */
export function formatAmount(value: bigint, decimals: number, options: AmountOptions = {}): string {
  const significant = options.significant ?? 4;
  const maxFraction = Math.min(options.maxFraction ?? 6, decimals);
  const minFraction = Math.min(options.minFraction ?? 0, maxFraction);
  if (value === 0n) return formatFixed(0n, decimals, minFraction);
  const abs = value < 0n ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  let fractionDigits: number;
  if (whole > 0n) {
    fractionDigits = Math.max(0, significant - whole.toString().length);
  } else {
    // The count of zeros after the dot, then the significant digits.
    const fraction = (abs % scale).toString().padStart(decimals, '0');
    const leadingZeros = fraction.length - fraction.replace(/^0+/, '').length;
    fractionDigits = leadingZeros + significant;
  }
  fractionDigits = Math.min(Math.max(fractionDigits, minFraction), maxFraction);
  const step = 10n ** BigInt(decimals - fractionDigits);
  if (abs < step) return `< ${formatFixed(1n, fractionDigits, fractionDigits)}`;
  const text = formatFixed(value, decimals, fractionDigits, { trim: true });
  if (minFraction === 0) return text;
  // Keep at least minFraction digits after the trim, so stablecoin amounts keep their cents.
  const [head = '', tail = ''] = text.split('.');
  return `${head}.${tail.padEnd(minFraction, '0')}`;
}

/** Parse a USD price text such as `3456.78` into an integer and its scale. */
export function parsePrice(text: unknown): { units: bigint; scale: number } | null {
  if (typeof text !== 'string' || !PRICE_RE.test(text)) return null;
  const [whole = '', fraction = ''] = text.split('.');
  return { units: BigInt(whole + fraction), scale: fraction.length };
}

/** The USD value of an amount in cents, rounded down. Null when the price is not usable. */
export function usdCents(value: bigint, decimals: number, priceUsd: unknown): bigint | null {
  const price = parsePrice(priceUsd);
  if (price === null) return null;
  return (value * price.units * 100n) / 10n ** BigInt(decimals + price.scale);
}

export interface UsdOptions {
  /** Put `≈ ` before the value. */
  approximate?: boolean;
  /** Put `+` before a positive value. */
  signed?: boolean;
}

/** Cents as dollars: `$1,086.76`. An empty string for null. */
export function formatUsd(cents: bigint | null, options: UsdOptions = {}): string {
  if (cents === null) return '';
  const prefix = options.approximate ? '≈ ' : '';
  if (cents === 0n) return `${prefix}$0.00`;
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const text = `$${group(abs / 100n)}.${(abs % 100n).toString().padStart(2, '0')}`;
  let sign = '';
  if (negative) sign = MINUS;
  else if (options.signed) sign = '+';
  return `${prefix}${sign}${text}`;
}

/** Basis points as a signed percent with two decimals: -18 becomes `−0.18%`. */
export function formatBps(bps: number): string {
  if (!Number.isInteger(bps)) return '';
  const abs = Math.abs(bps);
  const text = `${Math.floor(abs / 100)}.${(abs % 100).toString().padStart(2, '0')}%`;
  if (bps === 0) return text;
  return bps < 0 ? `${MINUS}${text}` : `+${text}`;
}

/** A Uniswap fee tier (hundredths of a basis point) as a percent: 500 is `0.05%`, 3000 is `0.3%`. */
export function formatPoolFee(fee: number): string {
  if (!Number.isInteger(fee) || fee < 0) return '';
  return `${formatExact(BigInt(fee), 4)}%`;
}

/**
 * The price of one native coin in the stable token that a swap sells, from the quoted amounts: `3,412.55`.
 * @param amountIn stable base units
 * @param amountOut native wei
 */
export function nativePriceText(
  amountIn: bigint,
  inDecimals: number,
  amountOut: bigint,
  outDecimals: number
): string | null {
  if (amountOut === 0n) return null;
  // The price with 6 decimals: amountIn / 10^in per amountOut / 10^out.
  const scaled = (amountIn * 10n ** BigInt(outDecimals) * 1_000_000n) / (amountOut * 10n ** BigInt(inDecimals));
  return formatAmount(scaled, 6, { significant: 6, maxFraction: 2, minFraction: 2 });
}

/** The count of relays that a balance pays for, rounded down. Null when the cost is unknown or zero. */
export function relaysFor(balance: bigint, costPerRelay: bigint | null): bigint | null {
  if (costPerRelay === null || costPerRelay <= 0n || balance < 0n) return null;
  return balance / costPerRelay;
}

/** A count grouped by thousands: `8,412`. */
export function formatCount(value: bigint | number): string {
  const big = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  return big < 0n ? `${MINUS}${group(-big)}` : group(big);
}

/** A past time relative to now: `just now`, `12 s ago`, `4 min ago`, `3 h ago`, `2 d ago`. */
export function relativeTime(atMs: number, nowMs: number): string {
  const seconds = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/** The middle of a long hex string replaced by an ellipsis: `0x7a3f…91c2`. `head`: characters kept after `0x`. */
export function shortHex(hex: string, head = 4, tail = 4): string {
  if (hex.length <= head + tail + 3) return hex;
  return `${hex.slice(0, 2 + head)}…${hex.slice(-tail)}`;
}

/**
 * An explorer link from the overview's base URL (`explorerTxUrl` or `explorerAddressUrl`) and a value that matches
 * `pattern` (HASH_RE or ADDRESS_RE). Null when either is not safe.
 */
export function explorerUrl(base: unknown, value: unknown, pattern: RegExp): string | null {
  if (typeof base !== 'string' || typeof value !== 'string' || !pattern.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !base.endsWith('/')) return null;
  return `${base}${value}`;
}

/**
 * The position of a relays-left count on the gas meter, 0 to 1. The scale is a square root up to 4 times the low
 * threshold, so the part near zero, where an operator must act, has the most room. The thresholds then fall on fixed
 * marks: critical 25 of 400 is at 0.25, low 100 of 400 is at 0.5.
 */
export function meterPosition(relaysLeft: number, low: number): number {
  if (!Number.isFinite(relaysLeft) || relaysLeft <= 0 || low <= 0) return 0;
  return Math.min(1, Math.sqrt(relaysLeft / (low * 4)));
}

/** The absolute local time of a moment, for a tooltip: `15 Dec 2026, 14:02:11`. */
export function absoluteTime(atMs: number): string {
  return new Date(atMs).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}
