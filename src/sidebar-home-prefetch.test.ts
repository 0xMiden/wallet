/** @jest-environment jsdom */

import type { SidebarHomeModel } from 'lib/extension/sidebar-home-cache';

const origin = 'chrome-extension://wallet/';
const model: SidebarHomeModel = {
  accountId: 'account-one',
  visual: { tag: 'main', attributes: {}, children: ['Settled Home'] }
};

const savedChrome = globalThis.chrome;

afterEach(() => {
  delete window.sidebarHomeRequest;
  delete window.sidebarHomeReady;
  delete window.sidebarWarmStrips;
  globalThis.chrome = savedChrome;
  document.body.replaceChildren();
});

it.each(['worker invalidation', 'a hash change'])(
  'releases the cache reader when %s removes cached Home',
  async cause => {
    const root = document.createElement('div');
    root.id = 'root';
    document.body.append(root);
    globalThis.chrome = {
      runtime: { getURL: () => origin }
    } as unknown as typeof chrome;

    let receive!: (message: unknown) => void;
    const disconnect = jest.fn();
    const port = {
      disconnect,
      onDisconnect: { addListener: jest.fn() },
      onMessage: {
        addListener: (listener: typeof receive) => (receive = listener)
      }
    } as unknown as chrome.runtime.Port;
    window.sidebarHomeRequest = Promise.resolve({
      port,
      model: {
        ...model,
        strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } }
      }
    });
    await jest.isolateModulesAsync(async () => {
      await import('./sidebar-home-prefetch');
      await window.sidebarHomeReady;
    });

    expect(document.querySelector('[data-sidebar-cached-home]')?.textContent).toBe('Settled Home');
    expect(window.sidebarWarmStrips?.strips.perps?.totalExposureUsd).toBe(4.65);
    expect(root.hidden).toBe(true);
    expect(disconnect).not.toHaveBeenCalled();

    if (cause === 'worker invalidation') receive(null);
    else window.dispatchEvent(new Event('hashchange'));

    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(root.hidden).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(window.sidebarWarmStrips).toBeUndefined();
  }
);

it('preserves warm strips across normal cached-to-live handoff', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  globalThis.chrome = {
    runtime: { getURL: () => origin }
  } as unknown as typeof chrome;

  const port = {
    disconnect: jest.fn(),
    onDisconnect: { addListener: jest.fn(), removeListener: jest.fn() },
    onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
  } as unknown as chrome.runtime.Port;
  window.sidebarHomeRequest = Promise.resolve({
    port,
    model: {
      ...model,
      strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } }
    }
  });
  await jest.isolateModulesAsync(async () => {
    await import('./sidebar-home-prefetch');
    await window.sidebarHomeReady;
  });

  const balance = document.createElement('span');
  balance.dataset.testid = 'balance-card-currency';
  const promptsReady = document.createElement('span');
  promptsReady.dataset.sidebarHomePromptsReady = '';
  root.append(balance, promptsReady);
  await new Promise(resolve => setTimeout(resolve, 0));

  expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
  expect(window.sidebarWarmStrips?.strips.perps?.totalExposureUsd).toBe(4.65);
});

it.each(['worker invalidation', 'port disconnect'])(
  'drops early %s arriving while awaiting #root without painting cached Home',
  async cause => {
    const savedReadyState = Object.getOwnPropertyDescriptor(document, 'readyState');
    Object.defineProperty(document, 'readyState', { value: 'loading', configurable: true });
    globalThis.chrome = {
      runtime: { getURL: () => origin }
    } as unknown as typeof chrome;

    let receiveMessage!: (message: unknown) => void;
    let receiveDisconnect!: () => void;
    const disconnect = jest.fn();
    const port = {
      disconnect,
      onDisconnect: { addListener: (listener: typeof receiveDisconnect) => (receiveDisconnect = listener) },
      onMessage: { addListener: (listener: typeof receiveMessage) => (receiveMessage = listener) }
    } as unknown as chrome.runtime.Port;
    window.sidebarHomeRequest = Promise.resolve({
      port,
      model: {
        ...model,
        strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } }
      }
    });

    try {
      await jest.isolateModulesAsync(async () => {
        await import('./sidebar-home-prefetch');
        // Yield a microtask so prefetchHome awaits sidebarRoot() and registers port listeners.
        await Promise.resolve();
        await Promise.resolve();
        if (cause === 'worker invalidation') receiveMessage(null);
        else receiveDisconnect();

        const root = document.createElement('div');
        root.id = 'root';
        document.body.append(root);
        await window.sidebarHomeReady;
      });

      expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
      expect(window.sidebarWarmStrips).toBeUndefined();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      if (savedReadyState) Object.defineProperty(document, 'readyState', savedReadyState);
      else Reflect.deleteProperty(document, 'readyState');
    }
  }
);

it('holds cached Home on screen while local Home cards are pending and swaps once cleared', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  globalThis.chrome = {
    runtime: { getURL: () => origin }
  } as unknown as typeof chrome;

  const port = {
    disconnect: jest.fn(),
    onDisconnect: { addListener: jest.fn() },
    onMessage: { addListener: jest.fn() }
  } as unknown as chrome.runtime.Port;
  window.sidebarHomeRequest = Promise.resolve({ port, model });
  await jest.isolateModulesAsync(async () => {
    await import('./sidebar-home-prefetch');
    await window.sidebarHomeReady;
  });

  const balance = document.createElement('span');
  balance.dataset.testid = 'balance-card-currency';
  const promptsReady = document.createElement('span');
  promptsReady.dataset.sidebarHomePromptsReady = '';
  const pendingCard = document.createElement('span');
  pendingCard.dataset.sidebarHomeCardPending = 'rewards';
  pendingCard.hidden = true;
  root.append(balance, promptsReady, pendingCard);
  await new Promise(resolve => setTimeout(resolve, 0));

  expect(document.querySelector('[data-sidebar-cached-home]')).not.toBeNull();
  expect(root.hidden).toBe(true);

  pendingCard.remove();
  await new Promise(resolve => setTimeout(resolve, 0));

  expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
  expect(root.hidden).toBe(false);
});
