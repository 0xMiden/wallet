import { shownRelayEstimateOf } from './deposit-screen-helpers';

describe('shownRelayEstimateOf', () => {
  const reserve = { circleEstimate: 260_000n, agglayerEstimate: 200_000n };

  it('returns the route estimate only when strictly below the route reserve', () => {
    expect(shownRelayEstimateOf('usdcx', reserve, 500_000n)).toBe(260_000n);
    expect(shownRelayEstimateOf('agglayer', reserve, 400_000n)).toBe(200_000n);
    expect(shownRelayEstimateOf('epoch', reserve, 500_000n)).toBeUndefined();
  });

  it.each<[string, bigint | null]>([
    ['null', null],
    ['zero', 0n],
    ['equal to the estimate', 260_000n],
    ['below the estimate', 200_000n]
  ])('returns undefined when the route reserve is %s', (_case, routeReserve) => {
    expect(shownRelayEstimateOf('usdcx', reserve, routeReserve)).toBeUndefined();
  });
});
