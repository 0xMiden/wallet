/* eslint-disable import/first */
// Type-only import (erased at runtime) that marks this file as a module, so its
// top-level `const`/`let` declarations are module-scoped rather than leaking
// into the global scope shared with other non-module test files — which would
// otherwise trigger TS2451 redeclare errors for `flush`/`warnSpy`/`logSpy`.
import type {} from 'webextension-polyfill';
/**
 * Coverage tests for `src/background.ts` — the MV3 service-worker entry module.
 *
 * Everything in `background.ts` runs at module scope: it wires up browser
 * event listeners, optionally restores the Chrome side-panel preference, and
 * chains the SyncManager / transaction-processor setup after `start()`. There
 * are no exports — the whole surface is import-time side effects — so we drive
 * it by (re)requiring the module under different `process.env.TARGET_BROWSER`
 * values and then firing the captured listeners.
 *
 * The heavy `lib/miden/back/*` modules and the `xhr-shim` side-effect import are
 * mocked so requiring `background.ts` neither boots the real WASM client nor
 * installs the XHR shim. `webextension-polyfill` is mocked with a listener-
 * capturing stub (the shared `__mocks__/webextension-polyfill.ts` lacks
 * `alarms` / `notifications` / `browserAction`, which this module needs).
 */

// ── Spies for the mocked back-end modules (must be `mock*`-prefixed so the
//    hoisted `jest.mock` factories may reference them) ──────────────────────

const mockStart = jest.fn(() => Promise.resolve());
const mockDoSync = jest.fn(() => Promise.resolve());
const mockSetupSyncManager = jest.fn();
const mockSetupTransactionProcessor = jest.fn();
const mockFailInterruptedTransactions = jest.fn(() => Promise.resolve());
const mockRegisterChromeUpdateListener = jest.fn();
const mockPlatformStartup = jest.fn<Promise<void>, []>(async () => undefined);
const mockSetupExtensionAlertsPoller = jest.fn<Promise<void>, []>(async () => undefined);
const mockHandleExtensionAlertsAlarm = jest.fn<Promise<void>, []>(async () => undefined);
const mockInstallExtensionBackgroundAlertsSigner = jest.fn();
const mockGetSyncMemoryNotificationTarget = jest.fn<unknown, [string]>(() => null);
const mockResolveExtensionAlertClickRoute = jest.fn<Promise<string>, [string]>(async () => '/alerts');
const mockHandleExtensionNotificationButtonClick = jest.fn<Promise<string | null>, [string, number]>(async () => null);
const mockSyncExtensionBadgeFromStore = jest.fn<Promise<void>, []>(async () => undefined);

jest.mock('lib/extension/platform-unlock-startup', () => ({
  ensurePlatformUnlockStartup: () => mockPlatformStartup()
}));

jest.mock('lib/extension/alerts-poller', () => ({
  EXTENSION_ALERTS_ALARM_NAME: 'miden-alerts-poll',
  setupExtensionAlertsPoller: () => mockSetupExtensionAlertsPoller(),
  handleExtensionAlertsAlarm: () => mockHandleExtensionAlertsAlarm(),
  installExtensionBackgroundAlertsSigner: () => mockInstallExtensionBackgroundAlertsSigner(),
  getSyncMemoryNotificationTarget: (notificationId: string) => mockGetSyncMemoryNotificationTarget(notificationId),
  resolveExtensionAlertClickRoute: (notificationId: string) => mockResolveExtensionAlertClickRoute(notificationId),
  handleExtensionNotificationButtonClick: (notificationId: string, buttonIndex: number) =>
    mockHandleExtensionNotificationButtonClick(notificationId, buttonIndex),
  syncExtensionBadgeFromStore: () => mockSyncExtensionBadgeFromStore()
}));

jest.mock('./xhr-shim', () => ({}));

jest.mock('lib/miden/back/main', () => ({
  start: (...args: unknown[]) => mockStart(...(args as [])) as Promise<void>
}));

jest.mock('lib/miden/back/sync-manager', () => ({
  doSync: (...args: unknown[]) => mockDoSync(...(args as [])) as Promise<void>,
  setupSyncManager: (...args: unknown[]) => mockSetupSyncManager(...(args as []))
}));

jest.mock('lib/miden/back/transaction-processor', () => ({
  setupTransactionProcessor: (...args: unknown[]) => mockSetupTransactionProcessor(...(args as []))
}));

jest.mock('lib/miden/transaction', () => ({
  failInterruptedTransactions: (...args: unknown[]) => mockFailInterruptedTransactions(...(args as [])) as Promise<void>
}));

jest.mock('lib/update/chrome', () => ({
  registerChromeUpdateListener: (...args: unknown[]) => mockRegisterChromeUpdateListener(...args)
}));

let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));

// ── Listener-capturing `webextension-polyfill` stub ─────────────────────────

interface CapturedEvent {
  listeners: Array<(...args: any[]) => any>;
  addListener: (fn: (...args: any[]) => any) => void;
  removeListener: (fn: (...args: any[]) => any) => void;
}

jest.mock('webextension-polyfill', () => {
  const makeEvent = (): CapturedEvent => {
    const listeners: Array<(...args: any[]) => any> = [];
    return {
      listeners,
      addListener: fn => {
        listeners.push(fn);
      },
      removeListener: fn => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      }
    };
  };

  const runtime = {
    onUpdateAvailable: makeEvent(),
    onStartup: makeEvent(),
    reload: jest.fn(),
    getURL: jest.fn((path: string) => `chrome-extension://test-id/${path}`)
  };
  const tabs = { create: jest.fn(() => Promise.resolve()) };
  const alarms = { onAlarm: makeEvent() };
  const notifications = {
    onClicked: makeEvent(),
    onButtonClicked: makeEvent(),
    clear: jest.fn(() => Promise.resolve())
  };
  const browserAction = { onClicked: makeEvent() };

  const browser = { runtime, tabs, alarms, notifications, browserAction };

  return { __esModule: true, default: browser, runtime, tabs, alarms, notifications, browserAction };
});

// ── Helpers ─────────────────────────────────────────────────────────────────

type Polyfill = {
  default: { windows?: { update?: jest.Mock } };
  runtime: { onUpdateAvailable: CapturedEvent; onStartup: CapturedEvent; reload: jest.Mock; getURL: jest.Mock };
  tabs: { create: jest.Mock; query?: jest.Mock; update?: jest.Mock };
  alarms: { onAlarm: CapturedEvent };
  notifications: { onClicked: CapturedEvent; onButtonClicked: CapturedEvent; clear: jest.Mock };
  browserAction: { onClicked: CapturedEvent };
};

/** Fire every listener registered on a captured event. */
const fire = (event: CapturedEvent, ...args: any[]) => event.listeners.forEach(fn => fn(...args));

/** Run a macrotask so microtask chains (`start().then`, promise `.catch`) settle. */
const flush = () => new Promise<void>(res => setTimeout(res, 0));

const ORIGINAL_TARGET_BROWSER = process.env.TARGET_BROWSER;
const ORIGINAL_CHROME = (globalThis as any).chrome;

/**
 * Reset the module registry, apply the requested `TARGET_BROWSER` + `chrome`
 * globals, (re)require `background.ts` so its top-level code runs afresh, and
 * return the shared polyfill stub instance the module wired its listeners onto.
 */
const loadBackground = (opts: { target?: string; chrome?: any; rewardsUiEnabled?: boolean } = {}): Polyfill => {
  jest.resetModules();
  mockRewardsUiEnabled = opts.rewardsUiEnabled ?? false;

  mockStart.mockClear();
  mockDoSync.mockClear();
  mockSetupSyncManager.mockClear();
  mockSetupTransactionProcessor.mockClear();
  mockFailInterruptedTransactions.mockClear();
  mockRegisterChromeUpdateListener.mockClear();
  mockSetupExtensionAlertsPoller.mockClear();
  mockHandleExtensionAlertsAlarm.mockClear();
  mockInstallExtensionBackgroundAlertsSigner.mockClear();
  mockGetSyncMemoryNotificationTarget.mockReset().mockReturnValue(null);
  mockResolveExtensionAlertClickRoute.mockReset().mockResolvedValue('/alerts');
  mockHandleExtensionNotificationButtonClick.mockReset().mockResolvedValue(null);
  mockSyncExtensionBadgeFromStore.mockClear();

  if (opts.target === undefined) {
    delete process.env.TARGET_BROWSER;
  } else {
    process.env.TARGET_BROWSER = opts.target;
  }

  if ('chrome' in opts) {
    (globalThis as any).chrome = opts.chrome;
  } else {
    delete (globalThis as any).chrome;
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require('./background');

  // Same registry ⇒ the module we grab here is the exact instance the module
  // under test imported and attached its listeners to.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('webextension-polyfill') as Polyfill;
};

/** Build a controllable `chrome` global for the side-panel restore branch. */
const makeChromeStub = (
  getResult: Record<string, unknown>,
  panelBehavior: 'resolve' | 'reject',
  writeBehavior: 'resolve' | 'reject' = 'resolve'
) => ({
  storage: {
    local: {
      get: jest.fn((_key: string, cb: (result: Record<string, unknown>) => void) => cb(getResult)),
      set: jest.fn(() => (writeBehavior === 'resolve' ? Promise.resolve() : Promise.reject(new Error('set failed'))))
    }
  },
  action: {
    setPopup: jest.fn(() =>
      writeBehavior === 'resolve' ? Promise.resolve() : Promise.reject(new Error('setPopup failed'))
    )
  },
  sidePanel: {
    setPanelBehavior: jest.fn(() =>
      panelBehavior === 'resolve' ? Promise.resolve() : Promise.reject(new Error('panel boom'))
    )
  }
});

let warnSpy: jest.SpyInstance;
let logSpy: jest.SpyInstance;

beforeEach(() => {
  mockPlatformStartup.mockReset().mockResolvedValue(undefined);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
  logSpy.mockRestore();
});

afterAll(() => {
  if (ORIGINAL_TARGET_BROWSER === undefined) {
    delete process.env.TARGET_BROWSER;
  } else {
    process.env.TARGET_BROWSER = ORIGINAL_TARGET_BROWSER;
  }
  if (ORIGINAL_CHROME === undefined) {
    delete (globalThis as any).chrome;
  } else {
    (globalThis as any).chrome = ORIGINAL_CHROME;
  }
});

// ── Chrome side-panel restore branch ────────────────────────────────────────

describe('background toolbar fallback and recovery', () => {
  it('migrates a saved preference without consulting it as policy', async () => {
    const chrome = makeChromeStub({ sidepanel_mode: true }, 'resolve');
    loadBackground({ target: 'chrome', chrome });
    await flush();
    expect(chrome.storage.local.get).not.toHaveBeenCalled();
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ sidepanel_mode: true });
    expect(chrome.action.setPopup).toHaveBeenCalledWith({ popup: '' });
    expect(chrome.sidePanel.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: true });
  });
  it('uses popup fallback when the sidebar API is unavailable', async () => {
    const chrome = { ...makeChromeStub({}, 'resolve'), sidePanel: undefined };
    loadBackground({ target: 'chrome', chrome });
    await flush();
    expect(chrome.action.setPopup).toHaveBeenLastCalledWith({ popup: 'popup.html' });
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });
  it('contains failures while clearing action state and installing fallback', async () => {
    const chrome = makeChromeStub({}, 'resolve', 'reject');
    loadBackground({ target: 'chrome', chrome });
    await flush();
    expect(chrome.action.setPopup).toHaveBeenNthCalledWith(1, { popup: '' });
    expect(chrome.action.setPopup).toHaveBeenNthCalledWith(2, { popup: 'popup.html' });
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });
  it('does not clear the popup when enabling sidebar behavior fails', async () => {
    const chrome = makeChromeStub({}, 'reject', 'reject');
    loadBackground({ target: 'chrome', chrome });
    await flush();
    expect(chrome.action.setPopup).toHaveBeenCalledTimes(1);
    expect(chrome.action.setPopup).toHaveBeenCalledWith({ popup: 'popup.html' });
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });
  it('keeps the working sidebar if recording the migration fails', async () => {
    const chrome = makeChromeStub({}, 'resolve');
    chrome.storage.local.set.mockRejectedValueOnce(new Error('storage failed'));
    loadBackground({ target: 'chrome', chrome });
    await flush();
    expect(chrome.action.setPopup).toHaveBeenCalledTimes(1);
    expect(chrome.sidePanel.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: true });
  });
  it('does not change unsupported-browser popup fallback', () => {
    const chrome = makeChromeStub({}, 'resolve');
    loadBackground({ target: 'firefox', chrome });
    expect(chrome.action.setPopup).not.toHaveBeenCalled();
  });
});

// ── Always-registered listeners (target-independent) ────────────────────────

describe('background.ts — core service-worker listeners', () => {
  it.each(['alarm', 'startup'])('holds the %s callback behind protected reset readiness', async event => {
    let release: () => void = () => undefined;
    mockPlatformStartup.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    const wep = loadBackground({ target: 'firefox' });
    const operation = event === 'alarm' ? mockDoSync : mockFailInterruptedTransactions;
    try {
      if (event === 'alarm') fire(wep.alarms.onAlarm, { name: 'miden-sync' });
      else fire(wep.runtime.onStartup);
      expect(operation).not.toHaveBeenCalled();
    } finally {
      release();
      await flush();
    }
    expect(operation).toHaveBeenCalledTimes(1);
  });
  it('registers the passive update listener only for Chrome', () => {
    loadBackground({ target: 'chrome', chrome: makeChromeStub({}, 'resolve') });
    expect(mockRegisterChromeUpdateListener).toHaveBeenCalledTimes(1);

    loadBackground({ target: 'firefox' });
    expect(mockRegisterChromeUpdateListener).not.toHaveBeenCalled();
  });

  it('runs a sync when the miden-sync alarm fires', async () => {
    const wep = loadBackground({ target: 'firefox' });

    fire(wep.alarms.onAlarm, { name: 'miden-sync' });
    await flush();

    expect(mockDoSync).toHaveBeenCalledTimes(1);
  });

  it('logs a warning when the alarm-triggered sync rejects', async () => {
    const wep = loadBackground({ target: 'firefox' });
    const err = new Error('sync failed');
    mockDoSync.mockReturnValueOnce(Promise.reject(err));

    fire(wep.alarms.onAlarm, { name: 'miden-sync' });
    await flush();

    expect(mockDoSync).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('[SyncManager] Alarm sync error:', err);
  });

  it('ignores alarms other than miden-sync (e.g. the keepalive)', () => {
    const wep = loadBackground({ target: 'firefox' });

    fire(wep.alarms.onAlarm, { name: 'miden-tx-processor' });
    fire(wep.alarms.onAlarm, { name: 'perps-alerts' });

    expect(mockDoSync).not.toHaveBeenCalled();
    expect(mockPlatformStartup).not.toHaveBeenCalled();
  });

  it('sets up the sync manager and transaction processor after start() resolves', async () => {
    loadBackground({ target: 'firefox' });

    expect(mockStart).toHaveBeenCalledTimes(1);
    // The setup calls are chained off start().then, i.e. a microtask later.
    expect(mockSetupSyncManager).not.toHaveBeenCalled();

    await flush();

    expect(mockSetupSyncManager).toHaveBeenCalledTimes(1);
    expect(mockSetupTransactionProcessor).toHaveBeenCalledTimes(1);
  });

  it('registers the onStartup listener synchronously so it survives MV3 SW eviction', () => {
    const wep = loadBackground({ target: 'firefox' });

    // Registered at module top level, not inside start().then — so the listener
    // exists the instant the SW re-evaluates, before any async work settles.
    expect(wep.runtime.onStartup.listeners).toHaveLength(1);
    expect(mockFailInterruptedTransactions).not.toHaveBeenCalled();
  });

  it('fails interrupted transactions on a real browser cold-start', async () => {
    const wep = loadBackground({ target: 'firefox' });

    fire(wep.runtime.onStartup);
    await flush();

    expect(mockFailInterruptedTransactions).toHaveBeenCalledTimes(1);
  });

  it('logs a warning when the onStartup interrupted-tx sweep rejects', async () => {
    const wep = loadBackground({ target: 'firefox' });
    const err = new Error('sweep failed');
    mockFailInterruptedTransactions.mockReturnValueOnce(Promise.reject(err));

    fire(wep.runtime.onStartup);
    await flush();

    expect(warnSpy).toHaveBeenCalledWith('[Background] Interrupted-transaction sweep error:', err);
  });

  it('opens the Activity pending tab when a note notification is clicked', () => {
    const wep = loadBackground({ target: 'firefox' });

    fire(wep.notifications.onClicked, 'note-123');

    expect(wep.notifications.clear).toHaveBeenCalledWith('note-123');
    // The note-received notification should deep-link to the incoming-notes list
    // (claim actions), matching the mobile handler, not the generic receive page (#467).
    expect(wep.runtime.getURL).toHaveBeenCalledWith('fullpage.html#/history?filter=pending&view=list');
    expect(wep.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://test-id/fullpage.html#/history?filter=pending&view=list'
    });
  });

  it('deep-links perps- and predictions- notifications directly to their routes instead of Activity pending tab', () => {
    const wep = loadBackground({ target: 'firefox' });

    fire(wep.notifications.onClicked, 'perps-health-btc');

    expect(wep.notifications.clear).toHaveBeenCalledWith('perps-health-btc');
    expect(wep.runtime.getURL).toHaveBeenCalledWith('fullpage.html#/perps');
    expect(wep.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://test-id/fullpage.html#/perps'
    });

    fire(wep.notifications.onClicked, 'predictions-settled-12');

    expect(wep.notifications.clear).toHaveBeenCalledWith('predictions-settled-12');
    expect(wep.runtime.getURL).toHaveBeenCalledWith('fullpage.html#/predictions');
    expect(wep.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://test-id/fullpage.html#/predictions'
    });
  });

  it('routes seasonal notifications to /me while Rewards UI is disabled', () => {
    const wep = loadBackground({ target: 'firefox' });
    const notificationId = 'rewards-tier-up-4001';

    fire(wep.notifications.onClicked, notificationId);

    expect(wep.notifications.clear).toHaveBeenCalledWith(notificationId);
    expect(wep.runtime.getURL).toHaveBeenCalledWith('fullpage.html#/me');
    expect(wep.tabs.create).toHaveBeenCalledWith({ url: 'chrome-extension://test-id/fullpage.html#/me' });
  });

  it('opens Rewards when a seasonal notification is clicked while Rewards UI is enabled', () => {
    const wep = loadBackground({ target: 'firefox', rewardsUiEnabled: true });
    const notificationId = 'rewards-tier-up-4001';

    fire(wep.notifications.onClicked, notificationId);

    expect(wep.notifications.clear).toHaveBeenCalledWith(notificationId);
    expect(wep.runtime.getURL).toHaveBeenCalledWith('fullpage.html#/rewards');
    expect(wep.tabs.create).toHaveBeenCalledWith({ url: 'chrome-extension://test-id/fullpage.html#/rewards' });
  });

  it('warns when clearing the notification fails', async () => {
    const wep = loadBackground({ target: 'firefox' });
    const err = new Error('clear failed');
    wep.notifications.clear.mockRejectedValueOnce(err);

    fire(wep.notifications.onClicked, 'note-123');
    await flush();

    expect(warnSpy).toHaveBeenCalledWith('[Background] Could not clear the notification:', err);
  });

  it('warns when opening the Activity tab fails', async () => {
    const wep = loadBackground({ target: 'firefox' });
    const err = new Error('tabs.create failed');
    wep.tabs.create.mockRejectedValueOnce(err);

    fire(wep.notifications.onClicked, 'note-123');
    await flush();

    expect(warnSpy).toHaveBeenCalledWith('[Background] Could not open the Activity tab:', err);
  });

  it('waits for extension configuration before polling an Alerts alarm from cold startup', async () => {
    let finishStartup!: () => void;
    mockStart.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishStartup = resolve;
        })
    );
    const wep = loadBackground({ target: 'chrome', chrome: makeChromeStub({}, 'resolve') });

    try {
      fire(wep.alarms.onAlarm, { name: 'miden-alerts-poll' });
      await flush();
      expect(mockHandleExtensionAlertsAlarm).not.toHaveBeenCalled();

      finishStartup();
      await flush();
      expect(mockHandleExtensionAlertsAlarm).toHaveBeenCalledTimes(1);
    } finally {
      finishStartup();
      await flush();
    }
  });

  it('polls extension alerts when miden-alerts-poll alarm fires and sets up alerts poller on start', async () => {
    const wep = loadBackground({ target: 'chrome', chrome: makeChromeStub({}, 'resolve') });
    await flush();

    expect(mockSetupExtensionAlertsPoller).toHaveBeenCalledTimes(1);

    fire(wep.alarms.onAlarm, { name: 'miden-alerts-poll' });
    await flush();

    expect(mockHandleExtensionAlertsAlarm).toHaveBeenCalledTimes(1);
  });

  it('deep-links miden-alert-* notifications via resolved alert click route', async () => {
    const wep = loadBackground({ target: 'chrome', chrome: makeChromeStub({}, 'resolve') });
    mockResolveExtensionAlertClickRoute.mockResolvedValueOnce('/token/ETH');

    fire(wep.notifications.onClicked, 'miden-alert-price-1');
    await flush();

    expect(mockResolveExtensionAlertClickRoute).toHaveBeenCalledWith('miden-alert-price-1');
    expect(wep.runtime.getURL).toHaveBeenCalledWith('fullpage.html#/token/ETH');
    expect(wep.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://test-id/fullpage.html#/token/ETH'
    });
  });

  it('handles notification action button clicks for deep links vs silent snooze', async () => {
    const wep = loadBackground({ target: 'chrome', chrome: makeChromeStub({}, 'resolve') });
    const notificationId = 'miden-alert-margin-1';
    const route = '/perps/position/BTC?action=add-margin&alertId=margin-1';
    mockHandleExtensionNotificationButtonClick.mockImplementation(async (_id, index) => (index === 0 ? route : null));

    fire(wep.notifications.onButtonClicked, notificationId, 0);
    await flush();
    expect(mockHandleExtensionNotificationButtonClick).toHaveBeenNthCalledWith(1, notificationId, 0);
    expect(wep.tabs.create).toHaveBeenCalledWith({
      url: `chrome-extension://test-id/fullpage.html#${route}`
    });

    wep.tabs.create.mockClear();
    fire(wep.notifications.onButtonClicked, notificationId, 1);
    await flush();
    expect(mockHandleExtensionNotificationButtonClick).toHaveBeenNthCalledWith(2, notificationId, 1);
    expect(mockHandleExtensionNotificationButtonClick).toHaveBeenCalledTimes(2);
    expect(wep.tabs.create).not.toHaveBeenCalled();
  });

  it('reuses and focuses an existing fullpage tab when tabs.query returns one', async () => {
    const wep = loadBackground({ target: 'chrome', chrome: makeChromeStub({}, 'resolve') });
    const query = jest.fn().mockResolvedValue([{ id: 42, windowId: 7 }]);
    const updateTab = jest.fn().mockResolvedValue({});
    const updateWindow = jest.fn().mockResolvedValue({});
    wep.tabs.query = query;
    wep.tabs.update = updateTab;
    wep.default.windows = { update: updateWindow };
    mockResolveExtensionAlertClickRoute.mockResolvedValueOnce('/token/ETH');

    fire(wep.notifications.onClicked, 'miden-alert-price-tab-reuse');
    await flush();

    expect(query).toHaveBeenCalledWith({ url: 'chrome-extension://test-id/fullpage.html*' });
    expect(updateTab).toHaveBeenCalledWith(42, {
      url: 'chrome-extension://test-id/fullpage.html#/token/ETH',
      active: true
    });
    expect(updateWindow).toHaveBeenCalledWith(7, { focused: true });
    expect(wep.tabs.create).not.toHaveBeenCalled();
  });

  it('reuses a tab without windowId or when windows.update rejects and normalizes relative routes', async () => {
    const wep = loadBackground({ target: 'chrome', chrome: makeChromeStub({}, 'resolve') });
    const query = jest.fn().mockResolvedValue([{ id: 99 }]);
    const updateTab = jest.fn().mockResolvedValue({});
    wep.tabs.query = query;
    wep.tabs.update = updateTab;
    mockResolveExtensionAlertClickRoute.mockResolvedValueOnce('alerts');

    fire(wep.notifications.onClicked, 'miden-alert-relative-route');
    await flush();

    expect(updateTab).toHaveBeenCalledWith(99, {
      url: 'chrome-extension://test-id/fullpage.html#/alerts',
      active: true
    });
    expect(wep.tabs.create).not.toHaveBeenCalled();

    updateTab.mockClear();
    query.mockResolvedValueOnce([{ id: 100, windowId: 12 }]);
    wep.default.windows = { update: jest.fn().mockRejectedValue(new Error('window focus unavailable')) };
    mockResolveExtensionAlertClickRoute.mockResolvedValueOnce('/alerts?tab=inbox');

    fire(wep.notifications.onClicked, 'miden-alert-window-focus-reject');
    await flush();

    expect(updateTab).toHaveBeenCalledWith(100, {
      url: 'chrome-extension://test-id/fullpage.html#/alerts?tab=inbox',
      active: true
    });
    expect(wep.tabs.create).not.toHaveBeenCalled();
  });

  it('falls back to tabs.create when tabs.query returns no matching tabs or rejects', async () => {
    const wep = loadBackground({ target: 'chrome', chrome: makeChromeStub({}, 'resolve') });
    const query = jest.fn().mockResolvedValueOnce([{}]).mockRejectedValueOnce(new Error('query unsupported'));
    const updateTab = jest.fn();
    wep.tabs.query = query;
    wep.tabs.update = updateTab;
    mockResolveExtensionAlertClickRoute.mockResolvedValue('/alerts');

    fire(wep.notifications.onClicked, 'miden-alert-empty-tabs');
    await flush();
    expect(wep.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://test-id/fullpage.html#/alerts'
    });

    wep.tabs.create.mockClear();
    fire(wep.notifications.onClicked, 'miden-alert-query-reject');
    await flush();
    expect(updateTab).not.toHaveBeenCalled();
    expect(wep.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://test-id/fullpage.html#/alerts'
    });
  });
});

// ── Safari browser-action ────────────────────────────────────────────────────

describe('background.ts — Safari browser action', () => {
  it('opens the full page when the Safari toolbar button is clicked', () => {
    const wep = loadBackground({ target: 'safari' });

    // Listener is only registered on Safari.
    expect(wep.browserAction.onClicked.listeners).toHaveLength(1);

    fire(wep.browserAction.onClicked);

    expect(wep.runtime.getURL).toHaveBeenCalledWith('fullpage.html');
    expect(wep.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://test-id/fullpage.html'
    });
  });

  it('does not register the browser-action listener on non-safari targets', () => {
    const wep = loadBackground({ target: 'chrome', chrome: makeChromeStub({}, 'resolve') });

    expect(wep.browserAction.onClicked.listeners).toHaveLength(0);
  });

  it('warns when opening the full page fails', async () => {
    const wep = loadBackground({ target: 'safari' });
    const err = new Error('tabs.create failed');
    wep.tabs.create.mockRejectedValueOnce(err);

    fire(wep.browserAction.onClicked);
    await flush();

    expect(warnSpy).toHaveBeenCalledWith('[Background] Could not open the full page:', err);
  });
});

describe('sidebar-primary toolbar migration', () => {
  it.each([{}, { sidepanel_mode: false }, { sidepanel_mode: true }])(
    'does not let an old preference choose popup %p',
    async saved => {
      const chrome = makeChromeStub(saved, 'resolve');
      loadBackground({ target: 'chrome', chrome });
      await flush();
      expect(chrome.action.setPopup).toHaveBeenCalledWith({ popup: '' });
      expect(chrome.sidePanel.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: true });
      expect(chrome.storage.local.set).not.toHaveBeenCalledWith({ sidepanel_mode: false });
    }
  );
  it('sidebar failure permits popup fallback without disabling the next startup retry', async () => {
    const chrome = makeChromeStub({}, 'reject');
    loadBackground({ target: 'chrome', chrome });
    await flush();
    expect(chrome.action.setPopup).toHaveBeenCalledWith({ popup: 'popup.html' });
    expect(chrome.storage.local.set).not.toHaveBeenCalledWith({ sidepanel_mode: false });
    const recovered = makeChromeStub({ sidepanel_mode: false }, 'resolve');
    loadBackground({ target: 'chrome', chrome: recovered });
    await flush();
    expect(recovered.action.setPopup).toHaveBeenCalledWith({ popup: '' });
    expect(recovered.sidePanel.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: true });
  });
});
