import type { PredictionSideIndex } from 'lib/predictions/types';

export const HIP4_OUTCOME_ASSET_OFFSET = 100_000_000;

/** Computes deterministic HIP-4 outcome encoding `10 * outcomeId + side`. */
export function encodeOutcome(outcomeId: number, side: PredictionSideIndex): number {
  if (!Number.isSafeInteger(outcomeId) || outcomeId < 0) {
    throw new RangeError(`Invalid HIP-4 outcomeId: ${outcomeId}`);
  }
  if (side !== 0 && side !== 1) {
    throw new RangeError(`Invalid HIP-4 side: ${side}`);
  }
  return 10 * outcomeId + side;
}

/** Decodes a HIP-4 outcome encoding back into `{ outcomeId, side }`, returning null if invalid. */
export function decodeOutcome(encoding: number): { outcomeId: number; side: PredictionSideIndex } | null {
  if (!Number.isSafeInteger(encoding) || encoding < 0) return null;
  const side = encoding % 10;
  if (side !== 0 && side !== 1) return null;
  return {
    outcomeId: Math.floor(encoding / 10),
    side
  };
}

/** Spot book coin symbol (`#<encoding>`). */
export function outcomeCoin(encoding: number): string {
  return `#${encoding}`;
}

/** Spot clearinghouse balance coin symbol (`+<encoding>`). */
export function outcomeBalanceCoin(encoding: number): string {
  return `+${encoding}`;
}

/** Exchange asset ID (`100_000_000 + encoding`). */
export function outcomeAssetId(encoding: number): number {
  return HIP4_OUTCOME_ASSET_OFFSET + encoding;
}

export function parseOutcomeCoin(
  coin: string
): { encoding: number; outcomeId: number; side: PredictionSideIndex } | null {
  if (!/^#\d+$/.test(coin)) return null;
  const encoding = Number(coin.slice(1));
  const decoded = decodeOutcome(encoding);
  if (!decoded) return null;
  return { encoding, ...decoded };
}

export function parseOutcomeBalanceCoin(
  coin: string
): { encoding: number; outcomeId: number; side: PredictionSideIndex } | null {
  if (!/^\+\d+$/.test(coin)) return null;
  const encoding = Number(coin.slice(1));
  const decoded = decodeOutcome(encoding);
  if (!decoded) return null;
  return { encoding, ...decoded };
}

export function parseOutcomeAssetId(
  assetId: number
): { encoding: number; outcomeId: number; side: PredictionSideIndex } | null {
  if (!Number.isSafeInteger(assetId) || assetId < HIP4_OUTCOME_ASSET_OFFSET) return null;
  const encoding = assetId - HIP4_OUTCOME_ASSET_OFFSET;
  const decoded = decodeOutcome(encoding);
  if (!decoded) return null;
  return { encoding, ...decoded };
}
