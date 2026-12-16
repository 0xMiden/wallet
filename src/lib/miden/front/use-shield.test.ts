import { act, renderHook, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

import { WalletMessageType, WalletStatus } from 'lib/shared/types';
import type { ShieldTabStateSnapshot } from 'lib/shield/bridge-types';
import { getIntercom, useWalletStore } from 'lib/store';

import { formatShieldNativeBalance, formatShieldUsdcBalance, useShieldTabState } from './use-shield';

const mockScanInventory = jest.fn();
jest.mock('lib/shield/sweep', () => ({
  scanBurnerInventory: (...args: unknown[]) => mockScanInventory(...args)
}));

jest.mock('lib/store', () => ({
  getIntercom: jest.fn(),
  useWalletStore: Object.assign(jest.fn(), {
    getState: jest.fn()
  })
}));

const BURNER_ADDR: Address = '0x1111111111111111111111111111111111111111';

describe('useShieldTabState', () => {
  const subscribeHandlers: Array<(msg: any) => void> = [];
  const storeActions = {
    status: WalletStatus.Ready,
    currentAccount: { publicKey: 'pk-1' },
    shieldGetActiveTabState: jest.fn(),
    shieldSetSidePanelOpen: jest.fn(),
    shieldConnectTab: jest.fn(),
    shieldDisconnectTab: jest.fn(),
    shieldSwitchChain: jest.fn(),
    shieldSetMode: jest.fn(),
    shieldRotateBurner: jest.fn(),
    shieldRetireBurner: jest.fn(),
    shieldUpdateBurner: jest.fn(),
    shieldListBurners: jest.fn(),
    shieldResolveConfirm: jest.fn(),
    shieldGetPendingConfirm: jest.fn(),
    shieldPreviewAddresses: jest.fn(),
    shieldGetTransitRingStatus: jest.fn(),
    shieldEnsureTransitRing: jest.fn()
  };

  beforeEach(() => {
    jest.clearAllMocks();
    subscribeHandlers.length = 0;
    const baseSnap: ShieldTabStateSnapshot = {
      tabId: 10,
      origin: 'https://app.uniswap.org',
      title: 'Uniswap',
      zone: 'private',
      chainId: 8453,
      burner: null,
      pendingConfirm: null
    };
    storeActions.shieldGetActiveTabState.mockResolvedValue(baseSnap);
    storeActions.shieldSetSidePanelOpen.mockResolvedValue(undefined);
    storeActions.shieldConnectTab.mockResolvedValue({ ...baseSnap, zone: 'public' });

    (useWalletStore as unknown as jest.Mock).mockImplementation(selector => selector(storeActions));
    (useWalletStore.getState as jest.Mock).mockReturnValue(storeActions);
    (getIntercom as jest.Mock).mockReturnValue({
      subscribe: (cb: (msg: any) => void) => {
        subscribeHandlers.push(cb);
        return () => undefined;
      }
    });
  });

  it('hydrates initial snapshot, marks side panel open/closed, and updates on ShieldTabStateUpdated push', async () => {
    const { result, unmount } = renderHook(() => useShieldTabState({ isSidePanel: true }));

    await waitFor(() => expect(result.current.state.origin).toBe('https://app.uniswap.org'));
    expect(storeActions.shieldSetSidePanelOpen).toHaveBeenCalledWith(true);

    const publicSnap: ShieldTabStateSnapshot = {
      tabId: 10,
      origin: 'https://app.uniswap.org',
      zone: 'public',
      chainId: 42161,
      burner: {
        origin: 'https://app.uniswap.org',
        accountPublicKey: 'pk-1',
        siteIndex: 0,
        epoch: 0,
        retry: 0,
        address: BURNER_ADDR,
        mode: 'sticky',
        chainId: 42161,
        dirtyApprovals: false,
        activeApprovals: [],
        createdAt: 1,
        lastActiveAt: 1
      },
      pendingConfirm: null
    };

    act(() => {
      for (const h of subscribeHandlers) {
        h({ type: WalletMessageType.ShieldTabStateUpdated, state: publicSnap });
      }
    });

    expect(result.current.state.zone).toBe('public');
    expect(result.current.state.chainId).toBe(42161);

    await act(async () => {
      await result.current.actions.connectTab('https://app.uniswap.org', 8453, 'sticky');
    });
    expect(storeActions.shieldConnectTab).toHaveBeenCalledWith('pk-1', 'https://app.uniswap.org', 8453, 'sticky');

    unmount();
    expect(storeActions.shieldSetSidePanelOpen).toHaveBeenCalledWith(false);
  });

  it('clears stale snapshot immediately and re-fetches when active account switches', async () => {
    let resolveSecondFetch!: (snap: ShieldTabStateSnapshot) => void;
    const pk1Snap: ShieldTabStateSnapshot = {
      tabId: 10,
      origin: 'https://app.uniswap.org',
      zone: 'public',
      chainId: 8453,
      burner: {
        origin: 'https://app.uniswap.org',
        accountPublicKey: 'pk-1',
        siteIndex: 0,
        epoch: 0,
        retry: 0,
        address: BURNER_ADDR,
        mode: 'sticky',
        chainId: 8453,
        dirtyApprovals: false,
        activeApprovals: [],
        createdAt: 1,
        lastActiveAt: 1
      },
      pendingConfirm: null
    };
    const pk2Snap: ShieldTabStateSnapshot = {
      tabId: 10,
      origin: 'https://app.uniswap.org',
      zone: 'private',
      chainId: 8453,
      burner: null,
      pendingConfirm: null
    };
    storeActions.shieldGetActiveTabState.mockResolvedValueOnce(pk1Snap).mockImplementationOnce(
      () =>
        new Promise<ShieldTabStateSnapshot>(r => {
          resolveSecondFetch = r;
        })
    );

    const { result, rerender } = renderHook(() => useShieldTabState());
    await waitFor(() => expect(result.current.state.zone).toBe('public'));
    expect(result.current.state.burner?.accountPublicKey).toBe('pk-1');

    storeActions.currentAccount = { publicKey: 'pk-2' };
    rerender();

    expect(result.current.state.zone).toBe('private');
    expect(result.current.state.burner).toBeNull();
    expect(storeActions.shieldGetActiveTabState).toHaveBeenCalledTimes(2);

    resolveSecondFetch(pk2Snap);
    await waitFor(() => expect(result.current.state.origin).toBe('https://app.uniswap.org'));
    storeActions.currentAccount = { publicKey: 'pk-1' };
  });

  it('formats USDC and native balances cleanly', () => {
    expect(formatShieldUsdcBalance(0n)).toBe('0.00');
    expect(formatShieldUsdcBalance(25_500_000n)).toBe('25.50');
    expect(formatShieldNativeBalance(0n)).toBe('0');
    expect(formatShieldNativeBalance(10_000n)).toBe('<0.0001');
    expect(formatShieldNativeBalance(150_000_000_000_000_000n)).toBe('0.15');
  });
});
