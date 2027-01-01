/** Fresh chain reads of one loan, for a decision of the engine. A failed read throws and is never zero. */
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import { selectBorrowMarket } from 'lib/remote-config/values';

import { BorrowReadError, BorrowWaitError } from './failures';
import { readBorrowMarkets, readLoanPositions } from './reads';
import type { BorrowLoan, BorrowMarketState, LoanPosition } from './types';

/** A node can answer with an older block. After this time, the wallet accepts what it reads. */
export const CONFIRM_MS = 2 * 60_000;

type LoanPlace = Pick<BorrowLoan, 'id' | 'marketId' | 'address'>;

export interface PositionNow {
  market: BorrowMarketConfig;
  position: LoanPosition;
}

export function marketOf({ marketId }: Pick<BorrowLoan, 'marketId'>): BorrowMarketConfig {
  const market = selectBorrowMarket(getBridgeConfigSnapshot(), marketId);
  if (market === null) throw new BorrowWaitError('the config does not list the market');
  return market;
}

export async function readPosition(loan: LoanPlace): Promise<PositionNow> {
  const market = marketOf(loan);
  const positions = await readLoanPositions([{ key: loan.id, market, address: loan.address }]);
  const position = positions.get(loan.id);
  if (position === undefined) throw new BorrowReadError('the loan');
  return { market, position };
}

export async function readLoan(loan: LoanPlace): Promise<PositionNow & { state: BorrowMarketState }> {
  const [now, states] = await Promise.all([readPosition(loan), readBorrowMarkets([marketOf(loan)])]);
  const state = states.get(loan.marketId);
  if (state === undefined) throw new BorrowReadError('the market');
  return { ...now, state };
}
