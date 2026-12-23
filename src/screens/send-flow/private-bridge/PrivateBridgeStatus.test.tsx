import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { PrivateBridgeMark } from './Loaf';
import { PrivateBridgeHomeRow, type PrivateBridgeRowState } from './PrivateBridgeHomeRow';
import { PrivateBridgeReviewRows, RoundAmountNotice } from './PrivateBridgeReview';
import {
  PrivateBridgeArrived,
  PrivateBridgeFailed,
  PrivateBridgeReturned,
  PrivateBridgeWaiting
} from './PrivateBridgeStatus';
import { PublicAccountNotice } from './PublicAccountNotice';
import { CROWD, installBrowser } from './test-utils';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: jest.requireActual('./test-utils').translate })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));

jest.unmock('utils/string');

const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 23, 17, 27).getTime();
const RECIPIENT = '0xB0B0000000000000000000000000000000C0FFEE';
const bridge = { crowd: CROWD, amount: 1_283_470_000n, networkName: 'Base' };
const onClose = jest.fn();
const onCancel = jest.fn();

const waiting = (hoursLeft: number, cancel: (() => void) | undefined = onCancel) => (
  <PrivateBridgeWaiting
    {...bridge}
    recipient={RECIPIENT}
    startedAt={NOW - 12 * HOUR}
    releaseAt={NOW + hoursLeft * HOUR}
    now={NOW}
    onCancel={cancel}
    onClose={onClose}
  />
);

beforeEach(() => {
  jest.clearAllMocks();
  installBrowser();
});

describe('PrivateBridgeWaiting', () => {
  it('shows the time that is left, the arrival and the crowd', () => {
    render(waiting(25.8));
    expect(screen.getByTestId('private-bridge-clock')).toHaveTextContent('25h48min');
    expect(screen.getByText(/^Arrives tomorrow, about/)).toBeInTheDocument();
    expect(screen.getByText('Up to 49')).toBeInTheDocument();
    expect(screen.getByText(/^1283.47 USDCx to 0xB0B0…FFEE on Base/)).toBeInTheDocument();
  });

  it('shows only minutes in the last hour', () => {
    render(waiting(0.5));
    expect(screen.getByTestId('private-bridge-clock')).toHaveTextContent(/^30min/);
  });

  it('asks before it cancels', () => {
    render(waiting(10));
    fireEvent.click(screen.getByTestId('private-bridge-cancel'));
    expect(screen.getByText('Take the money back?')).toBeInTheDocument();
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('private-bridge-cancel-confirm'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('cannot be cancelled when the release runs', () => {
    render(waiting(0));
    expect(screen.getByText('Sending now')).toBeInTheDocument();
    expect(screen.getByText('The money is on its way to Base.')).toBeInTheDocument();
    expect(screen.queryByTestId('private-bridge-cancel')).toBeNull();
  });
});

describe('the end of a private bridge', () => {
  it('says that the money arrived, and in which crowd it left', () => {
    render(
      <PrivateBridgeArrived
        crowd={CROWD}
        networkName="Base"
        sent="1283.37 USDCx"
        recipient={RECIPIENT}
        waitedMs={24.4 * HOUR}
        onClose={onClose}
      />
    );
    expect(screen.getByRole('heading', { name: 'It arrived on Base' })).toHaveFocus();
    expect(screen.getByText(/crowd of up to 154/)).toBeInTheDocument();
    expect(screen.getByText('24 hours')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says that the money is back', () => {
    render(<PrivateBridgeReturned {...bridge} accountName="Main account" waitedMs={HOUR} onClose={onClose} />);
    expect(screen.getByText('Your money is back')).toBeInTheDocument();
    expect(screen.getByText('1283.47 USDCx')).toBeInTheDocument();
    expect(screen.getByText('Main account')).toBeInTheDocument();
  });

  it('says that the money is safe after a failed release, with one action', () => {
    const onTakeBack = jest.fn();
    const page = (busy: boolean) => (
      <PrivateBridgeFailed {...bridge} waitedMs={HOUR} onTakeBack={onTakeBack} takingBack={busy} onClose={onClose} />
    );
    const { rerender } = render(page(false));
    expect(screen.getByText('The bridge did not go out')).toBeInTheDocument();
    expect(screen.getByText(/^Your money is safe\./)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('private-bridge-take-back'));
    expect(onTakeBack).toHaveBeenCalledTimes(1);
    rerender(page(true));
    expect(screen.getByTestId('private-bridge-take-back')).toBeDisabled();
  });
});

describe('PrivateBridgeHomeRow', () => {
  it.each<[PrivateBridgeRowState, string]>([
    ['waiting', '25 h 48 min left'],
    ['sending', 'Sending now'],
    ['failed', 'It did not go out. Your money is safe.']
  ])('shows the state %s and opens the bridge', (state, text) => {
    const onClick = jest.fn();
    render(
      <PrivateBridgeHomeRow
        state={state}
        networkName="Base"
        startedAt={NOW - HOUR}
        releaseAt={NOW + 25.8 * HOUR}
        now={NOW}
        onClick={onClick}
      />
    );
    expect(screen.getByText(text)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('private-bridge-home-row'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('the review of a private bridge', () => {
  it('shows the arrival, the crowd and who can see it, and goes back to the wait', () => {
    const onChangeWait = jest.fn();
    render(
      <PrivateBridgeReviewRows
        crowd={CROWD}
        hours={24}
        arrival={{ from: NOW + 24 * HOUR, to: NOW + 24.5 * HOUR }}
        now={NOW}
        networkName="Base"
        onChangeWait={onChangeWait}
      />
    );
    expect(screen.getByText(/^tomorrow, between .* and /)).toBeInTheDocument();
    expect(screen.getByText('Up to 154')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('private-bridge-review-arrival'));
    expect(onChangeWait).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('private-bridge-who'));
    expect(screen.getByText(/^Can link the money to you/)).toBeInTheDocument();
  });

  it('offers rounder amounts, and then says that the amount is round', () => {
    const onUse = jest.fn();
    const { rerender } = render(<RoundAmountNotice amount={1_283_470_000n} networkName="Base" onUse={onUse} />);
    expect(screen.getByText('1250 is easier to hide than 1283.47')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use 1250' }));
    expect(onUse).toHaveBeenCalledWith(1_250_000_000n);
    rerender(<RoundAmountNotice amount={1_250_000_000n} networkName="Base" onUse={onUse} />);
    expect(screen.getByRole('status')).toHaveTextContent('Round amount');
  });

  it('says nothing about an amount that is already round', () => {
    const { container } = render(<RoundAmountNotice amount={500_000_000n} networkName="Base" onUse={jest.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says why a public account cannot bridge privately', () => {
    render(<PublicAccountNotice />);
    expect(screen.getByText(/^This account is public/)).toBeInTheDocument();
  });
});

describe('PrivateBridgeMark', () => {
  it('has five loaves, and the third one is orange until the card is selected', () => {
    const fills = (container: HTMLElement) =>
      [...container.querySelectorAll('svg > path:first-child')].map(path => path.getAttribute('fill'));
    const { container, unmount } = render(<PrivateBridgeMark selected={false} />);
    expect(fills(container)).toEqual(['#d9ab7a', '#d9ab7a', '#e77537', '#d9ab7a', '#d9ab7a']);
    unmount();
    expect(new Set(fills(render(<PrivateBridgeMark selected />).container))).toEqual(new Set(['#d9ab7a']));
  });
});
