/**
 * src/options.tsx — the extension "Options" page entry point.
 *
 * The module has no exports: at import time it grabs `#root`, calls
 * `createRoot(...).render(<OptionsWrapper/>)`, and wires a single "Reset
 * extension" button whose click drives the module-scoped `handleReset`
 * state-machine. So the *entire* testable surface is reached by (a) importing
 * the module with a real `#root` present so the real `createRoot` mounts the
 * tree, and (b) clicking the rendered button under different mock behaviours to
 * exercise every branch of `handleReset` plus the `ResetExtensionConfirmation`
 * child.
 *
 * We keep the REAL `react-dom/client` so `OptionsWrapper` / `Options` actually
 * render (covering their JSX), and replace only the heavy leaf deps.
 */

import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import browser from 'webextension-polyfill';

// ---------------------------------------------------------------------------
// Dialog hooks — stable jest.fn identities captured once at render; their
// behaviour is reconfigured per test via mockResolvedValue / mockImplementation.
// (Names are `mock`-prefixed so the swc jest transform allows referencing them
//  from the hoisted `jest.mock` factory — same pattern as App.test.tsx.)
// ---------------------------------------------------------------------------
const mockConfirm = jest.fn();
const mockAlert = jest.fn();
const mockResetStorage = jest.fn();

// Side-effect-only / leaf imports: no-op them so no CSS parsing, lock-up checks,
// or heavy child providers run.
jest.mock('./main.css', () => ({}));
jest.mock('lib/lock-up/run-checks', () => ({}));
jest.mock('./i18n', () => ({}));
jest.mock('app/a11y/AwaitI18N', () => ({ __esModule: true, default: () => null }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({ loadEndpointOverrides: async () => undefined }));
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => ({ geo: undefined }),
  subscribeBridgeConfig: () => () => undefined,
  initFeatureEligibility: async () => ({
    state: 'ready',
    network: 'testnet',
    version: 1,
    allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
  })
}));

jest.mock('app/a11y/DisableOutlinesForClick', () => ({
  __esModule: true,
  default: () => null
}));

jest.mock('app/layouts/Dialogs', () => ({
  __esModule: true,
  default: () => <div data-testid="dialogs" />
}));

// getMessage(key) -> key, so button/heading text and dialog titles are the raw keys.
jest.mock('lib/i18n', () => ({
  getMessage: (key: string) => key
}));

jest.mock('lib/miden/reset', () => ({
  resetStorageDestructive: (...args: unknown[]) => mockResetStorage(...args)
}));
const mockRequestReset = jest.fn(async (_options: { keepEndpointOverride: boolean }) => mockResetStorage());
jest.mock('lib/miden/platform-reset', () => ({
  requestExtensionReset: (options: { keepEndpointOverride: boolean }) => mockRequestReset(options)
}));

jest.mock('lib/ui/dialog', () => ({
  DialogsProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useAlert: () => mockAlert,
  useConfirm: () => mockConfirm
}));

// react-i18next drives the `ResetExtensionConfirmation` child.
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

// False on an options page an extension reload or update orphaned.
const mockHasExtensionRuntime = { value: true };
const mockReloadInPlace = jest.fn();
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  hasExtensionRuntime: () => mockHasExtensionRuntime.value,
  reloadInPlace: () => mockReloadInPlace()
}));

const reloadMock = browser.runtime.reload as jest.Mock;

/**
 * Import `options.tsx` once, with `#root` present, inside `act` so the real
 * `createRoot(...).render(...)` flushes synchronously.
 */
beforeAll(async () => {
  const rootEl = document.createElement('div');
  rootEl.id = 'root';
  document.body.appendChild(rootEl);

  await act(async () => {
    require('./options');
  });
});

beforeEach(() => {
  mockConfirm.mockReset();
  mockAlert.mockReset();
  mockResetStorage.mockReset();
  reloadMock.mockReset();
  mockReloadInPlace.mockReset();
  mockHasExtensionRuntime.value = true;
});

// Here rather than at the end of a test, so a failing assertion cannot leave a spy in place.
afterEach(() => {
  jest.restoreAllMocks();
});

const getResetButton = () => screen.getByRole('button', { name: 'resetExtension' });

describe('src/options.tsx', () => {
  it('routes its confirmed wipe through worker reset authority', async () => {
    mockRequestReset.mockClear();
    mockConfirm.mockResolvedValue(true);
    mockResetStorage.mockResolvedValue(undefined);
    await act(async () => {
      fireEvent.click(getResetButton());
    });
    expect(mockRequestReset).toHaveBeenCalledWith({ keepEndpointOverride: true });
  });
  it('mounts the Options page into #root with heading + reset button', () => {
    // OptionsWrapper -> Options JSX executed by the real createRoot render.
    expect(screen.getByRole('heading', { name: 'leoWalletOptions' })).toBeInTheDocument();
    expect(getResetButton()).toBeInTheDocument();
    // Dialogs child (mocked) is mounted alongside Options.
    expect(screen.getByTestId('dialogs')).toBeInTheDocument();
  });

  it('does nothing destructive when the confirmation is declined', async () => {
    mockConfirm.mockResolvedValue(false);

    await act(async () => {
      fireEvent.click(getResetButton());
    });

    expect(mockConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'actionConfirmation', confirmLabel: 'resetExtension', destructive: true })
    );
    // Give any (non-)scheduled follow-up work a chance to run.
    await Promise.resolve();
    expect(mockResetStorage).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('resets storage and reloads the runtime when confirmed', async () => {
    mockConfirm.mockResolvedValue(true);
    mockResetStorage.mockResolvedValue(undefined);

    await act(async () => {
      fireEvent.click(getResetButton());
    });

    await waitFor(() => expect(mockResetStorage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(mockReloadInPlace).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('tells the user the reset did not finish, then reloads once, when the wipe rejects', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockConfirm.mockResolvedValue(true);
    const wipeError = new Error('boom');
    mockResetStorage.mockRejectedValue(wipeError);
    const closeAlerts: Array<() => void> = [];
    mockAlert.mockImplementation(() => new Promise<void>(resolve => closeAlerts.push(resolve)));

    try {
      await act(async () => {
        fireEvent.click(getResetButton());
      });

      await waitFor(() => expect(mockAlert).toHaveBeenCalledTimes(1));
      expect(mockAlert).toHaveBeenCalledWith({
        title: 'error',
        children: 'resetDidNotFinish',
        errorId: 'resetDidNotFinish'
      });
      // While the alert is open nothing reloads, and a second Reset is ignored.
      await act(async () => {
        fireEvent.click(getResetButton());
      });
      expect(mockConfirm).toHaveBeenCalledTimes(1);
      expect(reloadMock).not.toHaveBeenCalled();
    } finally {
      // The guard is module state shared with every later test, so it must be clear when this ends.
      await act(async () => {
        closeAlerts.forEach(close => close());
      });
    }
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(mockAlert.mock.invocationCallOrder[0]!).toBeLessThan(reloadMock.mock.invocationCallOrder[0]!);
    expect(warn).toHaveBeenCalledWith(expect.any(String), wipeError);
  });

  it('reloads the page in place when an extension reload or update has taken its runtime away', async () => {
    mockHasExtensionRuntime.value = false;
    mockConfirm.mockResolvedValue(true);
    mockResetStorage.mockImplementation(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    const addListener = jest.spyOn(window, 'addEventListener');

    await act(async () => {
      fireEvent.click(getResetButton());
    });
    await waitFor(() => expect(mockResetStorage).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(reloadMock).not.toHaveBeenCalled();
    expect(mockReloadInPlace).toHaveBeenCalledTimes(1);
    expect(mockAlert).not.toHaveBeenCalled();
    // No runtime to reload, so no pagehide reload is armed either.
    expect(addListener.mock.calls.map(([type]) => type)).not.toContain('pagehide');
  });

  // Closing the Options tab runs nothing after the await it is in, the wipe's or the alert's, and the service
  // worker would keep its unlocked vault over the storage the wipe cleared, so the page's pagehide reloads instead.
  it('reloads once when the page closes while the wipe runs', async () => {
    mockConfirm.mockResolvedValue(true);
    const releaseWipes: Array<() => void> = [];
    mockResetStorage.mockImplementation(() => new Promise<void>(resolve => releaseWipes.push(resolve)));

    try {
      await act(async () => {
        fireEvent.click(getResetButton());
      });
      await waitFor(() => expect(mockResetStorage).toHaveBeenCalledTimes(1));

      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(reloadMock).toHaveBeenCalledTimes(1);
    } finally {
      // The guard is module state shared with every later test, so it must be clear when this ends.
      await act(async () => {
        releaseWipes.forEach(release => release());
        // A macrotask, so every step the finished wipe resumes has run before the count below.
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('reloads once when the page closes while the did-not-finish alert is open', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockConfirm.mockResolvedValue(true);
    mockResetStorage.mockRejectedValue(new Error('boom'));
    const closeAlerts: Array<() => void> = [];
    mockAlert.mockImplementation(() => new Promise<void>(resolve => closeAlerts.push(resolve)));

    try {
      await act(async () => {
        fireEvent.click(getResetButton());
      });
      await waitFor(() => expect(mockAlert).toHaveBeenCalledTimes(1));

      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(reloadMock).toHaveBeenCalledTimes(1);
    } finally {
      // The guard is module state shared with every later test, so it must be clear when this ends.
      await act(async () => {
        closeAlerts.forEach(close => close());
        // A macrotask, so every step the closed alert resumes has run before the count below.
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('reloads once when the page closes after the did-not-finish alert', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockConfirm.mockResolvedValue(true);
    mockResetStorage.mockRejectedValue(new Error('boom'));
    mockAlert.mockResolvedValue(undefined);

    await act(async () => {
      fireEvent.click(getResetButton());
    });
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('retries the reload when the one the page close started throws', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockConfirm.mockResolvedValue(true);
    mockResetStorage.mockRejectedValue(new Error('boom'));
    reloadMock.mockImplementationOnce(() => {
      throw new Error('reload failed');
    });
    const closeAlerts: Array<() => void> = [];
    // Only the did-not-finish alert is held, so a report after it cannot leave the module guard set.
    mockAlert.mockResolvedValue(undefined);
    mockAlert.mockImplementationOnce(() => new Promise<void>(resolve => closeAlerts.push(resolve)));

    try {
      await act(async () => {
        fireEvent.click(getResetButton());
      });
      await waitFor(() => expect(mockAlert).toHaveBeenCalledTimes(1));

      // jsdom treats an exception thrown by an event listener as uncaught unless the page handles 'error'.
      const handleError = (event: ErrorEvent) => event.preventDefault();
      window.addEventListener('error', handleError);
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      window.removeEventListener('error', handleError);
      expect(reloadMock).toHaveBeenCalledTimes(1);
    } finally {
      // The guard is module state shared with every later test, so it must be clear when this ends.
      await act(async () => {
        closeAlerts.forEach(close => close());
      });
    }
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(2));
    expect(mockAlert).toHaveBeenCalledTimes(1);
  });

  it('shows the error in the alert when the reload cannot start', async () => {
    mockConfirm.mockResolvedValue(true);
    mockResetStorage.mockResolvedValue(undefined);
    reloadMock.mockImplementationOnce(() => {
      throw new Error('reload failed');
    });

    await act(async () => {
      fireEvent.click(getResetButton());
    });

    await waitFor(() => expect(mockAlert).toHaveBeenCalledTimes(1));
    expect(mockAlert).toHaveBeenCalledWith({
      title: 'error',
      children: 'reload failed',
      errorId: 'raw_options_reload_failed'
    });
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('forwards resetDidNotFinish from the actual options wipe catch', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockConfirm.mockResolvedValue(true);
    mockResetStorage.mockRejectedValue(new Error('private wipe detail'));

    await act(async () => {
      fireEvent.click(getResetButton());
    });

    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(mockAlert.mock.calls).toEqual([
      [{ title: 'error', children: 'resetDidNotFinish', errorId: 'resetDidNotFinish' }]
    ]);
  });

  it.each([
    ['Error', new Error('private reload detail'), 'private reload detail'],
    ['non-Error', { message: 'not an Error', toString: (): string => 'raw reload detail' }, 'raw reload detail']
  ])('forwards raw_options_reload_failed while preserving the %s reload display', async (_kind, failure, display) => {
    mockConfirm.mockResolvedValue(true);
    mockResetStorage.mockResolvedValue(undefined);
    reloadMock.mockImplementationOnce(() => {
      throw failure;
    });

    await act(async () => {
      fireEvent.click(getResetButton());
    });

    await waitFor(() => expect(mockAlert).toHaveBeenCalledTimes(1));
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls).toEqual([
      [{ title: 'error', children: display, errorId: 'raw_options_reload_failed' }]
    ]);
  });

  it('ignores a second Reset pressed while the wipe is still running', async () => {
    mockConfirm.mockResolvedValue(true);
    const releaseWipes: Array<() => void> = [];
    mockResetStorage.mockImplementation(() => new Promise<void>(resolve => releaseWipes.push(resolve)));

    try {
      await act(async () => {
        fireEvent.click(getResetButton());
      });
      await act(async () => {
        fireEvent.click(getResetButton());
      });

      expect(mockConfirm).toHaveBeenCalledTimes(1);
      expect(mockResetStorage).toHaveBeenCalledTimes(1);
    } finally {
      // The guard is module state shared with every later test, so it must be clear when this ends.
      await act(async () => {
        releaseWipes.forEach(release => release());
      });
    }
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
  });

  it('is re-entrancy guarded: a second click while confirm is pending is ignored', async () => {
    let resolveConfirm!: (value: boolean) => void;
    mockConfirm.mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          resolveConfirm = resolve;
        })
    );

    // First click enters handleReset (resetting = true) and awaits confirm.
    await act(async () => {
      fireEvent.click(getResetButton());
    });
    // Second click while the first confirm is still pending hits `if (resetting) return`.
    await act(async () => {
      fireEvent.click(getResetButton());
    });

    expect(mockConfirm).toHaveBeenCalledTimes(1);

    // Release the guard so module state returns to `resetting = false`.
    await act(async () => {
      resolveConfirm(false);
      await Promise.resolve();
    });

    expect(mockResetStorage).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it('renders ResetExtensionConfirmation (the confirm dialog body)', async () => {
    mockConfirm.mockResolvedValue(false);

    await act(async () => {
      fireEvent.click(getResetButton());
    });

    // The `children` passed to confirm is `<ResetExtensionConfirmation/>`; render
    // it directly to execute its `useTranslation` body.
    const { children } = mockConfirm.mock.calls[0][0] as { children: React.ReactElement };
    const { getByText } = render(children);
    expect(getByText('resetExtensionConfirmation')).toBeInTheDocument();
  });

  it('installs the Buffer polyfill when globalThis.Buffer is absent', () => {
    // Exercise the right-hand side of `globalThis.Buffer || Buffer` by
    // re-evaluating the module in an isolated registry with Buffer unset.
    const saved = (globalThis as unknown as { Buffer?: unknown }).Buffer;
    try {
      delete (globalThis as unknown as { Buffer?: unknown }).Buffer;
      act(() => {
        jest.isolateModules(() => {
          require('./options');
        });
      });
      expect((globalThis as unknown as { Buffer?: unknown }).Buffer).toBeDefined();
    } finally {
      (globalThis as unknown as { Buffer?: unknown }).Buffer = saved;
    }
  });
});
