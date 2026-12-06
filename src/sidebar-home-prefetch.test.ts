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
    window.sidebarHomeRequest = Promise.resolve({ port, model });
    await jest.isolateModulesAsync(async () => {
      await import('./sidebar-home-prefetch');
      await window.sidebarHomeReady;
    });

    expect(document.querySelector('[data-sidebar-cached-home]')?.textContent).toBe('Settled Home');
    expect(root.hidden).toBe(true);
    expect(disconnect).not.toHaveBeenCalled();

    if (cause === 'worker invalidation') receive(null);
    else window.dispatchEvent(new Event('hashchange'));

    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(root.hidden).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(1);
  }
);
