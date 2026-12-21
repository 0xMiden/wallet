/* eslint-disable import/first */
import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockPark = jest.fn(async () => undefined);
let mockDappSession: { id: string } | null = null;
jest.mock('app/providers/DappBrowserProvider', () => ({
  useOptionalDappBrowser: () => ({ session: mockDappSession, park: mockPark }),
  useHideForegroundDappWhileOpen: jest.fn()
}));

let mockWallet = { locked: false, ready: true, hydrated: true };
jest.mock('lib/miden/front', () => ({ useMidenContext: () => mockWallet }));

let mockFinishing = false;
jest.mock('app/onboarding-finish', () => ({ useOnboardingFinishing: () => mockFinishing }));

let mockRotationGated = false;
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (s: { currentAccount: { requiresHotKeyRotation: boolean } | null }) => unknown) =>
    selector({ currentAccount: { requiresHotKeyRotation: mockRotationGated } })
}));

let mockPathname = '/';
const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({
  navigate: (to: string) => mockNavigate(to),
  useLocation: () => ({ pathname: mockPathname })
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));

jest.mock('@capacitor/app', () => ({
  App: {
    addListener: jest.fn(async () => ({ remove: jest.fn(async () => undefined) })),
    getLaunchUrl: jest.fn(async () => undefined)
  }
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name, fill }: { name: string; fill?: string }) => <span data-icon={name} data-fill={fill} />,
  IconName: { Send: 'send', Close: 'close' }
}));

jest.mock('lib/remote-config/use-feature-availability', () => {
  const actual = jest.requireActual('lib/remote-config/use-feature-availability');
  return {
    __esModule: true,
    ...actual,
    useBridgeConfigSnapshot: jest.fn(actual.useBridgeConfigSnapshot)
  };
});

import { encodeClaimLinkUrl } from 'lib/miden/claim-links/payload';
import {
  __resetPendingClaimLinksForTest,
  acceptClaimLink,
  clearPendingClaimLink,
  getPendingClaimLink
} from 'lib/miden/claim-links/pending-claim';
import * as FeatureAvailability from 'lib/remote-config/use-feature-availability';

import { RedPacketClaimPrompt } from './RedPacketClaimPrompt';

const LINK = encodeClaimLinkUrl({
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
  keyBytes: new Uint8Array(16).fill(0xab),
  previewSymbol: 'USDCx',
  previewDecimals: 6,
  memo: 'Welcome!'
});

describe('RedPacketClaimPrompt & Pre-Onboarding Sealed Envelope', () => {
  beforeEach(() => {
    sessionStorage.clear();
    __resetPendingClaimLinksForTest();
    mockWallet = { locked: false, ready: true, hydrated: true };
    mockFinishing = false;
    mockRotationGated = false;
    mockPathname = '/';
    mockDappSession = null;
    jest.clearAllMocks();
  });

  it('shows the pre-onboarding Sealed Envelope banner before wallet is ready and allows dismissal', () => {
    mockWallet = { locked: false, ready: false, hydrated: true };
    acceptClaimLink(LINK);
    const { rerender } = render(<RedPacketClaimPrompt />);

    const banner = screen.getByTestId('sealed-envelope-banner');
    expect(banner).toHaveTextContent('3 USDCx');
    expect(banner).toHaveTextContent('unverifiedToken');
    expect(banner).toHaveTextContent('redPacketsIncludesFeeDust');
    expect(banner).toHaveTextContent('"Welcome!"');
    expect(banner).toHaveTextContent('redPacketsSealedOnboardingHint');
    expect(banner.className).toContain('text-pure-white');
    expect(banner.className).not.toContain('text-white');
    expect(banner.innerHTML).toContain('hover:bg-pure-white/15');
    expect(banner.innerHTML).not.toContain('text-white');
    expect(banner.innerHTML).not.toContain('hover:bg-white/15');
    expect(mockNavigate).not.toHaveBeenCalled();

    // Locked wallet state shows unlock hint
    mockWallet = { locked: true, ready: true, hydrated: true };
    rerender(<RedPacketClaimPrompt />);
    expect(screen.getByTestId('sealed-envelope-banner')).toHaveTextContent('redPacketsSealedUnlockHint');

    // Completing onboarding / unlocking navigates automatically after parking foreground dApp
    mockDappSession = { id: 'dapp-1' };
    mockWallet = { locked: false, ready: true, hydrated: true };
    rerender(<RedPacketClaimPrompt />);
    return waitFor(() => {
      expect(mockPark).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledWith('/red-packets/claim');
    });
  });

  it('dismisses the banner and clears sessionStorage when closed during onboarding', () => {
    mockWallet = { locked: false, ready: false, hydrated: true };
    acceptClaimLink(LINK);
    render(<RedPacketClaimPrompt />);

    const dismissButton = screen.getByTestId('sealed-envelope-dismiss');
    expect(dismissButton.querySelector('[data-icon="close"]')).toHaveAttribute('data-fill', 'currentColor');
    fireEvent.click(dismissButton);
    expect(screen.queryByTestId('sealed-envelope-banner')).not.toBeInTheDocument();
    expect(getPendingClaimLink()).toBeNull();
  });

  it('navigates directly to /red-packets/create when iMessage extension requests creation', async () => {
    mockWallet = { locked: false, ready: true, hydrated: true };
    acceptClaimLink('com.miden.wallet://red-packets/new?source=imessage');
    render(<RedPacketClaimPrompt />);

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/red-packets/create');
    });
  });

  it('does not loop navigation when already on /red-packets/claim and handles bare payload without dappBrowser session', async () => {
    mockPathname = '/red-packets/claim';
    acceptClaimLink(LINK);
    render(<RedPacketClaimPrompt />);
    expect(mockNavigate).not.toHaveBeenCalled();

    __resetPendingClaimLinksForTest();
    mockWallet = { locked: false, ready: false, hydrated: true };
    const bareLink = encodeClaimLinkUrl({
      mode: 'individual',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 10,
      reclaimHeight: 500,
      senderAccountIdHex: '0x112233445566778899001122334455',
      faucetIdHex: '0x998877665544332211009988776655',
      amounts: [500n],
      keyBytes: new Uint8Array(16).fill(0xcd)
    });
    acceptClaimLink(bareLink);
    mockPathname = '/';
    const { rerender } = render(<RedPacketClaimPrompt />);
    expect(screen.getAllByTestId('sealed-envelope-banner')[0]).toHaveTextContent('redPacketsSealedGiftFallback');

    mockDappSession = null;
    mockWallet = { locked: false, ready: true, hydrated: true };
    rerender(<RedPacketClaimPrompt />);
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/red-packets/claim');
      expect(mockPark).not.toHaveBeenCalled();
    });
  });

  it('auto-routes each pending URL once so navigating Back from /red-packets/claim never loops, then routes again for a fresh link', async () => {
    mockWallet = { locked: false, ready: true, hydrated: true };
    mockPathname = '/';
    acceptClaimLink(LINK);
    const { rerender } = render(<RedPacketClaimPrompt />);

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/red-packets/claim'));
    mockNavigate.mockClear();

    // User lands on /red-packets/claim and then navigates back to /red-packets before claiming
    mockPathname = '/red-packets/claim';
    rerender(<RedPacketClaimPrompt />);
    mockPathname = '/red-packets';
    rerender(<RedPacketClaimPrompt />);
    expect(mockNavigate).not.toHaveBeenCalled();

    // Clearing and accepting a newer link routes cleanly again
    clearPendingClaimLink();
    rerender(<RedPacketClaimPrompt />);
    const secondLink = encodeClaimLinkUrl({
      mode: 'individual',
      network: 'testnet',
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 20,
      reclaimHeight: 600,
      senderAccountIdHex: '0x112233445566778899001122334455',
      faucetIdHex: '0x998877665544332211009988776655',
      amounts: [750n],
      keyBytes: new Uint8Array(16).fill(0xef)
    });
    acceptClaimLink(secondLink);
    rerender(<RedPacketClaimPrompt />);
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/red-packets/claim'));
  });

  it('suppresses sealed envelope banner and auto-navigation when features.redPackets kill-switch is false', () => {
    const snapshotMock = jest.mocked(FeatureAvailability.useBridgeConfigSnapshot);
    snapshotMock.mockReturnValue({
      network: 'testnet',
      status: 'ready',
      config: { features: { redPackets: false } } as never,
      derived: null,
      lastFetch: null
    });
    try {
      mockWallet = { locked: false, ready: false, hydrated: true };
      act(() => {
        acceptClaimLink(LINK);
      });
      const { rerender } = render(<RedPacketClaimPrompt />);
      expect(screen.queryByTestId('sealed-envelope-banner')).not.toBeInTheDocument();

      mockWallet = { locked: false, ready: true, hydrated: true };
      mockPathname = '/';
      rerender(<RedPacketClaimPrompt />);
      expect(mockNavigate).not.toHaveBeenCalled();
    } finally {
      snapshotMock.mockImplementation(
        jest.requireActual<typeof FeatureAvailability>('lib/remote-config/use-feature-availability')
          .useBridgeConfigSnapshot
      );
    }
  });
});
