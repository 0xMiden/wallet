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
const mockInitiateConsume = jest.fn();
const mockRequestSW = jest.fn();
const mockStartBackground = jest.fn();
jest.mock('lib/miden/activity', () => ({
  requeueFailedTransaction: (...args: unknown[]) => mockRequeue(...args),
  initiateConsumeTransaction: (...args: unknown[]) => mockInitiateConsume(...args),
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
// The account's claim list, as `useClaimableNotes` gives it: the deposit's note read live, with its ownership.
const liveNote = {
  id: 'note-1',
  faucetId: 'usdcx-faucet',
  senderAddress: 'usdcx-faucet',
  amount: '1000000',
  isBeingClaimed: false,
  standardPayment: true,
  type: 'public'
};
let mockClaimableNotes: Array<Record<string, unknown>> | undefined = [liveNote];
jest.mock('lib/miden/front/claimable-notes', () => ({
  useClaimableNotes: () => ({ data: mockClaimableNotes })
}));
let mockRotationPending = false;
jest.mock('lib/store', () => ({
  useWalletStore: (select: (state: unknown) => unknown) =>
    select({ accounts: [{ publicKey: 'account', requiresHotKeyRotation: mockRotationPending }] })
}));
let mockFloorFee: number | null = 10;
jest.mock('app/hooks/useVerificationBaseFee', () => ({ useClaimFloorBaseFee: () => mockFloorFee }));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => 'usdcx-faucet' }));
jest.mock('lib/settings/helpers', () => ({
  isAutoConsumeEnabled: () => mockAutoConsume,
  isDelegateProofEnabled: () => false
}));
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
  mockRotationPending = false;
  mockFloorFee = 10;
  mockClaimableNotes = [liveNote];
  mockClipboardWrite.mockResolvedValue(undefined);
  mockRequeue.mockResolvedValue(undefined);
  mockInitiateConsume.mockResolvedValue('new-claim');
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

  // Auto-consume claims nothing for an account waiting for its hot-key rotation, nor while the claim floor is unknown:
  // a time of an automatic attempt would be false.
  it.each([
    ['the account waits for its hot-key rotation', () => (mockRotationPending = true)],
    ['the claim floor is not known', () => (mockFloorFee = null)]
  ])('gives no time of an automatic attempt when %s', async (_name, arrange) => {
    arrange();
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    expect(screen.queryByTestId('deposit-claim-next-attempt')).not.toBeInTheDocument();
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

  it('claims the note of the claim that a fresh read names and starts the queue', async () => {
    mockGetDepositClaimFailure.mockResolvedValue(failureWith({ claimId: 'claim-2' }));
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    await waitFor(() => expect(mockRequestSW).toHaveBeenCalledTimes(1));
    expect(mockGetDepositClaimFailure).toHaveBeenCalledWith(deposit);
    expect(mockInitiateConsume).toHaveBeenCalledWith(
      'account',
      expect.objectContaining({ id: 'note-1' }),
      false,
      true,
      'claim'
    );
    expect(mockStartBackground).not.toHaveBeenCalled();
  });

  // The failed row can be a batch whose other note was claimed since: Retry queues a claim of the deposit's note alone,
  // through the queue's dedup, and never replays the batch row. The note is the claim list's own, so it carries the
  // ownership the queue checks for a claim (`isOwnClaimableNote`) and the facts the USDCx pairing reads.
  it('queues a claim of the claim list note alone instead of replaying the failed batch', async () => {
    mockGetDepositClaimFailure.mockResolvedValue(failureWith({ claimId: 'batch' }));
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    await waitFor(() => expect(mockRequestSW).toHaveBeenCalledTimes(1));
    expect(mockRequeue).not.toHaveBeenCalled();
    expect(mockInitiateConsume).toHaveBeenCalledTimes(1);
    const [accountId, note, , manualRetry, entryPoint] = mockInitiateConsume.mock.calls[0];
    expect(accountId).toBe('account');
    expect(note).toBe(liveNote);
    expect(note).toMatchObject({ standardPayment: true });
    expect(manualRetry).toBe(true);
    expect(entryPoint).toBe('claim');
  });

  // A persisted cached note can be spent or recalled already: Retry waits for the live list, as the Activity card does.
  it.each([
    ['holds the note only from its cache', () => [{ ...liveNote, fromCache: true }]],
    ['does not hold the note', () => []],
    ['has not loaded', () => undefined]
  ])('offers no Retry while the claim list %s', (_name, notes) => {
    mockClaimableNotes = notes();
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    expect(screen.getByTestId('deposit-claim-retry')).toBeDisabled();
    fireEvent.click(screen.getByTestId('deposit-claim-retry'));
    expect(mockInitiateConsume).not.toHaveBeenCalled();
  });

  it('refuses a Retry whose fresh failure names a note the claim list does not hold live', async () => {
    mockGetDepositClaimFailure.mockResolvedValue(failureWith({ noteId: 'note-2' }));
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    expect(await screen.findByTestId('deposit-claim-retry-error')).toHaveTextContent('noteUnavailable');
    expect(mockInitiateConsume).not.toHaveBeenCalled();
    expect(mockRequestSW).not.toHaveBeenCalled();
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
    expect(mockInitiateConsume).not.toHaveBeenCalled();
    expect(mockRequestSW).not.toHaveBeenCalled();
  });

  it('shows the fee refusal when the claim cannot pay its fee', async () => {
    mockGetDepositClaimFailure.mockResolvedValue(failureWith());
    mockInitiateConsume.mockRejectedValue(new ClaimFeeRefusedError());
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    expect(await screen.findByTestId('deposit-claim-retry-error')).toHaveTextContent('insufficientFeeAsset');
    expect(mockRequestSW).not.toHaveBeenCalled();
  });

  it('shows the refusal of the retry with its reason', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetDepositClaimFailure.mockResolvedValue(failureWith());
    mockInitiateConsume.mockRejectedValue(new Error('Transaction is being checked'));
    render(<DepositClaimFailure deposit={deposit} failure={failureWith()} symbol="USDCx" />);

    fireEvent.click(screen.getByTestId('deposit-claim-retry'));

    const refusal = await screen.findByTestId('deposit-claim-retry-error');
    expect(refusal).toHaveTextContent('depositClaimRetryFailed');
    expect(refusal).toHaveTextContent('Transaction is being checked');
    expect(mockRequestSW).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
