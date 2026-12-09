import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { sharedAlertsApiClient } from 'lib/alerts/api-client';
import { dispatchAlertEvent } from 'lib/alerts/dispatcher';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { usePerpsStore } from 'lib/perps/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';

import { AlertsHub } from '../AlertsHub';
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

  beforeEach(() => {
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
    expect(navigate).toHaveBeenCalledWith('/perps/position/BTC?action=add-margin');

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
});
