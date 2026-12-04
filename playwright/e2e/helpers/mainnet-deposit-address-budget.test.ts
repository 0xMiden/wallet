/** @jest-environment node */
import {
  admitsLeg,
  chargeLeg,
  DEPOSIT_ADDRESS_DEFAULT_ALLOWANCE,
  depositAddressAllowance,
  worstCaseLegLoss
} from './mainnet-deposit-address-budget';

describe('depositAddressAllowance', () => {
  it('takes the default when the run gives none, and a value up to 2 USD', () => {
    expect(depositAddressAllowance(undefined)).toBe(DEPOSIT_ADDRESS_DEFAULT_ALLOWANCE);
    expect(depositAddressAllowance('1')).toBe(1n);
    expect(depositAddressAllowance('2000000')).toBe(2_000_000n);
  });

  it.each(['', '0', '-1', '01', '2000001', '1.5', '12345678'])('refuses %p', value => {
    expect(() => depositAddressAllowance(value)).toThrow();
  });
});

describe('worstCaseLegLoss', () => {
  it('charges the fee limit of the chain in deduct mode only', () => {
    expect(worstCaseLegLoss('agglayer', 1, 'deduct')).toBe(600_000n);
    expect(worstCaseLegLoss('agglayer', 1, 'sponsor')).toBe(100_000n);
    expect(worstCaseLegLoss('usdcx', 5042, 'deduct')).toBe(370_000n);
    expect(worstCaseLegLoss('epoch', 8453, 'deduct')).toBe(370_000n);
    expect(worstCaseLegLoss('epoch', 1, 'deduct')).toBe(900_000n);
  });

  it('fits the three cheapest legs in the default allowance', () => {
    const total =
      worstCaseLegLoss('usdcx', 5042, 'deduct') +
      worstCaseLegLoss('epoch', 8453, 'deduct') +
      worstCaseLegLoss('agglayer', 1, 'deduct');
    expect(total).toBeLessThanOrEqual(DEPOSIT_ADDRESS_DEFAULT_ALLOWANCE);
  });
});

describe('admitsLeg and chargeLeg', () => {
  it('admits a leg whose worst case fits', () => {
    expect(admitsLeg(600_000n, 600_000n)).toBe(true);
    expect(admitsLeg(599_999n, 600_000n)).toBe(false);
  });

  it('charges the realized loss: fees and gas, not the value that reached Miden', () => {
    // 2 USDC left the EVM key; 1.95 USDCX reached the Miden account; 0.01 USD of ETH paid the gas.
    const samples = [
      { identity: 'evm:8453:usdc', decimals: 6, usdMicros: 1_000_000n, before: 10_000_000n, after: 8_000_000n },
      {
        identity: 'evm:8453:native',
        decimals: 18,
        usdMicros: 2_000_000_000n,
        before: 10_000_000_000_000_000n,
        after: 9_995_000_000_000_000n
      },
      { identity: 'miden:usdcx', decimals: 6, usdMicros: 1_000_000n, before: 0n, after: 1_950_000n }
    ];
    expect(chargeLeg(1_000_000n, samples)).toEqual({ loss: 60_000n, remaining: 940_000n });
  });

  it('stops the job when a leg lost more than is left', () => {
    const samples = [{ identity: 'evm:1:native', decimals: 6, usdMicros: 1_000_000n, before: 500_000n, after: 0n }];
    expect(() => chargeLeg(100_000n, samples)).toThrow();
  });
});
