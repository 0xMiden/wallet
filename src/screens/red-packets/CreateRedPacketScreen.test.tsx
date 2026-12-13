/* eslint-disable import/first */
import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import type { SpendingLimitChallengeProps } from 'components/SpendingLimitChallenge';
import { ITransactionStatus } from 'lib/miden/db/types';
import { createSpendingLimitAuthorization } from 'lib/miden/spending-limits/authorization';
import { SpendingLimitAuthorizationRequiredError } from 'lib/miden/spending-limits/types';

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({ navigate: (to: string) => mockNavigate(to) }));

let mockBalances: Array<{
  tokenId: string;
  tokenSlug: string;
  balance: number;
  balanceBaseUnits?: string;
  metadata?: { symbol: string; decimals: number; name: string };
  fiatPrice: number;
  change24h: number;
}> = [];
let mockNetworkId = 'testnet';
let mockAccountId = '0x112233445566778899001122334455';
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: mockAccountId }),
  useNetwork: () => ({ id: mockNetworkId, name: mockNetworkId }),
  useAllTokensBaseMetadata: () => ({
    '0xusdcx': { symbol: 'USDCx', decimals: 6, name: 'USDCx' },
    '0xmiden': { symbol: 'MIDEN', decimals: 6, name: 'Miden' }
  }),
  useAllBalances: () => ({
    data: mockBalances
  })
}));

let mockNativeFeeFaucetId: string | undefined = '0xmiden';
jest.mock('app/hooks/useNativeFeeFaucetId', () => () => mockNativeFeeFaucetId);
let mockVerificationBaseFee: number | null = null;
jest.mock('app/hooks/useVerificationBaseFee', () => () => mockVerificationBaseFee);

const mockQueueCreate = jest.fn();
jest.mock('lib/miden/claim-links/queue', () => ({
  queueCreateRedPacketTransaction: (...args: unknown[]) => mockQueueCreate(...args)
}));

const mockListClaimablePacketSlotIndices = jest.fn();
jest.mock('lib/miden/claim-links/transport', () => ({
  listClaimablePacketSlotIndices: (...args: unknown[]) => mockListClaimablePacketSlotIndices(...args)
}));

let mockTransactionStatus = ITransactionStatus.Completed;
jest.mock('screens/generating-transaction/useTransactionRow', () => ({
  useTransactionRow: (id: string) => ({
    row: id
      ? {
          id,
          type: 'send',
          accountId: mockAccountId,
          status: mockTransactionStatus,
          extraInputs: { claimPacket: { packId: 'pack-1' } }
        }
      : undefined,
    loaded: true
  })
}));

jest.mock('components/SpendingLimitChallenge', () => ({
  SpendingLimitChallenge: ({ assessment, spends, onResult }: SpendingLimitChallengeProps) => (
    <button
      type="button"
      onClick={() => {
        if (assessment && spends) {
          onResult(createSpendingLimitAuthorization(assessment, spends, 100, () => 'authorization-1'));
        }
      }}
    >
      Authorize spending
    </button>
  )
}));

jest.mock('./ShareRedPacketSheet', () => ({
  ShareRedPacketSheet: ({
    open,
    shareUrls,
    amount,
    decimals,
    slotAmounts,
    onOpenChange
  }: {
    open: boolean;
    shareUrls: string[];
    amount?: bigint;
    decimals?: number;
    slotAmounts?: readonly bigint[];
    onOpenChange: (o: boolean) => void;
  }) =>
    open ? (
      <div
        data-testid="create-share-sheet"
        data-amount={amount?.toString() ?? ''}
        data-decimals={decimals ?? ''}
        data-slot-amounts={slotAmounts?.join(',') ?? ''}
      >
        <span>{shareUrls.join(',')}</span>
        <button type="button" data-testid="close-create-share" onClick={() => onOpenChange(false)}>
          close
        </button>
      </div>
    ) : null
}));

jest.mock('components/ui/SubPageLayout', () => ({
  SubPageLayout: ({
    children,
    title,
    footer,
    onSubmit,
    formId
  }: {
    children: React.ReactNode;
    title: string;
    footer?: React.ReactNode;
    onSubmit?: React.FormEventHandler<HTMLFormElement>;
    formId?: string;
  }) => (
    <div>
      <h1>{title}</h1>
      <form id={formId} onSubmit={onSubmit}>
        {children}
      </form>
      {footer}
    </div>
  )
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));

import { CreateRedPacketScreen } from './CreateRedPacketScreen';

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

describe('CreateRedPacketScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    HTMLElement.prototype.scrollIntoView = jest.fn();
    mockNativeFeeFaucetId = '0xmiden';
    mockVerificationBaseFee = null;
    mockNetworkId = 'testnet';
    mockAccountId = '0x112233445566778899001122334455';
    mockTransactionStatus = ITransactionStatus.Completed;
    mockListClaimablePacketSlotIndices.mockReset();
    mockListClaimablePacketSlotIndices.mockImplementation(async ({ slots }: { slots: { index: number }[] }) =>
      slots.map(slot => slot.index)
    );
    mockBalances = [
      {
        tokenId: '0xusdcx',
        tokenSlug: 'USDCx',
        balance: 50,
        metadata: { symbol: 'USDCx', decimals: 6, name: 'USDCx' },
        fiatPrice: 1,
        change24h: 0
      },
      {
        tokenId: '0xmiden',
        tokenSlug: 'MIDEN',
        balance: 100,
        metadata: { symbol: 'MIDEN', decimals: 6, name: 'Miden' },
        fiatPrice: 1,
        change24h: 0
      }
    ];
    mockQueueCreate.mockResolvedValue({
      txId: 'tx-1',
      packetRecord: {
        packId: 'pack-1',
        createdAtBlock: 100,
        slots: [{ index: 0, noteId: 'note-1', nullifier: 'nullifier-1', amount: '1000000' }]
      },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=created']
    });
  });

  afterEach(() => {
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  });

  it('queues the exact amount entered with a decimal comma', async () => {
    render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '1,25' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));

    await waitFor(() => {
      expect(mockQueueCreate).toHaveBeenCalledWith(expect.objectContaining({ totalAmount: 1_250_000n }));
    });
  });

  it('does not submit an existing amount for a different asset or account after an account switch', () => {
    const { rerender } = render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-token-select'), { target: { value: '0xmiden' } });
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '3' } });

    mockAccountId = '0x221133445566778899001122334455';
    mockBalances = [mockBalances[0]!];
    rerender(<CreateRedPacketScreen />);
    fireEvent.submit(screen.getByTestId('red-packet-amount-input').closest('form')!);

    expect(mockQueueCreate).not.toHaveBeenCalled();
  });

  it('does not substitute a different asset when the selected balance disappears', () => {
    const { rerender } = render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-token-select'), { target: { value: '0xmiden' } });
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '3' } });

    mockBalances = [mockBalances[0]!];
    rerender(<CreateRedPacketScreen />);
    fireEvent.submit(screen.getByTestId('red-packet-amount-input').closest('form')!);

    expect(mockQueueCreate).not.toHaveBeenCalled();
  });

  it('offers manual recheck when funding is confirmed but share availability stays unknown', async () => {
    jest.useFakeTimers();
    try {
      mockTransactionStatus = ITransactionStatus.Queued;
      mockListClaimablePacketSlotIndices.mockResolvedValue(undefined);
      const { rerender } = render(<CreateRedPacketScreen />);
      fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '3' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('create-red-packet-submit'));
      });

      expect(screen.queryByTestId('create-share-sheet')).not.toBeInTheDocument();
      expect(mockListClaimablePacketSlotIndices).not.toHaveBeenCalled();

      mockTransactionStatus = ITransactionStatus.Completed;
      rerender(<CreateRedPacketScreen />);
      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(mockListClaimablePacketSlotIndices).toHaveBeenCalled();
      expect(screen.queryByTestId('create-share-sheet')).not.toBeInTheDocument();

      mockListClaimablePacketSlotIndices.mockResolvedValueOnce([0]);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^tryAgain:/ }));
      });
      expect(screen.getByTestId('create-share-sheet')).toBeVisible();
    } finally {
      jest.useRealTimers();
    }
  });

  it('automatically opens sharing once all gift slots become available after funding', async () => {
    jest.useFakeTimers();
    try {
      let verifyRemainingSlots: (indices: number[]) => void = () => {};
      const finalRead = new Promise<number[]>(resolve => {
        verifyRemainingSlots = resolve;
      });
      mockListClaimablePacketSlotIndices
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([0])
        .mockReturnValue(finalRead);
      mockQueueCreate.mockResolvedValueOnce({
        txId: 'tx-1',
        packetRecord: {
          packId: 'pack-1',
          createdAtBlock: 100,
          slots: [0, 1].map(index => ({
            index,
            noteId: `note-${index}`,
            nullifier: `nullifier-${index}`,
            amount: '1500000'
          }))
        },
        shareUrls: ['https://bread.miden.xyz/claim#v=1&p=created']
      });

      render(<CreateRedPacketScreen />);
      fireEvent.change(screen.getByTestId('red-packet-slots-input'), { target: { value: '2' } });
      fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '3' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('create-red-packet-submit'));
      });
      expect(mockListClaimablePacketSlotIndices).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('create-share-sheet')).not.toBeInTheDocument();

      await act(async () => jest.advanceTimersByTimeAsync(60_000));
      expect(mockListClaimablePacketSlotIndices).toHaveBeenCalledTimes(3);
      expect(screen.queryByTestId('create-share-sheet')).not.toBeInTheDocument();

      await act(async () => verifyRemainingSlots([0, 1]));
      expect(screen.getByTestId('create-share-sheet')).toBeVisible();
    } finally {
      jest.useRealTimers();
    }
  });

  it('waits until Create is visible again before opening sharing', async () => {
    let resolveCoveredRead: (indices: number[]) => void = () => {};
    mockListClaimablePacketSlotIndices.mockReturnValueOnce(
      new Promise<number[]>(resolve => {
        resolveCoveredRead = resolve;
      })
    );
    const page = (active: boolean) => (
      <PageActiveContext.Provider value={active}>
        <CreateRedPacketScreen />
      </PageActiveContext.Provider>
    );
    const { rerender } = render(page(true));
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '3' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    });
    expect(mockListClaimablePacketSlotIndices).toHaveBeenCalledTimes(1);

    rerender(page(false));
    await act(async () => resolveCoveredRead([0]));
    expect(screen.queryByTestId('create-share-sheet')).not.toBeInTheDocument();

    rerender(page(true));
    expect(await screen.findByTestId('create-share-sheet')).toBeVisible();
    expect(mockListClaimablePacketSlotIndices).toHaveBeenCalledTimes(2);
  });

  it('keeps the draft editable when funding fails without exposing share links', async () => {
    mockTransactionStatus = ITransactionStatus.Failed;
    render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '3' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));

    expect(await screen.findByTestId('create-red-packet-error')).toHaveTextContent('redPacketsCreateFailed');
    expect(screen.queryByTestId('create-share-sheet')).not.toBeInTheDocument();
    expect(screen.getByTestId('red-packet-amount-input')).toHaveValue('3');
    expect(screen.getByTestId('create-red-packet-submit')).toBeEnabled();
  });

  it('validates amount/memo/slots and queues non-native Red Packet with native MIDEN fee dust then opens Share sheet', async () => {
    render(<CreateRedPacketScreen />);

    // Fee dust option visible for USDCx
    expect(screen.getByTestId('red-packet-fee-dust-toggle')).toBeInTheDocument();

    // Bad amount error
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsInvalidAmountError');

    // Oversized memo error
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '10' } });
    fireEvent.change(screen.getByTestId('red-packet-memo-input'), { target: { value: 'a'.repeat(65) } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsMemoTooLongError');

    // Valid submit in individual lucky mode with 24h expiry
    fireEvent.change(screen.getByTestId('red-packet-memo-input'), { target: { value: 'Lunar Gift' } });
    fireEvent.change(screen.getByTestId('red-packet-slots-input'), { target: { value: '4' } });
    fireEvent.click(screen.getByTestId('red-packet-mode-individual'));
    fireEvent.click(screen.getByTestId('red-packet-split-random'));
    fireEvent.click(screen.getByTestId('red-packet-expiry-72h'));
    fireEvent.click(screen.getByTestId('red-packet-expiry-24h'));
    fireEvent.click(screen.getByTestId('red-packet-fee-dust-toggle'));
    fireEvent.click(screen.getByTestId('red-packet-fee-dust-toggle'));
    mockQueueCreate.mockResolvedValueOnce({
      txId: 'tx-1',
      packetRecord: {
        packId: 'pack-1',
        createdAtBlock: 100,
        slots: [1_000_000, 2_000_000, 3_000_000, 4_000_000].map((amount, index) => ({
          index,
          noteId: `note-${index}`,
          nullifier: `nullifier-${index}`,
          amount: String(amount)
        }))
      },
      shareUrls: ['created', 'second', 'third', 'fourth'].map(suffix => `https://bread.miden.xyz/claim#v=1&p=${suffix}`)
    });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));

    await waitFor(() => {
      expect(mockQueueCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          faucetId: '0xusdcx',
          totalAmount: 10_000_000n,
          slotCount: 4,
          distribution: 'random',
          mode: 'individual',
          feeDustFaucetId: '0xmiden',
          feeDustPerSlot: 500n,
          memo: 'Lunar Gift',
          displaySymbol: 'USDCx',
          displayDecimals: 6
        })
      );
      expect(screen.getByTestId('create-share-sheet')).toHaveTextContent('https://bread.miden.xyz/claim#v=1&p=created');
      expect(screen.getByTestId('create-share-sheet')).toHaveAttribute('data-amount', '10000000');
      expect(screen.getByTestId('create-share-sheet')).toHaveAttribute('data-decimals', '6');
      expect(screen.getByTestId('create-share-sheet')).toHaveAttribute(
        'data-slot-amounts',
        '1000000,2000000,3000000,4000000'
      );
    });

    fireEvent.click(screen.getByTestId('close-create-share'));
    expect(mockNavigate).toHaveBeenCalledWith('/red-packets');

    // Empty memo & dust disabled path
    fireEvent.change(screen.getByTestId('red-packet-memo-input'), { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('red-packet-fee-dust-toggle'));
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    await waitFor(() => {
      expect(mockQueueCreate).toHaveBeenCalledTimes(2);
    });
    const lastCreateArg = mockQueueCreate.mock.calls[1]?.[0];
    expect(lastCreateArg?.feeDustFaucetId).toBeUndefined();
    expect(lastCreateArg?.feeDustPerSlot).toBeUndefined();
    expect(lastCreateArg?.memo).toBeUndefined();
  });

  it('hides fee-dust toggle for native token, validates slots & tiny amount, and redacts queue errors', async () => {
    const view = render(<CreateRedPacketScreen />);

    // Select native MIDEN token -> fee dust toggle hides
    fireEvent.change(screen.getByTestId('red-packet-token-select'), { target: { value: '0xmiden' } });
    expect(screen.queryByTestId('red-packet-fee-dust-toggle')).not.toBeInTheDocument();

    // Invalid slot count 0
    fireEvent.change(screen.getByTestId('red-packet-slots-input'), { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsInvalidSlotsError');

    // Amount smaller than slot count (0.000001 MIDEN = 1 base unit across 5 slots)
    fireEvent.change(screen.getByTestId('red-packet-slots-input'), { target: { value: '5' } });
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '0.000001' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsAmountTooSmallError');

    // Error redaction on queue rejection
    mockQueueCreate.mockRejectedValueOnce(new Error('failed https://bread.miden.xyz/claim#v=1&p=secret'));
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '5' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    await waitFor(() => {
      const err = screen.getByTestId('create-red-packet-error');
      expect(err).toHaveTextContent('[REDACTED]');
      expect(err).not.toHaveTextContent('p=secret');
    });

    // Non-Error rejection & empty balances -> redPacketsSelectTokenError
    mockQueueCreate.mockRejectedValueOnce('raw create fail');
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    await waitFor(() => {
      expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsCreateFailed');
    });

    view.unmount();
    mockBalances = [];
    mockNativeFeeFaucetId = undefined;
    render(<CreateRedPacketScreen />);
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsSelectTokenError');
  });

  it('uses wallet token metadata and refuses fractional slots or insufficient raw fee dust', () => {
    mockBalances = [
      { ...mockBalances[0]!, metadata: undefined, balanceBaseUnits: '50000000' },
      { ...mockBalances[1]!, metadata: undefined, balance: 0, balanceBaseUnits: '0' }
    ];
    render(<CreateRedPacketScreen />);

    expect(screen.getByRole('option', { name: /USDCx.*50/i })).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '3' } });
    fireEvent.change(screen.getByTestId('red-packet-slots-input'), { target: { value: '1.5' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsInvalidSlotsError');

    fireEvent.change(screen.getByTestId('red-packet-slots-input'), { target: { value: '1' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsInsufficientBalanceError');
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('MIDEN');
    expect(mockQueueCreate).not.toHaveBeenCalled();
  });

  it('ignores another form submission while the first packet is being prepared', async () => {
    let finish = () => {};
    mockQueueCreate.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = () =>
            resolve({
              txId: 'tx-1',
              packetRecord: {
                packId: 'pack-1',
                createdAtBlock: 100,
                slots: [{ index: 0, noteId: 'note-1', nullifier: 'nullifier-1', amount: '1000000' }]
              },
              shareUrls: ['https://example.invalid/claim#synthetic']
            });
        })
    );
    render(<CreateRedPacketScreen />);
    const amount = screen.getByTestId('red-packet-amount-input');
    fireEvent.change(amount, { target: { value: '3' } });
    fireEvent.change(screen.getByTestId('red-packet-slots-input'), { target: { value: '1' } });
    const form = amount.closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(mockQueueCreate).toHaveBeenCalledTimes(1);

    finish();
    expect(await screen.findByTestId('create-share-sheet')).toBeVisible();
  });

  it('resubmits the same gift with spending-limit authorization after a breach', async () => {
    const assessment = {
      accountId: '0x112233445566778899001122334455',
      usdAmount: 5_000_000n,
      revision: 'limit-revision',
      assessedAt: 100,
      breach: { spent: 8_000_000n, proposedTotal: 13_000_000n, limit: 10_000_000n, overBy: 3_000_000n, resetAt: 200 }
    };
    mockQueueCreate.mockRejectedValueOnce(new SpendingLimitAuthorizationRequiredError(assessment));
    render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '5' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));

    fireEvent.click(await screen.findByRole('button', { name: 'Authorize spending' }));
    await waitFor(() => {
      expect(mockQueueCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          faucetId: '0xusdcx',
          totalAmount: 5_000_000n,
          spendingLimitAuthorization: expect.objectContaining({ kind: 'usd', id: 'authorization-1' })
        })
      );
    });
    expect(mockQueueCreate).toHaveBeenCalledTimes(2);
    expect(await screen.findByTestId('create-share-sheet')).toBeInTheDocument();
  });

  it('rejects insufficient active balance and insufficient native fee-dust balance before queueing', async () => {
    const viewInsufficient = render(<CreateRedPacketScreen />);

    // 100 USDCx > 50 USDCx available
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '100' } });
    fireEvent.change(screen.getByTestId('red-packet-slots-input'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsInsufficientBalanceError');
    expect(mockQueueCreate).not.toHaveBeenCalled();
    viewInsufficient.unmount();

    // 1 USDCx fits, but native MIDEN has only 100 base units (< 500 * 2 = 1000 fee dust)
    mockBalances = [
      mockBalances[0]!,
      {
        ...mockBalances[1]!,
        balance: 0.0001
      }
    ];
    const viewDust = render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('red-packet-slots-input'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsInsufficientBalanceError');
    expect(mockQueueCreate).not.toHaveBeenCalled();
    viewDust.unmount();

    // balanceBaseUnits path + missing nativeToken / custom network fallback + NaN balance fallback
    mockNetworkId = 'custom';
    mockBalances = [
      {
        tokenId: '0xusdcx',
        tokenSlug: 'USDCx',
        balance: 50,
        balanceBaseUnits: '50000000',
        metadata: { symbol: 'USDCx', decimals: 6, name: 'USDCx' },
        fiatPrice: 1,
        change24h: 0
      }
    ];
    const baseUnitsView = render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '1' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    await waitFor(() => {
      expect(mockQueueCreate).toHaveBeenCalledWith(expect.objectContaining({ network: 'testnet' }));
    });
    baseUnitsView.unmount();

    mockBalances = [
      {
        tokenId: '0xnan',
        tokenSlug: 'NAN',
        balance: Number.NaN,
        metadata: { symbol: 'NAN', decimals: 6, name: 'NanToken' },
        fiatPrice: 0,
        change24h: 0
      }
    ];
    const nanView = render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '1' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    await waitFor(() => {
      expect(mockQueueCreate).toHaveBeenCalledTimes(2);
    });
    nanView.unmount();

    mockQueueCreate.mockClear();
    mockNativeFeeFaucetId = '0xmiden';
    mockVerificationBaseFee = 25;
    mockBalances = [
      {
        tokenId: '0xusdcx',
        tokenSlug: 'USDCx',
        balance: 50,
        balanceBaseUnits: '50000000',
        metadata: { symbol: 'USDCx', decimals: 6, name: 'USDCx' },
        fiatPrice: 1,
        change24h: 0
      },
      {
        tokenId: '0xmiden',
        tokenSlug: 'MIDEN',
        balance: 100,
        balanceBaseUnits: '100000000',
        metadata: { symbol: 'MIDEN', decimals: 6, name: 'Miden' },
        fiatPrice: 1,
        change24h: 0
      }
    ];
    mockQueueCreate.mockResolvedValueOnce({
      txId: 'tx-dyn',
      packetRecord: { packId: 'pack-dyn', slots: [{ index: 0, amount: '1000000' }] },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=dyn']
    });
    const dynView = render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('red-packet-memo-input'), {
      target: { value: 'Happy Gift https://evil.example' }
    });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    await waitFor(() => {
      expect(mockQueueCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          feeDustPerSlot: 750n,
          memo: 'Happy Gift'
        })
      );
    });
    dynView.unmount();
  });

  it('withholds unscaled balance in token options and blocks create when selected token scale is unknown', async () => {
    mockBalances = [
      {
        tokenId: '0xunknown',
        tokenSlug: 'MYST',
        balance: 42,
        metadata: { symbol: 'Unknown', decimals: 6, name: 'Unknown', scaleIsUnknown: true } as never,
        fiatPrice: 0,
        change24h: 0
      }
    ];
    mockQueueCreate.mockClear();
    const unknownView = render(<CreateRedPacketScreen />);

    const option = screen.getByRole('option') as HTMLOptionElement;
    expect(option.textContent).not.toContain('42');

    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '1' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    expect(screen.getByTestId('create-red-packet-error')).toHaveTextContent('redPacketsSelectTokenError');
    expect(mockQueueCreate).not.toHaveBeenCalled();
    unknownView.unmount();

    mockBalances = [
      {
        tokenId: '0xtst',
        tokenSlug: 'TST',
        balance: 5,
        balanceBaseUnits: '500000000',
        metadata: { symbol: 'TST', decimals: 8, name: 'TestToken' },
        fiatPrice: 0,
        change24h: 0
      },
      {
        tokenId: '0xmiden',
        tokenSlug: 'MIDEN',
        balance: 0.0001,
        metadata: { symbol: 'Unknown', decimals: 6, name: 'Unknown', scaleIsUnknown: true } as never,
        fiatPrice: 0,
        change24h: 0
      }
    ];
    mockQueueCreate.mockResolvedValueOnce({
      txId: 'tx-unscaled-fee',
      packetRecord: { packId: 'pack-unscaled-fee', slots: [{ index: 0, amount: '100000000' }] },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=uf']
    });
    render(<CreateRedPacketScreen />);
    fireEvent.change(screen.getByTestId('red-packet-amount-input'), { target: { value: '1' } });
    fireEvent.click(screen.getByTestId('create-red-packet-submit'));
    await waitFor(() => {
      expect(mockQueueCreate).toHaveBeenCalledWith(expect.objectContaining({ faucetId: '0xtst' }));
    });
  });
});
