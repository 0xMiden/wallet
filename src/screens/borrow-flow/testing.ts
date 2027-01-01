/** The loans and the market of the Borrow screen tests. */
import { TEST_BASE_MARKET } from 'lib/borrow/testing';
import type { BorrowLoan, BorrowLoanView, BorrowMarketState, BorrowOperation, LoanPosition } from 'lib/borrow/types';

export const TEST_ACCOUNT = 'mm1account';
export const TEST_LOAN_ID = `${TEST_ACCOUNT}:0`;
export const ETH = 10n ** 18n;
export const USDC = 10n ** 6n;
const USD = 10n ** 8n;

/** ETH is at 2,000 USD. Aave lends 80% and sells at 83%. */
export const testState = (change: Partial<BorrowMarketState> = {}): BorrowMarketState => ({
  market: TEST_BASE_MARKET,
  ethPrice: 2000n * USD,
  usdcPrice: USD,
  maxLtvBps: 8000n,
  liquidationThresholdBps: 8300n,
  liquidationPenaltyBps: 500n,
  borrowRate: 0.05,
  supplyRate: 0.02,
  availableUsdc: 1_000_000n * USDC,
  takesLoans: true,
  readAt: 1,
  ...change
});

/** 1 ETH and 500 USDC of debt: ETH can fall 69%. */
export const testPosition = (change: Partial<LoanPosition> = {}): LoanPosition => ({
  collateralWei: ETH,
  debtUnits: 500n * USDC,
  idleEthWei: 0n,
  idleWethWei: 0n,
  idleUsdcUnits: 0n,
  readAt: 1,
  ...change
});

/** 1,450 USDC of debt on 1 ETH: ETH can fall 12%. */
export const dangerPosition = (): LoanPosition => testPosition({ debtUnits: 1450n * USDC });

export const testOperation = (change: Partial<BorrowOperation> = {}): BorrowOperation => ({
  id: 'operation',
  kind: 'repay',
  status: 'running',
  step: 'arrive',
  createdAt: 1,
  updatedAt: 1,
  ...change
});

export const testLoan = (change: Partial<BorrowLoan> = {}): BorrowLoan => ({
  id: TEST_LOAN_ID,
  accountId: TEST_ACCOUNT,
  loanIndex: 0,
  address: '0x00000000000000000000000000000000000000aa',
  marketId: TEST_BASE_MARKET.id,
  chainId: TEST_BASE_MARKET.chainId,
  phase: 'open',
  createdAt: 1,
  updatedAt: 1,
  openedAt: 1,
  borrowedUnits: (500n * USDC).toString(),
  repaidUnits: '0',
  ...change
});

export const testView = (
  loan: Partial<BorrowLoan> = {},
  view: Partial<Omit<BorrowLoanView, 'loan'>> = {}
): BorrowLoanView => ({
  loan: testLoan(loan),
  market: TEST_BASE_MARKET,
  position: testPosition(),
  state: testState(),
  stale: false,
  ...view
});
