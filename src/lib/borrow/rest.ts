/** What the money at a loan address means when no operation runs. It is a leaf, so the service worker can use it. */
import type { BorrowLoan, BorrowLoanPhase, LoanPosition } from './types';

/** Less than this is not worth a trip to Miden: 0.0005 ETH, or 1 USDC. */
export const MIN_RETURN_WEI = 5n * 10n ** 14n;
export const MIN_RETURN_UNITS = 1_000_000n;

/** ETH and WETH at the address, not in Aave. */
export const freeWei = ({ idleEthWei, idleWethWei }: LoanPosition): bigint => idleEthWei + idleWethWei;

/**
 * What the phase of a loan is when nothing runs. A rest that cannot pay its own trip does not keep a loan in sight: most
 * operations leave some cents at the address.
 */
export function restPhaseOf({ openedAt }: Pick<BorrowLoan, 'openedAt'>, position: LoanPosition): BorrowLoanPhase {
  switch (true) {
    case position.debtUnits > 0n:
      return 'open';
    case position.collateralWei >= MIN_RETURN_WEI:
      return 'ended';
    case freeWei(position) < MIN_RETURN_WEI && position.idleUsdcUnits < MIN_RETURN_UNITS:
      return 'closed';
    default:
      return openedAt === undefined ? 'refused' : 'ended';
  }
}
