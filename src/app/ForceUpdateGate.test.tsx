import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import type { ForceUpdateAction } from 'lib/update/force-update-action';

import { ForceUpdateGate } from './ForceUpdateGate';

const mockUseBridgeConfigSnapshot = jest.fn<BridgeConfigSnapshot, []>();
const mockGetCurrentWalletVersion = jest.fn<string | undefined, []>(() => '1.18.3');
const mockResolveForceUpdateAction = jest.fn<ForceUpdateAction | null, []>(() => null);
const mockHintChromeForceUpdate = jest.fn().mockResolvedValue(undefined);

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      key === 'updateNotificationActionFailed'
        ? `Visible ${key}`
        : values
          ? `${key}:${Object.values(values).join(':')}`
          : key
  })
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name }: { name: string }) => <span data-testid={`icon-${name}`} />,
  IconName: { Download: 'download' }
}));

jest.mock('components/ui/Button', () => ({
  ButtonVariant: { Primary: 'primary' },
  Button: ({
    children,
    onClick,
    disabled,
    isLoading,
    'aria-label': ariaLabel,
    'data-testid': testId
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { isLoading?: boolean; 'data-testid'?: string }) => (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-busy={isLoading || undefined}
      aria-label={ariaLabel}
      data-testid={testId}
    >
      {children}
    </button>
  )
}));

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => mockUseBridgeConfigSnapshot()
}));

jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: jest.fn()
}));

jest.mock('lib/update/hard-breakpoint', () => ({
  ...jest.requireActual<typeof import('lib/update/hard-breakpoint')>('lib/update/hard-breakpoint'),
  getCurrentWalletVersion: () => mockGetCurrentWalletVersion()
}));

jest.mock('lib/update/force-update-action', () => ({
  ...jest.requireActual<typeof import('lib/update/force-update-action')>('lib/update/force-update-action'),
  resolveForceUpdateAction: () => mockResolveForceUpdateAction(),
  hintChromeForceUpdate: () => mockHintChromeForceUpdate()
}));

const snapshot = (hardBreakpoints?: string[]): BridgeConfigSnapshot => ({
  network: 'mainnet',
  status: 'ready',
  config:
    hardBreakpoints === undefined
      ? null
      : ({
          network: 'mainnet',
          version: 1,
          'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
          supportedEvmChains: {},
          features: { earn: false, nearIntents: false },
          updates: { hardBreakpoints }
        } as BridgeConfigSnapshot['config']),
  derived: null,
  lastFetch: null
});

describe('ForceUpdateGate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentWalletVersion.mockReturnValue('1.18.3');
    mockResolveForceUpdateAction.mockReturnValue(null);
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot());
  });

  it('renders children when config is absent, updates is omitted, or version meets every breakpoint', () => {
    const view = render(
      <ForceUpdateGate currentVersion="1.18.3">
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();
    expect(screen.queryByTestId('force-update-gate')).not.toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue({
      ...snapshot([]),
      config: {
        ...snapshot([]).config!,
        updates: undefined
      }
    });
    view.rerender(
      <ForceUpdateGate currentVersion="1.18.3">
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.17.0', '1.18.3']));
    view.rerender(
      <ForceUpdateGate currentVersion="1.18.3">
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();
    expect(mockHintChromeForceUpdate).not.toHaveBeenCalled();
  });

  it('blocks children without a dismiss control when currentVersion is behind a hard breakpoint', () => {
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.18.5', '1.20.0']));
    const action: ForceUpdateAction = {
      platform: 'android',
      labelKey: 'forceUpdateActionAndroid',
      run: jest.fn().mockResolvedValue(undefined)
    };

    render(
      <ForceUpdateGate currentVersion="1.18.3" action={action}>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );

    expect(screen.queryByTestId('wallet-shell')).not.toBeInTheDocument();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('data-required-version', '1.20.0');
    expect(screen.getByText('forceUpdateTitle')).toBeInTheDocument();
    expect(screen.getByText('forceUpdateBody:1.18.3:1.20.0')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'forceUpdateActionAndroid' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /dismiss/i })).not.toBeInTheDocument();
    expect(mockHintChromeForceUpdate).not.toHaveBeenCalled();
  });

  it('hints Chrome to fetch an update and runs loading, failure, retry, and success transitions', async () => {
    let finishFirst!: () => void;
    const run = jest
      .fn<Promise<void>, []>()
      .mockImplementationOnce(() => new Promise<void>(resolve => (finishFirst = resolve)))
      .mockRejectedValueOnce(new Error('reload blocked'))
      .mockResolvedValueOnce(undefined);

    mockGetCurrentWalletVersion.mockReturnValue('1.18.0');
    mockResolveForceUpdateAction.mockReturnValue({
      platform: 'chrome',
      labelKey: 'updateNotificationActionChrome',
      run
    });
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0']));

    render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );

    expect(mockHintChromeForceUpdate).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'updateNotificationActionChrome' }));
    const pending = screen.getByRole('button', { name: 'updateNotificationActionInProgress' });
    expect(pending).toBeDisabled();
    expect(pending).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      finishFirst();
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'updateNotificationActionChrome' })).toBeEnabled());

    jest.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'updateNotificationActionChrome' }));
    expect(await screen.findByText('Visible updateNotificationActionFailed')).toBeInTheDocument();
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(jest.mocked(reportUserVisibleError)).toHaveBeenCalledWith('updateNotificationActionFailed', 'inline');
    jest.useRealTimers();

    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'updateNotificationActionChrome' })).toBeEnabled());
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('shows manual update instructions without an action button on desktop/web', () => {
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0']));

    render(
      <ForceUpdateGate currentVersion="1.18.3" action={null}>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );

    expect(screen.getByText('forceUpdateBodyManual:1.18.3:1.19.0')).toBeInTheDocument();
    expect(screen.queryByTestId('force-update-action')).not.toBeInTheDocument();
  });

  it('reactively toggles blocking and resets prior failure state when config changes', async () => {
    const run = jest.fn().mockRejectedValueOnce(new Error('store failed')).mockResolvedValueOnce(undefined);
    const action: ForceUpdateAction = {
      platform: 'ios',
      labelKey: 'updateNotificationActionIos',
      run
    };
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.18.0']));

    const view = render(
      <ForceUpdateGate currentVersion="1.18.3" action={action}>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0']));
    view.rerender(
      <ForceUpdateGate currentVersion="1.18.3" action={action}>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.queryByTestId('wallet-shell')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'updateNotificationActionIos' }));
    expect(await screen.findByText('Visible updateNotificationActionFailed')).toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.18.0']));
    view.rerender(
      <ForceUpdateGate currentVersion="1.18.3" action={action}>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0']));
    view.rerender(
      <ForceUpdateGate currentVersion="1.18.3" action={action}>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.queryByText('Visible updateNotificationActionFailed')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'updateNotificationActionIos' })).toBeInTheDocument();
  });
});
