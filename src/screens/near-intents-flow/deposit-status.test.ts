import type { IOneClickPhase } from 'lib/miden/db/types';
import {
  isNearIntentsDeadlinePassed,
  isNearIntentsDepositShownExpired,
  nearIntentsDepositDeadlineMs
} from 'lib/one-click/expiry';
import { paymentTracking } from 'lib/one-click/testing/payment-tracking';

import {
  depositDeadlineMs,
  type NearIntentsDepositScreen,
  nearIntentsDepositScreenOf,
  nearIntentsTrackingOf,
  waitsForDeposit
} from './deposit-status';
import { nearRowFixture, nearTrackingFixture } from './testing';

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

describe('nearIntentsTrackingOf', () => {
  it('reads the tracking of a row with a deposit address, else nothing', () => {
    expect(nearIntentsTrackingOf(nearRowFixture(nearTrackingFixture()))?.phase).toBe('depositing');
    expect(nearIntentsTrackingOf(nearRowFixture(nearTrackingFixture({ depositAddress: undefined })))).toBeUndefined();
    expect(nearIntentsTrackingOf(nearRowFixture(undefined))).toBeUndefined();
    expect(nearIntentsTrackingOf(undefined)).toBeUndefined();
  });
});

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

describe('nearIntentsDepositScreenOf', () => {
  it.each<[IOneClickPhase, boolean, NearIntentsDepositScreen, boolean]>([
    ['depositing', false, { kind: 'address', state: 'waiting' }, true],
    ['pending-deposit', false, { kind: 'address', state: 'waiting' }, true],
    ['pending-deposit', true, { kind: 'address', state: 'expired' }, true],
    ['incomplete-deposit', true, { kind: 'address', state: 'incomplete' }, true],
    ['expired', false, { kind: 'address', state: 'expired' }, false],
    ['known-deposit-tx', false, { kind: 'processing', step: 0 }, false],
    ['processing', false, { kind: 'processing', step: 1 }, false],
    ['arriving', false, { kind: 'processing', step: 2 }, false],
    ['delivered', false, { kind: 'success' }, false],
    ['refunded', false, { kind: 'failed', reason: 'refunded' }, false],
    ['failed', false, { kind: 'failed', reason: 'failed' }, false]
  ])('maps %s (deadline passed: %s) to its screen', (phase, deadlinePassed, screen, waits) => {
    expect(nearIntentsDepositScreenOf(phase, deadlinePassed)).toEqual(screen);
    expect(waitsForDeposit(phase)).toBe(waits);
  });

  // The page decides `deadlinePassed` with `useDeadlinePassed` (`now >= deadline`, never for an unknown deadline);
  // Activity decides it in `isNearIntentsDepositShownExpired`. Both must read Expired from the same millisecond for
  // every phase.
  it.each(PHASES)('agrees with Activity at the deadline for phase %s', phase => {
    const tracking = paymentTracking({ phase });
    const deadline = depositDeadlineMs(tracking);
    for (const now of [deadline - 1, deadline, deadline + 1]) {
      const screen = nearIntentsDepositScreenOf(phase, isNearIntentsDeadlinePassed(deadline, now));
      const pageExpired = screen.kind === 'address' && screen.state === 'expired';
      expect(pageExpired).toBe(isNearIntentsDepositShownExpired(tracking, now));
    }
  });
});
