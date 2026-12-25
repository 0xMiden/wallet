/* eslint-disable import/first */
import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({ navigate: (to: string) => mockNavigate(to), useLocation: () => ({ search: '' }) }));

const mockIntercomRequest = jest.fn();
jest.mock('lib/store', () => ({
  getIntercom: () => ({ request: (...args: unknown[]) => mockIntercomRequest(...args) })
}));

const mockCreateClaimHistorySpentLookup = jest.fn();
const mockListClaimablePacketSlotIndices = jest.fn(async (..._args: unknown[]) => [1]);
jest.mock('lib/miden/claim-links/transport', () => ({
  createClaimHistorySpentLookup: (network: string) => mockCreateClaimHistorySpentLookup(network),
  listClaimablePacketSlotIndices: (...args: unknown[]) => mockListClaimablePacketSlotIndices(...args)
}));

const mockUnstageIMessagePacket = jest.fn<Promise<boolean>, [string]>(async () => true);
jest.mock('lib/miden/claim-links/share', () => ({
  unstageIMessagePacket: (packId: string) => mockUnstageIMessagePacket(packId)
}));

const mockReconcileStoredClaimPackets = jest.fn<Promise<IClaimPacketRecord[]>, []>();
const mockSyncClaimPacketStatuses = jest.fn();
jest.mock('lib/miden/claim-links/recovery', () => ({
  reconcileStoredClaimPackets: () => mockReconcileStoredClaimPackets(),
  syncClaimPacketStatuses: (...args: unknown[]) => mockSyncClaimPacketStatuses(...args)
}));

const mockQueueReclaim = jest.fn<Promise<{ txId: string }>, [unknown]>(async () => ({ txId: 'reclaim-1' }));
const mockGetClaimPacketSyncHeight = jest.fn<Promise<number>, []>(async () => 250);
jest.mock('lib/miden/claim-links/queue', () => ({
  getClaimPacketSyncHeight: () => mockGetClaimPacketSyncHeight(),
  listPendingRedPacketReclaimPackIds: jest.fn(async () => new Set<string>()),
  queueReclaimRedPacketTransaction: (arg: unknown) => mockQueueReclaim(arg)
}));

let mockNotifyPendingReclaims: (ids: Set<string>) => void;
let mockNotifyStoredPackets: ((packets: IClaimPacketRecord[]) => void) | undefined;
jest.mock('lib/dexie-live-query', () => ({
  subscribeToLiveQuery: (query: unknown, observer: { next: (value: unknown) => void }) => {
    const queueMock = jest.requireMock('lib/miden/claim-links/queue') as {
      listPendingRedPacketReclaimPackIds: unknown;
    };
    if (query === queueMock.listPendingRedPacketReclaimPackIds) {
      mockNotifyPendingReclaims = observer.next as (ids: Set<string>) => void;
    } else {
      mockNotifyStoredPackets = observer.next as (packets: IClaimPacketRecord[]) => void;
    }
    return () => {};
  }
}));

const mockBuildShareUrls = jest.fn<string[], [unknown]>(() => ['https://bread.miden.xyz/claim#v=1&p=test']);
jest.mock('lib/miden/claim-links/lifecycle', () => ({
  buildShareUrlsForSecretBundle: (arg: unknown) => mockBuildShareUrls(arg)
}));

jest.mock('./ShareRedPacketSheet', () => ({
  ShareRedPacketSheet: ({
    open,
    shareUrls,
    availableSlotIndices,
    amount,
    decimals,
    symbol
  }: {
    open: boolean;
    shareUrls: string[];
    availableSlotIndices?: readonly number[];
    amount?: bigint;
    decimals?: number;
    symbol?: string;
  }) =>
    open ? (
      <div
        data-testid="mock-share-sheet"
        data-available-gifts={availableSlotIndices?.join(',')}
        data-amount={amount?.toString() ?? ''}
        data-decimals={decimals === undefined ? '' : String(decimals)}
        data-symbol={symbol ?? ''}
      >
        {shareUrls.join(',')}
      </div>
    ) : null
}));

jest.mock('components/ui/SubPageLayout', () => ({
  SubPageLayout: ({ children, title }: { children: React.ReactNode; title: string }) => (
    <div>
      <h1>{title}</h1>
      {children}
    </div>
  )
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name, fill }: { name: string; fill?: string }) => <span data-icon={name} data-fill={fill} />,
  IconName: { Add: 'add', Download: 'download', Lock: 'lock', Send: 'send', Share: 'share', Time: 'time' }
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));

jest.mock('lib/miden/front', () => ({
  useNetwork: () => ({ id: 'testnet' }),
  useAllTokensBaseMetadata: () => ({
    '0xtst': { decimals: 8, symbol: 'TST', name: 'Test Token' },
    '0xunknown': { decimals: 6, symbol: 'Unknown', name: 'Unknown', scaleIsUnknown: true }
  })
}));

jest.mock('app/hooks/useNativeFeeFaucetId', () => () => '0xmiden');

jest.mock('@capacitor/app', () => ({}));

const mockHapticSelection = jest.fn();
jest.mock('lib/mobile/haptics', () => ({
  ...jest.requireActual('lib/mobile/haptics'),
  hapticSelection: () => mockHapticSelection()
}));

import { PageActiveContext } from 'app/layouts/page-active';
import type { IClaimPacketRecord } from 'lib/miden/claim-links/types';
import { WalletMessageType } from 'lib/shared/types';

import { RedPacketsScreen } from './RedPacketsScreen';

const PACKETS: IClaimPacketRecord[] = [
  {
    packId: 'pack-sent-1',
    role: 'sent',
    mode: 'group',
    network: 'testnet',
    senderAccountId: '0x11',
    faucetId: '0x22',
    totalAmount: '5000000',
    slotCount: 2,
    createdAtBlock: 100,
    reclaimHeight: 200,
    createdAt: 1,
    updatedAt: 1,
    memo: 'Lunch',
    displaySymbol: 'USDCx',
    displayDecimals: 6,
    slots: [
      {
        index: 0,
        noteId: '0xn0',
        nullifier: '0xnu0',
        serialHex: '0x1',
        digestHex: '0x2',
        tag: 1,
        amount: '2500000',
        status: 'claimed'
      },
      {
        index: 1,
        noteId: '0xn1',
        nullifier: '0xnu1',
        serialHex: '0x3',
        digestHex: '0x4',
        tag: 2,
        amount: '2500000',
        status: 'expired'
      }
    ]
  },
  {
    packId: 'pack-rx-1',
    role: 'claimed',
    mode: 'individual',
    network: 'testnet',
    senderAccountId: '0x33',
    faucetId: '0x22',
    totalAmount: '1000000',
    slotCount: 1,
    createdAtBlock: 150,
    reclaimHeight: 400,
    createdAt: 2,
    updatedAt: 2,
    displaySymbol: 'MIDEN',
    displayDecimals: 6,
    slots: [
      {
        index: 0,
        noteId: '0xn2',
        nullifier: '0xnu2',
        serialHex: '0x5',
        digestHex: '0x6',
        tag: 3,
        amount: '1000000',
        status: 'claimed'
      }
    ]
  }
];

describe('RedPacketsScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockNotifyStoredPackets = undefined;
    mockReconcileStoredClaimPackets.mockReset().mockResolvedValue([]);
    mockSyncClaimPacketStatuses.mockResolvedValue(PACKETS);
  });

  it('shows a pending received claim without presenting its tentative gift amount', async () => {
    const packet = PACKETS[1]!;
    const pendingPacket: IClaimPacketRecord = {
      ...packet,
      mode: 'group',
      slotCount: 3,
      totalAmount: '7000000',
      slots: [{ ...packet.slots[0]!, amount: '7000000', status: 'pending', txId: 'tx-pending-claim' }]
    };
    mockReconcileStoredClaimPackets.mockResolvedValue([pendingPacket]);
    mockSyncClaimPacketStatuses.mockResolvedValue([pendingPacket]);

    render(<RedPacketsScreen />);
    fireEvent.click(screen.getByTestId('red-packets-tab-received'));

    const card = await screen.findByTestId('packet-card-pack-rx-1');
    expect(card).toHaveTextContent('pending:');
    expect(card).not.toHaveTextContent(/7\s*MIDEN/);
  });

  it('refreshes reclaim availability while the screen is open', async () => {
    jest.useFakeTimers();
    try {
      mockReconcileStoredClaimPackets.mockResolvedValue(PACKETS);
      mockGetClaimPacketSyncHeight.mockResolvedValueOnce(150).mockResolvedValueOnce(250);
      render(<RedPacketsScreen />);

      await screen.findByTestId('packet-card-pack-sent-1');
      expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).not.toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).toBeInTheDocument();
      expect(mockUnstageIMessagePacket).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('pauses polling while covered by a slide and refreshes when revealed', async () => {
    jest.useFakeTimers();
    try {
      const renderPage = (active: boolean) => (
        <PageActiveContext.Provider value={active}>
          <RedPacketsScreen />
        </PageActiveContext.Provider>
      );
      const { rerender } = render(renderPage(true));
      await screen.findByTestId('packet-card-pack-sent-1');
      expect(mockGetClaimPacketSyncHeight).toHaveBeenCalledTimes(1);

      rerender(renderPage(false));
      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      expect(mockGetClaimPacketSyncHeight).toHaveBeenCalledTimes(1);

      rerender(renderPage(true));
      await waitFor(() => expect(mockGetClaimPacketSyncHeight).toHaveBeenCalledTimes(2));
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows stored packets before chain reads and shares a refresh already in flight', async () => {
    let finishHeight = (_height: number) => {};
    const height = new Promise<number>(resolve => {
      finishHeight = resolve;
    });
    let finishChain = (_packets: IClaimPacketRecord[]) => {};
    const chain = new Promise<IClaimPacketRecord[]>(resolve => {
      finishChain = resolve;
    });
    mockReconcileStoredClaimPackets.mockResolvedValueOnce(PACKETS);
    mockGetClaimPacketSyncHeight.mockReturnValueOnce(height);
    mockSyncClaimPacketStatuses.mockReturnValueOnce(chain);

    render(<RedPacketsScreen />);
    try {
      await waitFor(() => expect(mockGetClaimPacketSyncHeight).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId('packet-card-pack-sent-1')).toBeInTheDocument();
      expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).not.toBeInTheDocument();

      await act(async () => finishHeight(250));
      expect(screen.getByTestId('packet-card-pack-sent-1')).toBeInTheDocument();
      expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(1);
      expect(mockUnstageIMessagePacket).not.toHaveBeenCalled();

      await act(async () => fireEvent.click(screen.getByTestId('reclaim-packet-pack-sent-1')));
      expect(mockQueueReclaim).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHeight: 250 }));
      expect(mockGetClaimPacketSyncHeight).toHaveBeenCalledTimes(1);
      expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        finishHeight(250);
        finishChain(PACKETS);
      });
    }
    expect(mockUnstageIMessagePacket).not.toHaveBeenCalled();
  });

  it('lists sent & received packets, loads Vault secret for Share, and submits permissionless Reclaim', async () => {
    render(<RedPacketsScreen />);

    expect(screen.getByTestId('create-red-packet-btn').querySelector('[data-icon="add"]')).toHaveAttribute(
      'data-fill',
      'currentColor'
    );
    expect(screen.getByTestId('claim-red-packet-btn').querySelector('[data-icon="download"]')).toHaveAttribute(
      'data-fill',
      'currentColor'
    );

    await waitFor(() => {
      expect(screen.getByTestId('packet-card-pack-sent-1')).toHaveTextContent('5 USDCx');
    });

    // Switch tab to Received
    fireEvent.click(screen.getByTestId('red-packets-tab-received'));
    expect(screen.getByTestId('packet-card-pack-rx-1')).toHaveTextContent('1 MIDEN');
    fireEvent.click(screen.getByTestId('red-packets-tab-sent'));

    // Share packet fetches decrypted bundle via Intercom
    mockIntercomRequest.mockResolvedValueOnce({
      type: WalletMessageType.GetClaimPacketSecretResponse,
      bundle: { packId: 'pack-sent-1' }
    });
    fireEvent.click(screen.getByTestId('share-packet-pack-sent-1'));
    await waitFor(() => {
      expect(screen.getByTestId('mock-share-sheet')).toHaveTextContent('https://bread.miden.xyz/claim#v=1&p=test');
    });

    // Reclaim expired packet
    fireEvent.click(screen.getByTestId('reclaim-packet-pack-sent-1'));
    await waitFor(() => {
      expect(mockQueueReclaim).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: '0x11', currentBlockHeight: 250 })
      );
      expect(screen.getByTestId('red-packets-status')).toHaveTextContent('redPacketsReclaimSubmitted');
    });

    // CTAs navigate cleanly
    fireEvent.click(screen.getByTestId('create-red-packet-btn'));
    expect(mockNavigate).toHaveBeenCalledWith('/red-packets/create');
    fireEvent.click(screen.getByTestId('claim-red-packet-btn'));
    expect(mockNavigate).toHaveBeenCalledWith('/red-packets/claim');
  });

  it('offers only the original indices of gifts without a pending claim', async () => {
    const stored = PACKETS[0]!;
    const available = { ...stored.slots[1]!, status: 'unclaimed' } satisfies IClaimPacketRecord['slots'][number];
    const packet: IClaimPacketRecord = {
      ...stored,
      mode: 'individual',
      slots: [{ ...stored.slots[0]!, status: 'pending', txId: 'tx-queued-claim' }, available]
    };
    mockListClaimablePacketSlotIndices.mockResolvedValueOnce([0, 1]);
    mockReconcileStoredClaimPackets.mockResolvedValueOnce([packet]);
    mockSyncClaimPacketStatuses.mockResolvedValueOnce([packet]);
    mockBuildShareUrls.mockReturnValueOnce([
      'https://bread.miden.xyz/claim#v=1&p=first',
      'https://bread.miden.xyz/claim#v=1&p=second'
    ]);
    mockIntercomRequest.mockResolvedValueOnce({
      type: WalletMessageType.GetClaimPacketSecretResponse,
      bundle: { packId: packet.packId, mode: 'individual', amounts: ['2500000', '2500000'] }
    });

    render(<RedPacketsScreen />);
    fireEvent.click(await screen.findByTestId('share-packet-pack-sent-1'));

    expect(await screen.findByTestId('mock-share-sheet')).toHaveAttribute('data-available-gifts', '1');
    expect(mockListClaimablePacketSlotIndices).toHaveBeenCalledWith({ ...packet, slots: [available] });
  });

  it('keeps reclaim disabled while the packet has a pending reclaim', async () => {
    render(<RedPacketsScreen />);
    const button = await screen.findByTestId('reclaim-packet-pack-sent-1');
    expect(button).toBeEnabled();

    act(() => mockNotifyPendingReclaims(new Set(['pack-sent-1'])));
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(mockQueueReclaim).not.toHaveBeenCalled();

    act(() => mockNotifyPendingReclaims(new Set()));
    expect(button).toBeEnabled();
  });

  it('keeps a reclaimable gift staged until it is spent', async () => {
    render(<RedPacketsScreen />);
    const share = await screen.findByTestId('share-packet-pack-sent-1');
    mockIntercomRequest.mockResolvedValueOnce({
      type: WalletMessageType.GetClaimPacketSecretResponse,
      bundle: { packId: 'pack-sent-1' }
    });
    fireEvent.click(share);
    await screen.findByTestId('mock-share-sheet');
    expect(mockUnstageIMessagePacket).not.toHaveBeenCalled();

    const packet = PACKETS[0]!;
    const reclaimed: IClaimPacketRecord = {
      ...packet,
      slots: packet.slots.map(slot => (slot.status === 'expired' ? { ...slot, status: 'reclaimed' } : slot))
    };
    mockReconcileStoredClaimPackets.mockResolvedValue([reclaimed]);
    mockSyncClaimPacketStatuses.mockResolvedValue([reclaimed]);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(screen.getByTestId('packet-card-pack-sent-1')).toBeInTheDocument();
    expect(screen.queryByTestId('share-packet-pack-sent-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mock-share-sheet')).not.toBeInTheDocument();
    expect(mockUnstageIMessagePacket).toHaveBeenCalledTimes(1);
    expect(mockUnstageIMessagePacket).toHaveBeenCalledWith('pack-sent-1');
  });

  it('handles missing Vault secrets, offline SDK, reclaim/load errors gracefully', async () => {
    mockGetClaimPacketSyncHeight.mockReset().mockResolvedValue(250);
    mockUnstageIMessagePacket.mockClear();
    mockGetClaimPacketSyncHeight.mockResolvedValueOnce(0);
    const offlineView = render(<RedPacketsScreen />);
    await waitFor(() => expect(screen.getByTestId('share-packet-pack-sent-1')).toBeInTheDocument());
    expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('reclaim-locked-pack-sent-1')).toHaveTextContent('redPacketsReclaimLockedUntil');
    expect(mockUnstageIMessagePacket).not.toHaveBeenCalled();
    offlineView.unmount();

    const online = render(<RedPacketsScreen />);
    await waitFor(() => expect(screen.getByTestId('reclaim-packet-pack-sent-1')).toBeInTheDocument());

    mockIntercomRequest.mockRejectedValueOnce(new Error('ipc down https://bread.miden.xyz/claim#v=1&p=secret'));
    fireEvent.click(online.getAllByTestId('share-packet-pack-sent-1')[0]!);
    await waitFor(() => {
      expect(screen.getByTestId('red-packets-error')).toHaveTextContent('[REDACTED]');
    });

    mockIntercomRequest.mockResolvedValueOnce({ type: WalletMessageType.GetClaimPacketSecretResponse, bundle: null });
    fireEvent.click(online.getAllByTestId('share-packet-pack-sent-1')[0]!);
    await waitFor(() =>
      expect(screen.getByTestId('red-packets-error')).toHaveTextContent('redPacketsSecretUnavailable')
    );

    mockQueueReclaim.mockRejectedValueOnce(new Error('reclaim failed'));
    fireEvent.click(screen.getAllByTestId('reclaim-packet-pack-sent-1')[0]!);
    await waitFor(() => expect(screen.getByTestId('red-packets-error')).toHaveTextContent('reclaim failed'));

    mockQueueReclaim.mockRejectedValueOnce('reclaim non-error');
    fireEvent.click(screen.getAllByTestId('reclaim-packet-pack-sent-1')[0]!);
    await waitFor(() => expect(screen.getByTestId('red-packets-error')).toHaveTextContent('redPacketsReclaimFailed'));

    mockSyncClaimPacketStatuses.mockRejectedValueOnce(new Error('db failed'));
    online.unmount();
    const dbErrView = render(<RedPacketsScreen />);
    await waitFor(() => expect(screen.getAllByTestId('red-packets-error').length).toBeGreaterThanOrEqual(1));
    dbErrView.unmount();

    // Additional fallback branches: missing decimals/symbol, reclaimHeight=0, non-Error throws, empty claimed tab
    mockSyncClaimPacketStatuses.mockResolvedValueOnce([
      {
        ...PACKETS[0]!,
        packId: 'pack-bare',
        mode: 'individual',
        reclaimHeight: 0,
        memo: undefined,
        displaySymbol: undefined,
        displayDecimals: undefined
      }
    ]);
    mockIntercomRequest.mockRejectedValueOnce('ipc non-error');
    const bareView = render(<RedPacketsScreen />);
    await waitFor(() =>
      expect(bareView.getByTestId('packet-card-pack-bare')).toHaveTextContent('redPacketsUnknownToken')
    );
    fireEvent.click(bareView.getByTestId('share-packet-pack-bare'));
    await waitFor(() => expect(bareView.getAllByTestId('red-packets-error').length).toBeGreaterThanOrEqual(1));

    mockIntercomRequest.mockResolvedValueOnce({
      type: WalletMessageType.GetClaimPacketSecretResponse,
      bundle: { packId: 'pack-bare' }
    });
    fireEvent.click(bareView.getByTestId('share-packet-pack-bare'));
    await waitFor(() =>
      expect(bareView.getByTestId('mock-share-sheet')).toHaveTextContent('https://bread.miden.xyz/claim#v=1&p=test')
    );

    fireEvent.click(bareView.getByTestId('red-packets-tab-received'));
    expect(bareView.getByTestId('red-packets-empty')).toBeInTheDocument();
    bareView.unmount();

    mockSyncClaimPacketStatuses.mockRejectedValueOnce('load non-error');
    render(<RedPacketsScreen />);
    await waitFor(() => expect(screen.getAllByTestId('red-packets-error').length).toBeGreaterThanOrEqual(1));

    // Phishing URL in persisted memo is sanitized before display
    mockSyncClaimPacketStatuses.mockResolvedValueOnce([
      {
        ...PACKETS[0]!,
        packId: 'pack-sanitized',
        memo: 'Gift https://evil.test'
      }
    ]);
    const sanitizedView = render(<RedPacketsScreen />);
    await waitFor(() => expect(sanitizedView.getByTestId('packet-card-pack-sanitized')).toHaveTextContent('"Gift"'));
    expect(sanitizedView.getByTestId('packet-card-pack-sanitized')).not.toHaveTextContent('https://evil.test');
    sanitizedView.unmount();
  });

  it('clears a load error after automatic refresh succeeds', async () => {
    jest.useFakeTimers();
    try {
      mockReconcileStoredClaimPackets.mockResolvedValue(PACKETS);
      mockSyncClaimPacketStatuses.mockRejectedValueOnce(new Error('rpc sync error'));
      render(<RedPacketsScreen />);

      expect(await screen.findByTestId('red-packets-error')).toHaveTextContent('rpc sync error');
      expect(screen.getByTestId('packet-card-pack-sent-1')).toBeInTheDocument();
      expect(mockCreateClaimHistorySpentLookup).toHaveBeenCalledWith('testnet');
      expect(mockUnstageIMessagePacket).not.toHaveBeenCalled();
      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('red-packets-error')).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops a pending refresh from starting chain work after leaving', async () => {
    jest.useFakeTimers();
    try {
      let finishStorage = (_packets: IClaimPacketRecord[]) => {};
      mockReconcileStoredClaimPackets.mockReturnValueOnce(
        new Promise(resolve => {
          finishStorage = resolve;
        })
      );
      const { unmount } = render(<RedPacketsScreen />);
      expect(mockReconcileStoredClaimPackets).toHaveBeenCalledTimes(1);
      unmount();
      await act(async () => {
        finishStorage(PACKETS);
        jest.advanceTimersByTime(30_000);
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(mockReconcileStoredClaimPackets).toHaveBeenCalledTimes(1);
      expect(mockGetClaimPacketSyncHeight).not.toHaveBeenCalled();
      expect(mockSyncClaimPacketStatuses).not.toHaveBeenCalled();
      expect(mockUnstageIMessagePacket).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('resolves restored 8-decimal packet scale and withholds unknown-scale amounts', async () => {
    mockSyncClaimPacketStatuses.mockResolvedValueOnce([
      {
        ...PACKETS[0]!,
        packId: 'pack-restored-8dec',
        faucetId: '0xtst',
        totalAmount: '100000000',
        displaySymbol: 'TST',
        displayDecimals: undefined
      },
      {
        ...PACKETS[0]!,
        packId: 'pack-unknown-scale',
        faucetId: '0xunknown',
        totalAmount: '5000000',
        displaySymbol: 'MYST',
        displayDecimals: undefined
      }
    ]);
    const scaleView = render(<RedPacketsScreen />);
    await waitFor(() => expect(scaleView.getByTestId('packet-card-pack-restored-8dec')).toHaveTextContent('1 TST'));
    expect(scaleView.getByTestId('packet-card-pack-restored-8dec')).not.toHaveTextContent('100 TST');
    const unknownCard = scaleView.getByTestId('packet-card-pack-unknown-scale');
    expect(unknownCard).toHaveTextContent('MYST');
    expect(unknownCard).not.toHaveTextContent('5 MYST');

    mockIntercomRequest.mockResolvedValueOnce({
      type: WalletMessageType.GetClaimPacketSecretResponse,
      bundle: { packId: 'pack-unknown-scale' }
    });
    fireEvent.click(scaleView.getByTestId('share-packet-pack-unknown-scale'));
    await waitFor(() => {
      const sheet = scaleView.getByTestId('mock-share-sheet');
      expect(sheet).toHaveAttribute('data-amount', '');
      expect(sheet).toHaveAttribute('data-decimals', '');
      expect(sheet).toHaveAttribute('data-symbol', 'MYST');
    });
    scaleView.unmount();
  });

  it('uses shared SegmentedControl with packet tint, keyboard navigation, haptics, badges, and semantic paper CTA ink', async () => {
    const view = render(
      <PageActiveContext.Provider value={true}>
        <RedPacketsScreen />
      </PageActiveContext.Provider>
    );

    const createBtn = await screen.findByTestId('create-red-packet-btn');
    expect(createBtn).toHaveClass('text-packet-paper-ink');
    expect(createBtn.className).not.toContain('text-[#8f2018]');

    const tabGroup = screen.getByRole('radiogroup', { name: 'redPacketsTitle:{}' });
    expect(tabGroup).toHaveClass('grid', 'w-full');

    const sentTab = screen.getByTestId('red-packets-tab-sent');
    const receivedTab = screen.getByTestId('red-packets-tab-received');
    expect(sentTab).toHaveAttribute('role', 'radio');
    expect(receivedTab).toHaveAttribute('role', 'radio');
    expect(sentTab).toHaveClass('h-11', 'text-accent-packet-ink');
    expect(sentTab).toHaveAttribute('aria-checked', 'true');
    expect(receivedTab).toHaveAttribute('aria-checked', 'false');
    expect(sentTab).toHaveAttribute('aria-label', 'redPacketsTabSent:{} 1');
    expect(receivedTab).toHaveAttribute('aria-label', 'redPacketsTabReceived:{} 1');
    expect(screen.getAllByTestId('segmented-control-badge').map(node => node.textContent)).toEqual(['1', '1']);

    mockHapticSelection.mockClear();
    sentTab.focus();
    fireEvent.keyDown(tabGroup, { key: 'ArrowRight' });
    expect(receivedTab).toHaveAttribute('aria-checked', 'true');
    expect(receivedTab).toHaveClass('text-accent-packet-ink');
    expect(sentTab).toHaveAttribute('aria-checked', 'false');
    expect(mockHapticSelection).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(tabGroup, { key: 'ArrowLeft' });
    expect(sentTab).toHaveAttribute('aria-checked', 'true');
    expect(mockHapticSelection).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(tabGroup, { key: 'End' });
    expect(receivedTab).toHaveAttribute('aria-checked', 'true');
    expect(mockHapticSelection).toHaveBeenCalledTimes(3);

    fireEvent.keyDown(tabGroup, { key: 'Home' });
    expect(sentTab).toHaveAttribute('aria-checked', 'true');
    expect(mockHapticSelection).toHaveBeenCalledTimes(4);
    view.unmount();

    mockSyncClaimPacketStatuses.mockResolvedValueOnce([]);
    render(
      <PageActiveContext.Provider value={true}>
        <RedPacketsScreen />
      </PageActiveContext.Provider>
    );
    const emptySentTab = await screen.findByTestId('red-packets-tab-sent');
    expect(emptySentTab).not.toHaveAttribute('aria-label');
    expect(screen.queryAllByTestId('segmented-control-badge')).toHaveLength(0);
  });

  it('refreshes packets immediately when a packId leaves pendingReclaimIds', async () => {
    render(<RedPacketsScreen />);
    await screen.findByTestId('reclaim-packet-pack-sent-1');
    expect(mockReconcileStoredClaimPackets).toHaveBeenCalledTimes(1);

    act(() => mockNotifyPendingReclaims(new Set(['pack-sent-1'])));
    expect(mockReconcileStoredClaimPackets).toHaveBeenCalledTimes(1);

    const reclaimed: IClaimPacketRecord = {
      ...PACKETS[0]!,
      slots: PACKETS[0]!.slots.map(slot => (slot.status === 'expired' ? { ...slot, status: 'reclaimed' } : slot))
    };
    mockReconcileStoredClaimPackets.mockResolvedValue([reclaimed]);
    mockSyncClaimPacketStatuses.mockResolvedValue([reclaimed]);

    await act(async () => mockNotifyPendingReclaims(new Set()));

    await waitFor(() => expect(mockReconcileStoredClaimPackets).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).not.toBeInTheDocument();
  });

  it('runs one follow-up refresh pass when requested during an in-flight refresh', async () => {
    let finishFirst = (_packets: IClaimPacketRecord[]) => {};
    mockSyncClaimPacketStatuses
      .mockReturnValueOnce(
        new Promise<IClaimPacketRecord[]>(resolve => {
          finishFirst = resolve;
        })
      )
      .mockResolvedValueOnce([
        {
          ...PACKETS[0]!,
          slots: PACKETS[0]!.slots.map(slot => ({ ...slot, status: 'reclaimed' }))
        }
      ]);

    render(<RedPacketsScreen />);
    await waitFor(() => expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(1));

    act(() => mockNotifyPendingReclaims(new Set(['pack-sent-1'])));
    act(() => mockNotifyPendingReclaims(new Set()));
    expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(1);

    await act(async () => finishFirst(PACKETS));

    await waitFor(() => expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).not.toBeInTheDocument();
  });

  it('refreshes packets when reclaim fails so persisted spent slots clear stale UI', async () => {
    mockReconcileStoredClaimPackets.mockResolvedValue(PACKETS);
    render(<RedPacketsScreen />);
    const button = await screen.findByTestId('reclaim-packet-pack-sent-1');
    expect(mockReconcileStoredClaimPackets).toHaveBeenCalledTimes(1);

    const spentPacket: IClaimPacketRecord = {
      ...PACKETS[0]!,
      slots: PACKETS[0]!.slots.map(slot => (slot.status === 'expired' ? { ...slot, status: 'claimed' } : slot))
    };
    mockReconcileStoredClaimPackets.mockResolvedValue([spentPacket]);
    mockSyncClaimPacketStatuses.mockResolvedValue([spentPacket]);
    mockQueueReclaim.mockRejectedValueOnce(new Error('No unclaimed Red Packet slots left to reclaim'));

    await act(async () => {
      fireEvent.click(button);
    });

    await waitFor(() => expect(screen.getByTestId('red-packets-error')).toBeInTheDocument());
    await waitFor(() => expect(mockReconcileStoredClaimPackets).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).not.toBeInTheDocument();
  });

  it('updates packets from local claimPackets liveQuery without triggering RPC sync', async () => {
    render(<RedPacketsScreen />);
    await screen.findByTestId('packet-card-pack-sent-1');
    expect(mockGetClaimPacketSyncHeight).toHaveBeenCalledTimes(1);
    expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(1);

    expect(mockNotifyStoredPackets).toBeDefined();
    const reclaimed: IClaimPacketRecord = {
      ...PACKETS[0]!,
      slots: PACKETS[0]!.slots.map(slot => ({ ...slot, status: 'reclaimed' }))
    };
    act(() => mockNotifyStoredPackets?.([reclaimed]));

    expect(screen.getByTestId('packet-card-pack-sent-1')).toHaveTextContent('reclaimed:{}');
    expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).not.toBeInTheDocument();
    expect(mockGetClaimPacketSyncHeight).toHaveBeenCalledTimes(1);
    expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(1);
  });

  it('shows reclaimed subtitle and hides ProgressMeter when all sent slots are reclaimed', async () => {
    const allReclaimed: IClaimPacketRecord = {
      ...PACKETS[0]!,
      slots: PACKETS[0]!.slots.map(slot => ({ ...slot, status: 'reclaimed' }))
    };
    mockReconcileStoredClaimPackets.mockResolvedValue([allReclaimed]);
    mockSyncClaimPacketStatuses.mockResolvedValue([allReclaimed]);

    render(<RedPacketsScreen />);
    const card = await screen.findByTestId('packet-card-pack-sent-1');
    expect(card).toHaveTextContent('reclaimed:{}');
    expect(card.querySelector('[role="progressbar"]')).toBeNull();
  });

  it('shows claimed and reclaimed counts with ProgressMeter when sent slots are partially reclaimed', async () => {
    const partialReclaimed: IClaimPacketRecord = {
      ...PACKETS[0]!,
      slots: [
        { ...PACKETS[0]!.slots[0]!, status: 'claimed' },
        { ...PACKETS[0]!.slots[1]!, status: 'reclaimed' }
      ]
    };
    mockReconcileStoredClaimPackets.mockResolvedValue([partialReclaimed]);
    mockSyncClaimPacketStatuses.mockResolvedValue([partialReclaimed]);

    render(<RedPacketsScreen />);
    const card = await screen.findByTestId('packet-card-pack-sent-1');
    expect(card).toHaveTextContent('redPacketsProgressWithReclaimed:{"claimed":1,"total":2,"reclaimed":1}');
    expect(card.querySelector('[role="progressbar"]')).not.toBeNull();
  });

  it('does not overwrite a newer liveQuery snapshot with a stale resolving refresh', async () => {
    let finishChain = (_packets: IClaimPacketRecord[]) => {};
    mockReconcileStoredClaimPackets.mockResolvedValueOnce(PACKETS);
    mockSyncClaimPacketStatuses.mockReturnValueOnce(
      new Promise<IClaimPacketRecord[]>(resolve => {
        finishChain = resolve;
      })
    );

    render(<RedPacketsScreen />);
    await waitFor(() => expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(1));

    const inserted: IClaimPacketRecord = { ...PACKETS[0]!, packId: 'pack-live-inserted' };
    act(() => mockNotifyStoredPackets?.([inserted, ...PACKETS]));
    expect(screen.getByTestId('packet-card-pack-live-inserted')).toBeInTheDocument();

    await act(async () => finishChain(PACKETS));
    expect(screen.getByTestId('packet-card-pack-live-inserted')).toBeInTheDocument();
  });

  it('does not queue a duplicate trailing RPC refresh for passive timer or visibility polls', async () => {
    jest.useFakeTimers();
    try {
      let finishFirst = (_packets: IClaimPacketRecord[]) => {};
      mockSyncClaimPacketStatuses.mockReturnValueOnce(
        new Promise<IClaimPacketRecord[]>(resolve => {
          finishFirst = resolve;
        })
      );

      render(<RedPacketsScreen />);
      await waitFor(() => expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(1));

      await act(async () => {
        jest.advanceTimersByTime(30_000);
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => finishFirst(PACKETS));
      await act(async () => {
        for (let i = 0; i < 6; i++) {
          await Promise.resolve();
        }
      });

      expect(mockReconcileStoredClaimPackets).toHaveBeenCalledTimes(1);
      expect(mockSyncClaimPacketStatuses).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('hides Reclaim when the only remaining sent slot is a pending self-claim carrying txId', async () => {
    const selfClaimPending: IClaimPacketRecord = {
      ...PACKETS[0]!,
      packId: 'pack-self-claim-btn',
      slots: [
        { ...PACKETS[0]!.slots[0]!, status: 'claimed' },
        { ...PACKETS[0]!.slots[1]!, status: 'pending', txId: 'local-self-claim' }
      ]
    };
    const creationPending: IClaimPacketRecord = {
      ...PACKETS[0]!,
      packId: 'pack-creation-pending-btn',
      slots: [{ ...PACKETS[0]!.slots[0]!, status: 'pending', txId: undefined }]
    };
    mockReconcileStoredClaimPackets.mockResolvedValue([selfClaimPending, creationPending]);
    mockSyncClaimPacketStatuses.mockResolvedValue([selfClaimPending, creationPending]);

    render(<RedPacketsScreen />);
    await screen.findByTestId('packet-card-pack-self-claim-btn');
    expect(screen.queryByTestId('reclaim-packet-pack-self-claim-btn')).toBeNull();
    expect(screen.getByTestId('reclaim-packet-pack-creation-pending-btn')).toBeInTheDocument();
  });

  it('hides reclaim-locked banner when the only remaining sent slot is a pending self-claim carrying txId', async () => {
    mockGetClaimPacketSyncHeight.mockResolvedValueOnce(50);
    const selfClaimLocked: IClaimPacketRecord = {
      ...PACKETS[0]!,
      packId: 'pack-self-claim-locked',
      reclaimHeight: 200,
      slots: [
        { ...PACKETS[0]!.slots[0]!, status: 'claimed' },
        { ...PACKETS[0]!.slots[1]!, status: 'pending', txId: 'local-self-claim' }
      ]
    };
    const creationLocked: IClaimPacketRecord = {
      ...PACKETS[0]!,
      packId: 'pack-creation-locked',
      reclaimHeight: 200,
      slots: [{ ...PACKETS[0]!.slots[0]!, status: 'pending', txId: undefined }]
    };
    mockReconcileStoredClaimPackets.mockResolvedValue([selfClaimLocked, creationLocked]);
    mockSyncClaimPacketStatuses.mockResolvedValue([selfClaimLocked, creationLocked]);

    render(<RedPacketsScreen />);
    await screen.findByTestId('packet-card-pack-self-claim-locked');
    expect(screen.queryByTestId('reclaim-locked-pack-self-claim-locked')).toBeNull();
    expect(screen.getByTestId('reclaim-locked-pack-creation-locked')).toBeInTheDocument();
  });
});
