import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';

import { DepositClaimFailure } from './DepositClaimFailure';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, substitutions?: Record<string, string>) =>
      substitutions === undefined ? key : `${key}(${Object.values(substitutions).join(',')})`
  })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('lib/telemetry/use-user-visible-error', () => ({ useUserVisibleError: jest.fn() }));

const mockClipboardWrite = jest.fn();
jest.mock('@capacitor/clipboard', () => ({
  Clipboard: { write: (...args: unknown[]) => mockClipboardWrite(...args) }
}));

const mockRequeue = jest.fn();
const mockRequestSW = jest.fn();
const mockStartBackground = jest.fn();
jest.mock('lib/miden/activity', () => ({
  requeueFailedTransaction: (...args: unknown[]) => mockRequeue(...args),
  requestSWTransactionProcessing: () => mockRequestSW(),
  startBackgroundTransactionProcessing: (...args: unknown[]) => mockStartBackground(...args)
}));
const mockGetDepositClaimFailure = jest.fn();
jest.mock('lib/miden/activity/bridge-in-claim', () => ({
  getDepositClaimFailure: (...args: unknown[]) => mockGetDepositClaimFailure(...args)
}));
const mockSignTransaction = jest.fn();
jest.mock('lib/miden/front', () => ({ useMidenContext: () => ({ signTransaction: mockSignTransaction }) }));
jest.mock('lib/miden/front/guardian-sync', () => ({ zustandProvider: { name: 'zustand' } }));
let mockIsExtension = true;
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => mockIsExtension
}));
let mockAutoConsume = true;
jest.mock('lib/settings/helpers', () => ({ isAutoConsumeEnabled: () => mockAutoConsume }));
jest.mock('lib/miden/transaction/claim-fee', () => ({
  ClaimFeeRefusedError: class ClaimFeeRefusedError extends Error {}
}));

const { ClaimFeeRefusedError } = jest.requireMock<{ ClaimFeeRefusedError: new () => Error }>(
  'lib/miden/transaction/claim-fee'
);

const deposit: ITransaction = {
  id: 'deposit-1',
  type: 'bridged-receive',
  accountId: 'account',
  amount: 1_000_000n,
  status: ITransactionStatus.Completed,
  displayIcon: 'RECEIVE',
  initiatedAt: 1
};

const nowSec = () => Math.floor(Date.now() / 1000);

const failureWith = (overrides: Partial<FailedNoteClaim> = {}): FailedNoteClaim => ({
  noteId: 'note-1',
  claimId: 'claim-1',
  error: 'Proof failed',
  rawError: 'kernel: stack underflow',
  failedAt: nowSec() - 60,
  failureCount: 1,
  nextAttemptAt: nowSec() + 15 * 60,
  ...overrides
});

beforeEach(() => {
  jest.clearAllMocks();
  mockIsExtension = true;
  mockAutoConsume = true;
  mockClipboardWrite.mockResolvedValue(undefined);
  mockRequeue.mockResolvedValue(undefined);
});

describe('DepositClaimFailure', () => {
  it('says the bridge completed, shows the claim error and the next attempt', () => {
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    expect(screen.getByText('depositClaimFailedTitle')).toBeInTheDocument();
    expect(screen.getByText('depositClaimFailedDescription(USDCx)')).toBeInTheDocument();
    expect(screen.getByTestId('history-failure-reason')).toHaveTextContent('Proof failed');
    expect(screen.getByTestId('deposit-claim-next-attempt').textContent).toMatch(/^claimFailedNextAttempt\(.+\)$/);
    expect(screen.getByText('showFullError')).toBeInTheDocument();
  });

  it('says the wallet tries again soon once the next attempt time has passed', () => {
    render(
      <DepositClaimFailure deposit={deposit} failure={failureWith({ nextAttemptAt: nowSec() - 1 })} symbol="USDCx" />
    );

    expect(screen.getByTestId('deposit-claim-next-attempt')).toHaveTextContent('claimFailedNextAttemptSoon');
  });

  // With auto-consume off, only Retry claims the note: a time of an automatic attempt would be false.
  it('gives no time of an automatic attempt while auto-consume is off', async () => {
    mockAutoConsume = false;
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    expect(screen.queryByTestId('deposit-claim-next-attempt')).not.toBeInTheDocument();
    expect(screen.getByTestId('deposit-claim-retry')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('error-details-copy'));
    await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalled());
    expect(mockClipboardWrite.mock.calls[0][0].string).not.toContain('Next automatic attempt');
  });

  it('copies a report that names the claim row and the note', async () => {
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('error-details-copy'));

    await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalled());
    const [{ string: report }] = mockClipboardWrite.mock.calls[0];
    expect(report).toContain('What: Deposit claim');
    expect(report).toContain('Wallet row: claim-1');
    expect(report).toContain('Notes: note-1');
    expect(report).toContain('Full error: kernel: stack underflow');
  });

  it('requeues the claim that a fresh read names and starts the queue', async () => {
    mockGetDepositClaimFailure.mockResolvedValue(failureWith({ claimId: 'claim-2' }));
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    await waitFor(() => expect(mockRequestSW).toHaveBeenCalledTimes(1));
    expect(mockGetDepositClaimFailure).toHaveBeenCalledWith(deposit);
    expect(mockRequeue).toHaveBeenCalledWith('claim-2');
    expect(mockStartBackground).not.toHaveBeenCalled();
  });

  it('starts the in-process queue off the extension', async () => {
    mockIsExtension = false;
    mockGetDepositClaimFailure.mockResolvedValue(failureWith());
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    await waitFor(() => expect(mockStartBackground).toHaveBeenCalledTimes(1));
    expect(mockStartBackground).toHaveBeenCalledWith(mockSignTransaction, false, { name: 'zustand' });
  });

  it('requeues nothing when the fresh read finds no failed claim', async () => {
    mockGetDepositClaimFailure.mockResolvedValue(undefined);
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    await waitFor(() => expect(mockGetDepositClaimFailure).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('deposit-claim-retry')).not.toBeDisabled());
    expect(mockRequeue).not.toHaveBeenCalled();
    expect(mockRequestSW).not.toHaveBeenCalled();
  });

  it('shows the fee refusal when the claim cannot pay its fee', async () => {
    mockGetDepositClaimFailure.mockResolvedValue(failureWith());
    mockRequeue.mockRejectedValue(new ClaimFeeRefusedError());
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    expect(await screen.findByTestId('deposit-claim-retry-error')).toHaveTextContent('insufficientFeeAsset');
    expect(mockRequestSW).not.toHaveBeenCalled();
  });

  it('shows the refusal of the retry with its reason', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetDepositClaimFailure.mockResolvedValue(failureWith());
    mockRequeue.mockRejectedValue(new Error('Transaction is being checked'));
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    const refusal = await screen.findByTestId('deposit-claim-retry-error');
    expect(refusal).toHaveTextContent('depositClaimRetryFailed');
    expect(refusal).toHaveTextContent('Transaction is being checked');
    expect(mockRequestSW).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
