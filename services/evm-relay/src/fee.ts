// The fee rule of `deduct` mode, in integers only. The fee of a batch is its gas cost in the native coin, priced in the
// fee token:
//
//   cost = gas × expected gas price                                       (wei)
//   fee  = cost × price(native in USD) ÷ price(token in USD) × 110 %       (token base units, rounded up)
//
// The gas is the gas that the batch uses in a simulation (simulated-gas.ts). When the node gives no simulation, it is
// the gas of the quote (quote-gas.ts), which comes from the node's estimates and is higher.
//
// A price arrives as decimal text. The Worker reads it as an integer and a power of ten (`Decimal`), and keeps the fee
// as one exact fraction until the last step, which rounds up. No step multiplies a token amount by a float.

/**
 * The quoted fee is this percentage above the expected cost. The base fee can rise by up to 12.5 % in each block between
 * the quote and the relay, and the relayer pays that rise.
 */
export const FEE_MARGIN_PERCENT = 10n;
/**
 * The gas check of the relay route lets the signed estimate be this percentage above the gas of the quote. The quote
 * does not bind the calls, and the wallet relays a batch whose amounts are not the ones of the quote.
 */
export const QUOTE_GAS_ALLOWANCE_PERCENT = 15n;
/** The tolerance for the difference between the quote estimate and the signed estimate. */
const GAS_ESTIMATE_TOLERANCE_PERCENT = 5n;
/** A quote is valid for this many seconds after the Worker makes it. */
export const QUOTE_VALID_SECONDS = 120;
/** The decimals of the native coin of every served chain. */
export const NATIVE_DECIMALS = 18;
/** The most decimals that the Worker takes from a token's `decimals()`. */
export const MAX_TOKEN_DECIMALS = 36;

/** A positive decimal number: `units / 10^scale`. */
export interface Decimal {
  units: bigint;
  scale: number;
}

/** The price 1, of a USD stablecoin. */
export const ONE: Decimal = { units: 1n, scale: 0 };

/**
 * Plain decimal text of at most 30 integer digits and at most 18 fraction digits. No sign, no exponent, no spaces.
 * A leading zero is allowed only before the point, so "0.5" passes and "007" does not.
 */
const DECIMAL_TEXT = /^(0|[1-9][0-9]{0,29})(?:\.([0-9]{1,18}))?$/;

/** Read a price. Null when the text is not a positive finite decimal of the accepted form. */
export function parseDecimal(text: unknown): Decimal | null {
  if (typeof text !== 'string') return null;
  const match = DECIMAL_TEXT.exec(text);
  if (match === null) return null;
  const whole = match[1] ?? '0';
  const fraction = match[2] ?? '';
  const units = BigInt(`${whole}${fraction}`);
  if (units === 0n) return null;
  return { units, scale: fraction.length };
}

/** The decimal text of a price, as the cache stores it. `parseDecimal` reads it back to the same value. */
export function formatDecimal({ units, scale }: Decimal): string {
  if (scale === 0) return units.toString();
  const digits = units.toString().padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

/** An exact fraction of token base units. `denominator` is above 0. */
export interface Fraction {
  numerator: bigint;
  denominator: bigint;
}

export interface FeeInput {
  gas: bigint;
  gasPrice: bigint;
  /** The price of the native coin in USD. Not read when the fee token is the native coin. */
  nativePrice: Decimal;
  /** The price of the fee token in USD. Not read when the fee token is the native coin. */
  tokenPrice: Decimal;
  /** The decimals of the fee token. */
  tokenDecimals: number;
  /** True when the fee token is the native coin: then the fee is the cost in wei. */
  native: boolean;
  /** Optional OP-Stack / rollup L1 data fee in wei added on top of `gas * gasPrice`. */
  l1FeeWei?: bigint;
}

/**
 * The exact fee, before rounding:
 *   (gas × gasPrice + l1FeeWei) × nativeUnits × 10^tokenScale × 10^tokenDecimals
 *   ÷ (10^18 × 10^nativeScale × tokenUnits)
 */
export function exactFee(input: FeeInput): Fraction {
  const cost = input.gas * input.gasPrice + (input.l1FeeWei ?? 0n);
  if (input.native) return { numerator: cost, denominator: 1n };
  const { nativePrice, tokenPrice } = input;
  return {
    numerator: cost * nativePrice.units * 10n ** BigInt(tokenPrice.scale + input.tokenDecimals),
    denominator: 10n ** BigInt(NATIVE_DECIMALS + nativePrice.scale) * tokenPrice.units
  };
}

/**
 * The fee that the Worker quotes: the exact fee and the margin, rounded up once, and at least 1 base unit, because a
 * fee call of 0 is not a fee call (`readFeeCall`).
 */
export function quotedFee({ numerator, denominator }: Fraction): bigint {
  const cost = numerator * (100n + FEE_MARGIN_PERCENT);
  const divisor = denominator * 100n;
  const quoted = (cost + divisor - 1n) / divisor;
  return quoted > 0n ? quoted : 1n;
}

/** The largest signed gas estimate that the relay route takes for a quote: its gas, the allowance and the tolerance. */
export function maxGasForQuote(gas: bigint): bigint {
  return (gas * (100n + QUOTE_GAS_ALLOWANCE_PERCENT)) / (100n - GAS_ESTIMATE_TOLERANCE_PERCENT);
}
