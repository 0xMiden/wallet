import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { createDefaultAlertPreferences } from 'lib/alerts/constants';
import { useAlertsStore } from 'lib/alerts/store';
import { AccountMismatchBanner } from 'screens/alerts/AccountMismatchBanner';
import { AlertAssetPickerDrawer } from 'screens/alerts/AlertAssetPickerDrawer';
import { AlertBellButton } from 'screens/alerts/AlertBellButton';
import { AlertInboxCard } from 'screens/alerts/AlertInboxCard';
import { CrossMarginRescueDrawer } from 'screens/alerts/CrossMarginRescueDrawer';
import { HomeAlertsBell } from 'screens/alerts/HomeAlertsBell';
import { resolveVenueVisibility } from 'screens/alerts/venue-visibility';

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({
  HistoryAction: { Push: 'push', Replace: 'replace' },
  navigate: (...args: unknown[]) => mockNavigate(...args),
  useLocation: () => ({ pathname: '/', search: '' })
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: { count?: number; defaultValue?: string }) => o?.defaultValue ?? k }),
  initReactI18next: { type: '3rdParty', init: jest.fn() }
}));

jest.mock('lib/animation/use-motion', () => ({
  ...jest.requireActual('lib/animation/use-motion'),
  useTabBarMotion: () => ({
    button: {
      Tap: { scale: 0.96 },
      Push: { scale: 0.94 }
    }
  })
}));

jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, ...rest }: React.HTMLAttributes<HTMLDivElement>) => <div {...rest}>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}));

const mockWalletState = {
  accounts: [{ publicKey: 'pk_target_123456', name: 'Trading Acc' }],
  currentAccount: { publicKey: 'pk_active_999' },
  tokenPrices: {
    miden: { price: 1.5 },
    MIDEN: { price: 1.5 }, // duplicate symbol exercise
    ZERO: { price: 0 },
    BAD: { price: Number.NaN }
  }
};

jest.mock('lib/store', () => ({
  useWalletStore: (sel: (s: typeof mockWalletState) => unknown) => sel(mockWalletState)
}));

jest.mock('lib/perps/store', () => ({
  usePerpsStore: (sel: (s: { hasAnyExposure: boolean; markets: Array<{ coin: string; markPx: string }> }) => unknown) =>
    sel({
      hasAnyExposure: false,
      markets: [
        { coin: 'BTC', markPx: '95000' },
        { coin: 'BAD', markPx: '0' }
      ]
    })
}));

jest.mock('lib/predictions/store', () => ({
  usePredictionsStore: (
    sel: (s: {
      hasAnyExposure: boolean;
      markets: Array<{ outcomeId: number; title: string; yesPx: string; sideSpecs: Array<{ shortLabel?: string }> }>;
    }) => unknown
  ) =>
    sel({
      hasAnyExposure: false,
      markets: [
        { outcomeId: 7, title: 'ETH > 5k', yesPx: '0.62', sideSpecs: [{ shortLabel: 'Yes' }] },
        { outcomeId: 8, title: 'Weird', yesPx: 'nan', sideSpecs: [{}] }
      ]
    })
}));

jest.mock('lib/miden/swap/tokens', () => ({
  getSwapTokens: () => [{ symbol: 'USDC', faucetId: 'faucet_usdc' }],
  normalizedFaucetId: (id: string) => id
}));

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => null
}));

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => 'testnet'
}));

jest.mock('components/ui', () => {
  const actual = jest.requireActual('components/ui');
  return {
    ...actual,
    AccountsDrawer: ({ open }: { open: boolean }) => (open ? <div data-testid="mock-accounts-drawer" /> : null)
  };
});

describe('Alert widgets & venue visibility', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useAlertsStore.getState().reset();
  });

  describe('HomeAlertsBell', () => {
    it('renders topbar, card, and command variants across unread, urgent, muted, and 9+ states', () => {
      const scope = 'pk_active_999:testnet';
      act(() => {
        useAlertsStore.setState({
          preferences: { ...createDefaultAlertPreferences(), enabled: true, focusMuteUntilMs: null },
          inboxByScope: {}
        });
      });
      const { rerender } = render(<HomeAlertsBell variant="topbar" />);
      const btn = screen.getByTestId('home-alerts-bell');
      expect(btn.getAttribute('aria-label')).toBe('alertsTitle');

      fireEvent.click(btn);
      expect(mockNavigate).toHaveBeenCalledWith('/alerts', 'push', 'home_actions');

      const items = Array.from({ length: 10 }, (_, idx) => ({
        id: `a${idx}`,
        notificationId: idx + 1,
        dedupKey: `d${idx}`,
        kind: 'price_target' as const,
        category: 'prices' as const,
        severity: idx === 0 ? ('urgent' as const) : ('normal' as const),
        network: 'testnet',
        redactedTitle: 'Alert',
        redactedBody: 'Open',
        detailedTitle: 'Alert',
        detailedBody: 'Details',
        route: '/alerts',
        createdAt: Date.now()
      }));
      act(() => {
        useAlertsStore.setState({ inboxByScope: { [scope]: items } });
      });
      rerender(<HomeAlertsBell variant="topbar" />);
      expect(screen.getByTestId('home-alerts-bell-unread')).toBeTruthy();

      rerender(<HomeAlertsBell variant="command" />);
      fireEvent.click(screen.getByTestId('home-alerts-bell'));
      expect(mockNavigate).toHaveBeenCalledWith('/alerts', undefined, undefined);

      act(() => {
        useAlertsStore.setState({
          preferences: { ...createDefaultAlertPreferences(), enabled: false }
        });
      });
      rerender(<HomeAlertsBell variant="command" />);
      expect(screen.getByTestId('home-alerts-bell').getAttribute('aria-label')).toBe('alertsBellMutedAria');
    });

    it('renders card variant with muted focus-mute and click propagation stop', () => {
      const scope = 'pk_active_999:testnet';
      useAlertsStore.setState({
        preferences: { ...createDefaultAlertPreferences(), enabled: true, focusMuteUntilMs: Date.now() + 60_000 },
        inboxByScope: {
          [scope]: [
            {
              id: 'a1',
              notificationId: 1,
              dedupKey: 'd1',
              kind: 'price_target',
              category: 'prices',
              severity: 'urgent',
              network: 'testnet',
              redactedTitle: 'Alert',
              redactedBody: 'Open',
              detailedTitle: 'Alert',
              detailedBody: 'Details',
              route: '/alerts',
              createdAt: Date.now()
            }
          ]
        }
      });
      const parentClick = jest.fn();
      const { rerender } = render(
        <div onClick={parentClick}>
          <HomeAlertsBell variant="card" />
        </div>
      );
      const btn = screen.getByTestId('home-alerts-bell');
      expect(btn.className).toContain('bg-pure-white/15');
      fireEvent.click(btn);
      expect(parentClick).not.toHaveBeenCalled();

      act(() => {
        useAlertsStore.setState({
          preferences: { ...createDefaultAlertPreferences(), enabled: true, focusMuteUntilMs: null },
          inboxByScope: {}
        });
      });
      rerender(
        <div onClick={parentClick}>
          <HomeAlertsBell variant="card" />
        </div>
      );
      expect(screen.getByTestId('home-alerts-bell').getAttribute('aria-label')).toBe('alertsTitle');
    });
  });

  describe('AlertBellButton', () => {
    it('renders active count badge and size variants', () => {
      const onClick = jest.fn();
      const { rerender } = render(<AlertBellButton activeRuleCount={0} onClick={onClick} />);
      expect(screen.queryByTestId('alert-bell-button-count')).toBeNull();
      fireEvent.click(screen.getByTestId('alert-bell-button'));
      expect(onClick).toHaveBeenCalledTimes(1);

      rerender(<AlertBellButton activeRuleCount={2} onClick={onClick} size="md" testId="custom-bell" />);
      expect(screen.getByTestId('custom-bell-count').textContent).toBe('2');
    });
  });

  describe('CrossMarginRescueDrawer', () => {
    it('invokes deposit, close, and tpsl callbacks and closes drawer', () => {
      const onOpenChange = jest.fn();
      const onDepositPerps = jest.fn();
      const onClosePosition = jest.fn();
      const onEditTpSl = jest.fn();

      render(
        <CrossMarginRescueDrawer
          open
          onOpenChange={onOpenChange}
          coin="ETH"
          onDepositPerps={onDepositPerps}
          onClosePosition={onClosePosition}
          onEditTpSl={onEditTpSl}
        />
      );

      fireEvent.click(screen.getByTestId('cross-margin-deposit-btn'));
      fireEvent.click(screen.getByTestId('cross-margin-close-btn'));
      fireEvent.click(screen.getByTestId('cross-margin-tpsl-btn'));

      expect(onOpenChange).toHaveBeenCalledTimes(3);
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(onDepositPerps).toHaveBeenCalledTimes(1);
      expect(onClosePosition).toHaveBeenCalledTimes(1);
      expect(onEditTpSl).toHaveBeenCalledTimes(1);
    });
  });

  describe('AlertInboxCard', () => {
    it('handles caution/wallet/predictions badges, main tap, action CTA, and snooze', () => {
      const onMarkRead = jest.fn();
      const onSnoozeRule = jest.fn();
      const base = {
        id: 'card-1',
        notificationId: 7,
        dedupKey: 'k7',
        ruleId: 'rule-7',
        kind: 'liquidation_caution' as const,
        category: 'wallet' as const,
        severity: 'caution' as const,
        network: 'testnet',
        redactedTitle: 'Alert',
        redactedBody: 'Open',
        detailedTitle: 'Margin Caution',
        detailedBody: '14% away from liquidation',
        route: '/perps/position/ETH?action=add-margin',
        primaryAction: {
          id: 'add_margin' as const,
          labelKey: 'alertsActionAddMargin',
          fallbackLabel: 'Add Margin',
          route: '/perps/position/ETH?action=add-margin'
        },
        createdAt: Date.now()
      };

      const { rerender } = render(<AlertInboxCard item={base} onMarkRead={onMarkRead} onSnoozeRule={onSnoozeRule} />);
      fireEvent.click(screen.getByText('Margin Caution'));
      expect(onMarkRead).toHaveBeenCalledWith('card-1');
      expect(mockNavigate).toHaveBeenLastCalledWith('/perps/position/ETH?action=add-margin&alertId=card-1');

      onMarkRead.mockClear();
      mockNavigate.mockClear();
      fireEvent.click(screen.getByTestId('alert-inbox-card-card-1'));
      expect(onMarkRead).toHaveBeenCalledTimes(1);
      expect(onMarkRead).toHaveBeenCalledWith('card-1');
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenLastCalledWith('/perps/position/ETH?action=add-margin&alertId=card-1');

      onMarkRead.mockClear();
      mockNavigate.mockClear();
      fireEvent.click(screen.getByText('alertsCategoryWallet'));
      expect(onMarkRead).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenLastCalledWith('/perps/position/ETH?action=add-margin&alertId=card-1');

      onMarkRead.mockClear();
      mockNavigate.mockClear();
      fireEvent.click(screen.getByTestId('alert-inbox-action-card-1'));
      expect(onMarkRead).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenLastCalledWith('/perps/position/ETH?action=add-margin&alertId=card-1');

      onMarkRead.mockClear();
      mockNavigate.mockClear();
      fireEvent.click(screen.getByTestId('alert-inbox-snooze-card-1'));
      expect(onMarkRead).toHaveBeenCalledWith('card-1');
      expect(onSnoozeRule).toHaveBeenCalledWith('rule-7', undefined);
      expect(mockNavigate).not.toHaveBeenCalled();

      rerender(
        <AlertInboxCard
          item={{
            ...base,
            id: 'card-2',
            category: 'predictions',
            severity: 'urgent',
            readAt: Date.now(),
            ruleId: undefined,
            primaryAction: undefined
          }}
          onMarkRead={onMarkRead}
        />
      );
      expect(screen.getByTestId('alert-inbox-card-card-2')).toBeTruthy();
    });
  });

  describe('venue-visibility', () => {
    it('resolves visibility across unready snapshot, geo-restricted, close-only exposure, and enabled config', () => {
      expect(resolveVenueVisibility(null)).toEqual({ showPerps: true, showPredictions: true });
      expect(resolveVenueVisibility({ status: 'loading' } as never)).toEqual({
        showPerps: true,
        showPredictions: true
      });

      const readyRestricted = {
        status: 'ready',
        eligibility: { state: 'allowed', allowed: { perps: false, predictions: false } },
        config: {
          features: { perps: false, predictions: false },
          perps: {},
          predictions: { enabled: false }
        }
      };
      expect(resolveVenueVisibility(readyRestricted as never, false, false)).toEqual({
        showPerps: false,
        showPredictions: false
      });

      const withPredictionsSectionAndExposure = {
        status: 'ready',
        eligibility: { state: 'restricted', allowed: { perps: false, predictions: false } },
        config: {
          features: { perps: false, predictions: false },
          perps: { blockedCountries: [] },
          predictions: { enabled: true }
        }
      };
      const res = resolveVenueVisibility(withPredictionsSectionAndExposure as never, true, true);
      expect(res.showPredictions).toBe(true);
    });
  });

  describe('AlertAssetPickerDrawer', () => {
    it('lists spot, perps, and predictions items, filters via search, and selects a target', () => {
      const onOpenChange = jest.fn();
      const onSelectTarget = jest.fn();
      render(<AlertAssetPickerDrawer open onOpenChange={onOpenChange} onSelectTarget={onSelectTarget} />);

      expect(screen.getByTestId('alert-picker-item-spot:MIDEN')).toBeTruthy();
      expect(screen.getByTestId('alert-picker-item-perps:BTC')).toBeTruthy();
      expect(screen.getByTestId('alert-picker-item-pred:7')).toBeTruthy();

      fireEvent.change(screen.getByTestId('alert-picker-search'), { target: { value: 'btc' } });
      expect(screen.queryByTestId('alert-picker-item-spot:MIDEN')).toBeNull();
      fireEvent.click(screen.getByTestId('alert-picker-item-perps:BTC'));
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(onSelectTarget).toHaveBeenCalledWith({ kind: 'perps', coin: 'BTC', currentPrice: 95000 });

      fireEvent.change(screen.getByTestId('alert-picker-search'), { target: { value: 'zzzzz' } });
      expect(screen.getByText('alertsPickAssetEmpty')).toBeTruthy();
    });

    it('renders nothing when closed', () => {
      render(<AlertAssetPickerDrawer open={false} onOpenChange={jest.fn()} onSelectTarget={jest.fn()} />);
      expect(screen.queryByTestId('alert-asset-picker-drawer')).toBeNull();
    });
  });

  describe('AccountMismatchBanner', () => {
    it('shows mismatch banner with named account, opens switcher drawer, and dismisses', () => {
      useAlertsStore.setState({ pendingMismatchAccount: 'pk_target_123456' });
      render(<AccountMismatchBanner />);
      expect(screen.getByTestId('alerts-account-mismatch-banner')).toBeTruthy();
      fireEvent.click(screen.getByTestId('alerts-switch-account-btn'));
      expect(screen.getByTestId('mock-accounts-drawer')).toBeTruthy();
      fireEvent.click(screen.getByTestId('alerts-dismiss-mismatch-btn'));
      expect(useAlertsStore.getState().pendingMismatchAccount).toBeNull();
    });

    it('clears pending mismatch automatically when active account matches', () => {
      useAlertsStore.setState({ pendingMismatchAccount: 'pk_active_999' });
      render(<AccountMismatchBanner />);
      expect(screen.queryByTestId('alerts-account-mismatch-banner')).toBeNull();
      expect(useAlertsStore.getState().pendingMismatchAccount).toBeNull();
    });
  });
});
