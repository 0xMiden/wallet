/* eslint-disable import/first */
import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({ navigate: (to: string) => mockNavigate(to) }));

const mockIntercomRequest = jest.fn();
jest.mock('lib/store', () => ({
  getIntercom: () => ({ request: (...args: unknown[]) => mockIntercomRequest(...args) })
}));

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  RpcClient: jest.fn(() => ({}))
}));

jest.mock('lib/miden-chain/constants', () => ({
  getRpcEndpoint: jest.fn(() => 'https://rpc.testnet.miden.io')
}));

const mockUnstageIMessagePacket = jest.fn<Promise<void>, [string]>(async () => undefined);
jest.mock('lib/miden/claim-links/share', () => ({
  unstageIMessagePacket: (packId: string) => mockUnstageIMessagePacket(packId)
}));

const mockSyncClaimPacketStatuses = jest.fn();
jest.mock('lib/miden/claim-links/recovery', () => ({
  syncClaimPacketStatuses: (...args: unknown[]) => mockSyncClaimPacketStatuses(...args)
}));

const mockQueueReclaim = jest.fn<Promise<{ txId: string }>, [unknown]>(async () => ({ txId: 'reclaim-1' }));
const mockGetClaimPacketSyncHeight = jest.fn<Promise<number>, []>(async () => 250);
jest.mock('lib/miden/claim-links/queue', () => ({
  getClaimPacketSyncHeight: () => mockGetClaimPacketSyncHeight(),
  queueReclaimRedPacketTransaction: (arg: unknown) => mockQueueReclaim(arg)
}));

const mockBuildShareUrls = jest.fn<string[], [unknown]>(() => ['https://bread.miden.xyz/claim#v=1&p=test']);
jest.mock('lib/miden/claim-links/lifecycle', () => ({
  buildShareUrlsForSecretBundle: (arg: unknown) => mockBuildShareUrls(arg)
}));

jest.mock('./ShareRedPacketSheet', () => ({
  ShareRedPacketSheet: ({ open, shareUrls }: { open: boolean; shareUrls: string[] }) =>
    open ? <div data-testid="mock-share-sheet">{shareUrls.join(',')}</div> : null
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
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  IconName: { Add: 'add', Download: 'download' }
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));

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
    mockSyncClaimPacketStatuses.mockResolvedValue(PACKETS);
  });

  it('retries a failed initial history load and shows the recovered packets', async () => {
    mockSyncClaimPacketStatuses.mockRejectedValueOnce(new Error('History unavailable'));
    render(<RedPacketsScreen />);

    expect(await screen.findByTestId('red-packets-error')).toHaveTextContent('History unavailable');
    const retry = screen.getByRole('button', { name: /^retry\b/i });
    expect(screen.queryByTestId('red-packets-empty')).not.toBeInTheDocument();
    fireEvent.click(retry);

    expect(await screen.findByTestId('packet-card-pack-sent-1')).toHaveTextContent('5 USDCx');
    expect(screen.queryByTestId('red-packets-error')).not.toBeInTheDocument();
  });

  it('unlocks Reclaim when Sent history is refreshed past the reclaim height', async () => {
    mockGetClaimPacketSyncHeight.mockResolvedValueOnce(199).mockResolvedValueOnce(250);
    render(<RedPacketsScreen />);

    expect(await screen.findByTestId('reclaim-locked-pack-sent-1')).toBeInTheDocument();
    expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^refresh\b/i }));

    expect(await screen.findByTestId('reclaim-packet-pack-sent-1')).toBeEnabled();
    expect(screen.queryByTestId('reclaim-locked-pack-sent-1')).not.toBeInTheDocument();
  });

  it('lists sent & received packets, loads Vault secret for Share, and submits permissionless Reclaim', async () => {
    render(<RedPacketsScreen />);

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

  it('handles missing Vault secrets, offline SDK, reclaim/load errors gracefully', async () => {
    mockGetClaimPacketSyncHeight.mockReset().mockResolvedValue(250);
    mockUnstageIMessagePacket.mockClear();
    mockGetClaimPacketSyncHeight.mockResolvedValueOnce(0);
    const offlineView = render(<RedPacketsScreen />);
    await waitFor(() => expect(screen.getByTestId('share-packet-pack-sent-1')).toBeInTheDocument());
    expect(screen.queryByTestId('reclaim-packet-pack-sent-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('reclaim-locked-pack-sent-1')).toHaveTextContent('redPacketsReclaimLockedUntil');
    expect(mockUnstageIMessagePacket).toHaveBeenCalledWith('pack-sent-1');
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
});
