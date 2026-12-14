import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { AlertsApiError, sharedAlertsApiClient } from 'lib/alerts/api-client';
import { ALERTS_STORE_STORAGE_KEY, ALERT_DEFAULT_SNOOZE_MS } from 'lib/alerts/constants';
import { dispatchAlertEvent } from 'lib/alerts/dispatcher';
import { buildAlertScopeKey, flushAlertsPersistence, useAlertsStore } from 'lib/alerts/store';
import { TEST_TOKEN_IBTC, TEST_TOKEN_IETH } from 'lib/miden/swap/testing/registry';
import { _setSwapTokensForTest } from 'lib/miden/swap/tokens';
import { usePerpsStore } from 'lib/perps/store';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';

import english from '../../../../public/_locales/en/en.json';
import { AlertsHub } from '../AlertsHub';
import { AlertsRulesTab } from '../AlertsRulesTab';
import { AlertsSettingsSubPage } from '../AlertsSettingsTab';

let mockSearch = '';
let mockRemoteSnapshot: Record<string, unknown> = {
  status: 'ready',
  config: {
    features: { alertsPush: true, perps: true, predictions: true },
    perps: { platforms: { extension: true, desktop: true, ios: true, android: true } },
    predictions: { platforms: { extension: true, desktop: true, ios: true, android: true } },
    alerts: {
      serviceUrl: 'https://alerts.bread.example',
      platforms: { extension: true, desktop: true, ios: true, android: true }
    }
  },
  geo: { state: 'ready', allowed: { perps: true, predictions: true } }
};
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => jest.fn() }));
jest.mock('lib/mobile/useCloseOnBack', () => ({ useCloseOnBack: jest.fn() }));
jest.mock('lib/mobile/useHideDappBubblesWhileOpen', () => ({ useHideDappBubblesWhileOpen: jest.fn() }));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/woozie', () => ({
  goBack: jest.fn(),
  navigate: jest.fn(),
  useLocation: () => ({ pathname: '/alerts', search: mockSearch })
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => 'mainnet',
  getEffectiveRpcUrl: () => 'https://rpc.testnet.miden.io'
}));
jest.mock('lib/remote-config/runtime', () => ({
  ...jest.requireActual<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime'),
  getBridgeConfigSnapshot: () => mockRemoteSnapshot
}));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => mockRemoteSnapshot
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, 'data-testid': tid }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={tid}>{children}</div>
  ),
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));
jest.mock('../platform-permissions', () => ({
  getAlertNotificationPermission: jest.fn().mockResolvedValue('prompt'),
  requestAlertNotificationPermission: jest.fn().mockResolvedValue('granted')
}));
jest.mock('lib/alerts/dispatcher', () => ({
  dispatchAlertEvent: jest.fn().mockResolvedValue({ status: 'dispatched' })
}));

const ACCOUNT_PUBKEY = 'miden1alertsuser00000000000000000000000001';
const SCOPE = buildAlertScopeKey(ACCOUNT_PUBKEY, 'mainnet');

describe('AlertsHub', () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = jest.fn();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    // Reset mock snapshot before each test
    mockRemoteSnapshot = {
      status: 'ready',
      config: {
        features: { alertsPush: true, perps: true, predictions: true },
        perps: { platforms: { extension: true, desktop: true, ios: true, android: true } },
        predictions: { platforms: { extension: true, desktop: true, ios: true, android: true } },
        alerts: {
          serviceUrl: 'https://alerts.bread.example',
          platforms: { extension: true, desktop: true, ios: true, android: true }
        }
      },
      geo: { state: 'ready', allowed: { perps: true, predictions: true } }
    };
    mockSearch = '';
    await flushAlertsPersistence();
    await getStorageProvider().set({ [ALERTS_STORE_STORAGE_KEY]: null });
    useAlertsStore.getState().reset();
    useAlertsStore.setState({ hydrated: true });
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: {
        publicKey: ACCOUNT_PUBKEY,
        name: 'Primary Wallet',
        isPublic: false,
        type: WalletType.OnChain,
        hdIndex: 0,
        authScheme: 'ecdsa'
      },
      accounts: [
        {
          publicKey: ACCOUNT_PUBKEY,
          name: 'Primary Wallet',
          isPublic: false,
          type: WalletType.OnChain,
          hdIndex: 0,
          authScheme: 'ecdsa'
        }
      ],
      tokenPrices: {
        BTC: {
          price: 100000,
          change24h: 2500,
          percentageChange24h: 2.5,
          kind: 'market',
          provider: 'binance',
          observedAt: Date.now()
        }
      }
    });
    usePerpsStore.setState({
      hasAnyExposure: true,
      markets: [
        {
          assetIndex: 0,
          coin: 'BTC',
          szDecimals: 4,
          maxLeverage: 40,
          onlyIsolated: false,
          markPx: '100000',
          oraclePx: '100000',
          midPx: '100000',
          prevDayPx: '98000',
          change24hPct: 2.04,
          dayNtlVlm: '1000000',
          openInterest: '500000',
          fundingRate: '0.0001',
          nextFundingTime: Date.now() + 3600_000
        }
      ]
    });
  });

  it.each([
    { basis: 'mark', value: '102', preset: '107.1' },
    { basis: 'mid', value: '100', preset: '105' },
    { basis: 'oracle', value: '104', preset: '109.2' },
    { basis: undefined, value: '100', preset: '105' }
  ] as const)('edits a Perps $basis rule using and preserving its quote basis', async ({ basis, value, preset }) => {
    usePerpsStore.setState(state => ({
      markets: [{ ...state.markets[0]!, markPx: '102', midPx: '100', oraclePx: '104' }],
      mids: { BTC: '100' }
    }));
    const rule = useAlertsStore.getState().addRule({
      accountPublicKey: ACCOUNT_PUBKEY,
      network: 'mainnet',
      kind: 'perps_price_target',
      category: 'perps',
      params: { coin: 'BTC', direction: 'above', targetPrice: '110', ...(basis ? { priceBasis: basis } : {}) }
    });

    render(<AlertsRulesTab />);
    fireEvent.click(within(screen.getByTestId(`alert-rule-row-${rule.id}`)).getByText('alertsEditRule'));
    const drawer = within(await screen.findByTestId('quick-alert-drawer'));
    const liveQuote = drawer.queryByText(`$${value}.00`);
    fireEvent.click(drawer.getByTestId('quick-alert-preset-5'));
    const presetInput = (drawer.getByTestId('quick-alert-target-input') as HTMLInputElement).value;
    fireEvent.click(drawer.getByTestId('quick-alert-save-btn'));

    const saved = useAlertsStore.getState().rulesByScope[SCOPE]?.find(item => item.id === rule.id);
    expect({
      quote: liveQuote?.textContent,
      presetInput,
      priceBasis: saved?.kind === 'perps_price_target' ? saved.params.priceBasis : null
    }).toEqual({ quote: `$${value}.00`, presetInput: preset, priceBasis: basis });
    expect(saved?.params).toMatchObject({ targetPrice: preset });
  });

  it.each([
    { venue: 'perps', standalone: false },
    { venue: 'predictions', standalone: true }
  ] as const)('keeps restricted $venue controls available with current exposure', async ({ venue, standalone }) => {
    mockRemoteSnapshot = {
      ...mockRemoteSnapshot,
      geo: { state: 'ready', allowed: { perps: false, predictions: false } }
    };
    useAlertsStore.getState().setPreferences({ remotePushOptIn: true, burnerWatchOptIn: true });
    usePerpsStore.setState({ hasAnyExposure: venue === 'perps' });
    usePredictionsStore.setState({ hasAnyExposure: venue === 'predictions' });

    mockSearch = '?tab=settings';
    const entry = standalone ? <AlertsSettingsSubPage /> : <AlertsHub />;
    const view = render(entry);
    await screen.findByTestId('alerts-os-permission-pill');
    expect(screen.getByTestId(`alerts-category-toggle-${venue}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`alerts-category-toggle-${venue === 'perps' ? 'predictions' : 'perps'}`)).toBeNull();
    const watch = screen.getByTestId('alerts-burner-watch-toggle');
    expect(watch).toBeChecked();
    fireEvent.click(watch);
    expect(useAlertsStore.getState().preferences.burnerWatchOptIn).toBe(false);

    act(() => {
      usePerpsStore.setState({ hasAnyExposure: false });
      usePredictionsStore.setState({ hasAnyExposure: false });
    });
    view.rerender(entry);
    expect(screen.queryByTestId(`alerts-category-toggle-${venue}`)).toBeNull();
    expect(screen.queryByTestId('alerts-burner-watch-toggle')).toBeNull();
  });

  it('saves each picker faucet separately when both share a configured Spot quote', async () => {
    const faucets = [TEST_TOKEN_IBTC, { ...TEST_TOKEN_IETH, priceSymbol: 'BTC' }];
    _setSwapTokensForTest(faucets);
    try {
      render(<AlertsRulesTab />);
      for (const [i, token] of faucets.entries()) {
        fireEvent.click(screen.getByTestId(i === 0 ? 'alerts-rules-empty-add-btn' : 'alerts-add-rule-btn'));
        const picker = within(await screen.findByTestId('alert-asset-picker-drawer'));
        const row = picker.getByRole('button', { name: new RegExp(token.symbol) });
        expect(within(row).getByText('$100,000')).toBeInTheDocument();
        fireEvent.click(row);
        const drawer = within(await screen.findByTestId('quick-alert-drawer'));
        fireEvent.click(drawer.getByTestId('quick-alert-save-btn'));
      }

      expect(useAlertsStore.getState().rulesByScope[SCOPE]).toHaveLength(2);
      expect(useAlertsStore.getState().rulesByScope[SCOPE]?.map(rule => rule.params)).toEqual(
        expect.arrayContaining(faucets.map(token => expect.objectContaining({ tokenId: token.faucetId })))
      );
    } finally {
      _setSwapTokensForTest(undefined);
    }
  });

  it('shows the current Spot quote when editing a saved faucet rule', async () => {
    _setSwapTokensForTest([{ ...TEST_TOKEN_IBTC, priceSymbol: 'ETH' }]);
    try {
      useWalletStore.setState(state => ({
        tokenPrices: {
          ...state.tokenPrices,
          ETH: { price: 200, change24h: 0, percentageChange24h: 0, kind: 'market' }
        }
      }));
      const rule = useAlertsStore.getState().addRule({
        accountPublicKey: ACCOUNT_PUBKEY,
        network: 'mainnet',
        category: 'prices',
        kind: 'spot_price_target',
        params: { tokenId: TEST_TOKEN_IBTC.faucetId, symbol: 'BTC', direction: 'above', targetPrice: '110' }
      });
      render(<AlertsRulesTab />);
      fireEvent.click(within(screen.getByTestId(`alert-rule-row-${rule.id}`)).getByText('alertsEditRule'));
      const drawer = within(await screen.findByTestId('quick-alert-drawer'));
      expect(drawer.getByText('$200.00')).toBeInTheDocument();
    } finally {
      _setSwapTokensForTest(undefined);
    }
  });

  const inboxSnoozeScenarios = [
    'offline',
    'rejected',
    'cancelled',
    'permanent error',
    'changed scope',
    'new revision',
    'consent revoked'
  ] as const;
  it.each(inboxSnoozeScenarios)(
    'persists the current Inbox snooze only after a retryable relay failure (%s)',
    async scenario => {
      const clickedAt = Date.UTC(2026, 5, 10, 12);
      const time = jest.spyOn(Date, 'now').mockReturnValue(clickedAt);
      let finish!: () => void;
      const relay = jest.spyOn(sharedAlertsApiClient, 'snoozeRuleOutcome').mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () =>
              scenario === 'rejected' || scenario === 'cancelled'
                ? resolve(scenario)
                : reject(
                    scenario === 'permanent error'
                      ? new AlertsApiError(403, 'access_denied', 'Access denied')
                      : new TypeError('Network unavailable')
                  );
          })
      );
      try {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
        const rule = useAlertsStore.getState().addRule({
          accountPublicKey: ACCOUNT_PUBKEY,
          network: 'mainnet',
          kind: 'spot_price_target',
          category: 'prices',
          params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
        });
        useAlertsStore.getState().recordInboxItem(SCOPE, {
          id: 'evt-offline-snooze',
          notificationId: 887,
          dedupKey: 'offline-snooze',
          ruleId: rule.id,
          ruleArmRev: rule.armRevision,
          kind: 'price_target',
          category: 'prices',
          severity: 'normal',
          network: 'mainnet',
          redactedTitle: 'Bread',
          redactedBody: 'Open Bread',
          detailedTitle: 'BTC target',
          detailedBody: 'BTC crossed the target',
          route: '/alerts',
          createdAt: clickedAt
        });
        mockSearch = '?tab=inbox';
        render(<AlertsHub />);

        fireEvent.click(screen.getByTestId('alert-inbox-snooze-evt-offline-snooze'));
        expect(relay).toHaveBeenCalledWith(
          expect.anything(),
          rule.id,
          ALERT_DEFAULT_SNOOZE_MS,
          undefined,
          rule.armRevision,
          rule.clientRevision
        );
        await act(async () => {
          if (scenario === 'changed scope') useWalletStore.setState({ currentAccount: null });
          if (scenario === 'new revision') useAlertsStore.getState().updateRule(SCOPE, rule.id, { cooldownSec: 60 });
          if (scenario === 'consent revoked') useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
          time.mockReturnValue(clickedAt + 30_000);
          finish();
          await flushAlertsPersistence();
        });

        const expected = scenario === 'offline' ? clickedAt + ALERT_DEFAULT_SNOOZE_MS : undefined;
        expect(useAlertsStore.getState().rulesByScope[SCOPE]?.find(item => item.id === rule.id)?.snoozedUntilMs).toBe(
          expected
        );
        const stored = (await getStorageProvider().get([ALERTS_STORE_STORAGE_KEY]))?.[ALERTS_STORE_STORAGE_KEY] as {
          rulesByScope: Record<string, Array<{ id: string; snoozedUntilMs?: number }>>;
        };
        expect(stored.rulesByScope[SCOPE]?.find(item => item.id === rule.id)?.snoozedUntilMs).toBe(expected);
      } finally {
        relay.mockRestore();
        time.mockRestore();
      }
    }
  );

  it('defaults to Privacy Private mode, zero-egress remotePushOptIn=false, and updates live lockscreen preview across the 2 modes', async () => {
    mockSearch = '?tab=settings';
    render(<AlertsHub />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(useAlertsStore.getState().preferences.remotePushOptIn).toBe(false);
    expect(useAlertsStore.getState().preferences.privacyMode).toBe('private');

    expect(screen.getByTestId('alerts-privacy-mode-private')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('alerts-privacy-mode-rich')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('alerts-preview-title')).toHaveTextContent('alertsPreviewRedactedTitle');
    expect(screen.getByTestId('alerts-preview-body')).toHaveTextContent('alertsPreviewRedactedBody');

    fireEvent.click(screen.getByTestId('alerts-privacy-mode-rich'));
    expect(useAlertsStore.getState().preferences.privacyMode).toBe('rich');
    expect(screen.getByTestId('alerts-privacy-mode-rich')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('alerts-preview-title')).toHaveTextContent('alertsPreviewRichTitle');
    expect(screen.getByTestId('alerts-preview-body')).toHaveTextContent('alertsPreviewRichBody');

    // Only 2 privacy radio choices exist inside the privacy radiogroup, with ArrowDown keyboard switching & Master-off dim
    const radios = within(screen.getByTestId('alerts-privacy-radiogroup')).getAllByRole('radio');
    expect(radios).toHaveLength(2);
    fireEvent.keyDown(screen.getByTestId('alerts-privacy-mode-rich'), { key: 'ArrowDown' });
    expect(useAlertsStore.getState().preferences.privacyMode).toBe('private');

    fireEvent.click(screen.getByTestId('alerts-master-toggle'));
    expect(useAlertsStore.getState().preferences.enabled).toBe(false);
    expect(screen.getByTestId('alerts-categories-master-off-hint')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('alerts-os-permission-pill')).toBeInTheDocument());
  });

  it('filters inbox by category, supports 1-tap primary action, snoozes rule 24h, marks read and clears', () => {
    act(() => {
      const rule = useAlertsStore.getState().addRule({
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: ACCOUNT_PUBKEY,
        cooldownSec: 0,
        params: { symbol: 'BTC', direction: 'above', targetPrice: '105000' }
      });

      useAlertsStore.getState().recordInboxItem(SCOPE, {
        id: 'evt-price',
        notificationId: 101,
        dedupKey: 'k1',
        ruleId: rule.id,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        accountPublicKey: ACCOUNT_PUBKEY,
        network: 'mainnet',
        redactedTitle: 'Price Alert',
        redactedBody: 'Open Bread',
        detailedTitle: 'BTC crossed $105,000',
        detailedBody: 'Target hit',
        route: '/token/btc-id',
        primaryAction: { id: 'trade', labelKey: 'alertsActionTrade', fallbackLabel: 'Trade', route: '/swap' },
        createdAt: Date.now()
      });

      useAlertsStore.getState().recordInboxItem(SCOPE, {
        id: 'evt-perps',
        notificationId: 102,
        dedupKey: 'k2',
        kind: 'liquidation_urgent',
        category: 'perps',
        severity: 'urgent',
        accountPublicKey: ACCOUNT_PUBKEY,
        network: 'mainnet',
        redactedTitle: 'Position Alert',
        redactedBody: 'Open Bread',
        detailedTitle: 'Urgent Margin Alert',
        detailedBody: 'BTC-USD within 6% of liquidation',
        route: '/perps/position/BTC?action=add-margin',
        primaryAction: {
          id: 'add_margin',
          labelKey: 'alertsActionAddMargin',
          fallbackLabel: 'Add Margin',
          route: '/perps/position/BTC?action=add-margin'
        },
        createdAt: Date.now() + 10
      });
    });

    render(<AlertsHub />);
    expect(screen.getByTestId('alert-inbox-card-evt-price')).toBeInTheDocument();
    expect(screen.getByTestId('alert-inbox-card-evt-perps')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('alerts-filter-perps'));
    expect(screen.queryByTestId('alert-inbox-card-evt-price')).toBeNull();
    expect(screen.getByTestId('alert-inbox-card-evt-perps')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('alerts-filter-all'));
    fireEvent.click(screen.getByTestId('alert-inbox-action-evt-perps'));
    expect(navigate).toHaveBeenCalledWith('/perps/position/BTC?action=add-margin&alertId=evt-perps');

    fireEvent.click(screen.getByTestId('alert-inbox-snooze-evt-price'));
    const updatedRule = useAlertsStore.getState().rulesByScope[SCOPE]?.[0];
    expect(updatedRule?.snoozedUntilMs).toBeGreaterThan(Date.now());

    fireEvent.click(screen.getByTestId('alerts-filter-wallet'));
    expect(screen.getByTestId('alerts-inbox-filtered-empty')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('alerts-show-all-filter-btn'));
    expect(screen.getByTestId('alert-inbox-card-evt-price')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('alerts-clear-inbox-btn'));
    expect(screen.getByTestId('alerts-confirm-clear-btn')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('alerts-confirm-clear-btn'));
    expect(screen.getByTestId('alerts-inbox-empty')).toBeInTheDocument();
  });

  it('hides gated Perps/Predictions filters and settings categories when disabled by remote config', async () => {
    mockRemoteSnapshot = {
      status: 'ready',
      config: {
        features: { alertsPush: true, perps: false, predictions: false },
        perps: undefined,
        predictions: undefined,
        alerts: {
          serviceUrl: 'https://alerts.bread.example',
          platforms: { extension: true, desktop: true, ios: true, android: true }
        }
      },
      geo: { state: 'ready', allowed: { perps: false, predictions: false } }
    };
    usePerpsStore.setState({ hasAnyExposure: false });
    render(<AlertsHub />);
    expect(screen.queryByTestId('alerts-filter-perps')).toBeNull();
    expect(screen.queryByTestId('alerts-filter-predictions')).toBeNull();
    expect(screen.getByTestId('alerts-filter-prices')).toBeInTheDocument();

    mockSearch = '?tab=settings';
    render(<AlertsSettingsSubPage />);
    expect(screen.queryByTestId('alerts-category-toggle-perps')).toBeNull();
    expect(screen.queryByTestId('alerts-category-toggle-predictions')).toBeNull();
    expect(screen.getByTestId('alerts-category-toggle-prices')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('alerts-os-permission-pill')).toBeInTheDocument());
  });

  it('toggles, snoozes, and deletes rules and renders portfolio perps guardrails card', () => {
    const deleteRemoteSpy = jest.spyOn(sharedAlertsApiClient, 'deleteRule').mockResolvedValue(true);

    let ruleId = '';
    act(() => {
      const rule = useAlertsStore.getState().addRule({
        kind: 'perps_price_target',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: ACCOUNT_PUBKEY,
        cooldownSec: 0,
        params: { coin: 'BTC', direction: 'above', targetPrice: '110000' }
      });
      useAlertsStore.getState().updateRule(SCOPE, rule.id, { remoteRuleId: 'remote-1' });
      ruleId = rule.id;
    });

    mockSearch = '?tab=rules';
    render(<AlertsHub />);

    expect(screen.getByTestId('alerts-perps-guardrails-card')).toBeInTheDocument();
    expect(screen.getByTestId(`alert-rule-row-${ruleId}`)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`alert-rule-toggle-${ruleId}`));
    expect(useAlertsStore.getState().rulesByScope[SCOPE]?.[0]?.status).toBe('paused');

    fireEvent.click(screen.getByTestId(`alert-rule-snooze-${ruleId}`));
    expect(useAlertsStore.getState().rulesByScope[SCOPE]?.[0]?.snoozedUntilMs).toBeGreaterThan(Date.now());

    fireEvent.click(screen.getByTestId(`alert-rule-delete-${ruleId}`));
    expect(useAlertsStore.getState().rulesByScope[SCOPE] ?? []).toHaveLength(0);
    expect(deleteRemoteSpy).not.toHaveBeenCalled(); // remotePushOptIn is false -> zero-egress
  });

  it('configures quiet hours, focus mute banner, and dispatches local test push in Settings subpage', async () => {
    render(<AlertsSettingsSubPage />);
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId('alerts-quiet-hours-toggle'));
    expect(useAlertsStore.getState().preferences.quietHours.enabled).toBe(true);

    fireEvent.click(screen.getByTestId('alerts-focus-4h'));
    expect(useAlertsStore.getState().preferences.focusMuteUntilMs).toBeGreaterThan(Date.now());

    fireEvent.click(screen.getByTestId('alerts-send-test-btn'));
    await waitFor(() => expect(dispatchAlertEvent).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('alerts-test-feedback-sent')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('alerts-os-permission-pill')).toBeInTheDocument());
  });

  it('populates asset picker items when opened from closed state via Add Alert button', async () => {
    mockSearch = '?tab=rules';
    render(<AlertsHub />);

    expect(screen.queryByTestId('alert-asset-picker-drawer')).toBeNull();
    fireEvent.click(screen.getByTestId('alerts-add-rule-btn'));

    expect(await screen.findByTestId('alert-asset-picker-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('alert-picker-item-spot:BTC')).toBeInTheDocument();
    expect(screen.getByTestId('alert-picker-item-perps:BTC')).toBeInTheDocument();
  });

  it('edits an existing rule in place via AlertsRulesTab without creating a duplicate', async () => {
    let ruleId = '';
    act(() => {
      const rule = useAlertsStore.getState().addRule({
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: ACCOUNT_PUBKEY,
        cooldownSec: 0,
        params: { symbol: 'BTC', direction: 'above', targetPrice: '110000' }
      });
      ruleId = rule.id;
    });

    mockSearch = '?tab=rules';
    render(<AlertsHub />);

    fireEvent.click(screen.getByTestId(`alert-rule-edit-${ruleId}`));

    const input = await screen.findByTestId('quick-alert-target-input');
    expect(input).toHaveValue('110000');
    expect(screen.getByTestId('quick-alert-save-btn')).toHaveTextContent('alertsSaveChangesCta');

    fireEvent.change(input, { target: { value: '125000' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));

    const rules = useAlertsStore.getState().rulesByScope[SCOPE] ?? [];
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      id: ruleId,
      kind: 'spot_price_target',
      params: { targetPrice: '125000' }
    });
  });

  it('describes a local test alert without claiming push is active when push is off', async () => {
    const relay = jest.spyOn(sharedAlertsApiClient, 'sendTestPush');
    try {
      render(<AlertsSettingsSubPage />);
      fireEvent.click(screen.getByTestId('alerts-send-test-btn'));

      expect(await screen.findByTestId('alerts-test-feedback-sent')).toBeInTheDocument();
      expect(dispatchAlertEvent).toHaveBeenCalledWith(
        expect.objectContaining({ detailedBody: 'alertsTestDetailedBody' })
      );
      expect(english.alertsTestDetailedBody).not.toMatch(/\bpush\b/i);
      expect(relay).not.toHaveBeenCalled();
    } finally {
      relay.mockRestore();
    }
  });

  it.each([
    { result: { sent: true, delivered: 1 }, status: 'accepted', textKey: 'alertsTestPushAccepted' },
    { result: { sent: false, delivered: 0 }, status: 'failed', textKey: 'alertsTestPushFailed' },
    { result: { sent: true, delivered: 0 }, status: 'failed', textKey: 'alertsTestPushFailed' }
  ])(
    'reports $status for a test relay with sent=$result.sent and delivered=$result.delivered',
    async ({ result, status, textKey }) => {
      useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      const relay = jest.spyOn(sharedAlertsApiClient, 'sendTestPush').mockResolvedValueOnce(result);
      try {
        render(<AlertsSettingsSubPage />);
        fireEvent.click(screen.getByTestId('alerts-send-test-btn'));

        expect(await screen.findByTestId('alerts-test-feedback-sent')).toBeInTheDocument();
        expect(await screen.findByTestId(`alerts-test-push-${status}`)).toHaveTextContent(textKey);
        expect(relay).toHaveBeenCalledTimes(1);
        expect(relay).toHaveBeenCalledWith(expect.any(Object), {
          accountPublicKey: ACCOUNT_PUBKEY,
          network: 'mainnet'
        });
      } finally {
        relay.mockRestore();
      }
    }
  );

  it('covers denied/prompt OS permissions, remote push opt-in sub-toggles, quiet inputs, category toggles, and suppressed test feedback', async () => {
    const perms = jest.requireMock('../platform-permissions');
    perms.getAlertNotificationPermission.mockResolvedValueOnce('denied');
    mockSearch = '?tab=settings';
    const { rerender } = render(<AlertsHub />);
    expect(await screen.findByText('alertsPermissionDeniedTitle')).toBeInTheDocument();

    perms.getAlertNotificationPermission.mockResolvedValueOnce('prompt');
    rerender(<AlertsSettingsSubPage />);
    const reqBtn = await screen.findByTestId('alerts-request-os-permission-btn');
    fireEvent.click(reqBtn);
    await waitFor(() => expect(perms.requestAlertNotificationPermission).toHaveBeenCalled());

    const testPushSpy = jest
      .spyOn(sharedAlertsApiClient, 'sendTestPush')
      .mockResolvedValue({ sent: true, delivered: 1 });
    fireEvent.click(screen.getByTestId('alerts-remote-optin-toggle'));
    expect(useAlertsStore.getState().preferences.remotePushOptIn).toBe(true);
    fireEvent.click(screen.getByTestId('alerts-burner-watch-toggle'));
    fireEvent.click(screen.getByTestId('alerts-notetag-wakeup-toggle'));
    fireEvent.click(screen.getByTestId('alerts-category-toggle-prices'));

    fireEvent.click(screen.getByTestId('alerts-quiet-hours-toggle'));
    fireEvent.change(screen.getByTestId('alerts-quiet-start-input'), { target: { value: '23:15' } });
    fireEvent.change(screen.getByTestId('alerts-quiet-end-input'), { target: { value: '07:30' } });
    fireEvent.click(screen.getByTestId('alerts-quiet-allow-urgent-toggle'));

    fireEvent.click(screen.getByTestId('alerts-send-test-btn'));
    await waitFor(() => expect(testPushSpy).toHaveBeenCalled());

    // Suppressed test feedback
    jest.mocked(dispatchAlertEvent).mockResolvedValueOnce({ status: 'suppressed_disabled' });
    fireEvent.click(screen.getByTestId('alerts-send-test-btn'));
    expect(await screen.findByTestId('alerts-test-feedback-suppressed')).toBeInTheDocument();

    // Keyboard ArrowUp & ignored key on privacy radio
    fireEvent.keyDown(screen.getByTestId('alerts-privacy-mode-private'), { key: 'Enter' });
    fireEvent.keyDown(screen.getByTestId('alerts-privacy-mode-private'), { key: 'ArrowUp' });
    expect(useAlertsStore.getState().preferences.privacyMode).toBe('rich');
  });

  it.each([
    { match: 'local ID', useAlias: false },
    { match: 'remote alias', useAlias: true }
  ])('preserves a rearmed rule when snoozing an old inbox event by $match', async ({ useAlias }) => {
    const store = useAlertsStore.getState();
    store.setPreferences({ remotePushOptIn: true });
    const remoteRuleId = 'remote_btc';
    const rule = store.addRule({
      id: 'local_btc',
      remoteRuleId,
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: ACCOUNT_PUBKEY,
      params: { symbol: 'BTC', direction: 'above', targetPrice: '105000' }
    });
    store.recordInboxItem(SCOPE, {
      id: 'evt-old-arm',
      notificationId: 11,
      dedupKey: 'old-arm',
      ruleId: useAlias ? remoteRuleId : rule.id,
      ruleArmRev: rule.armRevision,
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      network: 'mainnet',
      redactedTitle: 'Price Alert',
      redactedBody: 'Open Bread',
      detailedTitle: 'BTC crossed $105,000',
      detailedBody: 'Target hit',
      route: '/alerts',
      createdAt: Date.now()
    });
    store.toggleRuleStatus(SCOPE, rule.id);
    store.toggleRuleStatus(SCOPE, rule.id);
    const rearmed = useAlertsStore.getState().rulesByScope[SCOPE]![0]!;
    expect(rearmed.armRevision).toBeGreaterThan(rule.armRevision!);

    mockSearch = '?tab=inbox';
    const snoozeRemoteSpy = jest.spyOn(sharedAlertsApiClient, 'snoozeRuleOutcome').mockResolvedValue('applied');
    try {
      render(<AlertsHub />);
      await act(async () => {
        fireEvent.click(screen.getByTestId('alert-inbox-snooze-evt-old-arm'));
      });

      const current = useAlertsStore.getState().rulesByScope[SCOPE]?.find(item => item.id === rule.id);
      expect(current?.snoozedUntilMs).toBeUndefined();
      expect(current?.clientRevision).toBe(rearmed.clientRevision);
      expect(snoozeRemoteSpy).not.toHaveBeenCalled();
    } finally {
      snoozeRemoteSpy.mockRestore();
    }
  });

  it('covers Inbox mark-all-read/focus-mute resume/cancel-clear and Rules unsnooze, remote sync, guardrail toggle, and perps/pred edit', async () => {
    const deleteRemoteSpy = jest.spyOn(sharedAlertsApiClient, 'deleteRule').mockResolvedValue(true);
    const snoozeRemoteSpy = jest.spyOn(sharedAlertsApiClient, 'snoozeRule').mockResolvedValue(true);
    const snoozeInboxRemoteSpy = jest.spyOn(sharedAlertsApiClient, 'snoozeRuleOutcome').mockResolvedValue('applied');
    const reactivateRemoteSpy = jest.spyOn(sharedAlertsApiClient, 'reactivateRule').mockResolvedValue(true);

    act(() => {
      useAlertsStore.getState().setPreferences({ remotePushOptIn: true, focusMuteUntilMs: Date.now() + 60_000 });
      const r1 = useAlertsStore.getState().addRule({
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: ACCOUNT_PUBKEY,
        cooldownSec: 0,
        params: { coin: 'BTC', direction: 'either', thresholdPct: 5 }
      });
      const r2 = useAlertsStore.getState().addRule({
        kind: 'prediction_odds_target',
        category: 'predictions',
        network: 'mainnet',
        accountPublicKey: ACCOUNT_PUBKEY,
        cooldownSec: 0,
        params: { venue: 'hyperliquid-hip4', outcomeId: 77, side: 1, direction: 'above', targetProbability: '0.6' }
      });
      useAlertsStore.getState().updateRule(SCOPE, r1.id, { remoteRuleId: 'rem-1' });
      useAlertsStore.getState().updateRule(SCOPE, r2.id, { remoteRuleId: 'rem-2' });
      useAlertsStore.getState().recordInboxItem(SCOPE, {
        id: 'evt-in-1',
        notificationId: 9,
        dedupKey: 'k9',
        ruleId: 'rem-1',
        ruleArmRev: r1.armRevision,
        kind: 'pct_move',
        category: 'perps',
        severity: 'normal',
        network: 'mainnet',
        redactedTitle: 'R',
        redactedBody: 'RB',
        detailedTitle: 'DT',
        detailedBody: 'DB',
        route: '/alerts',
        createdAt: 100
      });
      useAlertsStore.getState().recordInboxItem(SCOPE, {
        id: 'evt-in-local',
        notificationId: 10,
        dedupKey: 'k10',
        ruleId: 'local-only-id',
        ruleArmRev: 7,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        network: 'mainnet',
        redactedTitle: 'R2',
        redactedBody: 'RB2',
        detailedTitle: 'DT2',
        detailedBody: 'DB2',
        route: '/alerts',
        createdAt: 101
      });
    });

    mockSearch = '?tab=inbox';
    const { rerender } = render(<AlertsHub />);
    expect(screen.getByTestId('alerts-focus-mute-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByText('alertsResumeAlerts'));
    expect(useAlertsStore.getState().preferences.focusMuteUntilMs).toBeNull();

    fireEvent.click(screen.getByTestId('alerts-mark-all-read-btn'));
    expect(screen.getByText('alertsInboxAllRead')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('alerts-clear-inbox-btn'));
    fireEvent.click(screen.getByTestId('alerts-cancel-clear-btn'));
    expect(screen.getByTestId('alert-inbox-card-evt-in-1')).toBeInTheDocument();

    snoozeInboxRemoteSpy.mockRejectedValueOnce(new TypeError('network offline'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('alert-inbox-snooze-evt-in-1'));
    });
    expect(snoozeInboxRemoteSpy).toHaveBeenCalledWith(
      expect.anything(),
      'rem-1',
      24 * 60 * 60 * 1000,
      undefined,
      expect.any(Number),
      expect.any(Number)
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('alert-inbox-snooze-evt-in-local'));
    });
    expect(snoozeInboxRemoteSpy).toHaveBeenCalledWith(
      expect.anything(),
      'local-only-id',
      24 * 60 * 60 * 1000,
      undefined,
      7,
      undefined
    );

    // Switch to rules tab
    fireEvent.click(screen.getByText(/alertsTabRules/));
    fireEvent.click(screen.getByTestId('alerts-guardrail-perps-toggle'));
    expect(useAlertsStore.getState().preferences.categories.perps).toBe(false);

    const rules = useAlertsStore.getState().rulesByScope[SCOPE]!;
    const rPred = rules.find(r => r.kind === 'prediction_odds_target')!;
    fireEvent.click(screen.getByTestId(`alert-rule-edit-${rPred.id}`));
    expect(await screen.findByTestId('quick-alert-drawer')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`alert-rule-snooze-${rPred.id}`));
    expect(snoozeRemoteSpy).toHaveBeenCalledWith(expect.anything(), 'rem-2', 24 * 60 * 60 * 1000, expect.any(Number));
    fireEvent.click(screen.getByTestId(`alert-rule-snooze-${rPred.id}`)); // unsnooze
    expect(snoozeRemoteSpy).toHaveBeenCalledWith(expect.anything(), 'rem-2', 0, expect.any(Number));
    fireEvent.click(screen.getByTestId(`alert-rule-delete-${rPred.id}`));
    expect(deleteRemoteSpy).toHaveBeenCalledWith(expect.anything(), 'rem-2', expect.any(Number));

    // Rule without remoteRuleId falls back to local rule.id for remote snooze/delete
    let rLocalId = '';
    act(() => {
      const localRule = useAlertsStore.getState().addRule({
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: ACCOUNT_PUBKEY,
        cooldownSec: 0,
        params: { symbol: 'ETH', direction: 'below', targetPrice: '1500' }
      });
      rLocalId = localRule.id;
    });
    fireEvent.click(screen.getByTestId(`alert-rule-snooze-${rLocalId}`));
    expect(snoozeRemoteSpy).toHaveBeenCalledWith(expect.anything(), rLocalId, 24 * 60 * 60 * 1000, expect.any(Number));
    // Toggling an active->paused rule does NOT call reactivateRule; toggling triggered->active DOES
    fireEvent.click(screen.getByTestId(`alert-rule-toggle-${rLocalId}`));
    expect(reactivateRemoteSpy).not.toHaveBeenCalled();
    act(() => {
      useAlertsStore.getState().updateRule(SCOPE, rLocalId, { status: 'triggered' });
    });
    reactivateRemoteSpy.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByTestId(`alert-rule-toggle-${rLocalId}`));
    expect(reactivateRemoteSpy).toHaveBeenCalledWith(
      expect.anything(),
      rLocalId,
      expect.any(Number),
      expect.objectContaining({ clientRevision: expect.any(Number), armRevision: expect.any(Number) }),
      expect.any(Number)
    );
    await Promise.resolve();
    expect(useAlertsStore.getState().rulesByScope[SCOPE]?.find(r => r.id === rLocalId)?.status).toBe('active');
    deleteRemoteSpy.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByTestId(`alert-rule-delete-${rLocalId}`));
    expect(deleteRemoteSpy).toHaveBeenCalledWith(expect.anything(), rLocalId, expect.any(Number));

    // Empty rules state + picker -> deferred drawer open & close
    act(() => {
      useAlertsStore.getState().deleteRule(SCOPE, rPred.id);
      for (const r of useAlertsStore.getState().rulesByScope[SCOPE] ?? []) {
        useAlertsStore.getState().deleteRule(SCOPE, r.id);
      }
    });
    expect(screen.getByTestId('alerts-rules-empty')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('alerts-rules-empty-add-btn'));
    expect(await screen.findByTestId('alert-asset-picker-drawer')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('alert-picker-item-spot:BTC'));

    // Non-editable rule kinds render cleanly (triggered / expired / margin_health)
    act(() => {
      useAlertsStore.getState().addRule({
        kind: 'perps_margin_health',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: ACCOUNT_PUBKEY,
        status: 'triggered',
        params: { burnerAddress: '0x0' }
      });
      useAlertsStore.getState().addRule({
        kind: 'perps_fill',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: ACCOUNT_PUBKEY,
        status: 'expired',
        params: { burnerAddress: '0x0' }
      });
    });
    expect(screen.getByText('alertsStatusTriggered')).toBeInTheDocument();
    expect(screen.getByText('alertsStatusExpired')).toBeInTheDocument();

    // Settings with remotePush killed + unsupported permission + all categories off
    const perms = jest.requireMock('../platform-permissions');
    perms.getAlertNotificationPermission.mockResolvedValueOnce('unsupported');
    mockRemoteSnapshot = {
      status: 'ready',
      config: {
        features: { alertsPush: false },
        alerts: { serviceUrl: 'https://x.com', platforms: { extension: false } }
      }
    };
    act(() => {
      useAlertsStore.getState().setPreferences({
        categories: { prices: false, perps: false, predictions: false, wallet: false },
        quietHours: { ...useAlertsStore.getState().preferences.quietHours, enabled: true }
      });
    });
    rerender(<AlertsSettingsSubPage />);
    expect(await screen.findByText('alertsPermUnsupported')).toBeInTheDocument();
    expect(screen.getByText('alertsRemotePushUnavailableDesc')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('alerts-quiet-start-input'), { target: { value: 'invalid' } });
    fireEvent.click(screen.getByTestId('alerts-send-test-btn'));
    expect(await screen.findByText(/alertsTestFeedback/)).toBeInTheDocument();

    // Rich mode + null account + >24h focus mute + 25:00 invalid time input
    act(() => {
      useWalletStore.setState({ currentAccount: null });
      useAlertsStore.getState().setPreferences({
        privacyMode: 'rich',
        focusMuteUntilMs: Date.now() + 48 * 60 * 60 * 1000,
        categories: { prices: true, perps: true, predictions: true, wallet: true }
      });
    });
    mockRemoteSnapshot = {
      status: 'ready',
      config: {
        features: { alertsPush: true },
        alerts: { serviceUrl: 'https://x.com', platforms: { extension: true } }
      }
    };
    rerender(<AlertsSettingsSubPage />);
    fireEvent.change(screen.getByTestId('alerts-quiet-start-input'), { target: { value: '25:00' } });
    fireEvent.click(screen.getByTestId('alerts-send-test-btn'));
    expect(await screen.findByText(/alertsTestFeedback/)).toBeInTheDocument();

    // RulesTab remaining branches: null account, perps_pct_move_24h edit (with/without mid),
    // prediction_odds_target side=1 (with empty sideSpecs & missing market), and rapid picker switches
    const { usePerpsStore } = require('lib/perps/store');
    let mixedRuleId = '';
    act(() => {
      usePerpsStore.setState({ mids: { BTC: '90000', AVAX: '0', kPEPE: '123.45' }, hasAnyExposure: true });
      const outcomeWithoutSideMetadata = {
        outcomeId: 77,
        title: 'M77',
        yesPx: '0.6',
        noPx: '0.4',
        sideSpecs: {}
      } as unknown as PredictionOutcomeMarket;
      usePredictionsStore.setState({ hasAnyExposure: true, markets: [outcomeWithoutSideMetadata] });
      const rPct = useAlertsStore.getState().addRule({
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        params: { coin: 'BTC', direction: 'either', thresholdPct: 5 }
      });
      const rPctZero = useAlertsStore.getState().addRule({
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        params: { coin: 'AVAX', direction: 'down', thresholdPct: 5 }
      });
      const rPred1 = useAlertsStore.getState().addRule({
        kind: 'prediction_odds_target',
        category: 'predictions',
        network: 'mainnet',
        params: { venue: 'hyperliquid-hip4', outcomeId: 77, side: 1, direction: 'above', targetProbability: '0.5' }
      });
      const rPredMiss = useAlertsStore.getState().addRule({
        kind: 'prediction_odds_target',
        category: 'predictions',
        network: 'mainnet',
        params: {
          venue: 'hyperliquid-hip4',
          outcomeId: 88,
          title: '',
          side: 1,
          direction: 'below',
          targetProbability: '0.5'
        }
      });
      const rMixedKpepe = useAlertsStore.getState().addRule({
        kind: 'perps_price_target',
        category: 'perps',
        network: 'mainnet',
        params: { coin: 'KPEPE', direction: 'above', targetPrice: '150' }
      });
      mixedRuleId = rMixedKpepe.id;
      expect(rPct && rPctZero && rPred1 && rPredMiss && rMixedKpepe).toBeTruthy();
    });
    const rulesRender = render(<AlertsRulesTab />);
    const editButtons = rulesRender.getAllByText('alertsEditRule');
    for (const btn of editButtons) {
      fireEvent.click(btn);
    }
    fireEvent.click(within(rulesRender.getByTestId(`alert-rule-row-${mixedRuleId}`)).getByText('alertsEditRule'));
    expect(rulesRender.getByText('$123.45')).toBeInTheDocument();
    fireEvent.click(rulesRender.getByTestId('alerts-add-rule-btn'));
    fireEvent.click(await rulesRender.findByTestId('alert-picker-item-spot:BTC'));
    fireEvent.click(rulesRender.getByTestId('alerts-add-rule-btn'));
    fireEvent.click(await rulesRender.findByTestId('alert-picker-item-spot:BTC'));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 75));
    });
  });
});
