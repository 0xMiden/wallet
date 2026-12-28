import { execFile } from 'node:child_process';

import { selectWalletTab, type DappDriverTarget } from './dapp-browser-driver';
import { runNavbarPresentationScenario } from './navbar-presentation-scenario';

jest.mock('node:child_process', () => ({ execFile: jest.fn() }));
jest.mock('./dapp-browser-driver', () => ({
  ...jest.requireActual('./dapp-browser-driver'),
  selectWalletTab: jest.fn()
}));
jest.mock('@playwright/test', () => ({
  expect: Object.assign((value: unknown) => expect(value), {
    poll: (read: () => Promise<unknown>) => ({
      toBe: async (value: unknown) => {
        await read();
        expect(await read()).toBe(value);
      }
    })
  })
}));

function fixture({
  failBack = false,
  failRestore = false,
  failRoute = false,
  ignoreSwipe = false,
  missedSwipes = 0
} = {}) {
  document.body.innerHTML = `
    <div data-page-layer="/browser"><div data-testid="explore-launcher"><button data-testid="dapp-grid-card"></button></div></div>
    <div data-page-layer="/me"><button data-testid="Settings/GeneralButton"></button></div>
    <div data-page-layer="/settings/general-settings">
      <div data-testid="general-settings">
        <button data-testid="General Settings/ThemeSelector-toggle"></button>
        <div data-testid="theme-options"></div>
        <button data-testid="page-back"></button>
      </div>
    </div>
  `;

  const activate = (route: string) => {
    for (const layer of document.querySelectorAll('[data-page-layer]')) {
      const active = layer.getAttribute('data-page-layer') === route;
      layer.toggleAttribute('inert', !active);
    }
  };
  activate('/');

  let theme = 'system';
  let scrollTop = 0;
  const primary = new Error('Back failed after persisting light theme');
  const restore = new Error('Theme restoration failed');
  const route = new Error('Original route restoration failed');
  const tabs = ['Home', 'Explore', 'Profile'];

  jest.mocked(selectWalletTab).mockImplementation(async (_target, label) => {
    if (document.querySelector('[data-page-layer="/settings/general-settings"]:not([inert])')) {
      throw new Error('The active settings page has no navbar');
    }
    activate(label === 'Explore' ? '/browser' : '/me');
  });
  type Callback = (error: Error | null, stdout: string, stderr: string) => void;
  let remainingMisses = missedSwipes;
  jest.mocked(execFile).mockImplementation(((_file: string, args: string[], _options: object, callback: Callback) => {
    if (!ignoreSwipe) {
      if (remainingMisses > 0) remainingMisses -= 1;
      else scrollTop = Number(args[5]) > Number(args[7]) ? 116 : 0;
    }
    callback(null, '', '');
  }) as typeof execFile);

  const click = jest.fn(async (selector: string) => {
    const control = document.querySelector(selector)?.getAttribute('data-testid');
    if (!control) throw new Error(`Missing control ${selector}`);
    if (control === 'Settings/GeneralButton') activate('/settings/general-settings');
    if (control === 'General Settings/ThemeSelector-toggle') {
      const container = document.querySelector('[data-testid="theme-options"]');
      if (container) {
        container.innerHTML =
          '<button data-testid="theme-light"></button><button data-testid="theme-dark"></button><button data-testid="theme-system"></button>';
      }
    }
    if (control.startsWith('theme-')) {
      if (control === 'theme-system' && failRestore) throw restore;
      theme = control.slice('theme-'.length);
      const container = document.querySelector('[data-testid="theme-options"]');
      if (container) container.innerHTML = '';
    }
    if (control === 'page-back') {
      if (theme === 'light' && failBack) throw primary;
      activate('/me');
    }
  });
  const navigateTo = jest.fn(async (_route: string) => {
    if (failRoute) throw route;
    activate('/');
  });
  const screenshot = jest.fn(async (_options: { path: string }) => undefined);
  const target: DappDriverTarget = {
    click,
    navigateTo,
    waitFor: async selector => expect(document.querySelector(selector)).not.toBeNull(),
    screenshot,
    delay: async () => undefined,
    evalJs: async <T>(js: string): Promise<T> => {
      if (js.includes('window.location.hash')) return '/' as T;
      if (js.includes('localStorage.getItem')) return theme as T;
      if (js.includes('matchMedia')) return true as T;
      if (js.includes('const scroller')) {
        return {
          presentation: scrollTop > 0 ? 'condensed' : 'expanded',
          scrollTop,
          scrollRange: 116,
          footerTop: 782,
          footerHeight: 92,
          pillHeight: scrollTop > 0 ? 54 : 58,
          pixelRatio: 3,
          swipe: [201, 631, 329],
          tabs: tabs.map(label => ({
            label,
            current: label === 'Explore',
            hittable: true,
            width: 48,
            height: 48
          }))
        } as T;
      }
      return new Function('document', js)(document);
    }
  };

  return {
    run: () =>
      runNavbarPresentationScenario({
        target,
        device: { udid: 'simulator' },
        steps: { outputDir: '/tmp', step: async (_name, execute) => execute() }
      }),
    primary,
    restore,
    route,
    navigateTo,
    screenshot,
    restoredTheme: () => theme,
    click
  };
}

it('restores the original theme on the active settings page after Back fails', async () => {
  const scenario = fixture({ failBack: true });

  await expect(scenario.run()).rejects.toBe(scenario.primary);

  expect(scenario.restoredTheme()).toBe('system');
  expect(scenario.navigateTo).toHaveBeenCalledWith('/');
});

it('preserves the primary failure when both cleanup actions fail', async () => {
  const scenario = fixture({ failBack: true, failRestore: true, failRoute: true });

  await expect(scenario.run()).rejects.toBe(scenario.primary);

  expect(scenario.click.mock.calls.map(([selector]) => selector)).toEqual(
    expect.arrayContaining([expect.stringContaining('theme-system')])
  );
  expect(scenario.navigateTo).toHaveBeenCalledWith('/');
});

it('surfaces a cleanup failure after a successful gesture journey and still restores the route', async () => {
  const scenario = fixture({ failRestore: true });

  await expect(scenario.run()).rejects.toBe(scenario.restore);

  expect(scenario.navigateTo).toHaveBeenCalledWith('/');
});

it('captures the last frame and device screenshot before cleaning up a missed swipe', async () => {
  const scenario = fixture({ ignoreSwipe: true });

  await expect(scenario.run()).rejects.toThrow(/Last navbar frame:.*"presentation":"expanded","scrollTop":0/);

  expect(scenario.screenshot).toHaveBeenLastCalledWith({ path: '/tmp/screens/navbar-failure.png' });
  expect(scenario.screenshot.mock.invocationCallOrder.at(-1)).toBeLessThan(
    scenario.navigateTo.mock.invocationCallOrder[0]!
  );
});

it('retries one missed iOS swipe when scrollTop stays unchanged', async () => {
  jest.mocked(execFile).mockClear();
  const scenario = fixture({ missedSwipes: 1 });

  await expect(scenario.run()).resolves.toBeUndefined();

  expect(execFile).toHaveBeenCalledTimes(5);
});
