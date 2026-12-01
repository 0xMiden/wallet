import {
  arrivalTermsHold,
  RELAY_ARRIVAL_TOLERANCE_BPS,
  reviewedReceiveUnits,
  scaledReviewedReceive
} from './relay-arrival-terms';

describe('arrivalTermsHold', () => {
  const reviewed = 1_000_000n;

  it('is 0.5 %', () => {
    expect(RELAY_ARRIVAL_TOLERANCE_BPS).toBe(50n);
  });

  it.each<[string, bigint, boolean]>([
    ['better than the review', 1_000_100n, true],
    ['equal to the review', 1_000_000n, true],
    ['within the tolerance', 995_000n, true],
    ['one unit past the tolerance', 994_999n, false],
    ['much worse', 900_000n, false]
  ])('takes an arrival quote %s: %s', (_name, receive, holds) => {
    expect(arrivalTermsHold(receive, reviewed)).toBe(holds);
  });
});

describe('scaledReviewedReceive', () => {
  const reviewed = 1_000_000n;

  it('keeps the reviewed amount when the deposit bridges the reviewed amount', () => {
    expect(scaledReviewedReceive(reviewed, 900_000n, 900_000n)).toBe(reviewed);
  });

  it('never goes down when the deposit bridges less than the review', () => {
    expect(scaledReviewedReceive(reviewed, 900_000n, 800_000n)).toBe(reviewed);
    expect(scaledReviewedReceive(reviewed, 900_000n, 0n)).toBe(reviewed);
  });

  it('grows in the ratio of the two bridge amounts when the deposit bridges more', () => {
    expect(scaledReviewedReceive(reviewed, 900_000n, 990_000n)).toBe(1_100_000n);
    expect(scaledReviewedReceive(reviewed, 500_000n, 1_000_000n)).toBe(2_000_000n);
  });

  it('rounds down', () => {
    // 10 * 4 / 3 = 13.33...
    expect(scaledReviewedReceive(10n, 3n, 4n)).toBe(13n);
    // 1,000,000 * 1,000,000 / 900,000 = 1,111,111.11...
    expect(scaledReviewedReceive(reviewed, 900_000n, 1_000_000n)).toBe(1_111_111n);
  });

  it('keeps the reviewed amount when the reviewed bridge amount is not above 0', () => {
    expect(scaledReviewedReceive(reviewed, 0n, 1_000_000n)).toBe(reviewed);
    expect(scaledReviewedReceive(reviewed, -1n, 1_000_000n)).toBe(reviewed);
  });

  it('refuses a quote that takes the surplus of the exact fees, which the reviewed amount alone takes', () => {
    // The review bridged 900,000 for 1,000,000. The exact fees make the deposit bridge 1,000,000.
    const floor = scaledReviewedReceive(reviewed, 900_000n, 1_000_000n);
    // A worse rate gives the reviewed amount for the larger deposit.
    const receive = 1_000_000n;

    expect(arrivalTermsHold(receive, reviewed)).toBe(true);
    expect(arrivalTermsHold(receive, floor)).toBe(false);
    // 1,111,111 less 0.5 % is 1,105,555.44...: the scaled floor takes 1,105,556 and refuses 1,105,555.
    expect(arrivalTermsHold(1_105_556n, floor)).toBe(true);
    expect(arrivalTermsHold(1_105_555n, floor)).toBe(false);
  });
});

describe('reviewedReceiveUnits', () => {
  it('reads the reviewed amount at the decimals of what arrives', () => {
    expect(reviewedReceiveUnits({ outputAmount: '1.498' }, 6)).toBe(1_498_000n);
  });

  it('gives null with no record or no reviewed amount', () => {
    expect(reviewedReceiveUnits(null, 6)).toBeNull();
    expect(reviewedReceiveUnits({ outputAmount: undefined }, 6)).toBeNull();
  });

  it('gives null for an amount that does not parse', () => {
    expect(reviewedReceiveUnits({ outputAmount: 'one' }, 6)).toBeNull();
  });
});
