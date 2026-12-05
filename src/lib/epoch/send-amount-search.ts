/**
 * Unit conversion for EVM to Miden deposits: an amount in base units of one token as base units of a token with other
 * decimals. The source token and the Miden token of a deposit can have different decimals.
 */

function assertDecimals(decimals: number): void {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new TypeError('epoch: the decimals are not valid');
  }
}

/**
 * `units` at `fromDecimals` as base units at `toDecimals`. A conversion to fewer decimals rounds down (`down`) or up
 * (`up`); a conversion to more decimals is exact.
 */
export function convertUnits(units: bigint, fromDecimals: number, toDecimals: number, rounding: 'down' | 'up'): bigint {
  assertDecimals(fromDecimals);
  assertDecimals(toDecimals);
  if (toDecimals >= fromDecimals) return units * 10n ** BigInt(toDecimals - fromDecimals);
  const divisor = 10n ** BigInt(fromDecimals - toDecimals);
  const quotient = units / divisor;
  return rounding === 'up' && quotient * divisor < units ? quotient + 1n : quotient;
}
