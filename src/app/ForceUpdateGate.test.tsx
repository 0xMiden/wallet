import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { CHROME_UPDATE_AVAILABLE_MESSAGE, CHROME_UPDATE_STORAGE_KEY } from 'lib/update/chrome';

import { ForceUpdateGate } from './ForceUpdateGate';

const mockUseBridgeConfigSnapshot = jest.fn<BridgeConfigSnapshot, []>();
const mockGetCurrentWalletVersion = jest.fn<string | undefined, []>(() => '1.18.3');
const mockIsAndroid = jest.fn(() => false);
const mockIsIOS = jest.fn(() => false);
const mockIsExtension = jest.fn(() => false);
const mockOpenPlayStore = jest.fn().mockResolvedValue({ started: true });
const mockOpenAppStore = jest.fn().mockResolvedValue(undefined);
const mockReload = jest.fn();
const mockRequestUpdateCheck = jest.fn().mockResolvedValue({ status: 'no_update' });
const mockGetManifest = jest.fn(() => ({ version: '1.18.0' }));
const mockGetSelf = jest.fn().mockResolvedValue({ installType: 'normal' });

let chromeStorage: Record<string, unknown> = {};
const chromeMessageListeners = new Set<(message: unknown) => void>();
const chromeStorageListeners = new Set<(changes: Record<string, unknown>, areaName: string) => void>();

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

jest.mock('lib/platform', () => ({
  isAndroid: () => mockIsAndroid(),
  isIOS: () => mockIsIOS(),
  isExtension: () => mockIsExtension()
}));

jest.mock('lib/update/native-plugin', () => ({
  getNativeUpdateAvailabilityPlugin: () => ({
    openPlayStore: (...args: unknown[]) => mockOpenPlayStore(...args),
    openAppStore: (...args: unknown[]) => mockOpenAppStore(...args)
  })
}));

jest.mock('webextension-polyfill', () => ({
  __esModule: true,
  default: {
    runtime: {
      reload: (...args: unknown[]) => mockReload(...args),
      requestUpdateCheck: (...args: unknown[]) => mockRequestUpdateCheck(...args),
      getManifest: () => mockGetManifest(),
      onUpdateAvailable: { addListener: jest.fn() },
      onMessage: {
        addListener: (listener: (message: unknown) => void) => chromeMessageListeners.add(listener),
        removeListener: (listener: (message: unknown) => void) => chromeMessageListeners.delete(listener)
      }
    },
    storage: {
      local: {
        get: jest.fn(async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const key of keys) {
            if (key in chromeStorage) out[key] = chromeStorage[key];
          }
          return out;
        }),
        set: jest.fn(async (items: Record<string, unknown>) => {
          Object.assign(chromeStorage, items);
        }),
        remove: jest.fn(async (keys: string[]) => {
          for (const key of keys) delete chromeStorage[key];
        })
      },
      onChanged: {
        addListener: (listener: (changes: Record<string, unknown>, areaName: string) => void) =>
          chromeStorageListeners.add(listener),
        removeListener: (listener: (changes: Record<string, unknown>, areaName: string) => void) =>
          chromeStorageListeners.delete(listener)
      }
    },
    management: {
      getSelf: () => mockGetSelf()
    }
  }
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

const snapshot = (hardBreakpoints?: string[], hydrated = true): BridgeConfigSnapshot => ({
  network: 'mainnet',
  status: 'ready',
  hydrated,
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

// Chrome resolution starts asynchronously after await import('lib/update/chrome') inside useEffect.
const flushChromeResolution = () =>
  act(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });

const expectNoChromeResolution = async () => {
  await flushChromeResolution();
  expect(mockGetSelf).not.toHaveBeenCalled();
  expect(mockRequestUpdateCheck).not.toHaveBeenCalled();
  expect(chromeMessageListeners.size).toBe(0);
  expect(chromeStorageListeners.size).toBe(0);
};

describe('ForceUpdateGate', () => {
  const originalTargetBrowser = process.env.TARGET_BROWSER;

  beforeEach(() => {
    jest.clearAllMocks();
    chromeStorage = {};
    chromeMessageListeners.clear();
    chromeStorageListeners.clear();
    mockGetCurrentWalletVersion.mockReturnValue('1.18.3');
    mockIsAndroid.mockReturnValue(false);
    mockIsIOS.mockReturnValue(false);
    mockIsExtension.mockReturnValue(false);
    mockGetManifest.mockReturnValue({ version: '1.18.0' });
    mockGetSelf.mockResolvedValue({ installType: 'normal' });
    process.env.TARGET_BROWSER = originalTargetBrowser;
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot());
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env.TARGET_BROWSER = originalTargetBrowser;
  });

  it('mounts nothing before storage hydration settles and renders children once hydrated unblocked', async () => {
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(undefined, false));
    const view = render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.queryByTestId('wallet-shell')).not.toBeInTheDocument();
    expect(screen.queryByTestId('force-update-gate')).not.toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(undefined, true));
    view.rerender(
      <ForceUpdateGate>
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
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();

    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.17.0', '1.18.3']));
    view.rerender(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    await expectNoChromeResolution();
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();
    view.unmount();

    chromeStorage[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.0', availableVersion: '1.19.0' };
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0'], false));
    const unhydratedView = render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    await expectNoChromeResolution();
    expect(screen.queryByTestId('wallet-shell')).not.toBeInTheDocument();
    expect(screen.queryByTestId('force-update-gate')).not.toBeInTheDocument();
    unhydratedView.unmount();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.17.0', '1.18.3'], true));
    const unblockedView = render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    await expectNoChromeResolution();
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();
    expect(screen.queryByTestId('force-update-gate')).not.toBeInTheDocument();
    unblockedView.unmount();
  });

  it('blocks children without a dismiss control on Android when behind a hard breakpoint', async () => {
    chromeStorage[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.0', availableVersion: '1.19.0' };
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';
    mockIsAndroid.mockReturnValue(true);
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.18.5', '1.20.0']));

    render(
      <ForceUpdateGate>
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
    await expectNoChromeResolution();
  });

  it('hints Chrome, falls back to manual instructions until staged, and reveals reload CTA on update events', async () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';
    mockGetCurrentWalletVersion.mockReturnValue('1.18.0');
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0']));

    render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );

    await waitFor(() => expect(mockRequestUpdateCheck).toHaveBeenCalledTimes(1));
    expect(screen.getByText('forceUpdateBodyManual:1.18.0:1.19.0')).toBeInTheDocument();
    expect(screen.queryByTestId('force-update-action')).not.toBeInTheDocument();

    await waitFor(() => expect(chromeMessageListeners.size).toBe(1));
    chromeStorage[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.0', availableVersion: '1.19.0' };
    await act(async () => {
      chromeMessageListeners.forEach(listener =>
        listener({ type: CHROME_UPDATE_AVAILABLE_MESSAGE, availableVersion: '1.19.0' })
      );
    });

    const reloadButton = await screen.findByRole('button', { name: 'updateNotificationActionChrome' });
    expect(screen.getByText('forceUpdateBody:1.18.0:1.19.0')).toBeInTheDocument();
    fireEvent.click(reloadButton);
    await waitFor(() => expect(mockReload).toHaveBeenCalledTimes(1));

    delete chromeStorage[CHROME_UPDATE_STORAGE_KEY];
    await act(async () => {
      chromeStorageListeners.forEach(listener => listener({ [CHROME_UPDATE_STORAGE_KEY]: {} }, 'local'));
    });
    await waitFor(() => expect(screen.queryByTestId('force-update-action')).not.toBeInTheDocument());
  });

  it('tracks loading, failure, inline error dwell, and retry transitions for store actions', async () => {
    let finishFirst!: () => void;
    mockIsAndroid.mockReturnValue(true);
    mockOpenPlayStore
      .mockImplementationOnce(() => new Promise<void>(resolve => (finishFirst = resolve)))
      .mockRejectedValueOnce(new Error('play store unavailable'))
      .mockResolvedValueOnce({ started: true });
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0']));

    render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );

    fireEvent.click(screen.getByRole('button', { name: 'forceUpdateActionAndroid' }));
    const pending = screen.getByRole('button', { name: 'updateNotificationActionInProgress' });
    expect(pending).toBeDisabled();
    expect(pending).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      finishFirst();
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'forceUpdateActionAndroid' })).toBeEnabled());

    jest.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'forceUpdateActionAndroid' }));
    expect(await screen.findByText('Visible updateNotificationActionFailed')).toBeInTheDocument();
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(jest.mocked(reportUserVisibleError)).toHaveBeenCalledWith('updateNotificationActionFailed', 'inline');
    jest.useRealTimers();

    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'forceUpdateActionAndroid' })).toBeEnabled());
    expect(mockOpenPlayStore).toHaveBeenCalledTimes(3);
  });

  it('preserves settled gate state across unhydrated network-switch frames and clears failure when Chrome action clears', async () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';
    chromeStorage[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.0', availableVersion: '1.19.0' };
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.18.0'], true));
    const view = render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    await expectNoChromeResolution();
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(undefined, false));
    view.rerender(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    await expectNoChromeResolution();
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();
    expect(screen.queryByTestId('force-update-gate')).not.toBeInTheDocument();

    mockGetCurrentWalletVersion.mockReturnValue('1.18.0');
    mockReload.mockImplementationOnce(() => {
      throw new Error('reload blocked');
    });

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0'], true));
    view.rerender(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.queryByTestId('wallet-shell')).not.toBeInTheDocument();
    const reloadButton = await screen.findByRole('button', { name: 'updateNotificationActionChrome' });

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(undefined, false));
    view.rerender(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.getByTestId('force-update-gate')).toHaveAttribute('data-required-version', '1.19.0');

    fireEvent.click(reloadButton);
    expect(await screen.findByText('Visible updateNotificationActionFailed')).toBeInTheDocument();

    delete chromeStorage[CHROME_UPDATE_STORAGE_KEY];
    await act(async () => {
      chromeStorageListeners.forEach(listener => listener({ [CHROME_UPDATE_STORAGE_KEY]: {} }, 'local'));
    });
    await waitFor(() => expect(screen.queryByTestId('force-update-action')).not.toBeInTheDocument());
    expect(screen.queryByText('Visible updateNotificationActionFailed')).not.toBeInTheDocument();
  });

  it('shows manual update instructions without an action button on desktop/web', async () => {
    chromeStorage[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.0', availableVersion: '1.19.0' };
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0']));

    delete process.env.TARGET_BROWSER;
    const unsetTargetView = render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    await expectNoChromeResolution();
    expect(screen.getByText('forceUpdateBodyManual:1.18.3:1.19.0')).toBeInTheDocument();
    expect(screen.queryByTestId('force-update-action')).not.toBeInTheDocument();
    unsetTargetView.unmount();

    process.env.TARGET_BROWSER = 'chrome';
    const chromeTargetView = render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    await expectNoChromeResolution();
    expect(screen.getByText('forceUpdateBodyManual:1.18.3:1.19.0')).toBeInTheDocument();
    expect(screen.queryByTestId('force-update-action')).not.toBeInTheDocument();
    chromeTargetView.unmount();
  });

  it('reactively toggles blocking and resets prior failure state when config changes', async () => {
    chromeStorage[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.0', availableVersion: '1.19.0' };
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';
    mockIsIOS.mockReturnValue(true);
    mockOpenAppStore.mockRejectedValueOnce(new Error('store failed')).mockResolvedValueOnce(undefined);
    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.18.0']));

    const view = render(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0']));
    view.rerender(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    await expectNoChromeResolution();
    expect(screen.queryByTestId('wallet-shell')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'updateNotificationActionIos' }));
    expect(await screen.findByText('Visible updateNotificationActionFailed')).toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.18.0']));
    view.rerender(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    expect(screen.getByTestId('wallet-shell')).toBeInTheDocument();

    mockUseBridgeConfigSnapshot.mockReturnValue(snapshot(['1.19.0']));
    view.rerender(
      <ForceUpdateGate>
        <div data-testid="wallet-shell" />
      </ForceUpdateGate>
    );
    await expectNoChromeResolution();
    expect(screen.queryByText('Visible updateNotificationActionFailed')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'updateNotificationActionIos' })).toBeInTheDocument();
  });
});
