import type { IOneClickPhase, IOneClickTrackingData } from 'lib/miden/db/types';

import { effectiveOneClickFundingDeadline } from './deadline';

/** A deposit row stays open for this time after its funding deadline before it can expire. */
export const NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS = 10 * 60_000;

const TERMINAL_PHASES: ReadonlySet<IOneClickPhase> = new Set(['delivered', 'refunded', 'failed', 'expired']);

export const isOneClickTerminalPhase = (phase: IOneClickPhase): boolean => TERMINAL_PHASES.has(phase);

function fundingDeadlineMs(tracking: IOneClickTrackingData): number | undefined {
  if (tracking.fundingDeadline !== undefined) {
    const stored = Date.parse(tracking.fundingDeadline);
    return Number.isFinite(stored) ? stored : undefined;
  }
  try {
    return Date.parse(effectiveOneClickFundingDeadline(tracking.request.deadline, tracking.quote.quote.deadline));
  } catch {
    return undefined;
  }
}

/**
 * Tell if a deposit into Miden expired: 1Click still waits for the deposit (`PENDING_DEPOSIT`, or no status read
 * yet) and the funding deadline plus the grace time is in the past. A row with a known origin transaction, or with
 * any other provider status, never expires this way.
 */
export function isNearIntentsDepositExpired(tracking: IOneClickTrackingData, now = Date.now()): boolean {
  if (
    tracking.direction !== 'evm-to-miden' ||
    tracking.originTransactionHash ||
    isOneClickTerminalPhase(tracking.phase)
  )
    return false;
  if (tracking.providerStatus !== undefined && tracking.providerStatus !== 'PENDING_DEPOSIT') return false;
  const deadline = fundingDeadlineMs(tracking);
  return deadline !== undefined && now > deadline + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS;
}

/** A phase in which the deposit address still waits for a deposit, and 1Click saw none. */
export type NearIntentsDepositWaitingPhase = Extract<IOneClickPhase, 'depositing' | 'pending-deposit'>;

/**
 * Tell if the deposit address still waits for a deposit that 1Click did not see. Only a row in such a phase
 * expires at its funding deadline on screen. An incomplete deposit does not: its address still takes the rest.
 */
export function isNearIntentsDepositWaitingPhase(phase: IOneClickPhase): phase is NearIntentsDepositWaitingPhase {
  return phase === 'depositing' || phase === 'pending-deposit';
}

/**
 * Tell if a deposit into Miden already has a recorded origin payment while its address still waits. Activity reads
 * that row as Pending. An empty hash is not a recorded payment, and the provider status plays no part. An
 * incomplete deposit is not this row: its address still takes the rest.
 */
export function nearIntentsDepositHasKnownPayment(
  tracking: Pick<IOneClickTrackingData, 'direction' | 'phase' | 'originTransactionHash'>
): boolean {
  return (
    tracking.direction === 'evm-to-miden' &&
    isNearIntentsDepositWaitingPhase(tracking.phase) &&
    Boolean(tracking.originTransactionHash)
  );
}

/**
 * The displayed funding deadline, or the earlier request and quote deadline for legacy rows. A legacy row
 * with no quote deadline uses the request deadline. An invalid deadline produces NaN.
 */
export function nearIntentsDepositDeadlineMs(tracking: IOneClickTrackingData): number {
  if (tracking.fundingDeadline === undefined && tracking.quote.quote.deadline == null) {
    return Date.parse(tracking.request.deadline);
  }
  return fundingDeadlineMs(tracking) ?? Number.NaN;
}

/** Tell if a deadline from `nearIntentsDepositDeadlineMs` is past at `now`. An unknown deadline is never past. */
export function isNearIntentsDeadlinePassed(deadlineMs: number, now: number): boolean {
  return Number.isFinite(deadlineMs) && now >= deadlineMs;
}

/**
 * The time at which the screens start to show a deposit into Miden as expired. Undefined when the row does not
 * expire by time: it is outbound, it has a known payment, it is not waiting, or it has no valid deadline.
 */
export function nearIntentsDepositShownExpiryAt(tracking: IOneClickTrackingData): number | undefined {
  if (
    tracking.direction !== 'evm-to-miden' ||
    tracking.originTransactionHash ||
    !isNearIntentsDepositWaitingPhase(tracking.phase)
  )
    return undefined;
  const deadline = nearIntentsDepositDeadlineMs(tracking);
  return Number.isFinite(deadline) ? deadline : undefined;
}

/**
 * Tell if the screens show a deposit into Miden as expired: the reconciler recorded the expiry, or the row still
 * waits for its deposit and its deadline is past. This rule has no grace time, so Activity and the deposit page
 * show Expired from the same millisecond. The reconciler keeps its own rule with a grace time
 * (`isNearIntentsDepositExpired`), because 1Click can see a deposit late.
 */
export function isNearIntentsDepositShownExpired(tracking: IOneClickTrackingData, now = Date.now()): boolean {
  if (tracking.direction !== 'evm-to-miden') return false;
  if (tracking.phase === 'expired') return true;
  const expiryAt = nearIntentsDepositShownExpiryAt(tracking);
  return expiryAt !== undefined && isNearIntentsDeadlinePassed(expiryAt, now);
}
