import React from 'react';

import { render, screen } from '@testing-library/react';

import { Status, STATUS_BADGE, StatusBadge } from './StatusBadge';
import enMessages from '../../../public/_locales/en/en.json';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => `t:${key}` })
}));

const STATUSES = Object.keys(STATUS_BADGE) as Status[];

const TONE_CLASSES = {
  positive: ['bg-positive-tint', 'text-positive-tint-ink'],
  pending: ['bg-pending-tint', 'text-pending-tint-ink'],
  negative: ['bg-negative-tint', 'text-negative-tint-ink'],
  neutral: ['bg-fill-pressed', 'text-ink']
} as const;

describe('StatusBadge', () => {
  it.each([
    ['pending', 'pending', 'pending'],
    ['inProgress', 'inProgress', 'pending'],
    ['confirmed', 'confirmed', 'positive'],
    ['completed', 'completed', 'positive'],
    ['burnPending', 'usdcxBurnPending', 'pending'],
    ['burnConsuming', 'usdcxBurnConsuming', 'pending'],
    ['burnConfirmed', 'usdcxBurnConfirmed', 'positive'],
    ['burnDiscarded', 'usdcxBurnDiscarded', 'negative'],
    ['payoutDelayed', 'usdcxPayoutDelayed', 'pending'],
    ['payoutFailed', 'usdcxPayoutFailed', 'negative'],
    ['stoppedBeforeSource', 'bridgeStoppedBeforeSending', 'neutral'],
    ['depositLocked', 'epochDepositLocked', 'negative'],
    ['depositWithdrawn', 'epochDepositWithdrawn', 'neutral'],
    ['notBridged', 'bridgeNotBridged', 'neutral'],
    ['awaitingReturn', 'epochAwaitingReturn', 'neutral'],
    ['readyToClaim', 'epochReadyToClaim', 'neutral'],
    ['returningFunds', 'epochReturningFunds', 'neutral'],
    ['fundsReturned', 'epochFundsReturned', 'neutral'],
    ['failed', 'failed', 'negative'],
    ['cancelled', 'cancelled', 'neutral'],
    ['unconfirmed', 'notConfirmed', 'pending'],
    ['reclaimed', 'reclaimed', 'neutral'],
    ['awaitingDeposit', 'oneClickStatusPendingDeposit', 'pending'],
    ['expired', 'statusExpired', 'neutral'],
    ['claimed', 'accepted', 'positive'],
    ['redeeming', 'earnWithdrawStatusRedeeming', 'pending'],
    ['delivering', 'earnWithdrawStatusDelivering', 'pending'],
    ['received', 'received', 'positive'],
    ['open', 'orderStatusActive', 'pending'],
    ['filled', 'orderStatusFilled', 'positive'],
    ['partiallyFilled', 'orderStatusPartiallyFilled', 'pending'],
    ['partiallyFilledReclaimed', 'orderStatusPartiallyFilledReclaimed', 'neutral'],
    ['orderReclaimed', 'orderStatusReclaimed', 'neutral'],
    ['reclaiming', 'swapReclaiming', 'pending'],
    ['paybackStuck', 'swapPaybackStuck', 'negative'],
    ['depositClaimFailed', 'depositClaimFailedStatus', 'pending'],
    ['loading', 'loading', 'neutral'],
    ['unavailable', 'trackingUnavailable', 'neutral'],
    ['guardianSwitchSubmitted', 'guardianSwitchSubmittedChip', 'pending'],
    ['online', 'online', 'positive'],
    ['offline', 'guardianOfflineLabel', 'negative'],
    ['needsAttention', 'guardianNeedsAttentionLabel', 'negative'],
    ['checking', 'guardianCheckingLabel', 'pending'],
    ['notConnected', 'guardianNotConnectedLabel', 'neutral'],
    ['liquidated', 'perpsStatusLiquidated', 'negative'],
    ['rejected', 'perpsStatusRejected', 'negative'],
    ['triggered', 'perpsStatusTriggered', 'positive']
  ] as const)('%s reads "%s" in the %s tone', (status, labelKey, tone) => {
    render(<StatusBadge status={status} data-testid="badge" />);
    const badge = screen.getByTestId('badge');

    expect(badge).toHaveTextContent(`t:${labelKey}`);
    expect(badge).toHaveClass(...TONE_CLASSES[tone]);
  });

  it('covers every status in the table above', () => {
    expect(STATUSES).toHaveLength(47);
  });

  it.each(STATUSES)('labels %s with a key that exists in the English catalog', status => {
    expect(enMessages).toHaveProperty(STATUS_BADGE[status].labelKey);
  });

  it('never paints bare colored text: every tone sits on a tint or a pressed fill', () => {
    for (const status of STATUSES) {
      const { unmount } = render(<StatusBadge status={status} data-testid="badge" />);
      expect(screen.getByTestId('badge').className).toMatch(
        /\bbg-(positive-tint|pending-tint|negative-tint|fill-pressed)\b/
      );
      unmount();
    }
  });

  describe('sizes', () => {
    it('sm (the default) is the 20px row badge with 12px semibold text', () => {
      render(<StatusBadge status="confirmed" data-testid="badge" />);
      const badge = screen.getByTestId('badge');
      expect(badge).toHaveClass('h-5', 'px-2', 'gap-1', 'text-badge', 'font-semibold', 'rounded-full');
      expect(badge).not.toHaveClass('font-bold');
    });

    it('md is the 24px detail-header pill', () => {
      render(<StatusBadge status="confirmed" size="md" data-testid="badge" />);
      const badge = screen.getByTestId('badge');
      expect(badge).toHaveClass('h-6', 'px-2', 'gap-1', 'text-badge', 'rounded-full');
      expect(badge).not.toHaveClass('h-5');
    });
  });

  it.each(STATUSES)('draws %s as the word alone, with no dot', status => {
    render(<StatusBadge status={status} data-testid="badge" />);
    const badge = screen.getByTestId('badge');
    expect(badge.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(badge.querySelector('.rounded-full.bg-current')).toBeNull();
    expect(badge.children).toHaveLength(1);
  });

  describe('live', () => {
    it('is a polite live region only when asked', () => {
      const { rerender } = render(<StatusBadge status="pending" data-testid="badge" />);
      expect(screen.queryByRole('status')).toBeNull();

      rerender(<StatusBadge status="pending" live data-testid="badge" />);
      const region = screen.getByRole('status');
      expect(region).toBe(screen.getByTestId('badge'));
      expect(region).toHaveAttribute('aria-live', 'polite');
      expect(region).toHaveTextContent('t:pending');
    });
  });

  it('takes layout classes from the caller', () => {
    render(<StatusBadge status="failed" className="mt-2" data-testid="badge" />);
    expect(screen.getByTestId('badge')).toHaveClass('mt-2', 'bg-negative-tint');
  });
});

// A status this build does not know can reach the badge from a restored backup row, and the badge is
// drawn inside list maps: a throw here takes the whole screen down.
it('renders a status it does not know as the neutral badge, without throwing', () => {
  render(<StatusBadge status={'refunded' as Status} data-testid="badge" />);

  const badge = screen.getByTestId('badge');
  expect(badge).toHaveTextContent('t:trackingUnavailable');
  expect(badge).toHaveClass('bg-fill-pressed', 'text-ink');
});
