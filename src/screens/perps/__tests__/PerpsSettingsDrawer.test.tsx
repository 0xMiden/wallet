import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';

import { PerpsSettingsDrawer } from '../PerpsSettingsDrawer';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

describe('PerpsSettingsDrawer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'mid1acct' } as never });
    usePerpsStore.setState({ proMode: false, slippageBps: 50, builderFeeConsentedBps: 0 });
  });

  it('toggles Pro Mode, changes slippage bps, shows 0 bps fee, and navigates to /perps/recovery', () => {
    const onOpenChange = jest.fn();
    render(<PerpsSettingsDrawer open onOpenChange={onOpenChange} maxBuilderFeeBps={0} />);

    fireEvent.click(screen.getByTestId('perps-settings-pro-toggle'));
    expect(usePerpsStore.getState().proMode).toBe(true);

    fireEvent.click(screen.getByRole('radio', { name: '1.0%' }));
    expect(usePerpsStore.getState().slippageBps).toBe(100);

    expect(screen.getByText('perpsBuilderFeeValue:{"bps":0}')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('perps-settings-recovery-row'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(navigate).toHaveBeenCalledWith('/perps/recovery');
  });
});
