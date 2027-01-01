import { useNowSec } from 'app/hooks/useNowSec';
import type { BorrowOperation } from 'lib/borrow/types';
import { formatWithdrawCountdown } from 'lib/epoch/bridge-in-lock';

/** The steps that a page lists for an operation, and the one that runs. */
export interface OperationSteps {
  /** i18n keys. Each one can take `chain`. */
  keys: string[];
  step: number;
  /** Nothing leaves Miden for this operation: a coin only comes back. */
  oneWay: boolean;
}

/** The steps before the coin comes back to Miden. */
function firstKeys(operation: BorrowOperation | undefined): string[] {
  switch (operation?.kind) {
    case 'open':
      return ['borrowOpeningStepSend', 'borrowOpeningStepLoan'];
    case 'repay':
      return ['borrowClosingStepSend', 'borrowClosingStepPay'];
    case 'sell':
      return ['borrowClosingStepPay'];
    case 'take':
      return ['borrowClosingStepTake'];
    default:
      return [];
  }
}

/** Only USDC comes back to Miden. */
function bringsUsdc(operation: BorrowOperation | undefined): boolean {
  switch (operation?.kind) {
    case 'open':
      return true;
    case 'return':
      return operation.ethWei === undefined && operation.usdcUnits !== undefined;
    default:
      return false;
  }
}

/**
 * The ETH can wait on its way back (`unlock`), and then the return runs a second time. The wait is then a step of its
 * own before the return, and it stays in the list as complete while `unlockAt` is on the operation.
 */
export function operationSteps(operation: BorrowOperation | undefined): OperationSteps {
  const first = firstKeys(operation);
  const waits = operation?.step === 'unlock' || operation?.unlockAt !== undefined;
  const last = bringsUsdc(operation) ? 'borrowOpeningStepReturn' : 'borrowClosingStepReturn';
  const keys = [...first, ...(waits ? ['borrowStepUnlock'] : []), last];
  const stepIndex = (): number => {
    switch (operation?.step) {
      case undefined:
      case 'send':
      case 'arrive':
        return 0;
      case 'execute':
        return Math.max(0, first.length - 1);
      case 'unlock':
        return first.length;
      case 'return':
      case 'deliver':
        return keys.length - 1;
    }
  };
  return { keys, step: stepIndex(), oneWay: operation?.kind !== 'open' && operation?.kind !== 'repay' };
}

/** The ETH waits on its way back to Miden. It is safe, and the wallet continues with no tap. */
export const isUnlocking = (operation: BorrowOperation | undefined): boolean =>
  operation?.status === 'running' && operation.step === 'unlock';

/**
 * The time until the ETH can move again, as `m:ss`. Undefined while the wallet does not know the time, and after the
 * time is past: then the step only runs.
 */
export function useUnlockCountdown(operation: BorrowOperation | undefined): string | undefined {
  const unlockSec =
    isUnlocking(operation) && operation?.unlockAt !== undefined ? Math.ceil(operation.unlockAt / 1000) : undefined;
  const now = useNowSec(unlockSec !== undefined && unlockSec * 1000 > Date.now());
  return unlockSec !== undefined && unlockSec > now ? formatWithdrawCountdown(unlockSec - now) : undefined;
}
