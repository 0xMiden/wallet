import { act, renderHook, waitFor } from '@testing-library/react';
import type { Address } from 'viem';

import { WalletMessageType, WalletStatus } from 'lib/shared/types';
import type { ShieldTabStateSnapshot } from 'lib/shield/bridge-types';
import { getIntercom, useWalletStore } from 'lib/store';

import {
  formatShieldNativeBalance,
  formatShieldUsdcBalance,
  useShieldBurnerBalances,
  useShieldTabState
} from './use-shield';

const mockUseBurnerShieldEnabled = jest.fn(() => true);
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBurnerShieldEnabled: () => mockUseBurnerShieldEnabled()
}));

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
    mockUseBurnerShieldEnabled.mockReturnValue(true);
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
    expect(formatShieldUsdcBalance(999_000n)).toBe('0.99');
    expect(formatShieldUsdcBalance(1_000n)).toBe('<0.01');
    expect(formatShieldNativeBalance(1_999_990_000_000_000_000n)).toBe('1.9999');
  });

  it('guards useShieldTabState async resolutions against newer push updates, lock, account switch, and unmount', async () => {
    const pushedPublicSnap: ShieldTabStateSnapshot = {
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
    const stalePrivateSnap: ShieldTabStateSnapshot = {
      tabId: 10,
      origin: 'https://stale.example',
      zone: 'private',
      chainId: 10,
      burner: null,
      pendingConfirm: null
    };

    const { result, rerender, unmount } = renderHook(() => useShieldTabState());
    await waitFor(() => expect(result.current.state.origin).toBe('https://app.uniswap.org'));

    const freshRefreshSnap: ShieldTabStateSnapshot = {
      ...pushedPublicSnap,
      origin: 'https://refreshed.example'
    };
    storeActions.shieldGetActiveTabState.mockResolvedValueOnce(freshRefreshSnap);
    await act(async () => {
      await result.current.actions.refreshState();
    });
    expect(result.current.state.origin).toBe('https://refreshed.example');

    let resolveRefresh!: (snap: ShieldTabStateSnapshot) => void;
    storeActions.shieldGetActiveTabState.mockImplementationOnce(
      () =>
        new Promise<ShieldTabStateSnapshot>(r => {
          resolveRefresh = r;
        })
    );
    let pendingRefresh!: Promise<void>;
    act(() => {
      pendingRefresh = result.current.actions.refreshState();
    });
    act(() => {
      for (const h of subscribeHandlers) {
        h({ type: WalletMessageType.ShieldTabStateUpdated, state: pushedPublicSnap });
      }
    });
    expect(result.current.state.origin).toBe('https://app.uniswap.org');
    expect(result.current.state.chainId).toBe(42161);

    resolveRefresh(stalePrivateSnap);
    await act(async () => {
      await pendingRefresh;
    });
    expect(result.current.state.origin).toBe('https://app.uniswap.org');
    expect(result.current.state.chainId).toBe(42161);

    // Late resolution across lock must not restore stale unlocked snapshot.
    let resolveConnect!: (snap: ShieldTabStateSnapshot) => void;
    storeActions.shieldConnectTab.mockImplementationOnce(
      () =>
        new Promise<ShieldTabStateSnapshot>(r => {
          resolveConnect = r;
        })
    );
    let pendingConnect!: Promise<ShieldTabStateSnapshot>;
    act(() => {
      pendingConnect = result.current.actions.connectTab('https://app.uniswap.org', 8453, 'sticky');
    });
    storeActions.status = WalletStatus.Locked;
    rerender();
    expect(result.current.state.origin).toBeNull();

    resolveConnect(pushedPublicSnap);
    await act(async () => {
      await pendingConnect;
    });
    expect(result.current.state.origin).toBeNull();

    // Late resolution across account switch and disconnect/switchChain/setMode guards.
    storeActions.status = WalletStatus.Ready;
    storeActions.currentAccount = { publicKey: 'pk-1' };
    storeActions.shieldGetActiveTabState.mockResolvedValueOnce(pushedPublicSnap);
    rerender();
    await waitFor(() => expect(result.current.state.origin).toBe('https://app.uniswap.org'));

    let resolveDisconnect!: (snap: ShieldTabStateSnapshot) => void;
    storeActions.shieldDisconnectTab.mockImplementationOnce(
      () =>
        new Promise<ShieldTabStateSnapshot>(r => {
          resolveDisconnect = r;
        })
    );
    let pendingDisconnect!: Promise<ShieldTabStateSnapshot>;
    act(() => {
      pendingDisconnect = result.current.actions.disconnectTab('https://app.uniswap.org');
    });
    storeActions.currentAccount = { publicKey: 'pk-2' };
    storeActions.shieldGetActiveTabState.mockImplementationOnce(() => new Promise(() => undefined));
    rerender();
    expect(result.current.state.origin).toBeNull();

    resolveDisconnect(pushedPublicSnap);
    await act(async () => {
      await pendingDisconnect;
    });
    expect(result.current.state.origin).toBeNull();

    let resolveSwitch!: (snap: ShieldTabStateSnapshot) => void;
    let resolveMode!: (snap: ShieldTabStateSnapshot) => void;
    storeActions.shieldSwitchChain.mockImplementationOnce(
      () =>
        new Promise<ShieldTabStateSnapshot>(r => {
          resolveSwitch = r;
        })
    );
    storeActions.shieldSetMode.mockImplementationOnce(
      () =>
        new Promise<ShieldTabStateSnapshot>(r => {
          resolveMode = r;
        })
    );
    let pSwitch!: Promise<ShieldTabStateSnapshot>;
    let pMode!: Promise<ShieldTabStateSnapshot>;
    act(() => {
      pSwitch = result.current.actions.switchChain('https://app.uniswap.org', 42161);
      pMode = result.current.actions.setMode('https://app.uniswap.org', 'oneshot');
    });
    act(() => {
      for (const h of subscribeHandlers) {
        h({ type: WalletMessageType.ShieldTabStateUpdated, state: stalePrivateSnap });
      }
    });
    resolveSwitch(pushedPublicSnap);
    resolveMode(pushedPublicSnap);
    await act(async () => {
      await Promise.all([pSwitch, pMode]);
    });
    expect(result.current.state.origin).toBe('https://stale.example');

    let resolveInitialFetch!: (snap: ShieldTabStateSnapshot) => void;
    storeActions.shieldGetActiveTabState.mockImplementationOnce(
      () =>
        new Promise<ShieldTabStateSnapshot>(r => {
          resolveInitialFetch = r;
        })
    );
    const { result: unmountResult, unmount: unmountSecond } = renderHook(() => useShieldTabState());
    unmountSecond();
    resolveInitialFetch(pushedPublicSnap);
    await Promise.resolve();
    expect(unmountResult.current.state.origin).toBeNull();

    storeActions.currentAccount = { publicKey: 'pk-1' };
    unmount();
  });

  it('clears stale useShieldBurnerBalances immediately when address or chainId changes', async () => {
    const BURNER_B: Address = '0x2222222222222222222222222222222222222222';
    mockScanInventory.mockResolvedValueOnce({
      usdcBalance: 25_000_000n,
      nativeWei: 1_000_000_000_000_000_000n
    });

    const { result, rerender } = renderHook<
      ReturnType<typeof useShieldBurnerBalances>,
      { address?: Address; chainId?: number }
    >(({ address, chainId }) => useShieldBurnerBalances(address, chainId), {
      initialProps: { address: BURNER_ADDR, chainId: 8453 }
    });
    await waitFor(() => expect(result.current.usdcBaseUnits).toBe(25_000_000n));
    expect(result.current.usdcFormatted).toBe('25.00');

    mockScanInventory.mockImplementationOnce(() => new Promise(() => undefined));
    rerender({ address: BURNER_B, chainId: 8453 });
    expect(result.current.loading).toBe(true);
    expect(result.current.usdcBaseUnits).toBe(0n);
    expect(result.current.usdcFormatted).toBe('0.00');
    expect(result.current.nativeWei).toBe(0n);

    mockScanInventory.mockResolvedValueOnce({
      usdcBalance: 12_000_000n,
      nativeWei: 500_000_000_000_000_000n
    });
    rerender({ address: BURNER_B, chainId: 42161 });
    await waitFor(() => expect(result.current.usdcBaseUnits).toBe(12_000_000n));

    mockScanInventory.mockImplementationOnce(() => new Promise(() => undefined));
    rerender({ address: BURNER_B, chainId: 10 });
    expect(result.current.loading).toBe(true);
    expect(result.current.usdcBaseUnits).toBe(0n);

    // Passing undefined clears target key so re-selecting a burner starts cleanly from zero.
    mockScanInventory.mockResolvedValueOnce({
      usdcBalance: 9_000_000n,
      nativeWei: 250_000_000_000_000_000n
    });
    rerender({ address: BURNER_B, chainId: 1 });
    await waitFor(() => expect(result.current.usdcBaseUnits).toBe(9_000_000n));
    rerender({ address: undefined, chainId: 1 });
    expect(result.current.usdcBaseUnits).toBe(0n);
    mockScanInventory.mockImplementationOnce(() => new Promise(() => undefined));
    rerender({ address: BURNER_B, chainId: 1 });
    expect(result.current.loading).toBe(true);
    expect(result.current.usdcBaseUnits).toBe(0n);
  });

  it('performs zero intercom calls, subscriptions, or balance scans when features.burnerShield is disabled', async () => {
    mockUseBurnerShieldEnabled.mockReturnValue(false);
    const { result, unmount } = renderHook(() => useShieldTabState({ isSidePanel: true }));
    expect(result.current.isReady).toBe(false);
    expect(result.current.state.zone).toBe('private');
    expect(result.current.state.origin).toBeNull();
    expect(storeActions.shieldGetActiveTabState).not.toHaveBeenCalled();
    expect(storeActions.shieldSetSidePanelOpen).not.toHaveBeenCalled();
    expect(getIntercom).not.toHaveBeenCalled();

    await expect(result.current.actions.connectTab('https://app.uniswap.org', 8453)).rejects.toThrow(
      'Burner Shield is disabled'
    );
    await expect(result.current.actions.disconnectTab('https://app.uniswap.org')).rejects.toThrow(
      'Burner Shield is disabled'
    );
    await expect(result.current.actions.switchChain('https://app.uniswap.org', 42161)).rejects.toThrow(
      'Burner Shield is disabled'
    );
    await expect(result.current.actions.setMode('https://app.uniswap.org', 'oneshot')).rejects.toThrow(
      'Burner Shield is disabled'
    );
    await expect(result.current.actions.rotateBurner('https://app.uniswap.org')).rejects.toThrow(
      'Burner Shield is disabled'
    );
    await expect(result.current.actions.retireBurner('https://app.uniswap.org')).rejects.toThrow(
      'Burner Shield is disabled'
    );
    await expect(
      result.current.actions.updateBurner('https://app.uniswap.org', { dirtyApprovals: true })
    ).rejects.toThrow('Burner Shield is disabled');
    await expect(result.current.actions.listBurners()).rejects.toThrow('Burner Shield is disabled');
    await expect(result.current.actions.resolveConfirm('id-1', true)).rejects.toThrow('Burner Shield is disabled');
    await expect(result.current.actions.getPendingConfirm('id-1')).rejects.toThrow('Burner Shield is disabled');
    await expect(result.current.actions.previewAddresses(0, 1, 1)).rejects.toThrow('Burner Shield is disabled');
    await expect(result.current.actions.getTransitRingStatus()).rejects.toThrow('Burner Shield is disabled');
    await expect(result.current.actions.ensureTransitRing()).rejects.toThrow('Burner Shield is disabled');
    await expect(result.current.actions.submitInternalBatch('https://app.uniswap.org', 8453, [])).rejects.toThrow(
      'Burner Shield is disabled'
    );
    await act(async () => {
      await result.current.actions.refreshState();
    });

    expect(storeActions.shieldConnectTab).not.toHaveBeenCalled();
    expect(storeActions.shieldDisconnectTab).not.toHaveBeenCalled();
    expect(storeActions.shieldGetActiveTabState).not.toHaveBeenCalled();
    expect(storeActions.shieldSetSidePanelOpen).not.toHaveBeenCalled();
    unmount();
    expect(storeActions.shieldSetSidePanelOpen).not.toHaveBeenCalled();

    const { result: balResult } = renderHook(() => useShieldBurnerBalances(BURNER_ADDR, 8453));
    expect(balResult.current.loading).toBe(false);
    expect(balResult.current.usdcBaseUnits).toBe(0n);
    expect(balResult.current.nativeWei).toBe(0n);
    act(() => balResult.current.refresh());
    expect(mockScanInventory).not.toHaveBeenCalled();
  });

  it('returns DEFAULT_SNAPSHOT synchronously on transition render when account switches or flag disables', async () => {
    const snapA: ShieldTabStateSnapshot = {
      tabId: 1,
      origin: 'https://app.uniswap.org',
      zone: 'public',
      chainId: 8453,
      burner: null,
      pendingConfirm: null,
      connectedOrigins: ['https://app.uniswap.org']
    };
    storeActions.shieldGetActiveTabState.mockResolvedValueOnce(snapA);
    const seenOrigins: Array<string | null> = [];
    const { rerender } = renderHook(() => {
      const res = useShieldTabState();
      seenOrigins.push(res.state.origin);
      return res;
    });
    await waitFor(() => {
      expect(seenOrigins.at(-1)).toBe('https://app.uniswap.org');
    });

    // Switch account: very first render for pk-2 must immediately expose origin null (not snapA).
    seenOrigins.length = 0;
    storeActions.currentAccount = { publicKey: 'pk-2' };
    storeActions.shieldGetActiveTabState.mockReturnValueOnce(new Promise(() => undefined));
    rerender();
    expect(seenOrigins[0]).toBeNull();

    // Restore account and disable flag: synchronous render must expose origin null.
    storeActions.currentAccount = { publicKey: 'pk-1' };
    mockUseBurnerShieldEnabled.mockReturnValue(false);
    seenOrigins.length = 0;
    rerender();
    expect(seenOrigins[0]).toBeNull();
  });
});
