/**
 * The terms check of a relay deposit when its funds arrive. Epoch's and Circle's fees can move between the review and
 * the arrival, so the screen quotes again for the amount that is there. The bridge starts only when the user receives at
 * least the reviewed amount less `RELAY_ARRIVAL_TOLERANCE_BPS`; else nothing is signed and the pending deposit stays.
 * When the exact relay fees make the deposit larger than the reviewed one, the reviewed amount grows with the deposit
 * (`scaledReviewedReceive`) before the check.
 */
import { parseUnits } from 'viem';

import type { PendingRelayDeposit } from 'lib/evm-relay/pending-deposit';

/**
 * How much less than the reviewed receive amount the arrival quote can give, in basis points of that amount (0.5 %).
 * The Fast review elsewhere holds its reviewed minimum exactly (`reviewedEpochMinimum`), because it signs the quote that
 * it showed. Here the quote is taken again minutes or hours after the review, so an exact floor would refuse most
 * deposits on a small move of the network fee. Half of the 1 % that the NEAR Intents route of this flow allows
 * (`NEAR_SLIPPAGE_BPS`) keeps the loss small and below what that route of the same flow accepts.
 */
export const RELAY_ARRIVAL_TOLERANCE_BPS = 50n;
const BPS = 10_000n;

/** True when `receiveUnits` is at least `reviewedUnits` less the tolerance. */
export function arrivalTermsHold(receiveUnits: bigint, reviewedUnits: bigint): boolean {
  return receiveUnits * BPS >= reviewedUnits * (BPS - RELAY_ARRIVAL_TOLERANCE_BPS);
}

/**
 * The reviewed receive amount for a deposit that bridges `bridgeUnits` where the review bridged `reviewedBridgeUnits`.
 * With the exact relay fees (`RelayArrivalFees`), the deposit bridges more than the review, which kept the full fee
 * reserve. A worse exchange rate can then take that surplus and still give the reviewed amount, so the floor of
 * `arrivalTermsHold` must grow in the same ratio as the deposit. The floor never goes down: a deposit that bridges the
 * reviewed amount or less, or a review with no bridge amount above 0, keeps `reviewedUnits`. The result rounds down.
 *
 * `reviewedUnits` is in base units of the Miden token. The two bridge amounts are in base units of the source token.
 * The function needs no decimals, because it uses only the ratio of the two bridge amounts.
 */
export function scaledReviewedReceive(reviewedUnits: bigint, reviewedBridgeUnits: bigint, bridgeUnits: bigint): bigint {
  if (reviewedBridgeUnits <= 0n || bridgeUnits <= reviewedBridgeUnits) return reviewedUnits;
  return (reviewedUnits * bridgeUnits) / reviewedBridgeUnits;
}

/**
 * What a pending deposit receives as it was reviewed (`outputAmount`), in base units at `decimals`, or null when the
 * record has no reviewed amount or the amount does not parse at those decimals.
 */
export function reviewedReceiveUnits(
  deposit: Pick<PendingRelayDeposit, 'outputAmount'> | null,
  decimals: number
): bigint | null {
  const text = deposit?.outputAmount;
  if (text === undefined) return null;
  try {
    return parseUnits(text, decimals);
  } catch {
    return null;
  }
}
