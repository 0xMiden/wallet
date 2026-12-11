import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { HIDE_BALANCES_STORAGE_KEY } from 'lib/markets/hooks';
import { preloadStorage, putToStorage } from 'lib/miden/front/storage';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsMarket } from 'lib/perps/types';
import { useWalletStore } from 'lib/store';
import { goBack, HistoryAction, navigate } from 'lib/woozie';

import { PerpsPositionDetail } from '../PerpsPositionDetail';

jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => false }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
let mockAlertLocation = { pathname: '', search: '' };
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  createLocationState: () => ({ href: '/', historyPosition: 0 }),
  goBack: jest.fn(),
  navigate: jest.fn()
}));
jest.mock('screens/alerts/useAlertLocation', () => ({ useAlertLocation: () => mockAlertLocation }));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual('lib/miden-chain/effective-endpoints');
  return { ...actual, getEffectiveNetworkName: jest.fn(actual.getEffectiveNetworkName) };
});
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({
    open,
    onOpenChange,
    children
  }: {
    open?: boolean;
    onOpenChange?: (nextOpen: boolean) => void;
    children: React.ReactNode;
  }) =>
    open ? (
      <div>
        {children}
        <button type="button" onClick={() => onOpenChange?.(false)}>
          Dismiss drawer
        </button>
      </div>
    ) : null,
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

let mockCloseOnly = false;
const mockUpdateMargin = jest.fn().mockResolvedValue(undefined);
const mockPlaceOrder = jest.fn();
const mockReadAccount = () => useWalletStore.getState().currentAccount?.publicKey ?? 'mid1acct';
const mockReadNetwork = jest.mocked(getEffectiveNetworkName);
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => ({
    closeOnly: mockCloseOnly,
    snapshot: { network: mockReadNetwork(), status: 'ready', config: null, derived: null, lastFetch: null },
    perpsConfig: {
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 40,
      termsVersion: 'v1'
    },
    accountPublicKey: mockReadAccount(),
    infoClient: {},
    exchangeClient: { placeOrder: mockPlaceOrder, updateIsolatedMargin: mockUpdateMargin },
    refreshSnapshot: mockRefreshSnapshot
  })
}));

const BTC_MARKET: PerpsMarket = {
  assetIndex: 0,
  coin: 'BTC',
  szDecimals: 4,
  maxLeverage: 40,
  onlyIsolated: false,
  markPx: '98000',
  oraclePx: '98000',
  midPx: '98000',
  prevDayPx: '95000',
  change24hPct: 3.15,
  dayNtlVlm: '1000000000',
  openInterest: '500000000',
  fundingRate: '0.0001',
  nextFundingTime: 1_700_003_600_000
};

describe('PerpsPositionDetail', () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = jest.fn();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCloseOnly = false;
    await putToStorage(HIDE_BALANCES_STORAGE_KEY, false);
    await preloadStorage([HIDE_BALANCES_STORAGE_KEY]);
    mockAlertLocation = { pathname: '', search: '' };
    usePerpsStore.setState({
      markets: [BTC_MARKET],
      mids: { BTC: '98000' },
      feedStale: false,
      slippageBps: 50,
      burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
      activeBurnerIndex: 0,
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: '0x1111111111111111111111111111111111111111',
          userRole: 'user',
          activated: true,
          accountValueUsd: '600',
          withdrawableUsd: '400',
          spotUsdcUsd: '0',
          clearinghouse: {
            marginSummary: { accountValue: '600', totalNtlPos: '980', totalRawUsd: '600', totalMarginUsed: '100' },
            crossMarginSummary: { accountValue: '600', totalNtlPos: '980', totalRawUsd: '600', totalMarginUsed: '100' },
            crossMaintenanceMarginUsed: '10',
            withdrawable: '400',
            time: 1,
            assetPositions: [
              {
                type: 'oneWay',
                position: {
                  coin: 'BTC',
                  szi: '0.01',
                  leverage: { type: 'isolated', value: 10 },
                  entryPx: '95000',
                  positionValue: '980',
                  unrealizedPnl: '30',
                  returnOnEquity: '0.30',
                  liquidationPx: '86000',
                  marginUsed: '100',
                  maxLeverage: 40,
                  cumFunding: { allTime: '-2.5', sinceOpen: '-1.25', sinceChange: '-1.25' }
                }
              }
            ]
          },
          openOrders: [],
          updatedAt: 1
        }
      }
    });
  });

  it('displays position telemetry, Margin/Close/Reverse/TP-SL/Share actions, and opens drawers', () => {
    render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByText('+$30.00')).toBeInTheDocument();
    expect(screen.getByTestId('perps-position-close-btn')).not.toBeDisabled();
    expect(screen.getByTestId('perps-position-reverse-btn')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('perps-position-close-btn'));
    expect(screen.getByTestId('perps-close-drawer-submit')).toBeInTheDocument();
  });

  it('renders the unavailable state for a position with an invalid size', () => {
    const snapshot = usePerpsStore.getState().burnerSnapshots[0]!;
    const clearinghouse = snapshot.clearinghouse!;
    const original = clearinghouse.assetPositions[0]!;
    const position = { ...original, position: { ...original.position, szi: 'NaN' } };
    usePerpsStore.setState({
      burnerSnapshots: { 0: { ...snapshot, clearinghouse: { ...clearinghouse, assetPositions: [position] } } }
    });

    render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.queryByTestId('perps-position-close-btn')).not.toBeInTheDocument();
    expect(screen.queryByText(/perpsShort/)).not.toBeInTheDocument();
  });

  it('reopens the close drawer when the same action URL is visited again', () => {
    const pathname = '/perps/position/BTC';
    const search = '?action=close';
    mockAlertLocation = { pathname, search };
    const { rerender } = render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByTestId('perps-close-drawer-submit')).toBeInTheDocument();
    expect(navigate).toHaveBeenCalledWith(pathname, HistoryAction.Replace);

    mockAlertLocation = { pathname, search: '' };
    rerender(<PerpsPositionDetail coin="BTC" />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss drawer' }));
    expect(screen.queryByTestId('perps-close-drawer-submit')).not.toBeInTheDocument();

    mockAlertLocation = { pathname, search };
    rerender(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByTestId('perps-close-drawer-submit')).toBeInTheDocument();
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('keeps an unbound legacy margin alert from targeting the currently selected burner', () => {
    const state = usePerpsStore.getState();
    const address = '0x2222222222222222222222222222222222222222' as const;
    const burner = { ...state.burners[0]!, index: 1, address };
    usePerpsStore.setState({
      activeBurnerIndex: 1,
      burners: [...state.burners, burner],
      burnerSnapshots: {
        ...state.burnerSnapshots,
        1: { ...state.burnerSnapshots[0]!, burnerIndex: 1, address }
      }
    });
    useAlertsStore.getState().reset();
    mockAlertLocation = { pathname: '/perps/position/BTC', search: '?action=add-margin&alertId=evt_old_margin' };
    render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByTestId('perps-position-margin-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-margin-drawer-submit')).not.toBeInTheDocument();
    expect(navigate).toHaveBeenCalledWith('/alerts?tab=inbox', HistoryAction.Replace);
    expect(usePerpsStore.getState().activeBurnerIndex).toBe(1);
  });

  it.each([
    { scenario: 'isolated with a selected position', selectedHasPosition: true, crossMargin: false },
    { scenario: 'isolated without a selected position', selectedHasPosition: false, crossMargin: false },
    { scenario: 'cross-margin rescue', selectedHasPosition: true, crossMargin: true }
  ])('targets the verified burner only for $scenario', async ({ selectedHasPosition, crossMargin }) => {
    const originalAccount = useWalletStore.getState().currentAccount;
    const account = { ...originalAccount, publicKey: 'mid1acct' } as NonNullable<typeof originalAccount>;
    const network = getEffectiveNetworkName();
    const scope = buildAlertScopeKey(account.publicKey, network);
    const perps = usePerpsStore.getState();
    const burnerAddress = '0x2222222222222222222222222222222222222222' as const;
    const burner = { ...perps.burners[0]!, index: 1, address: burnerAddress };
    const pathname = '/perps/position/BTC';
    const search = '?action=add-margin&alertId=evt_proven_margin';
    useAlertsStore.getState().reset();
    useWalletStore.setState({ currentAccount: account });
    const selected = perps.burnerSnapshots[0]!;
    const clearinghouse = selected.clearinghouse!;
    usePerpsStore.setState({
      markets: perps.markets,
      burners: [...perps.burners, burner],
      burnerSnapshots: {
        0: selectedHasPosition ? selected : { ...selected, clearinghouse: null },
        1: {
          ...selected,
          burnerIndex: 1,
          address: burnerAddress,
          clearinghouse: crossMargin
            ? {
                ...clearinghouse,
                assetPositions: clearinghouse.assetPositions.map(item => ({
                  ...item,
                  position: { ...item.position, leverage: { type: 'cross', value: 10 } }
                }))
              }
            : clearinghouse
        }
      }
    });
    const target = { burnerAddress };
    useAlertsStore.getState().recordInboxItem(scope, {
      ...target,
      id: 'evt_proven_margin',
      dedupKey: 'margin-fixture',
      notificationId: 101,
      kind: 'liquidation_urgent',
      category: 'perps',
      severity: 'urgent',
      accountPublicKey: account.publicKey,
      network,
      createdAt: Date.now(),
      redactedTitle: 'Urgent position alert',
      redactedBody: 'Open Bread',
      detailedTitle: 'Review margin',
      detailedBody: 'Margin alert',
      route: `${pathname}${search}`
    });
    mockAlertLocation = { pathname, search };
    const { rerender, unmount } = render(<PerpsPositionDetail coin="BTC" />);

    try {
      expect(usePerpsStore.getState().activeBurnerIndex).toBe(0);
      const submitId = crossMargin ? 'perps-close-drawer-submit' : 'perps-margin-drawer-submit';
      if (crossMargin) {
        fireEvent.click(screen.getByTestId('cross-margin-close-btn'));
      } else {
        fireEvent.change(screen.getByTestId('perps-margin-amount-input'), { target: { value: '1' } });
      }
      fireEvent.click(screen.getByTestId(submitId));
      const closeArgs = expect.objectContaining({ accountPublicKey: account.publicKey, burnerIndex: 1, burnerAddress });
      expect(mockPlaceOrder.mock.calls).toEqual(crossMargin ? [[closeArgs]] : []);
      expect(mockUpdateMargin.mock.calls).toEqual(
        crossMargin ? [] : [[account.publicKey, 1, burnerAddress, 0, true, 1_000_000]]
      );
      await waitFor(() => expect(screen.queryByTestId(submitId)).not.toBeInTheDocument());

      mockAlertLocation = { pathname, search: '' };
      rerender(<PerpsPositionDetail coin="BTC" />);
      mockAlertLocation = { pathname, search };
      rerender(<PerpsPositionDetail coin="BTC" />);
      const reopenedId = crossMargin ? 'cross-margin-close-btn' : submitId;
      expect(screen.getByTestId(reopenedId)).toBeInTheDocument();

      act(() => useWalletStore.setState({ currentAccount: { ...account, publicKey: 'mid1different' } }));
      expect(screen.queryByTestId(reopenedId)).not.toBeInTheDocument();
      expect(mockUpdateMargin).toHaveBeenCalledTimes(crossMargin ? 0 : 1);
      expect(mockPlaceOrder).toHaveBeenCalledTimes(crossMargin ? 1 : 0);
    } finally {
      unmount();
      useWalletStore.setState({ currentAccount: originalAccount });
      useAlertsStore.getState().reset();
    }
  });

  it.each(['account', 'network', 'burner'] as const)(
    'blocks a prepared alert margin submission after the %s changes',
    async changedScope => {
      const originalAccount = useWalletStore.getState().currentAccount;
      const account = { ...originalAccount, publicKey: 'mid1acct' } as NonNullable<typeof originalAccount>;
      const originalNetwork = mockReadNetwork();
      const readNetwork = mockReadNetwork.getMockImplementation()!;
      const scope = buildAlertScopeKey(account.publicKey, originalNetwork);
      const state = usePerpsStore.getState();
      const burner = state.burners[0]!;
      const activePosition = {
        markets: state.markets,
        activeBurnerIndex: 0,
        burners: [burner],
        burnerSnapshots: { 0: state.burnerSnapshots[0]! },
        mids: state.mids
      };
      const target = { burnerAddress: burner.address };
      const pathname = '/perps/position/BTC';
      const search = '?action=add-margin&alertId=evt_margin_scope_change';
      useAlertsStore.getState().reset();
      useWalletStore.setState({ currentAccount: account });
      usePerpsStore.setState(activePosition);
      useAlertsStore.getState().recordInboxItem(scope, {
        ...target,
        id: 'evt_margin_scope_change',
        dedupKey: 'margin-scope-fixture',
        notificationId: 102,
        kind: 'liquidation_urgent',
        category: 'perps',
        severity: 'urgent',
        accountPublicKey: account.publicKey,
        network: originalNetwork,
        createdAt: Date.now(),
        redactedTitle: 'Urgent position alert',
        redactedBody: 'Open Bread',
        detailedTitle: 'Review margin',
        detailedBody: 'Margin alert',
        route: `${pathname}${search}`
      });
      mockAlertLocation = { pathname, search };
      const { rerender, unmount } = render(<PerpsPositionDetail coin="BTC" />);

      try {
        fireEvent.change(screen.getByTestId('perps-margin-amount-input'), { target: { value: '1' } });
        expect(screen.getByTestId('perps-margin-drawer-submit')).toBeEnabled();
        expect(navigate).toHaveBeenCalledWith(pathname, HistoryAction.Replace);

        mockAlertLocation = { pathname, search: '' };
        rerender(<PerpsPositionDetail coin="BTC" />);
        act(() => {
          if (changedScope === 'account') {
            useWalletStore.setState({ currentAccount: { ...account, publicKey: 'mid1otherfixture' } });
            usePerpsStore.setState(activePosition);
          } else if (changedScope === 'network') {
            mockReadNetwork.mockReturnValue(
              originalNetwork === MIDEN_NETWORK_NAME.MAINNET ? MIDEN_NETWORK_NAME.TESTNET : MIDEN_NETWORK_NAME.MAINNET
            );
          } else {
            const replacementAddress = '0x3333333333333333333333333333333333333333' as const;
            usePerpsStore.setState({
              activeBurnerIndex: 1,
              burners: [{ ...burner, index: 1, address: replacementAddress }],
              burnerSnapshots: {
                1: { ...state.burnerSnapshots[0]!, burnerIndex: 1, address: replacementAddress }
              }
            });
          }
        });
        rerender(<PerpsPositionDetail coin="BTC" />);

        const staleSubmit = screen.queryByTestId('perps-margin-drawer-submit');
        await act(async () => {
          if (staleSubmit) fireEvent.click(staleSubmit);
        });
        expect(mockUpdateMargin).not.toHaveBeenCalled();
        expect(mockPlaceOrder).not.toHaveBeenCalled();
        expect(staleSubmit?.hasAttribute('disabled') ?? true).toBe(true);
        expect(screen.getByTestId('perps-position-margin-btn')).toBeEnabled();
      } finally {
        unmount();
        mockReadNetwork.mockImplementation(readNetwork);
        useWalletStore.setState({ currentAccount: originalAccount });
        useAlertsStore.getState().reset();
      }
    }
  );

  it('waits for the scoped position snapshot before handling a cold Add Margin alert', () => {
    const previousAccount = useWalletStore.getState().currentAccount;
    const account = { ...previousAccount, publicKey: 'mid1acct' } as NonNullable<typeof previousAccount>;
    const network = mockReadNetwork();
    const scope = buildAlertScopeKey(account.publicKey, network);
    const { markets, burnerSnapshots, burners, exposureChecking: previousChecking } = usePerpsStore.getState();
    const pathname = '/perps/position/BTC';
    const alertId = 'evt_cold_margin';
    useAlertsStore.getState().reset();
    useWalletStore.setState({ currentAccount: account });
    usePerpsStore.setState({ markets, burners, burnerSnapshots: {}, exposureChecking: true });
    useAlertsStore.getState().recordInboxItem(scope, {
      id: alertId,
      dedupKey: alertId,
      notificationId: 105,
      kind: 'liquidation_urgent',
      severity: 'urgent',
      category: 'perps',
      accountPublicKey: account.publicKey,
      network,
      burnerAddress: burners[0]!.address,
      route: `${pathname}?action=add-margin`,
      createdAt: Date.now(),
      redactedTitle: 'Position alert',
      redactedBody: 'Open to review',
      detailedTitle: 'Review margin',
      detailedBody: 'Margin alert'
    });
    mockAlertLocation = { pathname, search: `?action=add-margin&alertId=${alertId}` };
    const { unmount } = render(<PerpsPositionDetail coin="BTC" />);
    try {
      expect(navigate).not.toHaveBeenCalled();
      expect(screen.queryByTestId('perps-margin-amount-input')).not.toBeInTheDocument();

      act(() => usePerpsStore.setState({ burnerSnapshots, exposureChecking: false }));
      expect(navigate).toHaveBeenCalledWith(pathname, HistoryAction.Replace);
      expect(screen.getByTestId('perps-margin-amount-input')).toBeInTheDocument();
    } finally {
      unmount();
      usePerpsStore.setState({ burnerSnapshots, exposureChecking: previousChecking });
      useWalletStore.setState({ currentAccount: previousAccount });
      useAlertsStore.getState().reset();
    }
  });

  it('disables Reverse in Close-Only Safe Mode while keeping Close enabled', () => {
    mockCloseOnly = true;
    render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByTestId('perps-position-reverse-btn')).toBeDisabled();
    expect(screen.getByTestId('perps-position-close-btn')).not.toBeDisabled();
  });

  it('shows the missing position without trading actions when there is no trading address', () => {
    usePerpsStore.setState({ burners: [], burnerSnapshots: {} });

    render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByText('perpsPositionNotFound:{"coin":"BTC"}')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-position-close-btn')).not.toBeInTheDocument();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
  });

  it('shows a losing cross-margin short in command view and keeps Close available on a stale feed', () => {
    const snapshot = usePerpsStore.getState().burnerSnapshots[0]!;
    const clearinghouse = snapshot.clearinghouse!;
    const assetPosition = clearinghouse.assetPositions[0]!;
    usePerpsStore.setState({
      activeBurnerIndex: 99,
      feedStale: true,
      mids: {},
      burnerSnapshots: {
        0: {
          ...snapshot,
          clearinghouse: {
            ...clearinghouse,
            assetPositions: [
              {
                ...assetPosition,
                position: {
                  ...assetPosition.position,
                  szi: '-0.01',
                  leverage: { type: 'cross', value: 10 },
                  liquidationPx: null,
                  unrealizedPnl: '-30',
                  returnOnEquity: '-0.3',
                  cumFunding: undefined
                }
              }
            ]
          }
        }
      }
    });

    render(
      <FlowPresentationProvider value="command">
        <PerpsPositionDetail coin="BTC" />
      </FlowPresentationProvider>
    );

    expect(screen.getByText('perpsShort 10x')).toBeInTheDocument();
    expect(screen.getByText('-$30.00')).toBeInTheDocument();
    expect(screen.getAllByText('perpsNoLiqRisk').length).toBeGreaterThan(0);
    expect(screen.getByText('+$0.00')).toBeInTheDocument();
    expect(screen.getByTestId('perps-position-share-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-position-margin-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('perps-position-reverse-btn')).toBeDisabled();
    expect(screen.getByTestId('perps-position-close-btn')).toBeEnabled();
    expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
  });

  it('refreshes active burner snapshot on mount so position PnL and telemetry stay current under shared PerpsRuntimeProvider', async () => {
    render(<PerpsPositionDetail coin="BTC" />);

    await waitFor(() => {
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
    });
  });

  it('resolves mixed-case kPEPE mids via shared lookupPerpsMid for position health calculation', () => {
    const cur = usePerpsStore.getState();
    const curSnap = cur.burnerSnapshots[0]!;
    usePerpsStore.setState({
      markets: [{ ...BTC_MARKET, coin: 'kPEPE', markPx: '0.02' }],
      mids: { kPEPE: '0.01' },
      burnerSnapshots: {
        0: {
          ...curSnap,
          clearinghouse: {
            ...curSnap.clearinghouse!,
            assetPositions: [
              {
                type: 'oneWay',
                position: {
                  ...curSnap.clearinghouse!.assetPositions[0]!.position,
                  coin: 'KPEPE',
                  szi: '100',
                  entryPx: '0.02',
                  liquidationPx: '0.0095'
                }
              }
            ]
          }
        }
      }
    });
    render(<PerpsPositionDetail coin="KPEPE" />);
    expect(screen.getByText('perpsDistanceToLiq:{"pct":"5.0"}')).toBeInTheDocument();
  });

  it('falls back to /markets/perps on cold-open back for both missing and active positions', () => {
    const { unmount } = render(<PerpsPositionDetail coin="UNKNOWN" />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenLastCalledWith('/markets/perps', HistoryAction.Replace);
    unmount();

    jest.clearAllMocks();
    render(<PerpsPositionDetail coin="BTC" />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenLastCalledWith('/markets/perps', HistoryAction.Replace);
    expect(goBack).not.toHaveBeenCalled();
  });
});
