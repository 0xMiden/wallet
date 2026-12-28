import { parseUnits } from 'viem';

/**
 * Parse an Epoch quote `tokenOut` into base units. Epoch can return either an integer base-unit
 * string or a decimal amount with at most `decimals` fractional digits.
 */
export function parseEpochTokenOutBaseUnits(output: unknown, decimals: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
  if (typeof output !== 'string' || !/^(0|[1-9]\d*)(?:\.\d+)?$/.test(output)) return null;
  const dotIndex = output.indexOf('.');
  if (dotIndex === -1) return BigInt(output);
  if (output.length - dotIndex - 1 > decimals) return null;
  return parseUnits(output, decimals);
}
