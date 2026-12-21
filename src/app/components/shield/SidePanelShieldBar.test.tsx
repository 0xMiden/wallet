import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

import { useShieldBurnerBalances, useShieldTabState } from 'lib/miden/front/use-shield';
import type { ShieldTabStateSnapshot } from 'lib/shield/bridge-types';

import { SidePanelShieldBar } from './SidePanelShieldBar';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

jest.mock('components/ui/CopyButton', () => ({
  CopyButton: ({ text }: { text: string }) => (
    <button type="button" data-testid="copy-btn">
      {text}
    </button>
  )
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name }: { name: string }) => <span>{name}</span>,
  IconName: { Close: 'close' }
}));

const mockUseLocation = jest.fn(() => ({ pathname: '/' }));

jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  useLocation: () => mockUseLocation()
}));

jest.mock('lib/store', () => ({
  useWalletStore: jest.fn(() => [])
}));

jest.mock('lib/miden/front/use-shield', () => {
  const actual = jest.requireActual('lib/miden/front/use-shield');
  return {
    ...actual,
    useShieldTabState: jest.fn(),
    useShieldBurnerBalances: jest.fn()
  };
});

const BURNER_ADDR: Address = '0x1111111111111111111111111111111111111111';

describe('SidePanelShieldBar', () => {
  const actions = {
    connectTab: jest.fn(),
    disconnectTab: jest.fn(),
    switchChain: jest.fn(),
    setMode: jest.fn(),
    rotateBurner: jest.fn(),
    retireBurner: jest.fn(),
    updateBurner: jest.fn(),
    listBurners: jest.fn(),
    resolveConfirm: jest.fn(),
    getPendingConfirm: jest.fn(),
    previewAddresses: jest.fn(),
    getTransitRingStatus: jest.fn(),
    ensureTransitRing: jest.fn(),
    submitInternalBatch: jest.fn(),
    refreshState: jest.fn()
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseLocation.mockReturnValue({ pathname: '/' });
    localStorage.clear();
    actions.listBurners.mockResolvedValue([]);
    (useShieldBurnerBalances as jest.Mock).mockReturnValue({
      loading: false,
      usdcBaseUnits: 42_000_000n,
      nativeWei: 5_000_000_000_000_000n,
      usdcFormatted: '42.00',
      nativeFormatted: '0.005',
      usdEstimate: 42,
      error: false,
      refresh: jest.fn()
    });
  });

  it('returns null when wallet is locked / not ready', () => {
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: false,
      accountPublicKey: null,
      state: { tabId: null, origin: null, zone: 'private', chainId: 8453, burner: null, pendingConfirm: null },
      actions
    });
    const { container } = render(<SidePanelShieldBar />);
    expect(container.firstChild).toBeNull();
  });

  it('shows Private Zone Connect Shield CTA on web origins and triggers $0 instant connect', async () => {
    const state: ShieldTabStateSnapshot = {
      tabId: 12,
      origin: 'https://app.uniswap.org',
      title: 'Uniswap',
      zone: 'private',
      chainId: 8453,
      burner: null,
      pendingConfirm: null
    };
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state,
      actions
    });

    render(<SidePanelShieldBar />);
    expect(screen.getByTestId('sidepanel-shield-bar')).toHaveAttribute('data-zone', 'private');
    expect(screen.getByTestId('shield-active-host')).toHaveTextContent('app.uniswap.org');

    fireEvent.click(screen.getByTestId('shield-mode-oneshot'));
    fireEvent.click(screen.getByTestId('shield-bar-connect-btn'));

    await waitFor(() => expect(actions.connectTab).toHaveBeenCalledWith('https://app.uniswap.org', 8453, 'oneshot'));
  });

  it('renders Public Zone indigo controls, chain switch, Fund drawer trigger, Disconnect, and 24h idle alert', async () => {
    const staleAt = Date.now() - 30 * 3600_000;
    const burner = {
      origin: 'https://app.uniswap.org',
      accountPublicKey: 'pk-1',
      siteIndex: 0,
      epoch: 0,
      retry: 0,
      address: BURNER_ADDR,
      mode: 'sticky' as const,
      chainId: 8453,
      dirtyApprovals: false,
      activeApprovals: [],
      createdAt: staleAt,
      lastActiveAt: staleAt
    };
    actions.listBurners.mockResolvedValue([burner]);

    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: {
        tabId: 12,
        origin: 'https://app.uniswap.org',
        zone: 'public',
        chainId: 8453,
        burner,
        pendingConfirm: null
      },
      actions
    });

    render(<SidePanelShieldBar />);
    expect(screen.getByTestId('sidepanel-shield-bar')).toHaveAttribute('data-zone', 'public');
    expect(screen.getByTestId('shield-burner-address')).toHaveTextContent('0x1111...1111');
    expect(screen.getByTestId('shield-burner-balance')).toHaveTextContent('$42.00');

    await waitFor(() => expect(screen.getByTestId('shield-idle-alert')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('shield-chain-select'), { target: { value: '42161' } });
    await waitFor(() => expect(actions.switchChain).toHaveBeenCalledWith('https://app.uniswap.org', 42161));

    fireEvent.click(screen.getByTestId('shield-bar-rotate-btn'));
    expect(screen.getByTestId('shield-burn-sweep-modal')).toBeInTheDocument();
    expect(screen.getByTestId('shield-bar-rotate-btn').className).toContain('bg-[#4F46E5]');
    expect(screen.getByTestId('shield-bar-fund-btn').className).not.toContain('bg-[#4F46E5]');

    fireEvent.click(screen.getByTestId('shield-bar-fund-btn'));
    expect(screen.getByTestId('shield-fund-drawer')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('shield-bar-disconnect-btn'));
    await waitFor(() => expect(actions.disconnectTab).toHaveBeenCalledWith('https://app.uniswap.org'));
  });

  it('hides the shield bar when already on /settings/burner-shields', () => {
    mockUseLocation.mockReturnValue({ pathname: '/settings/burner-shields' });
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: {
        tabId: 12,
        origin: 'https://app.uniswap.org',
        zone: 'private',
        chainId: 8453,
        burner: null,
        pendingConfirm: null
      },
      actions
    });
    const { container } = render(<SidePanelShieldBar />);
    expect(container.firstChild).toBeNull();
  });

  it('auto-closes and hides open inline drawers whenever pendingConfirm becomes active', async () => {
    const burner = {
      origin: 'https://app.uniswap.org',
      accountPublicKey: 'pk-1',
      siteIndex: 0,
      epoch: 0,
      retry: 0,
      address: BURNER_ADDR,
      mode: 'sticky' as const,
      chainId: 8453,
      dirtyApprovals: false,
      activeApprovals: [],
      createdAt: Date.now(),
      lastActiveAt: Date.now()
    };
    const baseState: ShieldTabStateSnapshot = {
      tabId: 12,
      origin: 'https://app.uniswap.org',
      zone: 'public',
      chainId: 8453,
      burner,
      pendingConfirm: null
    };
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: baseState,
      actions
    });

    const { rerender } = render(<SidePanelShieldBar />);
    fireEvent.click(screen.getByTestId('shield-bar-fund-btn'));
    expect(screen.getByTestId('shield-fund-drawer')).toBeInTheDocument();

    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: {
        ...baseState,
        pendingConfirm: {
          id: 'cfm-1',
          kind: 'personal_sign',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          burnerAddress: BURNER_ADDR,
          mode: 'sticky',
          dirtyApprovals: false,
          message: 'Sign in',
          createdAt: Date.now()
        }
      },
      actions
    });
    rerender(<SidePanelShieldBar />);

    await waitFor(() => expect(screen.queryByTestId('shield-fund-drawer')).not.toBeInTheDocument());
    expect(screen.getByTestId('shield-confirm-sheet')).toBeInTheDocument();

    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: baseState,
      actions
    });
    rerender(<SidePanelShieldBar />);
    expect(screen.queryByTestId('shield-fund-drawer')).not.toBeInTheDocument();
  });

  it('returns null on non-web tabs with no active burner or confirm to avoid shifting Home', () => {
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: {
        tabId: 12,
        origin: 'chrome://newtab',
        zone: 'private',
        chainId: 8453,
        burner: null,
        pendingConfirm: null
      },
      actions
    });
    const { container } = render(<SidePanelShieldBar />);
    expect(container.firstChild).toBeNull();
  });

  it('refreshes idle alert burners after idle sweep completes and closes idleSweepBurner on account switch', async () => {
    const staleAt = Date.now() - 30 * 3600_000;
    const idleBurner = {
      origin: 'https://idle.example',
      accountPublicKey: 'pk-1',
      siteIndex: 1,
      epoch: 0,
      retry: 0,
      address: BURNER_ADDR,
      mode: 'sticky' as const,
      chainId: 8453,
      dirtyApprovals: false,
      activeApprovals: [],
      createdAt: staleAt,
      lastActiveAt: staleAt
    };
    const activeBurner = {
      ...idleBurner,
      origin: 'https://app.uniswap.org',
      siteIndex: 0,
      createdAt: Date.now(),
      lastActiveAt: Date.now()
    };
    actions.listBurners.mockResolvedValue([activeBurner, idleBurner]);
    const baseState: ShieldTabStateSnapshot = {
      tabId: 12,
      origin: 'https://app.uniswap.org',
      zone: 'public',
      chainId: 8453,
      burner: activeBurner,
      pendingConfirm: null
    };
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: baseState,
      actions
    });

    const { rerender } = render(<SidePanelShieldBar />);
    await waitFor(() => expect(screen.getByTestId('shield-idle-alert')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('shield-idle-sweep-btn'));
    expect(screen.getByTestId('shield-burn-sweep-modal')).toBeInTheDocument();

    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-2',
      state: { ...baseState, burner: null, zone: 'private', origin: 'chrome://newtab' },
      actions
    });
    rerender(<SidePanelShieldBar />);
    await waitFor(() => expect(screen.queryByTestId('shield-burn-sweep-modal')).toBeNull());
    expect(screen.queryByTestId('shield-idle-alert')).toBeNull();
  });

  it('guards optimistic selectedMode rollback against stale rejections and restores cleanly in Private Zone', async () => {
    const burner = {
      origin: 'https://app.uniswap.org',
      accountPublicKey: 'pk-1',
      siteIndex: 0,
      epoch: 0,
      retry: 0,
      address: BURNER_ADDR,
      mode: 'sticky' as const,
      chainId: 8453,
      dirtyApprovals: false,
      activeApprovals: [],
      createdAt: Date.now(),
      lastActiveAt: Date.now()
    };
    const publicState: ShieldTabStateSnapshot = {
      tabId: 12,
      origin: 'https://app.uniswap.org',
      zone: 'public',
      chainId: 8453,
      burner,
      pendingConfirm: null
    };
    let rejectFirst: (e: Error) => void = () => {};
    actions.setMode.mockImplementationOnce(
      () =>
        new Promise((_res, rej) => {
          rejectFirst = rej;
        })
    );
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: publicState,
      actions
    });
    const { rerender } = render(<SidePanelShieldBar />);
    fireEvent.click(screen.getByTestId('shield-mode-oneshot'));

    // Disconnect to Private Zone where selectedMode drives activeMode
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: { ...publicState, zone: 'private', burner: null },
      actions
    });
    rerender(<SidePanelShieldBar />);
    expect(screen.getByTestId('shield-mode-oneshot').className).toContain('bg-[#4F46E5]');

    rejectFirst(new Error('late failure'));
    await waitFor(() => expect(screen.getByTestId('shield-mode-sticky').className).toContain('bg-[#4F46E5]'));
  });

  it('resets ShieldConfirmSheet state across queued confirms and rolls back selectedMode when setMode rejects', async () => {
    const burner = {
      origin: 'https://app.uniswap.org',
      accountPublicKey: 'pk-1',
      siteIndex: 0,
      epoch: 0,
      retry: 0,
      address: BURNER_ADDR,
      mode: 'sticky' as const,
      chainId: 8453,
      dirtyApprovals: false,
      activeApprovals: [],
      createdAt: Date.now(),
      lastActiveAt: Date.now()
    };
    const makeConfirm = (id: string) => ({
      id,
      kind: 'tx' as const,
      origin: 'https://app.uniswap.org',
      chainId: 8453,
      burnerAddress: BURNER_ADDR,
      mode: 'sticky' as const,
      dirtyApprovals: false,
      calls: [{ to: BURNER_ADDR, value: '0', data: '0x' as const }],
      createdAt: Date.now()
    });
    const baseState: ShieldTabStateSnapshot = {
      tabId: 12,
      origin: 'https://app.uniswap.org',
      zone: 'public',
      chainId: 8453,
      burner,
      pendingConfirm: makeConfirm('cfm-1')
    };
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: baseState,
      actions
    });

    const { rerender } = render(<SidePanelShieldBar />);
    fireEvent.click(screen.getByTestId('shield-confirm-open-fund'));
    expect(screen.getByTestId('shield-fund-drawer')).toBeInTheDocument();

    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: { ...baseState, pendingConfirm: makeConfirm('cfm-2') },
      actions
    });
    rerender(<SidePanelShieldBar />);
    expect(screen.queryByTestId('shield-fund-drawer')).toBeNull();

    // Also test rejected setMode/switchChain/disconnectTab leave no unhandled rejection and roll back mode
    actions.setMode.mockRejectedValueOnce(new Error('mode failed'));
    actions.switchChain.mockRejectedValueOnce(new Error('switch failed'));
    actions.disconnectTab.mockRejectedValueOnce(new Error('disconnect failed'));
    fireEvent.click(screen.getByTestId('shield-mode-oneshot'));
    await waitFor(() => expect(actions.setMode).toHaveBeenCalledWith('https://app.uniswap.org', 'oneshot'));
    expect(screen.getByTestId('shield-mode-sticky').className).toContain('bg-[#4F46E5]');
    fireEvent.change(screen.getByTestId('shield-chain-select'), { target: { value: '42161' } });
    await waitFor(() => expect(actions.switchChain).toHaveBeenCalledWith('https://app.uniswap.org', 42161));
    await waitFor(() => expect(screen.getByTestId('shield-bar-disconnect-btn')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('shield-bar-disconnect-btn'));
    await waitFor(() => expect(actions.disconnectTab).toHaveBeenCalledWith('https://app.uniswap.org'));
  });
});
