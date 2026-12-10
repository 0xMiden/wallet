/* eslint-disable import/first */
import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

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
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: '0x112233445566778899001122334455' }),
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

jest.mock('./ShareRedPacketSheet', () => ({
  ShareRedPacketSheet: ({
    open,
    shareUrls,
    amount,
    decimals,
    onOpenChange
  }: {
    open: boolean;
    shareUrls: string[];
    amount?: bigint;
    decimals?: number;
    onOpenChange: (o: boolean) => void;
  }) =>
    open ? (
      <div data-testid="create-share-sheet" data-amount={amount?.toString() ?? ''} data-decimals={decimals ?? ''}>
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

describe('CreateRedPacketScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockNativeFeeFaucetId = '0xmiden';
    mockVerificationBaseFee = null;
    mockNetworkId = 'testnet';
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
      packetRecord: { packId: 'pack-1' },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=created']
    });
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
      packetRecord: { packId: 'pack-dyn' },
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
      packetRecord: { packId: 'pack-unscaled-fee' },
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
