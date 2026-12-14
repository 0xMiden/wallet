import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { adoptEndpointState, buildNetworkChoiceOverride, getEndpointState } from 'lib/miden-chain/effective-endpoints';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import {
  isBridgeConfigReady,
  isSidebarStripLiveSettled,
  readWarmSidebarPerpsStrip,
  readWarmSidebarPredictionsStrip
} from './sidebar-home-strips';

describe('sidebar-home-strips', () => {
  const prevWallet = useWalletStore.getState();
  const prevEndpointState = getEndpointState();

  beforeEach(() => {
    adoptEndpointState({ override: null, feeFaucetId: prevEndpointState.feeFaucetId });
    delete window.sidebarWarmStrips;
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-1' } as never
    });
  });

  afterEach(() => {
    adoptEndpointState(prevEndpointState);
    delete window.sidebarWarmStrips;
    useWalletStore.setState({
      status: prevWallet.status,
      currentAccount: prevWallet.currentAccount
    });
  });

  it('preserves warm strips on initial account hydration and network-matching endpoint subscription updates', () => {
    useWalletStore.setState({ status: WalletStatus.Idle, currentAccount: null });
    window.sidebarWarmStrips = {
      accountId: 'acct-warm',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      strips: {
        perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 },
        predictions: {
          totalExposureUsd: 12,
          positionCount: 1,
          totalUnrealizedPnl: 2,
          hasCostBasis: true,
          closeOnly: false
        }
      }
    };

    // Hydrating Idle -> Ready for the same account must not wipe warm strips.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-warm' } as never });
    expect(readWarmSidebarPerpsStrip('acct-warm', MIDEN_NETWORK_NAME.TESTNET)?.totalExposureUsd).toBe(4.65);
    expect(readWarmSidebarPredictionsStrip('acct-warm', MIDEN_NETWORK_NAME.TESTNET)?.totalExposureUsd).toBe(12);

    // Adopting an endpoint override whose network matches the warm strips keeps them alive.
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.TESTNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    expect(readWarmSidebarPerpsStrip('acct-warm', MIDEN_NETWORK_NAME.TESTNET)?.totalExposureUsd).toBe(4.65);

    // Switching to another network clears warm strips.
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    expect(window.sidebarWarmStrips).toBeUndefined();
  });

  it('clears warm strips when switching accounts or locking the wallet', () => {
    window.sidebarWarmStrips = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } }
    };

    useWalletStore.setState({ currentAccount: { publicKey: 'acct-2' } as never });
    expect(window.sidebarWarmStrips).toBeUndefined();

    window.sidebarWarmStrips = {
      accountId: 'acct-2',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } }
    };
    useWalletStore.setState({ status: WalletStatus.Locked });
    expect(window.sidebarWarmStrips).toBeUndefined();

    // Switching from null -> mismatched account also clears warm strips.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: null });
    window.sidebarWarmStrips = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } }
    };
    useWalletStore.setState({ currentAccount: { publicKey: 'acct-2' } as never });
    expect(window.sidebarWarmStrips).toBeUndefined();
  });

  it('requires exposureChecking=false or all known burner snapshots before marking live strips settled', () => {
    expect(isSidebarStripLiveSettled({ loaded: false, exposureChecking: true, burners: [], burnerSnapshots: {} })).toBe(
      false
    );
    expect(isSidebarStripLiveSettled({ loaded: true, exposureChecking: true, burners: [], burnerSnapshots: {} })).toBe(
      false
    );
    expect(
      isSidebarStripLiveSettled({
        loaded: true,
        exposureChecking: true,
        burners: [{ index: 0 }, { index: 1 }],
        burnerSnapshots: { 0: {} }
      })
    ).toBe(false);
    expect(
      isSidebarStripLiveSettled({
        loaded: true,
        exposureChecking: true,
        burners: [{ index: 0 }, { index: 1 }],
        burnerSnapshots: { 0: {}, 1: {} }
      })
    ).toBe(true);
    expect(
      isSidebarStripLiveSettled({ loaded: false, exposureChecking: false, burners: [], burnerSnapshots: {} })
    ).toBe(true);
  });

  it('computes bridge config readiness consistently', () => {
    expect(isBridgeConfigReady({ hydrated: true, status: 'loading' })).toBe(true);
    expect(isBridgeConfigReady({ hydrated: false, status: 'ready' })).toBe(true);
    expect(isBridgeConfigReady({ hydrated: false, status: 'loading' })).toBe(false);
  });
});
