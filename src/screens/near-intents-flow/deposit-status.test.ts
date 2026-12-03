import type { IOneClickPhase } from 'lib/miden/db/types';
import {
  isNearIntentsDeadlinePassed,
  isNearIntentsDepositShownExpired,
  nearIntentsDepositDeadlineMs
} from 'lib/one-click/expiry';
import { paymentTracking } from 'lib/one-click/testing/payment-tracking';

import { depositDeadlineMs, nearIntentsDepositStatus } from './deposit-status';

const PHASES: IOneClickPhase[] = [
  'depositing',
  'pending-deposit',
  'incomplete-deposit',
  'known-deposit-tx',
  'processing',
  'arriving',
  'delivered',
  'refunded',
  'failed',
  'expired'
];

describe('depositDeadlineMs', () => {
  it('reads the one deadline that Activity also reads', () => {
    const stored = paymentTracking();
    const legacy = paymentTracking({ fundingDeadline: undefined });
    const invalid = paymentTracking({ fundingDeadline: 'soon' });
    expect(depositDeadlineMs(stored)).toBe(nearIntentsDepositDeadlineMs(stored));
    expect(depositDeadlineMs(legacy)).toBe(nearIntentsDepositDeadlineMs(legacy));
    expect(depositDeadlineMs(invalid)).toBeNaN();
  });
});

describe('nearIntentsDepositStatus', () => {
  it('reads waiting before the deadline and expired from the deadline for a deposit that 1Click did not see', () => {
    expect(nearIntentsDepositStatus('depositing', false)).toBe('waiting');
    expect(nearIntentsDepositStatus('pending-deposit', true)).toBe('expired');
    expect(nearIntentsDepositStatus('incomplete-deposit', true)).toBe('incomplete');
    expect(nearIntentsDepositStatus('processing', true)).toBe('processing');
  });

  // The page decides `deadlinePassed` as `deadlineKnown && now >= deadline`; Activity decides it in
  // `isNearIntentsDepositShownExpired`. Both must read Expired from the same millisecond for every phase.
  it.each(PHASES)('agrees with Activity at the deadline for phase %s', phase => {
    const tracking = paymentTracking({ phase });
    const deadline = depositDeadlineMs(tracking);
    for (const now of [deadline - 1, deadline, deadline + 1]) {
      const pageExpired = nearIntentsDepositStatus(phase, isNearIntentsDeadlinePassed(deadline, now)) === 'expired';
      expect(pageExpired).toBe(isNearIntentsDepositShownExpired(tracking, now));
    }
  });
});
