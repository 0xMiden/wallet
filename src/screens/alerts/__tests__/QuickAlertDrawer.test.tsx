import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { WalletType } from 'screens/onboarding/types';

import { getAlertNotificationPermission, requestAlertNotificationPermission } from '../platform-permissions';
import { QuickAlertDrawer } from '../QuickAlertDrawer';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => 'mainnet',
  getEffectiveRpcUrl: () => 'https://rpc.testnet.miden.io'
}));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => null
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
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

const ACCOUNT_PUBKEY = 'miden1quickalert00000000000000000000000002';
const SCOPE = buildAlertScopeKey(ACCOUNT_PUBKEY, 'mainnet');

describe('QuickAlertDrawer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useAlertsStore.getState().reset();
    useAlertsStore.setState({ hydrated: true });
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: {
        publicKey: ACCOUNT_PUBKEY,
        name: 'Wallet 1',
        isPublic: false,
        type: WalletType.OnChain,
        hdIndex: 0,
        authScheme: 'ecdsa'
      }
    });
  });

  it('never eagerly prompts OS permission on open; saves spot rule with preset + shows permission primer on click', async () => {
    const onOpenChange = jest.fn();
    render(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{ kind: 'spot', symbol: 'BTC', tokenId: 'btc-faucet', currentPrice: 100000 }}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(getAlertNotificationPermission).toHaveBeenCalledTimes(1);
    expect(requestAlertNotificationPermission).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('quick-alert-preset--10'));
    fireEvent.click(screen.getByTestId('quick-alert-repeat-toggle'));
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));

    const rules = useAlertsStore.getState().rulesByScope[SCOPE] ?? [];
    expect(rules).toHaveLength(1);
    expect(rules[0]?.kind).toBe('spot_price_target');
    expect(rules[0]?.params).toEqual(
      expect.objectContaining({
        symbol: 'BTC',
        direction: 'below',
        targetPrice: '90000',
        repeat: true
      })
    );

    // Contextual primer now shows after saving when status === 'prompt'
    expect(screen.getByTestId('quick-alert-permission-primer')).toBeInTheDocument();
    expect(requestAlertNotificationPermission).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('quick-alert-enable-os-btn'));
    await waitFor(() => expect(requestAlertNotificationPermission).toHaveBeenCalledTimes(1));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('creates prediction odds rules clamped 1-99% and validates out-of-range values', async () => {
    (getAlertNotificationPermission as jest.Mock).mockResolvedValueOnce('granted');
    const onOpenChange = jest.fn();

    render(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{
          kind: 'prediction',
          outcomeId: 103,
          eventId: 103,
          title: 'Will ETH pass $5k?',
          side: 0,
          sideLabel: 'YES',
          currentProbability: 0.45
        }}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '120' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.getByRole('alert')).toHaveTextContent('alertsValidationInvalidOdds');

    fireEvent.click(screen.getByTestId('quick-alert-preset-15'));
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));

    const rules = useAlertsStore.getState().rulesByScope[SCOPE] ?? [];
    expect(rules).toHaveLength(1);
    expect(rules[0]?.kind).toBe('prediction_odds_target');
    expect(rules[0]?.params).toEqual(
      expect.objectContaining({
        outcomeId: 103,
        side: 0,
        direction: 'above',
        targetProbability: '0.6000'
      })
    );
  });
});
