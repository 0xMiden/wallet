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
  useBridgeConfigSnapshot: () => ({
    status: 'ready',
    config: {
      features: { alertsPush: true, perps: true, predictions: true },
      alerts: {
        serviceUrl: 'https://alerts.bread.example',
        platforms: { extension: true, ios: true, android: true, desktop: true }
      }
    }
  })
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

  it('keeps a fractional prediction threshold when only Repeat changes', async () => {
    (getAlertNotificationPermission as jest.Mock).mockResolvedValueOnce('granted');
    const rule = useAlertsStore.getState().addRule({
      kind: 'prediction_odds_target',
      category: 'predictions',
      network: 'mainnet',
      accountPublicKey: ACCOUNT_PUBKEY,
      params: {
        venue: 'hyperliquid-hip4',
        outcomeId: 55,
        title: 'T',
        side: 0,
        direction: 'above',
        targetProbability: '0.6543'
      }
    });
    render(
      <QuickAlertDrawer
        open
        onOpenChange={jest.fn()}
        target={{ kind: 'prediction', outcomeId: 55, title: 'T', side: 0, sideLabel: 'Yes', currentProbability: 0.5 }}
        editingRule={rule}
      />
    );
    await act(async () => {
      await Promise.resolve();
    });

    const displayed = screen.getByTestId('quick-alert-target-input').getAttribute('value');
    fireEvent.click(screen.getByTestId('quick-alert-repeat-toggle'));
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));

    const rules = useAlertsStore.getState().rulesByScope[SCOPE];
    expect(rules).toHaveLength(1);
    expect({ displayed, params: rules?.[0]?.params }).toEqual({
      displayed: '65.43',
      params: expect.objectContaining({ targetProbability: '0.6543', repeat: true })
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

  // A decimal keypad on a comma-decimal locale (de, fr, es, pl, tr, ...) types `,`.
  it('reads a comma as the decimal separator in the price, odds and percent fields', async () => {
    (getAlertNotificationPermission as jest.Mock).mockResolvedValue('granted');
    const onOpenChange = jest.fn();
    const { rerender } = render(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{ kind: 'spot', symbol: 'MIDEN', tokenId: 'miden-faucet', currentPrice: 1.5 }}
      />
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '0,85' } });
    expect(screen.getByText('alertsDeltaPctHint:{"pct":"-43.3%"}')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.queryByText('alertsValidationInvalidPrice')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('alertsModePctMove'));
    fireEvent.change(screen.getByTestId('quick-alert-pct-input'), { target: { value: '2,5' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.queryByText('alertsValidationInvalidPct')).not.toBeInTheDocument();

    rerender(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{
          kind: 'prediction',
          outcomeId: 104,
          eventId: 104,
          title: 'Will BTC pass $200k?',
          side: 0,
          sideLabel: 'YES',
          currentProbability: 0.3
        }}
      />
    );
    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '45,5' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.queryByText('alertsValidationInvalidOdds')).not.toBeInTheDocument();

    const params = (useAlertsStore.getState().rulesByScope[SCOPE] ?? []).map(rule => rule.params);
    expect(params).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ symbol: 'MIDEN', direction: 'below', targetPrice: '0.85' }),
        expect.objectContaining({ symbol: 'MIDEN', thresholdPct: 2.5 }),
        expect.objectContaining({ outcomeId: 104, direction: 'above', targetProbability: '0.4550' })
      ])
    );
  });

  it('rejects mixed dot and comma separators and repeated commas without saving a rule', async () => {
    (getAlertNotificationPermission as jest.Mock).mockResolvedValue('granted');
    const onOpenChange = jest.fn();
    const { rerender } = render(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{ kind: 'spot', symbol: 'MIDEN', tokenId: 'miden-faucet', currentPrice: 1.5 }}
      />
    );
    await act(async () => {
      await Promise.resolve();
    });

    // Switch to 'below' first so an unfixed parse of '3.000,50' (3.0005 >= 1.5) visibly flips it to 'above'.
    const belowRadio = screen.getByRole('radio', { name: 'alertsDirectionBelow' });
    const aboveRadio = screen.getByRole('radio', { name: 'alertsDirectionAbove' });
    fireEvent.click(belowRadio);
    expect(belowRadio).toHaveAttribute('aria-checked', 'true');

    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '3.000,50' } });
    expect(belowRadio).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByText(/alertsDeltaPctHint/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.getByText('alertsValidationInvalidPrice')).toBeInTheDocument();

    fireEvent.click(aboveRadio);
    for (const invalidPrice of ['0.1,2', '1,000.50', '0,1,2']) {
      fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: invalidPrice } });
      expect(aboveRadio).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByText(/alertsDeltaPctHint/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
      expect(screen.getByText('alertsValidationInvalidPrice')).toBeInTheDocument();
    }

    fireEvent.click(screen.getByText('alertsModePctMove'));
    fireEvent.change(screen.getByTestId('quick-alert-pct-input'), { target: { value: '1.5,5' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.getByText('alertsValidationInvalidPct')).toBeInTheDocument();

    rerender(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{
          kind: 'prediction',
          outcomeId: 105,
          eventId: 105,
          title: 'Will ETH pass $10k?',
          side: 0,
          sideLabel: 'YES',
          currentProbability: 0.6
        }}
      />
    );
    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '45.5,0' } });
    expect(screen.getByRole('radio', { name: 'alertsDirectionAbove' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByText(/alertsDeltaPtsHint/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.getByText('alertsValidationInvalidOdds')).toBeInTheDocument();

    expect(useAlertsStore.getState().rulesByScope[SCOPE] ?? []).toHaveLength(0);
  });

  it('keeps scientific notation defaults from defaultPriceInput parseable', async () => {
    (getAlertNotificationPermission as jest.Mock).mockResolvedValue('granted');
    const onOpenChange = jest.fn();
    render(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{ kind: 'spot', symbol: 'TINY', tokenId: 'tiny-faucet', currentPrice: 1e-7 }}
      />
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId('quick-alert-target-input')).toHaveValue('1.05e-7');
    expect(screen.getByText('alertsDeltaPctHint:{"pct":"+5.0%"}')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.queryByText('alertsValidationInvalidPrice')).not.toBeInTheDocument();

    const rules = useAlertsStore.getState().rulesByScope[SCOPE] ?? [];
    expect(rules).toHaveLength(1);
    expect(rules[0]?.params).toEqual(expect.objectContaining({ symbol: 'TINY', targetPrice: '1.05e-7' }));
  });

  it('normalizes displayed non-mixed comma inputs to dot-decimal form across all alert modes', async () => {
    (getAlertNotificationPermission as jest.Mock).mockResolvedValue('granted');
    const onOpenChange = jest.fn();
    const { rerender } = render(
      <QuickAlertDrawer open onOpenChange={onOpenChange} target={{ kind: 'spot', symbol: 'BTC' }} />
    );
    await act(async () => {
      await Promise.resolve();
    });

    const priceInput = screen.getByTestId('quick-alert-target-input');
    fireEvent.change(priceInput, { target: { value: '90,000' } });
    expect(priceInput).toHaveValue('90.000');

    fireEvent.change(priceInput, { target: { value: '3.000,50' } });
    expect(priceInput).toHaveValue('3.000,50');

    fireEvent.click(screen.getByText('alertsModePctMove'));
    const pctInput = screen.getByTestId('quick-alert-pct-input');
    fireEvent.change(pctInput, { target: { value: '1,000' } });
    expect(pctInput).toHaveValue('1.000');

    rerender(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{
          kind: 'prediction',
          outcomeId: 106,
          eventId: 106,
          title: 'Will ETH pass $12k?',
          side: 0,
          sideLabel: 'YES'
        }}
      />
    );
    const oddsInput = screen.getByTestId('quick-alert-target-input');
    fireEvent.change(oddsInput, { target: { value: '1,000' } });
    expect(oddsInput).toHaveValue('1.000');
  });

  it('covers denied notice, pct mode, perps targets, validations, editing rules, and existing rule actions', async () => {
    (getAlertNotificationPermission as jest.Mock).mockResolvedValueOnce('denied');
    const onOpenChange = jest.fn();
    const { rerender } = render(
      <QuickAlertDrawer open onOpenChange={onOpenChange} target={{ kind: 'perps', coin: 'ETH', currentPrice: 3000 }} />
    );
    expect(await screen.findByTestId('quick-alert-denied-notice')).toBeInTheDocument();

    // Invalid target price validation
    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.getByText('alertsValidationInvalidPrice')).toBeInTheDocument();

    // Valid perps target save
    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '2800' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Switch to pct mode + invalid pct + preset + valid spot_pct & perps_pct
    (getAlertNotificationPermission as jest.Mock).mockResolvedValue('granted');
    rerender(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{ kind: 'spot', symbol: 'MIDEN', currentPrice: 1.5 }}
      />
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByText('alertsModePctMove'));
    fireEvent.change(screen.getByTestId('quick-alert-pct-input'), { target: { value: '999' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.getByText('alertsValidationInvalidPct')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('quick-alert-pct-preset-10'));
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));

    // Perps pct save + existing rule snooze/toggle/delete
    rerender(
      <QuickAlertDrawer open onOpenChange={onOpenChange} target={{ kind: 'perps', coin: 'ETH', currentPrice: 3000 }} />
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByText('alertsModePctMove'));
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));

    const existing = useAlertsStore.getState().rulesByScope[SCOPE]!;
    const ethRule = existing.find(r => r.kind === 'perps_price_target')!;
    fireEvent.click(screen.getAllByText('alertsSnooze24h')[0]!);
    fireEvent.click(screen.getAllByLabelText('alertsToggleRuleAria')[0]!);
    fireEvent.click(screen.getByTestId(`quick-alert-delete-${ethRule.id}`));

    // Edit existing prediction odds rule & skip OS permission primer
    (getAlertNotificationPermission as jest.Mock).mockResolvedValue('prompt');
    let predRule!: ReturnType<typeof useAlertsStore.getState>['addRule'] extends (...a: any[]) => infer R ? R : never;
    act(() => {
      predRule = useAlertsStore.getState().addRule({
        kind: 'prediction_odds_target',
        category: 'predictions',
        network: 'mainnet',
        accountPublicKey: ACCOUNT_PUBKEY,
        params: {
          venue: 'hyperliquid-hip4',
          outcomeId: 55,
          title: 'T',
          side: 0,
          direction: 'above',
          targetProbability: '0.7'
        }
      });
    });
    rerender(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{ kind: 'prediction', outcomeId: 55, title: 'T', side: 0, sideLabel: 'Yes', currentProbability: 0.5 }}
        editingRule={predRule}
      />
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByText('predictionsNo'));
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    expect(screen.getByTestId('quick-alert-skip-os-btn')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quick-alert-skip-os-btn'));
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Edit perps_pct_move_24h, spot without currentPrice/account, prediction without prob, negative live delta & remote snooze/delete
    const { sharedAlertsApiClient } = require('lib/alerts/api-client');
    const snoozeRemote = jest.spyOn(sharedAlertsApiClient, 'snoozeRule').mockResolvedValue(true);
    const deleteRemote = jest.spyOn(sharedAlertsApiClient, 'deleteRule').mockResolvedValue(true);
    const reactivateRemote = jest.spyOn(sharedAlertsApiClient, 'reactivateRule').mockResolvedValue(true);
    (getAlertNotificationPermission as jest.Mock).mockResolvedValue('granted');

    act(() => {
      useWalletStore.setState({ currentAccount: null });
      useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
    });

    let pctEditRule!: typeof predRule;
    act(() => {
      pctEditRule = useAlertsStore.getState().addRule({
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        status: 'triggered',
        remoteRuleId: 'remote-pct-1',
        params: { coin: 'SOL', thresholdPct: 12, direction: 'down' }
      });
    });
    rerender(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{ kind: 'perps', coin: 'SOL', currentPrice: 200 }}
        editingRule={pctEditRule}
      />
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getAllByLabelText('alertsToggleRuleAria')[0]!);
    expect(reactivateRemote).toHaveBeenCalledWith(
      expect.anything(),
      'remote-pct-1',
      expect.any(Number),
      expect.objectContaining({ clientRevision: expect.any(Number), armRevision: expect.any(Number) }),
      pctEditRule.clientRevision
    );
    fireEvent.click(screen.getAllByText('alertsSnooze24h')[0]!);
    expect(snoozeRemote).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId(`quick-alert-delete-${pctEditRule.id}`));
    expect(deleteRemote).toHaveBeenCalled();

    // Spot without currentPrice & negative delta on price
    rerender(<QuickAlertDrawer open onOpenChange={onOpenChange} target={{ kind: 'spot', symbol: 'XRP' }} />);
    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '12.34' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));

    // Prediction without currentProbability + negative delta points
    rerender(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{ kind: 'prediction', outcomeId: 88, title: 'M', side: 1, sideLabel: 'NO' }}
      />
    );
    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '40' } });
    fireEvent.click(screen.getByText('predictionsYes'));
    fireEvent.click(screen.getByTestId('quick-alert-preset--5'));
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));

    // Mixed-case Hyperliquid symbol (kPEPE) preserves canonical casing in saved rule params
    rerender(
      <QuickAlertDrawer
        open
        onOpenChange={onOpenChange}
        target={{ kind: 'perps', coin: 'kPEPE', currentPrice: 0.02 }}
      />
    );
    fireEvent.change(screen.getByTestId('quick-alert-target-input'), { target: { value: '0.03' } });
    fireEvent.click(screen.getByTestId('quick-alert-save-btn'));
    const allSaved = Object.values(useAlertsStore.getState().rulesByScope).flat();
    expect(allSaved.some(r => r.kind === 'perps_price_target' && r.params.coin === 'kPEPE')).toBe(true);
  });
});
