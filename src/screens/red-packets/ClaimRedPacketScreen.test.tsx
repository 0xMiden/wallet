/* eslint-disable import/first */
import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({ navigate: (to: string) => mockNavigate(to) }));

let mockNetworkId = 'testnet';
let mockAccountId = '0xclaimer';
let mockTokenMetadata: Record<string, { decimals: number; symbol: string; name: string }> = {};
let mockNativeFeeFaucetId: string | null = '0xmiden';
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: mockAccountId }),
  useNetwork: () => ({ id: mockNetworkId, name: mockNetworkId }),
  useAllTokensBaseMetadata: () => mockTokenMetadata
}));

jest.mock('app/hooks/useNativeFeeFaucetId', () => () => mockNativeFeeFaucetId);

const mockQueueClaim = jest.fn();
const mockInspectAvailability = jest.fn(async (..._args: unknown[]) => ({
  state: 'available' as 'available' | 'already-claimed' | 'all-claimed' | 'expired' | 'unavailable',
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
  SubPageLayout: ({
    children,
    footer,
    title,
    onBack
  }: {
    children: React.ReactNode;
    footer?: React.ReactNode;
    title: string;
    onBack?: () => void;
  }) => (
    <div>
      {onBack && (
        <button type="button" onClick={onBack}>
          Back
        </button>
      )}
      <h1>{title}</h1>
      {children}
      {footer}
    </div>
  )
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));

import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketExpiredError,
  ClaimPacketSpentError,
  ClaimPacketStatusUnavailableError
} from 'lib/miden/claim-links/errors';
import { encodeClaimLinkUrl } from 'lib/miden/claim-links/payload';
import {
  __resetPendingClaimLinksForTest,
  acceptClaimLink,
  getPendingClaimLink
} from 'lib/miden/claim-links/pending-claim';

import { ClaimRedPacketScreen } from './ClaimRedPacketScreen';

const PACKET: Parameters<typeof encodeClaimLinkUrl>[0] = {
  mode: 'group',
  network: 'testnet',
  slotCount: 3,
  slotIndex: 0,
  createdAtBlock: 100,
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
};
const LINK = encodeClaimLinkUrl(PACKET);

describe('ClaimRedPacketScreen', () => {
  beforeEach(() => {
    sessionStorage.clear();
    __resetPendingClaimLinksForTest();
    mockNetworkId = 'testnet';
    mockAccountId = '0xclaimer';
    mockTokenMetadata = {};
    mockNativeFeeFaucetId = '0xmiden';
    jest.clearAllMocks();
  });

  it('auto-loads pending claim link, claims locally without delegation, and handles errors', async () => {
    acceptClaimLink(LINK);
    mockQueueClaim.mockRejectedValueOnce(new ClaimPacketAlreadyClaimedError());

    render(<ClaimRedPacketScreen />);

    const preview = screen.getByTestId('claim-envelope-preview');
    expect(preview).toHaveTextContent('3 USDCx');
    expect(preview).toHaveTextContent('unverifiedToken');
    expect(preview).toHaveTextContent('"Surprise!"');
    expect(preview.className).toContain('text-pure-white');
    expect(preview.className).not.toContain('text-white');
    expect(preview.innerHTML).not.toContain('text-white');
    expect(screen.getByRole('button', { name: /redPacketsPreviewGift/ }).querySelector('svg')).toHaveAttribute(
      'fill',
      'currentColor'
    );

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

    const fragment = new URL(LINK).hash;
    const input = screen.getByTestId('claim-link-input');
    fireEvent.change(input, { target: { value: fragment } });
    expect(screen.getByTestId('claim-red-packet-submit')).toBeEnabled();
    fireEvent.change(input, { target: { value: fragment.slice(1) } });
    mockQueueClaim.mockResolvedValueOnce({ txId: 'claim-tx-1', packId: 'pack-1' });
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await waitFor(() => {
      expect(mockQueueClaim).toHaveBeenLastCalledWith(
        expect.objectContaining({
          accountId: '0xclaimer',
          displaySymbol: undefined,
          displayDecimals: undefined
        })
      );
      expect(mockQueueClaim.mock.calls.at(-1)?.[0]).not.toHaveProperty('delegateTransaction');
      expect(getPendingClaimLink()).toBeNull();
      expect(screen.getByTestId('claim-red-packet-success')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('redPacketsTabReceived:{}'));
    expect(mockNavigate).toHaveBeenCalledWith('/red-packets?tab=received');
  });

  it('opens the decorative envelope only after the current claim has queued locally', async () => {
    acceptClaimLink(LINK);
    render(<ClaimRedPacketScreen />);
    const envelope = screen.getByTestId('red-packet-opening');
    const submit = screen.getByTestId('claim-red-packet-submit');

    expect(envelope).toHaveAttribute('aria-hidden', 'true');
    expect(envelope).toHaveAttribute('data-open', 'false');
    fireEvent.click(screen.getByTestId('claim-gift-details'));
    expect(mockQueueClaim).not.toHaveBeenCalled();
    expect(envelope).toHaveAttribute('data-open', 'false');

    let completeClaim!: (result: { txId: string; packId: string }) => void;
    mockQueueClaim.mockReturnValueOnce(
      new Promise(resolve => {
        completeClaim = resolve;
      })
    );

    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(mockQueueClaim).toHaveBeenCalledTimes(1);
    expect(envelope).toHaveAttribute('data-busy', 'true');
    expect(envelope).toHaveAttribute('data-open', 'false');
    expect(screen.queryByTestId('claim-red-packet-success')).not.toBeInTheDocument();

    await act(async () => {
      completeClaim({ txId: 'claim-tx-1', packId: 'pack-1' });
    });

    expect(envelope).toHaveAttribute('data-open', 'true');
    expect(screen.getByTestId('claim-red-packet-success')).toHaveTextContent('redPacketsClaimQueuedTitle');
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

  it.each([
    ['a different link', encodeClaimLinkUrl({ ...PACKET, keyBytes: new Uint8Array(16).fill(0xce) })],
    ['the same link reopened', LINK]
  ])('keeps %s that arrived while a claim was being submitted', async (_arrival, incomingLink) => {
    acceptClaimLink(LINK, 1);
    const original = getPendingClaimLink();
    let completeClaim!: (result: { txId: string; packId: string }) => void;
    mockQueueClaim.mockReturnValueOnce(
      new Promise(resolve => {
        completeClaim = resolve;
      })
    );

    render(<ClaimRedPacketScreen />);
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await act(async () => {
      expect(acceptClaimLink(incomingLink, 3_001)).toBe(true);
    });
    const nextPending = getPendingClaimLink();
    expect(screen.getByTestId('red-packet-opening')).toHaveAttribute('data-busy', String(incomingLink === LINK));
    expect(nextPending?.url).toBe(incomingLink);
    expect(nextPending).not.toBe(original);

    await act(async () => {
      completeClaim({ txId: 'claim-tx-1', packId: 'pack-1' });
    });

    expect(getPendingClaimLink() === nextPending).toBe(true);
    const sameGift = incomingLink === LINK;
    expect(screen.queryByTestId('claim-red-packet-success') !== null).toBe(sameGift);
    if (sameGift) return;

    mockQueueClaim.mockResolvedValueOnce({ txId: 'claim-tx-2', packId: 'pack-2' });
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await screen.findByTestId('claim-red-packet-success');
    expect(mockQueueClaim).toHaveBeenLastCalledWith(expect.objectContaining({ payload: nextPending?.payload }));
    expect(getPendingClaimLink()).toBeNull();
  });

  it('does not show blocked availability from the previous link while checking a new gift', async () => {
    mockInspectAvailability
      .mockResolvedValueOnce({ state: 'already-claimed', remainingSlots: 0, totalSlots: 3 })
      .mockImplementationOnce(() => new Promise(() => {}));
    acceptClaimLink(LINK);
    render(<ClaimRedPacketScreen />);
    expect(await screen.findByTestId('claim-status-banner')).toHaveTextContent('redPacketsErrorAlreadyClaimed');

    const newLink = encodeClaimLinkUrl({ ...PACKET, memo: 'Second gift' });
    await act(async () => {
      expect(acceptClaimLink(newLink, Date.now() + 3_001)).toBe(true);
    });

    expect(screen.getByTestId('claim-envelope-preview')).toHaveTextContent('Second gift');
    expect(screen.queryByTestId('claim-status-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('claim-red-packet-submit')).toBeEnabled();
  });

  it('refreshes availability when the active account changes for the same link', async () => {
    mockInspectAvailability.mockResolvedValueOnce({ state: 'already-claimed', remainingSlots: 0, totalSlots: 3 });
    acceptClaimLink(LINK);
    const { rerender } = render(<ClaimRedPacketScreen />);
    expect(await screen.findByTestId('claim-status-banner')).toHaveTextContent('redPacketsErrorAlreadyClaimed');

    mockAccountId = '0xother';
    rerender(<ClaimRedPacketScreen />);

    expect(screen.queryByTestId('claim-status-banner')).not.toBeInTheDocument();
    await waitFor(() => expect(mockInspectAvailability).toHaveBeenCalledTimes(2));
  });

  it('uses verified faucet metadata when pasting a different link and preserves the pending link', async () => {
    mockNativeFeeFaucetId = null;
    mockTokenMetadata = { [PACKET.faucetIdHex]: { decimals: 5, symbol: 'TST', name: 'Test asset' } };
    mockQueueClaim.mockResolvedValueOnce({ txId: 'claim-tx-1', packId: 'pack-1' });
    acceptClaimLink(LINK);
    const pending = getPendingClaimLink();
    render(<ClaimRedPacketScreen />);

    const pastedUrl = encodeClaimLinkUrl({ ...PACKET, keyBytes: new Uint8Array(16).fill(0xce) });
    fireEvent.change(screen.getByTestId('claim-link-input'), { target: { value: pastedUrl } });
    const preview = screen.getByTestId('claim-envelope-preview');
    expect(preview).toHaveTextContent('30 TST');
    expect(preview).not.toHaveTextContent('unverifiedToken');

    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await screen.findByTestId('claim-red-packet-success');
    expect(mockQueueClaim).toHaveBeenCalledWith(expect.objectContaining({ displaySymbol: 'TST', displayDecimals: 5 }));
    fireEvent.click(screen.getByText('redPacketsTabReceived:{}'));
    expect(mockNavigate).toHaveBeenCalledWith('/red-packets?tab=received');
    expect(getPendingClaimLink()).toBe(pending);
  });

  it('keeps the gift available for retry when submission loses live status', async () => {
    acceptClaimLink(LINK);
    mockQueueClaim.mockRejectedValueOnce(new ClaimPacketStatusUnavailableError());
    render(<ClaimRedPacketScreen />);

    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    expect(await screen.findByTestId('claim-status-banner')).toHaveTextContent('tryAgain');
    expect(screen.getByTestId('claim-red-packet-submit')).toBeEnabled();
    expect(screen.queryByTestId('claim-red-packet-error')).not.toBeInTheDocument();
    expect(getPendingClaimLink()?.url).toBe(LINK);

    mockQueueClaim.mockResolvedValueOnce({ txId: 'retry-tx', packId: 'pack-1' });
    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));
    await screen.findByTestId('claim-red-packet-success');
    expect(getPendingClaimLink()).toBeNull();
  });

  it('enables another claim attempt after an extension disconnect without displaying the link', async () => {
    acceptClaimLink(LINK);
    mockQueueClaim.mockRejectedValueOnce(new Error(`Extension connection closed ${LINK}`));
    render(<ClaimRedPacketScreen />);

    fireEvent.click(screen.getByTestId('claim-red-packet-submit'));

    const notice = await screen.findByTestId('claim-red-packet-error');
    expect(notice).toHaveTextContent('Extension connection closed');
    expect(notice).not.toHaveTextContent('#v=1&p=');
    expect(screen.getByTestId('claim-red-packet-submit')).toBeEnabled();
    expect(getPendingClaimLink()?.url).toBe(LINK);
  });

  it('shows retryable availability when the live slot check is inconclusive', async () => {
    acceptClaimLink(LINK);
    mockInspectAvailability.mockResolvedValueOnce({ state: 'unavailable', remainingSlots: 0, totalSlots: 3 });

    await act(async () => {
      render(<ClaimRedPacketScreen />);
    });

    expect(mockInspectAvailability).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('claim-status-banner')).toHaveTextContent('tryAgain');
    expect(screen.getByTestId('claim-red-packet-submit')).toBeEnabled();
    expect(mockQueueClaim).not.toHaveBeenCalled();
    expect(getPendingClaimLink()?.url).toBe(LINK);
  });

  it('warns on network mismatch, skips RPC availability check, keeps pending link, and blocks submission', async () => {
    mockNetworkId = 'mainnet';
    acceptClaimLink(LINK);
    render(<ClaimRedPacketScreen />);

    expect(screen.getByTestId('claim-network-mismatch')).toHaveTextContent('testnet');
    const submitBtn = screen.getByTestId('claim-red-packet-submit');
    expect(submitBtn).toBeDisabled();
    expect(mockInspectAvailability).not.toHaveBeenCalled();

    fireEvent.click(submitBtn);
    await Promise.resolve();
    expect(mockQueueClaim).not.toHaveBeenCalled();
    expect(getPendingClaimLink()?.url).toBe(LINK);

    const input = screen.getByTestId('claim-link-input');
    fireEvent.change(input, { target: { value: 'https://bread.miden.xyz/claim#v=1&p=AQID' } });
    expect(screen.getByTestId('claim-link-invalid')).toBeInTheDocument();
    expect(screen.getByTestId('claim-red-packet-submit')).toBeDisabled();

    fireEvent.change(input, { target: { value: LINK } });
    expect(screen.getByTestId('claim-network-mismatch')).toHaveTextContent('testnet');
    expect(screen.getByTestId('claim-red-packet-submit')).toBeDisabled();
    expect(mockInspectAvailability).not.toHaveBeenCalled();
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
    const submit = screen.getByTestId('claim-red-packet-submit');
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(mockQueueClaim).toHaveBeenCalledTimes(1);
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

    fireEvent.click(screen.getByTestId('claim-gift-details'));
    expect(preview).toHaveAttribute('data-unwrapped', 'false');
    expect(screen.getByTestId('claim-gift-details')).toHaveAttribute('aria-expanded', 'true');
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

  it('preserves an incoming link that has not reached the preview when navigating back', async () => {
    acceptClaimLink(LINK, 1);
    render(<ClaimRedPacketScreen />);
    const back = screen.getByRole('button', { name: 'Back' });
    const newerLink = encodeClaimLinkUrl({ ...PACKET, memo: 'Second gift' });

    await act(async () => {
      expect(acceptClaimLink(newerLink, 3_001)).toBe(true);
      expect(screen.getByTestId('claim-envelope-preview')).toHaveTextContent('Surprise!');
      back.click();
    });

    expect(getPendingClaimLink()?.url === newerLink).toBe(true);
    expect(mockNavigate).toHaveBeenCalledWith('/red-packets');
  });
});
