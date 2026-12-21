import type { IOneClickPhase } from 'lib/miden/db/types';

import {
  isNearIntentsDeadlinePassed,
  isNearIntentsDepositExpired,
  isNearIntentsDepositShownExpired,
  isNearIntentsDepositWaitingPhase,
  NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS,
  nearIntentsDepositDeadlineMs,
  nearIntentsDepositHasKnownPayment,
  nearIntentsDepositShownExpiryAt
} from './expiry';
import { paymentTracking } from './testing/payment-tracking';

const DEADLINE = Date.parse('2026-11-10T14:32:00Z');
const EARLIER = '2026-11-10T14:30:00Z';
const LATER = '2026-11-10T14:40:00Z';

describe('nearIntentsDepositDeadlineMs', () => {
  it('reads the stored funding deadline first', () => {
    expect(nearIntentsDepositDeadlineMs(paymentTracking({ fundingDeadline: EARLIER }))).toBe(Date.parse(EARLIER));
  });

  it.each<[string, number]>([
    [EARLIER, Date.parse(EARLIER)],
    [LATER, DEADLINE]
  ])('uses the earlier cutoff for a legacy row with provider deadline %s', (providerDeadline, cutoff) => {
    const tracking = paymentTracking({ fundingDeadline: undefined });
    tracking.quote.quote.deadline = providerDeadline;
    expect(nearIntentsDepositDeadlineMs(tracking)).toBe(cutoff);
    expect(isNearIntentsDepositShownExpired(tracking, cutoff - 1)).toBe(false);
    expect(isNearIntentsDepositShownExpired(tracking, cutoff)).toBe(true);
  });

  it('uses the request deadline for a legacy row with no quote deadline', () => {
    const tracking = paymentTracking({ fundingDeadline: undefined });
    tracking.quote.quote.deadline = undefined;
    expect(nearIntentsDepositDeadlineMs(tracking)).toBe(DEADLINE);
  });

  it('is NaN for a deadline that is not a date, which is never past', () => {
    const deadline = nearIntentsDepositDeadlineMs(paymentTracking({ fundingDeadline: 'soon' }));
    expect(deadline).toBeNaN();
    expect(isNearIntentsDeadlinePassed(deadline, DEADLINE + 1)).toBe(false);
  });
});

const WAITING_BY_PHASE: Array<[IOneClickPhase, boolean]> = [
  ['depositing', true],
  ['pending-deposit', true],
  ['incomplete-deposit', false],
  ['known-deposit-tx', false],
  ['processing', false],
  ['arriving', false],
  ['delivered', false],
  ['refunded', false],
  ['failed', false],
  ['expired', false]
];

describe('isNearIntentsDepositWaitingPhase', () => {
  it.each(WAITING_BY_PHASE)('%s waits for a deposit: %s', (phase, waits) => {
    expect(isNearIntentsDepositWaitingPhase(phase)).toBe(waits);
  });
});

describe('nearIntentsDepositHasKnownPayment', () => {
  const originTransactionHash = `0x${'a'.repeat(64)}`;

  it('is true for a waiting inbound deposit with a recorded origin transaction', () => {
    expect(
      nearIntentsDepositHasKnownPayment(
        paymentTracking({ phase: 'depositing', providerStatus: undefined, originTransactionHash })
      )
    ).toBe(true);
    expect(
      nearIntentsDepositHasKnownPayment(
        paymentTracking({ phase: 'pending-deposit', providerStatus: 'PENDING_DEPOSIT', originTransactionHash })
      )
    ).toBe(true);
  });

  it('is false for an empty or missing hash, a later phase, or an outbound row', () => {
    expect(nearIntentsDepositHasKnownPayment(paymentTracking({ originTransactionHash: '' }))).toBe(false);
    expect(nearIntentsDepositHasKnownPayment(paymentTracking())).toBe(false);
    expect(
      nearIntentsDepositHasKnownPayment(paymentTracking({ phase: 'incomplete-deposit', originTransactionHash }))
    ).toBe(false);
    expect(
      nearIntentsDepositHasKnownPayment(paymentTracking({ phase: 'known-deposit-tx', originTransactionHash }))
    ).toBe(false);
    expect(nearIntentsDepositHasKnownPayment(paymentTracking({ phase: 'processing', originTransactionHash }))).toBe(
      false
    );
    expect(
      nearIntentsDepositHasKnownPayment(paymentTracking({ direction: 'miden-to-evm', originTransactionHash }))
    ).toBe(false);
  });
});

describe('isNearIntentsDepositShownExpired', () => {
  it('reads expired from the funding deadline, with no grace time', () => {
    expect(isNearIntentsDepositShownExpired(paymentTracking(), DEADLINE - 1)).toBe(false);
    expect(isNearIntentsDepositShownExpired(paymentTracking(), DEADLINE)).toBe(true);
    expect(isNearIntentsDepositShownExpired(paymentTracking(), DEADLINE + 1)).toBe(true);
    expect(
      isNearIntentsDepositShownExpired(
        paymentTracking({ phase: 'pending-deposit', providerStatus: 'PENDING_DEPOSIT' }),
        DEADLINE
      )
    ).toBe(true);
  });

  it('reads expired for a row that the reconciler recorded expired, before its deadline', () => {
    expect(isNearIntentsDepositShownExpired(paymentTracking({ phase: 'expired' }), DEADLINE - 60_000)).toBe(true);
  });

  it('never reads expired for an incomplete or a seen deposit, or an outbound row', () => {
    const late = DEADLINE + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS + 60_000;
    expect(isNearIntentsDepositShownExpired(paymentTracking({ phase: 'incomplete-deposit' }), late)).toBe(false);
    expect(isNearIntentsDepositShownExpired(paymentTracking({ phase: 'processing' }), late)).toBe(false);
    expect(isNearIntentsDepositShownExpired(paymentTracking({ direction: 'miden-to-evm' }), late)).toBe(false);
    expect(
      isNearIntentsDepositShownExpired(paymentTracking({ direction: 'miden-to-evm', phase: 'expired' }), late)
    ).toBe(false);
  });

  it('gives the time at which a waiting deposit starts to read expired', () => {
    expect(nearIntentsDepositShownExpiryAt(paymentTracking())).toBe(DEADLINE);
    expect(nearIntentsDepositShownExpiryAt(paymentTracking({ phase: 'incomplete-deposit' }))).toBeUndefined();
    expect(nearIntentsDepositShownExpiryAt(paymentTracking({ fundingDeadline: 'soon' }))).toBeUndefined();
  });
});

describe('isNearIntentsDepositExpired (the reconciler rule)', () => {
  it('keeps its grace time after the funding deadline', () => {
    const tracking = paymentTracking();
    expect(isNearIntentsDepositExpired(tracking, DEADLINE)).toBe(false);
    expect(isNearIntentsDepositExpired(tracking, DEADLINE + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS)).toBe(false);
    expect(isNearIntentsDepositExpired(tracking, DEADLINE + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS + 1)).toBe(true);
    expect(NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS).toBe(10 * 60_000);
  });
});
