// Pure formatting and parsing for the operator dashboard. No DOM access, so `node --test` can load this file.
// Money math uses BigInt only. A float is used only for a display value that never goes back to the API.

/** A base-unit amount on the wire: a decimal string of digits. 78 digits hold any uint256. */
const BASE_UNITS = /^\d{1,78}$/;
export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const PRICE_RE = /^\d{1,30}(\.\d{1,30})?$/;
const MINUS = '−';

/**
 * Read a base-unit amount from the API.
 * @param {unknown} value
 * @returns {bigint | null}
 */
export function toBigInt(value) {
  if (typeof value !== 'string' || !BASE_UNITS.test(value)) return null;
  return BigInt(value);
}

/** @param {bigint} value */
function group(value) {
  const text = value.toString();
  return text.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Parse an amount that the operator typed. It accepts digits and one dot only, so `1,5` cannot mean two values.
 * @param {string} text
 * @param {number} decimals
 * @returns {{ ok: true, value: bigint } | { ok: false, reason: 'empty' | 'format' | 'precision' }}
 */
export function parseAmount(text, decimals) {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, reason: 'empty' };
  const match = /^(\d*)(?:\.(\d*))?$/.exec(trimmed);
  if (!match || (match[1] === '' && (match[2] ?? '') === '')) return { ok: false, reason: 'format' };
  const whole = match[1] === '' ? '0' : match[1];
  const fraction = match[2] ?? '';
  if (fraction.length > decimals) return { ok: false, reason: 'precision' };
  if (whole.length + decimals > 78) return { ok: false, reason: 'format' };
  const value = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
  return { ok: true, value };
}

/**
 * The exact decimal text of an amount, with no grouping and no trailing zeros. The amount field takes it.
 * @param {bigint} value
 * @param {number} decimals
 */
export function formatExact(value, decimals) {
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}

/**
 * An amount with a fixed count of fraction digits, rounded down, grouped by thousands.
 * @param {bigint} value
 * @param {number} decimals
 * @param {number} fractionDigits
 * @param {{ trim?: boolean }} [options] trim: drop the trailing zeros of the fraction.
 */
export function formatFixed(value, decimals, fractionDigits, options = {}) {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  let fraction = (abs % scale).toString().padStart(decimals, '0').slice(0, fractionDigits).padEnd(fractionDigits, '0');
  if (options.trim) fraction = fraction.replace(/0+$/, '');
  const text = fraction === '' ? group(whole) : `${group(whole)}.${fraction}`;
  return negative && abs !== 0n ? `${MINUS}${text}` : text;
}

/**
 * An amount for display, with at least `significant` significant digits and at most `maxFraction` fraction digits,
 * rounded down. A non-zero amount under the smallest shown step reads `< 0.000001`, never `0`.
 * @param {bigint} value
 * @param {number} decimals
 * @param {{ significant?: number, maxFraction?: number, minFraction?: number }} [options]
 */
export function formatAmount(value, decimals, options = {}) {
  const significant = options.significant ?? 4;
  const maxFraction = Math.min(options.maxFraction ?? 6, decimals);
  const minFraction = Math.min(options.minFraction ?? 0, maxFraction);
  if (value === 0n) return formatFixed(0n, decimals, minFraction);
  const abs = value < 0n ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  let fractionDigits;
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
  const [head, tail = ''] = text.split('.');
  return `${head}.${tail.padEnd(minFraction, '0')}`;
}

/**
 * Parse a USD price text such as `3456.78` into an integer and its scale.
 * @param {unknown} text
 * @returns {{ units: bigint, scale: number } | null}
 */
export function parsePrice(text) {
  if (typeof text !== 'string' || !PRICE_RE.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  return { units: BigInt(whole + fraction), scale: fraction.length };
}

/**
 * The USD value of an amount in cents, rounded down. Null when the price is not usable.
 * @param {bigint} value
 * @param {number} decimals
 * @param {unknown} priceUsd
 * @returns {bigint | null}
 */
export function usdCents(value, decimals, priceUsd) {
  const price = parsePrice(priceUsd);
  if (price === null) return null;
  return (value * price.units * 100n) / 10n ** BigInt(decimals + price.scale);
}

/**
 * @param {bigint | null} cents
 * @param {{ approximate?: boolean, signed?: boolean }} [options] signed: a `+` before a positive value
 */
export function formatUsd(cents, options = {}) {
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

/**
 * Basis points as a signed percent with two decimals: -18 becomes `−0.18%`.
 * @param {number} bps
 */
export function formatBps(bps) {
  if (!Number.isInteger(bps)) return '';
  const abs = Math.abs(bps);
  const text = `${Math.floor(abs / 100)}.${(abs % 100).toString().padStart(2, '0')}%`;
  if (bps === 0) return text;
  return bps < 0 ? `${MINUS}${text}` : `+${text}`;
}

/**
 * A Uniswap fee tier (hundredths of a basis point) as a percent: 500 is `0.05%`, 3000 is `0.3%`.
 * @param {number} fee
 */
export function formatPoolFee(fee) {
  if (!Number.isInteger(fee) || fee < 0) return '';
  return `${formatExact(BigInt(fee), 4)}%`;
}

/**
 * The price of one native coin in the stable token that a swap sells, from the quoted amounts: `3,412.55`.
 * @param {bigint} amountIn stable base units
 * @param {number} inDecimals
 * @param {bigint} amountOut native wei
 * @param {number} outDecimals
 * @returns {string | null}
 */
export function nativePriceText(amountIn, inDecimals, amountOut, outDecimals) {
  if (amountOut === 0n) return null;
  // The price with 6 decimals: amountIn / 10^in per amountOut / 10^out.
  const scaled = (amountIn * 10n ** BigInt(outDecimals) * 1_000_000n) / (amountOut * 10n ** BigInt(inDecimals));
  return formatAmount(scaled, 6, { significant: 6, maxFraction: 2, minFraction: 2 });
}

/**
 * The count of relays that a balance pays for, rounded down. Null when the cost is unknown or zero.
 * @param {bigint} balance
 * @param {bigint | null} costPerRelay
 */
export function relaysFor(balance, costPerRelay) {
  if (costPerRelay === null || costPerRelay <= 0n || balance < 0n) return null;
  return balance / costPerRelay;
}

/** @param {bigint | number} value */
export function formatCount(value) {
  const big = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  return big < 0n ? `${MINUS}${group(-big)}` : group(big);
}

/**
 * A past time relative to now: `just now`, `12 s ago`, `4 min ago`, `3 h ago`, `2 d ago`.
 * @param {number} atMs
 * @param {number} nowMs
 */
export function relativeTime(atMs, nowMs) {
  const seconds = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/**
 * The middle of a long hex string replaced by an ellipsis: `0x7a3f…91c2`.
 * @param {string} hex
 * @param {number} [head] characters kept after `0x`
 * @param {number} [tail]
 */
export function shortHex(hex, head = 4, tail = 4) {
  if (hex.length <= head + tail + 3) return hex;
  return `${hex.slice(0, 2 + head)}…${hex.slice(-tail)}`;
}

/**
 * An explorer link from the overview's base URL and a value that matches `pattern`. Null when either is not safe.
 * @param {unknown} base `explorerTxUrl` or `explorerAddressUrl`
 * @param {unknown} value
 * @param {RegExp} pattern HASH_RE or ADDRESS_RE
 */
export function explorerUrl(base, value, pattern) {
  if (typeof base !== 'string' || typeof value !== 'string' || !pattern.test(value)) return null;
  let parsed;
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
 * @param {number} relaysLeft
 * @param {number} low
 */
export function meterPosition(relaysLeft, low) {
  if (!Number.isFinite(relaysLeft) || relaysLeft <= 0 || low <= 0) return 0;
  return Math.min(1, Math.sqrt(relaysLeft / (low * 4)));
}
