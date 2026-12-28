import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { adoptEndpointState, buildNetworkChoiceOverride, getEndpointState } from 'lib/miden-chain/effective-endpoints';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import {
  isBridgeConfigReady,
  isSidebarStripLiveSettled,
  readWarmSidebarPerpsStrip,
  readWarmSidebarPredictionsStrip,
  resolveSidebarPerpsStrip,
  resolveSidebarPredictionsStrip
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

  it('resolves Perps and Predictions strips settled-first without letting partial snapshots override warm strips', () => {
    window.sidebarWarmStrips = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      strips: {
        perps: { totalExposureUsd: 4.65, positionCount: 1, totalUnrealizedPnl: 0.25 },
        predictions: {
          totalExposureUsd: 75.5,
          positionCount: 1,
          totalUnrealizedPnl: 10.5,
          hasCostBasis: true,
          closeOnly: false
        }
      }
    };

    const partialPerps = {
      loaded: true,
      exposureChecking: true,
      hasAnyExposure: true,
      totalExposureUsd: 540.25,
      burners: [{ index: 0 }, { index: 1 }],
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: '0x11',
          userRole: 'user',
          activated: true,
          accountValueUsd: '540.25',
          withdrawableUsd: '300',
          spotUsdcUsd: '0',
          clearinghouse: {
            marginSummary: { accountValue: '540.25', totalNtlPos: '1000', totalRawUsd: '500', totalMarginUsed: '240' },
            crossMarginSummary: {
              accountValue: '540.25',
              totalNtlPos: '1000',
              totalRawUsd: '500',
              totalMarginUsed: '240'
            },
            crossMaintenanceMarginUsed: '25',
            withdrawable: '300',
            assetPositions: [
              {
                type: 'oneWay',
                position: {
                  coin: 'BTC',
                  szi: '0.01',
                  leverage: { type: 'cross', value: 10 },
                  entryPx: '95000',
                  positionValue: '980',
                  unrealizedPnl: '30.5',
                  returnOnEquity: '0.3',
                  liquidationPx: '70000',
                  marginUsed: '98',
                  maxLeverage: 40
                }
              }
            ],
            time: 1
          },
          openOrders: [],
          updatedAt: 1
        } as never
      }
    };

    const partialPred = {
      loaded: true,
      exposureChecking: true,
      hasAnyExposure: true,
      totalExposureUsd: 120,
      burners: [{ index: 0 }, { index: 1 }],
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: '0x11',
          userRole: 'user',
          activated: true,
          spotUsdcUsd: '20',
          perpWithdrawableUsd: '0',
          perpAccountValueUsd: '0',
          outcomeSharesValueUsd: '100',
          clearinghouse: null,
          spotBalances: [],
          openOrders: [],
          holdings: [
            {
              outcomeId: 1,
              marketId: 1,
              question: 'Q',
              side: 'yes',
              shares: '10',
              priceUsd: '1',
              marketValueUsd: '100',
              entryNtlUsd: '90'
            }
          ],
          updatedAt: 1
        } as never
      }
    };

    // Unsettled with warm strip + partial snapshots -> warm strip wins, closeOnly thunk stays lazy.
    const getCloseOnly = jest.fn(() => true);
    expect(
      resolveSidebarPerpsStrip(partialPerps, 'acct-1', MIDEN_NETWORK_NAME.TESTNET, { requireSnapshots: true })
    ).toEqual({
      settledLive: false,
      summary: { totalExposureUsd: 4.65, positionCount: 1, totalUnrealizedPnl: 0.25 }
    });
    expect(
      resolveSidebarPredictionsStrip(partialPred, 'acct-1', MIDEN_NETWORK_NAME.TESTNET, getCloseOnly, {
        requireSnapshots: true
      })
    ).toEqual({
      settledLive: false,
      summary: {
        totalExposureUsd: 75.5,
        positionCount: 1,
        totalUnrealizedPnl: 10.5,
        hasCostBasis: true,
        closeOnly: false
      }
    });
    expect(getCloseOnly).not.toHaveBeenCalled();

    // Unsettled without warm strip falls back to live summary when requireSnapshots constraint holds.
    delete window.sidebarWarmStrips;
    expect(
      resolveSidebarPerpsStrip(partialPerps, 'acct-1', MIDEN_NETWORK_NAME.TESTNET, { requireSnapshots: true })
    ).toEqual({
      settledLive: false,
      summary: { totalExposureUsd: 540.25, positionCount: 1, totalUnrealizedPnl: 30.5 }
    });
    expect(
      resolveSidebarPerpsStrip({ ...partialPerps, burnerSnapshots: {} }, 'acct-1', MIDEN_NETWORK_NAME.TESTNET, {
        requireSnapshots: true
      })
    ).toEqual({ settledLive: false, summary: null });

    // Settled with zero exposure ignores any warm strip and returns null.
    window.sidebarWarmStrips = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      strips: { perps: { totalExposureUsd: 4.65, positionCount: 1, totalUnrealizedPnl: 0.25 } }
    };
    expect(
      resolveSidebarPerpsStrip(
        {
          loaded: true,
          exposureChecking: false,
          hasAnyExposure: false,
          totalExposureUsd: 0,
          burners: [],
          burnerSnapshots: {}
        },
        'acct-1',
        MIDEN_NETWORK_NAME.TESTNET
      )
    ).toEqual({ settledLive: true, summary: null });

    // Settled live exposure invokes closeOnly and summarizes live snapshots.
    expect(
      resolveSidebarPredictionsStrip(
        { ...partialPred, exposureChecking: false },
        'acct-1',
        MIDEN_NETWORK_NAME.TESTNET,
        getCloseOnly,
        { requireSnapshots: true }
      )
    ).toEqual({
      settledLive: true,
      summary: {
        totalExposureUsd: 120,
        positionCount: 1,
        totalUnrealizedPnl: 10,
        hasCostBasis: true,
        closeOnly: true
      }
    });
    expect(getCloseOnly).toHaveBeenCalledTimes(1);
  });
});
