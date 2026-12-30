import { act, renderHook } from '@testing-library/react';

import { WalletMessageType } from 'lib/shared/types';

import { IHistoryEntry } from './IHistoryEntry';
import { useTransactionActions } from './useTransactionActions';

const mockIsExtension = jest.fn(() => false);
const mockIntercomRequest = jest.fn();
const mockRetryDirect = jest.fn();

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

jest.mock('lib/platform', () => ({
  isExtension: () => mockIsExtension()
}));

jest.mock('lib/store', () => ({
  getIntercom: () => ({ request: (...args: unknown[]) => mockIntercomRequest(...args) })
}));

jest.mock('lib/miden/swap/payback-claim', () => ({
  getPaybackClaimState: jest.fn(),
  retrySwapPaybackVerification: (txId: string) => mockRetryDirect(txId)
}));

jest.mock('lib/miden/activity', () => ({
  acknowledgementOf: () => null,
  cancelTransactionById: jest.fn(),
  isCancellableTransaction: () => false,
  isRequeueableTransaction: () => false,
  requestSWTransactionProcessing: jest.fn(),
  requeueFailedTransaction: jest.fn(),
  retryEarnWithdrawReceive: jest.fn(),
  USER_CANCELLED_TRANSACTION_REASON: 'cancelled'
}));

jest.mock('lib/miden/transaction/uncertain-burn', () => ({
  isDefinitivelyUnretryableSepoliaBurn: () => false
}));

jest.mock('lib/miden/swap/cancel-order', () => ({
  cancelSwapOrder: jest.fn()
}));

jest.mock('lib/ui/dialog', () => ({
  useConfirm: () => jest.fn()
}));

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

const entryWith = (exhausted: boolean): IHistoryEntry =>
  ({
    id: 'swap-1',
    paybackVerification: { kind: 'verify', exhausted }
  }) as unknown as IHistoryEntry;

describe('useTransactionActions onRetryPaybackVerification', () => {
  beforeEach(() => {
    mockIsExtension.mockReset().mockReturnValue(false);
    mockIntercomRequest.mockReset();
    mockRetryDirect.mockReset();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('routes through intercom on extension and calls directly otherwise', async () => {
    mockIsExtension.mockReturnValue(true);
    mockIntercomRequest.mockResolvedValueOnce({ applied: true });
    const ext = renderHook(() => useTransactionActions('swap-1', entryWith(true), undefined));
    await act(async () => {
      await ext.result.current.onRetryPaybackVerification();
    });
    expect(mockIntercomRequest).toHaveBeenCalledWith({
      type: WalletMessageType.RetrySwapPaybackVerificationRequest,
      transactionId: 'swap-1'
    });
    expect(mockRetryDirect).not.toHaveBeenCalled();
    expect(ext.result.current.paybackVerificationRetryError).toBeNull();
    expect(ext.result.current.isRetryingPaybackVerification).toBe(false);

    mockIsExtension.mockReturnValue(false);
    mockRetryDirect.mockResolvedValueOnce(true);
    const local = renderHook(() => useTransactionActions('swap-1', entryWith(true), undefined));
    await act(async () => {
      await local.result.current.onRetryPaybackVerification();
    });
    expect(mockRetryDirect).toHaveBeenCalledWith('swap-1');
    expect(local.result.current.paybackVerificationRetryError).toBeNull();
    expect(local.result.current.isRetryingPaybackVerification).toBe(false);
  });

  it('sets smthWentWrong on applied false or rejection and clears it when exhausted flips false', async () => {
    mockRetryDirect.mockResolvedValueOnce(false);
    const { result, rerender } = renderHook(
      ({ exhausted }: { exhausted: boolean }) => useTransactionActions('swap-1', entryWith(exhausted), undefined),
      { initialProps: { exhausted: true } }
    );

    await act(async () => {
      await result.current.onRetryPaybackVerification();
    });
    expect(result.current.paybackVerificationRetryError).toBe('smthWentWrong');
    expect(result.current.paybackVerificationRetryErrorId).toBe('smthWentWrong');
    expect(result.current.isRetryingPaybackVerification).toBe(false);

    rerender({ exhausted: false });
    expect(result.current.paybackVerificationRetryError).toBeNull();
    expect(result.current.paybackVerificationRetryErrorId).toBeNull();

    rerender({ exhausted: true });
    mockRetryDirect.mockRejectedValueOnce(new Error('ipc down'));
    await act(async () => {
      await result.current.onRetryPaybackVerification();
    });
    expect(result.current.paybackVerificationRetryError).toBe('smthWentWrong');
    expect(result.current.isRetryingPaybackVerification).toBe(false);
  });
});
