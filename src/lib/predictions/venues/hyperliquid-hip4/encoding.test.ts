import {
  decodeOutcome,
  encodeOutcome,
  HIP4_OUTCOME_ASSET_OFFSET,
  outcomeAssetId,
  outcomeBalanceCoin,
  outcomeCoin,
  parseOutcomeAssetId,
  parseOutcomeBalanceCoin,
  parseOutcomeCoin
} from './encoding';

describe('HIP-4 outcome encoding helpers', () => {
  it('round-trips outcomeId and side through encoding, coin, balance coin, and assetId', () => {
    expect(encodeOutcome(12, 0)).toBe(120);
    expect(encodeOutcome(12, 1)).toBe(121);
    expect(outcomeCoin(120)).toBe('#120');
    expect(outcomeBalanceCoin(121)).toBe('+121');
    expect(outcomeAssetId(120)).toBe(HIP4_OUTCOME_ASSET_OFFSET + 120);

    expect(decodeOutcome(120)).toEqual({ outcomeId: 12, side: 0 });
    expect(decodeOutcome(121)).toEqual({ outcomeId: 12, side: 1 });
    expect(decodeOutcome(122)).toBeNull();
    expect(decodeOutcome(-1)).toBeNull();

    expect(parseOutcomeCoin('#120')).toEqual({ encoding: 120, outcomeId: 12, side: 0 });
    expect(parseOutcomeCoin('+120')).toBeNull();
    expect(parseOutcomeBalanceCoin('+121')).toEqual({ encoding: 121, outcomeId: 12, side: 1 });
    expect(parseOutcomeBalanceCoin('#121')).toBeNull();
    expect(parseOutcomeAssetId(100_000_121)).toEqual({ encoding: 121, outcomeId: 12, side: 1 });
    expect(parseOutcomeAssetId(100_000_122)).toBeNull();
    expect(parseOutcomeAssetId(99_999_999)).toBeNull();
  });

  it('rejects invalid outcomeId or side arguments', () => {
    expect(() => encodeOutcome(-1, 0)).toThrow(RangeError);
    expect(() => encodeOutcome(1.5, 0)).toThrow(RangeError);
    expect(() => encodeOutcome(1, 2 as 0)).toThrow(RangeError);
  });
});
