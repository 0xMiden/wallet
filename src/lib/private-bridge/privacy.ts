/** Pure rules for the screens of the private bridge: the crowd, the amount and the account. */
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import type { WalletAccount } from 'lib/shared/types';
import { USDCX_DECIMALS } from 'lib/usdcx/protocol';

/**
 * False for a public account. The network shows the state of such an account, so everybody can see that its balance
 * goes down by the amount of the burn. A Guardian account is always private.
 */
export const canBridgePrivately = (account: Pick<WalletAccount, 'isPublic'>): boolean => !account.isPublic;

/**
 * The crowd after `hours`. Between two points it is a straight line, as in the approved design, because a step would
 * show a jump that the measurement does not have. The result is rounded down, and before the first point the line
 * starts at zero, so that the wallet never shows a larger crowd than the document supports. After the last point the
 * crowd does not grow.
 */
export function crowdAt(
  crowd: readonly PrivateBridgeCrowdPoint[],
  hours: number
): Pick<PrivateBridgeCrowdPoint, 'typical' | 'quiet'> {
  let before: PrivateBridgeCrowdPoint = { hours: 0, typical: 0, quiet: 0 };
  for (const after of crowd) {
    if (hours < after.hours) {
      const waited = Math.max(0, hours - before.hours);
      const gap = after.hours - before.hours;
      return {
        typical: before.typical + Math.floor(((after.typical - before.typical) * waited) / gap),
        quiet: before.quiet + Math.floor(((after.quiet - before.quiet) * waited) / gap)
      };
    }
    before = after;
  }
  return { typical: before.typical, quiet: before.quiet };
}

export const GOOD_CROWD = 20;
export const STRONG_CROWD = 50;
export type CrowdLevel = 'low' | 'good' | 'strong';

/** The privacy level of a crowd, from its typical number. */
export function crowdLevel(typical: number): CrowdLevel {
  if (typical >= STRONG_CROWD) return 'strong';
  return typical >= GOOD_CROWD ? 'good' : 'low';
}

const ONE_USDCX = 10n ** BigInt(USDCX_DECIMALS);
const ROUND_STEP = 50n * ONE_USDCX;

/** True for a multiple of 50 USDCx. Many people bridge such an amount, so it does not identify the user. */
export const isRoundBridgeAmount = (amount: bigint): boolean => amount > 0n && amount % ROUND_STEP === 0n;

/**
 * Lower amounts that are easier to hide, the nearest first. For 1283.47 USDCx: 1250 and 1000. They never go up, so the
 * balance always covers them. Empty for less than 1 USDCx, and for an amount with only one digit that is not zero.
 */
export function rounderBridgeAmounts(amount: bigint): bigint[] {
  if (amount < ONE_USDCX) return [];
  const power = 10n ** BigInt(amount.toString().length - 1);
  const candidates = [power / 20n, power].map(step => (amount / step) * step);
  return [...new Set(candidates)].filter(candidate => candidate < amount);
}
