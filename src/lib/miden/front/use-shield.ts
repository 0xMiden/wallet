import { useCallback, useEffect, useMemo, useState } from 'react';

import { formatUnits, type Address, type Hex } from 'viem';

import { evmRpcChain } from 'lib/evm/rpc-chain';
import type { IShieldBurner, ShieldBurnerMode } from 'lib/miden/db/types';
import type { ShieldBurnerPatch, ShieldTransitRingStatus } from 'lib/shared/types';
import { WalletMessageType, WalletStatus } from 'lib/shared/types';
import type { ShieldPendingConfirmView, ShieldTabStateSnapshot } from 'lib/shield/bridge-types';
import { SHIELD_DEFAULT_CHAIN_ID } from 'lib/shield/constants';
import { defaultReadRpc } from 'lib/shield/provider';
import type { PreviewShieldAddress } from 'lib/shield/recovery/scanner';
import { scanBurnerInventory } from 'lib/shield/sweep';
import { getIntercom, useWalletStore } from 'lib/store';

export interface ShieldBurnerBalanceSnapshot {
  loading: boolean;
  usdcBaseUnits: bigint;
  nativeWei: bigint;
  usdcFormatted: string;
  nativeFormatted: string;
  usdEstimate: number;
  error: boolean;
}

const EMPTY_BALANCE: ShieldBurnerBalanceSnapshot = {
  loading: false,
  usdcBaseUnits: 0n,
  nativeWei: 0n,
  usdcFormatted: '0.00',
  nativeFormatted: '0',
  usdEstimate: 0,
  error: false
};

export function createShieldEthCall(chainId: number): (to: Address, data: Hex) => Promise<Hex> {
  const reader = defaultReadRpc(id => {
    const url = evmRpcChain(id)?.rpcUrls.default.http[0];
    if (!url) throw new Error(`No RPC configured for chain ${id}`);
    return url;
  });
  return async (to, data) => {
    const res = await reader(chainId, 'eth_call', [{ to, data }, 'latest']);
    return (typeof res === 'string' && res.startsWith('0x') ? res : '0x') as Hex;
  };
}

export function formatShieldUsdcBalance(baseUnits: bigint): string {
  const num = Number(formatUnits(baseUnits, 6));
  if (!Number.isFinite(num) || num <= 0) return '0.00';
  return num.toFixed(2);
}

export function formatShieldNativeBalance(wei: bigint): string {
  if (wei <= 0n) return '0';
  const raw = formatUnits(wei, 18);
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num < 0.0001) return '<0.0001';
  return num.toFixed(4).replace(/\.?0+$/, '');
}

const DEFAULT_SNAPSHOT: ShieldTabStateSnapshot = {
  tabId: null,
  origin: null,
  zone: 'private',
  chainId: SHIELD_DEFAULT_CHAIN_ID,
  burner: null,
  pendingConfirm: null
};

export interface ShieldActions {
  connectTab: (origin: string, chainId?: number, mode?: ShieldBurnerMode) => Promise<ShieldTabStateSnapshot>;
  disconnectTab: (origin: string) => Promise<ShieldTabStateSnapshot>;
  switchChain: (origin: string, chainId: number) => Promise<ShieldTabStateSnapshot>;
  setMode: (origin: string, mode: ShieldBurnerMode) => Promise<ShieldTabStateSnapshot>;
  rotateBurner: (origin: string, chainId?: number) => Promise<IShieldBurner>;
  retireBurner: (origin: string) => Promise<IShieldBurner>;
  updateBurner: (origin: string, patch: ShieldBurnerPatch) => Promise<IShieldBurner>;
  listBurners: (includeRetired?: boolean) => Promise<IShieldBurner[]>;
  resolveConfirm: (
    confirmId: string,
    approved: boolean,
    clampedCalls?: Array<{ to: Address; value: string; data: Hex }>
  ) => Promise<boolean>;
  getPendingConfirm: (confirmId: string) => Promise<ShieldPendingConfirmView | null>;
  previewAddresses: (
    startSiteIndex: number,
    siteCount: number,
    epochsPerSite: number,
    startEpoch?: number
  ) => Promise<PreviewShieldAddress[]>;
  getTransitRingStatus: () => Promise<ShieldTransitRingStatus>;
  ensureTransitRing: () => Promise<ShieldTransitRingStatus>;
  submitInternalBatch: (
    origin: string,
    chainId: number,
    calls: Array<{ to: Address; value: string; data: Hex }>,
    target?: { siteIndex: number; epoch: number }
  ) => Promise<{ jobId: Hex; txHash: Hex }>;
  refreshState: () => Promise<void>;
}

export function useShieldTabState(options?: { isSidePanel?: boolean }) {
  const isSidePanel = options?.isSidePanel === true;
  const status = useWalletStore(s => s.status);
  const currentAccountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const isReady = status === WalletStatus.Ready && Boolean(currentAccountPublicKey);

  const [state, setState] = useState<ShieldTabStateSnapshot>(DEFAULT_SNAPSHOT);

  const refreshState = useCallback(async () => {
    if (!isReady) return;
    try {
      const fn = useWalletStore.getState()?.shieldGetActiveTabState;
      if (typeof fn !== 'function') return;
      const snap = await fn();
      setState(snap);
    } catch {
      // Non-fatal in popup/offline contexts
    }
  }, [isReady]);

  useEffect(() => {
    if (!isReady) {
      setState(DEFAULT_SNAPSHOT);
      return;
    }

    let cancelled = false;
    setState(DEFAULT_SNAPSHOT);
    const getActive = useWalletStore.getState()?.shieldGetActiveTabState;
    if (typeof getActive === 'function') {
      void getActive()
        .then(snap => {
          if (!cancelled) setState(snap);
        })
        .catch(() => undefined);
    }

    const intercom = typeof getIntercom === 'function' ? getIntercom() : null;
    const unsub =
      typeof intercom?.subscribe === 'function'
        ? intercom.subscribe((msg: { type?: WalletMessageType; state?: ShieldTabStateSnapshot }) => {
            if (msg.type === WalletMessageType.ShieldTabStateUpdated && msg.state && !cancelled) {
              setState(msg.state);
            }
          })
        : () => undefined;

    const setSidePanelOpen = useWalletStore.getState()?.shieldSetSidePanelOpen;
    if (isSidePanel && typeof setSidePanelOpen === 'function') {
      void setSidePanelOpen(true).catch(() => undefined);
    }

    const onPageHide = () => {
      const closePanel = useWalletStore.getState()?.shieldSetSidePanelOpen;
      if (isSidePanel && typeof closePanel === 'function') {
        void closePanel(false).catch(() => undefined);
      }
    };
    if (isSidePanel && typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
    }

    return () => {
      cancelled = true;
      unsub();
      if (isSidePanel) {
        if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
        const closePanel = useWalletStore.getState()?.shieldSetSidePanelOpen;
        if (typeof closePanel === 'function') {
          void closePanel(false).catch(() => undefined);
        }
      }
    };
  }, [isReady, currentAccountPublicKey, isSidePanel]);

  const requireAccount = useCallback(() => {
    if (!currentAccountPublicKey) {
      throw new Error('No active Bread account selected.');
    }
    return currentAccountPublicKey;
  }, [currentAccountPublicKey]);

  const connectTab = useCallback(
    async (origin: string, chainId?: number, mode?: ShieldBurnerMode) => {
      const snap = await useWalletStore.getState().shieldConnectTab(requireAccount(), origin, chainId, mode);
      setState(snap);
      return snap;
    },
    [requireAccount]
  );

  const disconnectTab = useCallback(async (origin: string) => {
    const snap = await useWalletStore.getState().shieldDisconnectTab(origin);
    setState(snap);
    return snap;
  }, []);

  const switchChain = useCallback(
    async (origin: string, chainId: number) => {
      const snap = await useWalletStore.getState().shieldSwitchChain(requireAccount(), origin, chainId);
      setState(snap);
      return snap;
    },
    [requireAccount]
  );

  const setMode = useCallback(
    async (origin: string, mode: ShieldBurnerMode) => {
      const snap = await useWalletStore.getState().shieldSetMode(requireAccount(), origin, mode);
      setState(snap);
      return snap;
    },
    [requireAccount]
  );

  const rotateBurner = useCallback(
    async (origin: string, chainId?: number) => {
      const burner = await useWalletStore
        .getState()
        .shieldRotateBurner(requireAccount(), origin, chainId ?? state.chainId ?? SHIELD_DEFAULT_CHAIN_ID);
      await refreshState();
      return burner;
    },
    [requireAccount, state.chainId, refreshState]
  );

  const retireBurner = useCallback(
    async (origin: string) => {
      const burner = await useWalletStore.getState().shieldRetireBurner(requireAccount(), origin);
      await refreshState();
      return burner;
    },
    [requireAccount, refreshState]
  );

  const updateBurner = useCallback(
    async (origin: string, patch: ShieldBurnerPatch) =>
      useWalletStore.getState().shieldUpdateBurner(requireAccount(), origin, patch),
    [requireAccount]
  );

  const listBurners = useCallback(
    async (includeRetired = false) => useWalletStore.getState().shieldListBurners(requireAccount(), includeRetired),
    [requireAccount]
  );

  const resolveConfirm = useCallback(
    async (confirmId: string, approved: boolean, clampedCalls?: Array<{ to: Address; value: string; data: Hex }>) => {
      const ok = await useWalletStore.getState().shieldResolveConfirm(confirmId, approved, clampedCalls);
      await refreshState();
      return ok;
    },
    [refreshState]
  );

  const getPendingConfirm = useCallback(
    async (confirmId: string) => useWalletStore.getState().shieldGetPendingConfirm(confirmId),
    []
  );

  const previewAddresses = useCallback(
    async (startSiteIndex: number, siteCount: number, epochsPerSite: number, startEpoch?: number) =>
      useWalletStore
        .getState()
        .shieldPreviewAddresses(requireAccount(), startSiteIndex, siteCount, epochsPerSite, startEpoch),
    [requireAccount]
  );

  const getTransitRingStatus = useCallback(
    async () => useWalletStore.getState().shieldGetTransitRingStatus(requireAccount()),
    [requireAccount]
  );

  const ensureTransitRing = useCallback(
    async () => useWalletStore.getState().shieldEnsureTransitRing(requireAccount()),
    [requireAccount]
  );

  const submitInternalBatch = useCallback(
    async (
      origin: string,
      chainId: number,
      calls: Array<{ to: Address; value: string; data: Hex }>,
      target?: { siteIndex: number; epoch: number }
    ) => useWalletStore.getState().shieldSubmitInternalBatch(requireAccount(), origin, chainId, calls, target),
    [requireAccount]
  );

  const actions = useMemo<ShieldActions>(
    () => ({
      connectTab,
      disconnectTab,
      switchChain,
      setMode,
      rotateBurner,
      retireBurner,
      updateBurner,
      listBurners,
      resolveConfirm,
      getPendingConfirm,
      previewAddresses,
      getTransitRingStatus,
      ensureTransitRing,
      submitInternalBatch,
      refreshState
    }),
    [
      connectTab,
      disconnectTab,
      switchChain,
      setMode,
      rotateBurner,
      retireBurner,
      updateBurner,
      listBurners,
      resolveConfirm,
      getPendingConfirm,
      previewAddresses,
      getTransitRingStatus,
      ensureTransitRing,
      submitInternalBatch,
      refreshState
    ]
  );

  return {
    isReady,
    accountPublicKey: currentAccountPublicKey,
    state,
    actions
  };
}

export function useShieldBurnerBalances(address?: Address | null, chainId?: number) {
  const [balance, setBalance] = useState<ShieldBurnerBalanceSnapshot>(EMPTY_BALANCE);
  const [tick, setTick] = useState(0);

  const refresh = useCallback(() => {
    setTick(t => t + 1);
  }, []);

  useEffect(() => {
    if (!address || !chainId) {
      setBalance(EMPTY_BALANCE);
      return;
    }

    let cancelled = false;
    setBalance(prev => ({ ...prev, loading: true, error: false }));

    void scanBurnerInventory({
      chainId,
      burnerAddress: address,
      ethCall: createShieldEthCall(chainId)
    })
      .then(inv => {
        if (cancelled) return;
        const usdcNum = Number(formatUnits(inv.usdcBalance, 6));
        setBalance({
          loading: false,
          usdcBaseUnits: inv.usdcBalance,
          nativeWei: inv.nativeWei,
          usdcFormatted: formatShieldUsdcBalance(inv.usdcBalance),
          nativeFormatted: formatShieldNativeBalance(inv.nativeWei),
          usdEstimate: Number.isFinite(usdcNum) ? usdcNum : 0,
          error: false
        });
      })
      .catch(() => {
        if (cancelled) return;
        setBalance({ ...EMPTY_BALANCE, error: true });
      });

    return () => {
      cancelled = true;
    };
  }, [address, chainId, tick]);

  return { ...balance, refresh };
}
