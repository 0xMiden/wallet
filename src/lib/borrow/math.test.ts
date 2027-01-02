import { parseEther, parseUnits } from 'viem';

import type { BorrowMarketConfig } from 'lib/remote-config/schema';

import {
  afterAction,
  afterTrip,
  beforeTrip,
  canSellAll,
  collateralFor,
  debtFor,
  debtWithReserve,
  estimateSale,
  ethForLoan,
  ethToSellFor,
  ethToSellForAll,
  ethToSellForRoom,
  ethToUsdc,
  expectedSaleUnits,
  interestFor,
  largestAmount,
  largestLoan,
  largestSaleWei,
  levelOf,
  loanToValueBps,
  MAX_NEW_LTV_BPS,
  maxNewLtvBps,
  minimumSaleUnits,
  newLoanPosition,
  partOfOneSaleBps,
  RESCUE_ROOMS_BPS,
  roomToBorrow,
  roomToFallBps,
  roomToTakeOut,
  salePrice,
  START_LTV_BPS,
  usdcToEth
} from './math';
import type { BorrowMarketState, LoanPosition } from './types';

const usdc = (amount: string) => parseUnits(amount, 6);
const usd = (amount: string) => parseUnits(amount, 8);

const MARKET: BorrowMarketConfig = {
  id: 'aave-base',
  name: 'Aave on Base',
  protocol: 'aave-v3',
  chainId: 8453,
  pool: '0x0000000000000000000000000000000000000a01',
  collateral: { symbol: 'ETH', contractAddress: '0x0000000000000000000000000000000000000a02' },
  loan: { symbol: 'USDC', contractAddress: '0x0000000000000000000000000000000000000a03' },
  swapRouter: '0x0000000000000000000000000000000000000a04',
  borrowEnabled: true
};

const STATE: BorrowMarketState = {
  market: MARKET,
  ethPrice: usd('2000'),
  usdcPrice: usd('1'),
  maxLtvBps: 8000n,
  liquidationThresholdBps: 8300n,
  liquidationPenaltyBps: 500n,
  borrowRate: 0.03,
  supplyRate: 0.01,
  availableUsdc: usdc('1000000'),
  takesLoans: true,
  readAt: 1
};

const loan = (eth: string, debt: string): LoanPosition => newLoanPosition(parseEther(eth), usdc(debt), 1);
const near = (a: bigint, b: bigint, difference: bigint) => (a > b ? a - b : b - a) <= difference;

describe('limits of a new loan', () => {
  it('starts at 30% and lends at most 40%, or less when the market says so', () => {
    expect(START_LTV_BPS).toBe(3000n);
    expect(MAX_NEW_LTV_BPS).toBe(4000n);
    expect(maxNewLtvBps(STATE)).toBe(4000n);
    expect(maxNewLtvBps({ maxLtvBps: 2500n })).toBe(2500n);
  });

  it('counts the trip fee before the limit, and the USDC of the pool', () => {
    expect(largestLoan(parseEther('1'), STATE)).toBe(usdc('799.6'));
    expect(largestLoan(parseEther('1'), { ...STATE, availableUsdc: usdc('50') })).toBe(usdc('50'));
    expect(largestLoan(0n, STATE)).toBe(0n);
  });

  it('asks for enough ETH, so that the loan is not above its limit after the trip', () => {
    for (const units of [1n, usdc('0.333333'), usdc('800'), usdc('12345.678901')]) {
      const arrived = afterTrip(ethForLoan(units, STATE, 4000n));
      expect(loanToValueBps({ collateralWei: arrived, debtUnits: units }, STATE)).toBeLessThanOrEqual(4000n);
      expect(debtFor(arrived, STATE, 4000n)).toBeGreaterThanOrEqual(units);
    }
  });

  it('gives the ETH for a loan, and no ETH for no loan', () => {
    expect(collateralFor(usdc('800'), STATE, 4000n)).toBe(parseEther('1'));
    expect(collateralFor(0n, STATE, 4000n)).toBe(0n);
  });
});

describe('rounding', () => {
  it('never lets a trip or a conversion gain money', () => {
    for (const amount of [1n, 7n, 9_999n, parseEther('0.123456789012345678')]) {
      expect(afterTrip(beforeTrip(amount))).toBeGreaterThanOrEqual(amount);
      expect(afterTrip(amount)).toBeLessThanOrEqual(amount);
    }
    const price = { ...STATE, ethPrice: usd('1999.12345678'), usdcPrice: usd('0.99987654') };
    for (const units of [1n, 333n, usdc('77.777777')]) {
      expect(ethToUsdc(usdcToEth(units, price), price)).toBeGreaterThanOrEqual(units);
    }
  });

  it('rounds the loan to value and the sale price up, and the room down', () => {
    expect(loanToValueBps(loan('1', '600'), STATE)).toBe(3000n);
    expect(loanToValueBps(loan('1', '600.000001'), STATE)).toBe(3001n);
    // 600 / 0.83 = 722.891566265...
    expect(salePrice(loan('1', '600'), STATE)).toBe(72_289_156_627n);
    expect(roomToFallBps(loan('1', '600'), STATE)).toBe(6385n);
  });

  it('handles a loan with no debt and a debt with no ETH', () => {
    expect(loanToValueBps(loan('1', '0'), STATE)).toBe(0n);
    expect(salePrice(loan('1', '0'), STATE)).toBe(0n);
    expect(roomToFallBps(loan('1', '0'), STATE)).toBe(10_000n);
    expect(loanToValueBps(loan('0', '5'), STATE)).toBe(1_000_000n);
    expect(roomToFallBps(loan('0', '5'), STATE)).toBe(0n);
  });

  it('has no room at the sale line', () => {
    const position = loan('1', '600');
    expect(roomToFallBps(position, { ...STATE, ethPrice: salePrice(position, STATE) })).toBe(0n);
  });
});

it.each([
  [10_000n, 'calm'],
  [3500n, 'calm'],
  [3499n, 'watch'],
  [1500n, 'watch'],
  [1499n, 'act'],
  [0n, 'act']
])('reads a room of %s as %s', (room, level) => {
  expect(levelOf(room)).toBe(level);
});

describe('interest', () => {
  it('rounds up', () => {
    expect(interestFor(usdc('1000'), { borrowRate: 0.05 }, 365)).toBe(usdc('50'));
    expect(interestFor(1n, { borrowRate: 0.05 }, 1)).toBe(1n);
    expect(interestFor(usdc('1000'), { borrowRate: 0 }, 365)).toBe(0n);
  });

  it('keeps two days at 5% or more, and a tenth of a cent, for a full repayment', () => {
    expect(debtWithReserve(usdc('1000'), STATE)).toBe(usdc('1000') + 273_973n + 1_000n);
    expect(debtWithReserve(usdc('1000'), { borrowRate: 0.5 })).toBeGreaterThan(debtWithReserve(usdc('1000'), STATE));
    expect(debtWithReserve(0n, STATE)).toBe(0n);
  });
});

describe('changes of a loan', () => {
  it('keeps the limit of a new loan for more USDC and for less ETH', () => {
    const position = loan('1', '600');
    expect(roomToBorrow(position, STATE)).toBe(usdc('200'));
    expect(roomToTakeOut(position, STATE)).toBe(parseEther('0.25'));
    const above = loan('1', '900');
    expect(roomToBorrow(above, STATE)).toBe(0n);
    expect(roomToTakeOut(above, STATE)).toBe(0n);
    expect(roomToTakeOut(loan('1', '0'), STATE)).toBe(parseEther('1'));
  });

  it('gives the largest amount of each action', () => {
    const position = loan('1', '600');
    const funds = { ethWei: parseEther('3'), usdcUnits: usdc('100') };
    expect(largestAmount(position, 'more', STATE, funds)).toBe(usdc('200'));
    expect(largestAmount(position, 'take', STATE, funds)).toBe(parseEther('0.25'));
    expect(largestAmount(position, 'sell', STATE, funds)).toBe(ethToSellForAll(position, STATE));
    expect(largestAmount(position, 'repay', STATE, funds)).toBe(usdc('99.95'));
    expect(largestAmount(position, 'repay', STATE, { ...funds, usdcUnits: usdc('5000') })).toBe(usdc('600'));
    expect(largestAmount(position, 'add', STATE, funds)).toBe(parseEther('3'));
  });

  it('shows the loan after each action', () => {
    const position = loan('1', '600');
    expect(afterAction(position, 'more', usdc('100'), STATE).debtUnits).toBe(usdc('700'));
    expect(afterAction(position, 'take', parseEther('0.2'), STATE).collateralWei).toBe(parseEther('0.8'));
    expect(afterAction(position, 'repay', usdc('700'), STATE).debtUnits).toBe(0n);
    expect(afterAction(position, 'add', parseEther('1'), STATE).collateralWei).toBe(parseEther('1.9995'));
    const sold = afterAction(position, 'sell', parseEther('0.1'), STATE);
    expect(sold.collateralWei).toBe(parseEther('0.9'));
    expect(sold.debtUnits).toBe(usdc('600') - usdc('199.9'));
  });
});

describe('a sale of ETH', () => {
  it('has a floor below the price of a calm market', () => {
    expect(minimumSaleUnits(parseEther('1'), STATE)).toBe(usdc('1980'));
    expect(expectedSaleUnits(parseEther('1'), STATE)).toBe(usdc('1999'));
  });

  it('sells enough ETH to get the amount at the floor', () => {
    for (const units of [1n, usdc('0.000333'), usdc('600.123456')]) {
      expect(minimumSaleUnits(ethToSellFor(units, STATE), STATE)).toBeGreaterThanOrEqual(units);
    }
    expect(ethToSellFor(0n, STATE)).toBe(0n);
  });

  it('reaches the chosen room', () => {
    const position = loan('1', '1500');
    for (const room of RESCUE_ROOMS_BPS) {
      const after = afterAction(position, 'sell', ethToSellForRoom(position, STATE, room), STATE);
      expect(roomToFallBps(after, STATE)).toBeGreaterThanOrEqual(room - 1n);
      expect(roomToFallBps(after, STATE)).toBeLessThanOrEqual(room + 2n);
    }
    expect(ethToSellForRoom(loan('1', '100'), STATE, 2500n)).toBe(0n);
  });

  it('can pay the whole debt only when one batch can sell so much ETH', () => {
    expect(canSellAll(loan('1', '600'), STATE)).toBe(true);
    expect(canSellAll(loan('1', '890'), STATE)).toBe(true);
    expect(canSellAll(loan('1', '910'), STATE)).toBe(false);
    expect(canSellAll(loan('1', '1990'), STATE)).toBe(false);
    expect(canSellAll(loan('1', '0'), STATE)).toBe(false);
  });

  it('leaves enough ETH for the whole debt, with a margin below the sale line', () => {
    for (const debt of ['100', '600', '1411.123457', '1600']) {
      const position = loan('1', debt);
      const sellWei = largestSaleWei(position, STATE);
      expect(sellWei).toBeGreaterThan(0n);
      const left = { ...position, collateralWei: position.collateralWei - sellWei };
      // 83% less 1% of it. The loan to value rounds up.
      expect(loanToValueBps(left, STATE)).toBeLessThanOrEqual(8218n);
      const less = { ...left, collateralWei: (left.collateralWei * 999n) / 1000n };
      expect(loanToValueBps(less, STATE)).toBeGreaterThan(8218n);
    }
  });

  it('sells about the room of the loan in one batch, and more in the next one', () => {
    const position = loan('1', '1411');
    expect(roomToFallBps(position, STATE)).toBe(1500n);
    const first = largestSaleWei(position, STATE);
    expect(near(first, parseEther('0.1414'), parseEther('0.0001'))).toBe(true);
    const after = afterAction(position, 'sell', first, STATE);
    expect(roomToFallBps(after, STATE)).toBeGreaterThan(1500n);
    expect(largestSaleWei(after, STATE)).toBeGreaterThan(first);
  });

  it('sells nothing at the sale line, and all the ETH with no debt', () => {
    expect(largestSaleWei(loan('1', '1660'), STATE)).toBe(0n);
    expect(largestSaleWei(loan('1', '0'), STATE)).toBe(parseEther('1'));
    const inDanger = loan('1', '1411');
    expect(largestAmount(inDanger, 'sell', STATE, { ethWei: 0n, usdcUnits: 0n })).toBe(largestSaleWei(inDanger, STATE));
  });
});

describe('a forced sale', () => {
  it('pays a small debt in one sale and leaves the rest of the ETH', () => {
    const position = loan('1', '600');
    const sale = estimateSale(position, STATE);
    expect(sale).toMatchObject({ whole: true, leftDebtUnits: 0n, paidUnits: usdc('600'), penaltyUnits: usdc('30') });
    expect(sale?.price).toBe(salePrice(position, STATE));
    // The sale takes 0.83 * 1.05 of the ETH.
    expect(near(sale?.leftWei ?? 0n, parseEther('0.1285'), 10n ** 10n)).toBe(true);
  });

  it('pays half of a large debt, and stops when the loan is healthy again', () => {
    const position = loan('100', '60000');
    const sale = estimateSale(position, STATE);
    expect(sale).toMatchObject({ whole: false, paidUnits: usdc('30000'), leftDebtUnits: usdc('30000') });
    expect(near(sale?.leftWei ?? 0n, parseEther('56.425'), 10n ** 12n)).toBe(true);
  });

  it('takes all the ETH and leaves no debt when ETH falls below the debt', () => {
    const sale = estimateSale(loan('100', '60000'), STATE, usd('500'));
    expect(sale).toMatchObject({ whole: true, leftWei: 0n, leftDebtUnits: 0n, ethWei: parseEther('100') });
    expect(sale?.paidUnits).toBe(47_619_047_619n);
  });

  it('uses the price of now when the loan is already below the line', () => {
    expect(estimateSale(loan('1', '600'), { ...STATE, ethPrice: usd('700') })?.price).toBe(usd('700'));
  });

  it('is null with no debt, and above the line', () => {
    expect(estimateSale(loan('1', '0'), STATE)).toBeNull();
    expect(estimateSale(loan('0', '0'), STATE)).toBeNull();
    expect(estimateSale(loan('1', '600'), STATE, usd('800'))).toBeNull();
  });

  it('pays all at once for a small value or a low health, else half', () => {
    const atLine = { ...STATE, ethPrice: salePrice(loan('100', '60000'), STATE) };
    expect(partOfOneSaleBps(loan('100', '60000'), atLine)).toBe(5000n);
    expect(partOfOneSaleBps(loan('100', '60000'), { ...STATE, ethPrice: usd('680') })).toBe(10_000n);
    expect(partOfOneSaleBps(loan('1', '600'), STATE)).toBe(10_000n);
  });
});
