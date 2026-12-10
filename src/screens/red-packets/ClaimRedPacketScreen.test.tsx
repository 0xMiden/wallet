/* eslint-disable import/first */
import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({ navigate: (to: string) => mockNavigate(to) }));

let mockNetworkId = 'testnet';
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: '0xclaimer' }),
  useNetwork: () => ({ id: mockNetworkId, name: mockNetworkId })
}));

const mockQueueClaim = jest.fn();
const mockInspectAvailability = jest.fn(async (..._args: unknown[]) => ({
  state: 'available' as 'available' | 'already-claimed' | 'all-claimed' | 'expired',
  remainingSlots: 2,
  totalSlots: 2
}));
jest.mock('lib/miden/claim-links/queue', () => ({
  inspectClaimPacketAvailability: (...args: unknown[]) => mockInspectAvailability(...args),
  queueClaimRedPacketTransaction: (...args: unknown[]) => mockQueueClaim(...args)
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn()
}));

jest.mock('@capacitor/app', () => ({
  App: {
    addListener: jest.fn(async () => ({ remove: jest.fn(async () => undefined) })),
    getLaunchUrl: jest.fn(async () => undefined)
  }
}));

jest.mock('components/ui/SubPageLayout', () => ({
  SubPageLayout: ({ children, title, onBack }: { children: React.ReactNode; title: string; onBack?: () => void }) => (
    <div>
      {onBack && (
        <button type="button" onClick={onBack}>
          Back
        </button>
      )}
      <h1>{title}</h1>
      {children}
    </div>
  )
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));

import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketExpiredError,
  ClaimPacketSpentError
} from 'lib/miden/claim-links/errors';
import { encodeClaimLinkUrl } from 'lib/miden/claim-links/payload';
import {
  __resetPendingClaimLinksForTest,
  acceptClaimLink,
  getPendingClaimLink
} from 'lib/miden/claim-links/pending-claim';

import { ClaimRedPacketScreen } from './ClaimRedPacketScreen';

const claimLink = (createdAtBlock: number) =>
  encodeClaimLinkUrl({
    mode: 'group',
    network: 'testnet',
    slotCount: 3,
    slotIndex: 0,
    createdAtBlock,
    reclaimHeight: 500,
    senderAccountIdHex: '0x112233445566778899001122334455',
    faucetIdHex: '0x998877665544332211009988776655',
    feeDustFaucetIdHex: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    feeDustPerSlot: 200n,
    amounts: [1_000_000n, 1_000_000n, 1_000_000n],
    keyBytes: new Uint8Array(16).fill(0xcd),
    previewSymbol: 'USDCx',
    previewDecimals: 6,
    memo: 'Surprise!'
  });

const LINK = claimLink(100);

describe('ClaimRedPacketScreen', () => {
  beforeEach(() => {
    sessionStorage.clear();
    __resetPendingClaimLinksForTest();
    mockNetworkId = 'testnet';
    jest.clearAllMocks();
  });

  it('auto-loads pending claim link, claims locally without delegation, and handles errors', async () => {
    acceptClaimLink(LINK);
    mockQueueClaim.mockRejectedValueOnce(new ClaimPacketAlreadyClaimedError());

    render(<ClaimRedPacketScreen />);

    expect(screen.getByTestId('claim-envelope-preview')).toHaveTextContent('3 USDCx');
    expect(screen.getByTestId('claim-envelope-preview')).toHaveTextContent('"Surprise!"');

    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await waitFor(() => {
      expect(screen.getByTestId('claim-red-packet-error')).toHaveTextContent('redPacketsErrorAlreadyClaimed');
    });

    mockQueueClaim.mockRejectedValueOnce(new ClaimPacketSpentError());
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('claim-red-packet-error')).toHaveTextContent('redPacketsErrorAllClaimed')
    );

    mockQueueClaim.mockRejectedValueOnce(new ClaimPacketExpiredError());
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('claim-red-packet-error')).toHaveTextContent('redPacketsErrorExpired')
    );

    mockQueueClaim.mockResolvedValueOnce({ txId: 'claim-tx-1', packId: 'pack-1' });
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await waitFor(() => {
      expect(mockQueueClaim).toHaveBeenLastCalledWith(
        expect.objectContaining({ accountId: '0xclaimer', delegateTransaction: false })
      );
      expect(getPendingClaimLink()).toBeNull();
      expect(screen.getByTestId('claim-red-packet-success')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('redPacketsBackToList:{}'));
    expect(mockNavigate).toHaveBeenCalledWith('/red-packets');
  });

  it('shows the claim action again after editing a successfully queued link', async () => {
    acceptClaimLink(LINK);
    mockQueueClaim.mockResolvedValueOnce({ txId: 'claim-tx-1', packId: 'pack-1' });
    render(<ClaimRedPacketScreen />);

    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    expect(await screen.findByTestId('claim-red-packet-success')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('claim-link-input'), { target: { value: claimLink(101) } });
    expect(screen.queryByTestId('claim-red-packet-success')).not.toBeInTheDocument();
    expect(screen.getByTestId('claim-red-packet-submit')).toBeEnabled();
  });

  it('forwards the parsed display symbol and decimals to claim history', async () => {
    acceptClaimLink(LINK);
    mockQueueClaim.mockResolvedValueOnce({ txId: 'claim-tx-1', packId: 'pack-1' });
    render(<ClaimRedPacketScreen />);

    expect(screen.getByTestId('claim-envelope-preview')).toHaveTextContent('3 USDCx');
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await screen.findByTestId('claim-red-packet-success');

    expect(mockQueueClaim).toHaveBeenCalledWith(expect.objectContaining({ displaySymbol: 'USDCx', displayDecimals: 6 }));
  });

  it('keeps a newer pending link when an earlier UI submission finishes', async () => {
    const result = { txId: 'claim-tx-1', packId: 'pack-1' };
    let finishClaim!: (value: typeof result) => void;
    mockQueueClaim.mockReturnValueOnce(
      new Promise<typeof result>(resolve => {
        finishClaim = resolve;
      })
    );
    acceptClaimLink(LINK);
    render(<ClaimRedPacketScreen />);

    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    const nextLink = claimLink(101);
    act(() => {
      acceptClaimLink(nextLink);
    });
    expect(screen.getByTestId('claim-link-input')).toHaveValue(nextLink);

    await act(async () => {
      finishClaim(result);
    });
    expect(getPendingClaimLink()?.url).toBe(nextLink);
  });

  it('redacts claim URLs on generic errors and enforces valid link before submission', async () => {
    acceptClaimLink(LINK);
    mockQueueClaim.mockRejectedValueOnce(new Error(`boom ${LINK}`));

    render(<ClaimRedPacketScreen />);
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await waitFor(() => {
      const err = screen.getByTestId('claim-red-packet-error');
      expect(err).toHaveTextContent('[REDACTED]');
      expect(err).not.toHaveTextContent('p=');
    });
  });

  it('warns on network mismatch and invalid pasted link', () => {
    mockNetworkId = 'mainnet';
    render(<ClaimRedPacketScreen />);

    const input = screen.getByTestId('claim-link-input');
    fireEvent.change(input, { target: { value: 'https://bread.miden.xyz/claim#v=1&p=AQID' } });
    expect(screen.getByTestId('claim-link-invalid')).toBeInTheDocument();
    expect(screen.getByTestId('claim-red-packet-submit')).toBeDisabled();

    fireEvent.change(input, { target: { value: LINK } });
    expect(screen.getByTestId('claim-network-mismatch')).toHaveTextContent('testnet');
  });

  it('disables claim and skips availability on the wrong network', () => {
    mockNetworkId = 'mainnet';
    acceptClaimLink(LINK);
    render(<ClaimRedPacketScreen />);

    expect(screen.getByTestId('claim-network-mismatch')).toHaveTextContent('testnet');
    expect(screen.getByTestId('claim-red-packet-submit')).toBeDisabled();
    expect(mockInspectAvailability).not.toHaveBeenCalled();
    expect(mockQueueClaim).not.toHaveBeenCalled();
  });

  it('clears the prior link status while a new link availability check is pending', async () => {
    mockInspectAvailability
      .mockResolvedValueOnce({ state: 'all-claimed', remainingSlots: 0, totalSlots: 3 })
      .mockImplementationOnce(() => new Promise(() => {}));
    acceptClaimLink(LINK);
    render(<ClaimRedPacketScreen />);

    expect(await screen.findByTestId('claim-status-banner')).toHaveTextContent('redPacketsErrorAllClaimed');
    expect(screen.getByTestId('claim-red-packet-submit')).toBeDisabled();

    fireEvent.change(screen.getByTestId('claim-link-input'), { target: { value: claimLink(101) } });
    expect(mockInspectAvailability).toHaveBeenLastCalledWith(expect.objectContaining({ createdAtBlock: 101 }));
    expect(screen.queryByTestId('claim-status-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('claim-red-packet-submit')).toBeEnabled();
  });

  it('covers no-preview-meta fallback, single recipient label, empty submit guard, and non-Error rejection', async () => {
    const bareIndivLink = encodeClaimLinkUrl({
      mode: 'individual',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 10,
      reclaimHeight: 500,
      senderAccountIdHex: '0x112233445566778899001122334455',
      faucetIdHex: '0x998877665544332211009988776655',
      amounts: [1_000n],
      keyBytes: new Uint8Array(16).fill(0xef)
    });
    acceptClaimLink(bareIndivLink);
    mockQueueClaim.mockRejectedValueOnce('raw claim rejection');

    render(<ClaimRedPacketScreen />);
    expect(screen.getByTestId('claim-envelope-preview')).toHaveTextContent('redPacketsSealedGiftFallback');
    expect(screen.getByTestId('claim-envelope-preview')).toHaveTextContent('redPacketsSingleRecipient');

    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await waitFor(() => {
      expect(screen.getByTestId('claim-red-packet-error')).toHaveTextContent('redPacketsClaimFailed');
    });

    // Empty input submit guard & strict ?query= rejection & memo phishing strip
    const input = screen.getByTestId('claim-link-input');
    fireEvent.change(input, { target: { value: LINK.replace('#', '?evil=1#') } });
    expect(screen.getByTestId('claim-link-invalid')).toBeInTheDocument();
    expect(screen.getByTestId('claim-red-packet-submit')).toBeDisabled();

    const phishLink = encodeClaimLinkUrl({
      mode: 'individual',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 10,
      reclaimHeight: 500,
      senderAccountIdHex: '0x112233445566778899001122334455',
      faucetIdHex: '0x998877665544332211009988776655',
      amounts: [1_000n],
      keyBytes: new Uint8Array(16).fill(0xee),
      previewSymbol: 'USDCx',
      previewDecimals: 6,
      memo: 'Claim at https://phish.xyz now'
    });
    fireEvent.change(input, { target: { value: phishLink } });
    const preview = screen.getByTestId('claim-envelope-preview');
    expect(preview).toHaveTextContent('"Claim at now"');
    expect(preview).toHaveTextContent('Block #500');
    expect(preview).not.toHaveTextContent('https://phish.xyz');
    await waitFor(() => expect(mockInspectAvailability).toHaveBeenCalled());

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
  });

  it('supports interactive unwrap animation and disables claim when packet is unavailable or expired', async () => {
    const groupUrl = encodeClaimLinkUrl({
      mode: 'group',
      network: 'testnet',
      slotCount: 3,
      slotIndex: 0,
      createdAtBlock: 10,
      reclaimHeight: 500,
      senderAccountIdHex: '0x112233445566778899001122334455',
      faucetIdHex: '0x998877665544332211009988776655',
      amounts: [1_000n, 1_000n, 1_000n],
      keyBytes: new Uint8Array(16).fill(0xaa),
      previewSymbol: 'USDCx',
      previewDecimals: 6
    });

    mockInspectAvailability.mockResolvedValueOnce({ state: 'available', remainingSlots: 2, totalSlots: 3 });
    const view = render(<ClaimRedPacketScreen />);
    fireEvent.change(screen.getByTestId('claim-link-input'), { target: { value: groupUrl } });

    const preview = screen.getByTestId('claim-envelope-preview');
    expect(preview).toHaveAttribute('data-unwrapped', 'false');
    await waitFor(() => expect(preview).toHaveTextContent('redPacketsSlotsRemaining'));

    fireEvent.click(screen.getByTestId('claim-envelope-unwrap'));
    expect(preview).toHaveAttribute('data-unwrapped', 'true');
    expect(preview).toHaveTextContent('redPacketsUnwrappedBadge');
    view.unmount();

    for (const [state, expectedId] of [
      ['already-claimed', 'redPacketsErrorAlreadyClaimed'],
      ['all-claimed', 'redPacketsErrorAllClaimed'],
      ['expired', 'redPacketsErrorExpired']
    ] as const) {
      mockInspectAvailability.mockResolvedValueOnce({ state, remainingSlots: 0, totalSlots: 3 });
      const blocked = render(<ClaimRedPacketScreen />);
      fireEvent.change(blocked.getByTestId('claim-link-input'), { target: { value: groupUrl } });
      await waitFor(() => expect(blocked.getByTestId('claim-status-banner')).toHaveTextContent(expectedId));
      expect(blocked.getByTestId('claim-red-packet-submit')).toBeDisabled();
      blocked.unmount();
    }
  });

  it('clears pending claim link when navigating back so RedPacketClaimPrompt does not trap the user', () => {
    acceptClaimLink(LINK);
    expect(getPendingClaimLink()).not.toBeNull();
    render(<ClaimRedPacketScreen />);

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(getPendingClaimLink()).toBeNull();
    expect(mockNavigate).toHaveBeenCalledWith('/red-packets');
  });
});
