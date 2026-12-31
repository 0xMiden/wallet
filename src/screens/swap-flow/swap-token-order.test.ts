import { swapTokenOrder } from './swap-token-order';

const entry = (label: string, balance = 0, fiatValue?: number) => ({
  faucetId: `f-${label}`,
  label,
  balance,
  fiatValue
});

describe('swapTokenOrder', () => {
  it('puts held tokens first by value, then the unpriced ones, then the rest from A to Z', () => {
    const entries = [
      entry('WBTC', 0, 0),
      entry('NEAR', 0, 0),
      entry('PAXG', 3),
      entry('USDCX', 5, 5),
      entry('ETH', 0.01, 30),
      entry('BNB')
    ];
    expect(swapTokenOrder(entries)).toEqual(['f-ETH', 'f-USDCX', 'f-PAXG', 'f-BNB', 'f-NEAR', 'f-WBTC']);
  });

  it('sorts equal values from A to Z and leaves the list it was given alone', () => {
    const entries = [entry('SOL', 1, 2), entry('ETH', 1, 2)];
    expect(swapTokenOrder(entries)).toEqual(['f-ETH', 'f-SOL']);
    expect(entries.map(({ label }) => label)).toEqual(['SOL', 'ETH']);
  });
});
