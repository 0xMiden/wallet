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
  delete window.sidebarWarmLogos;
  globalThis.chrome = savedChrome;
  document.body.replaceChildren();
});

const warmLogos = {
  mtst1aaa: {
    uri: 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png',
    dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
  }
};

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
        strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } },
        logos: warmLogos
      }
    });
    await jest.isolateModulesAsync(async () => {
      await import('./sidebar-home-prefetch');
      await window.sidebarHomeReady;
    });

    expect(document.querySelector('[data-sidebar-cached-home]')?.textContent).toBe('Settled Home');
    expect(window.sidebarWarmStrips?.strips.perps?.totalExposureUsd).toBe(4.65);
    expect(window.sidebarWarmLogos?.logos).toEqual(warmLogos);
    expect(root.hidden).toBe(true);
    expect(disconnect).not.toHaveBeenCalled();

    const clearedListener = jest.fn();
    window.addEventListener('sidebar-warm-logos-cleared', clearedListener);
    try {
      if (cause === 'worker invalidation') receive(null);
      else window.dispatchEvent(new Event('hashchange'));

      expect(clearedListener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('sidebar-warm-logos-cleared', clearedListener);
    }
    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(root.hidden).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(window.sidebarWarmStrips).toBeUndefined();
    expect(window.sidebarWarmLogos).toBeUndefined();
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
      strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } },
      logos: warmLogos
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
  expect(window.sidebarWarmLogos?.logos).toEqual(warmLogos);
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
    window.sidebarWarmStrips = {
      accountId: 'account-one',
      strips: { perps: { totalExposureUsd: 1, positionCount: 0, totalUnrealizedPnl: 0 } }
    };
    window.sidebarWarmLogos = {
      accountId: 'account-one',
      logos: warmLogos
    };
    window.sidebarHomeRequest = Promise.resolve({
      port,
      model: {
        ...model,
        strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } },
        logos: warmLogos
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
      expect(window.sidebarWarmLogos).toBeUndefined();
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

it('absorbs port.disconnect throws across invalidation, early exits, and paintCachedHome errors', async () => {
  const throwDisconnect = () => {
    throw new Error('port closed');
  };

  // 1. Worker invalidation after paintCachedHome
  const rootA = document.createElement('div');
  rootA.id = 'root';
  document.body.append(rootA);
  globalThis.chrome = {
    runtime: { getURL: () => origin }
  } as unknown as typeof chrome;
  let receiveA!: (message: unknown) => void;
  const portA = {
    disconnect: jest.fn(throwDisconnect),
    onDisconnect: { addListener: jest.fn(), removeListener: jest.fn() },
    onMessage: {
      addListener: (listener: typeof receiveA) => (receiveA = listener),
      removeListener: jest.fn()
    }
  } as unknown as chrome.runtime.Port;
  window.sidebarHomeRequest = Promise.resolve({ port: portA, model });
  await jest.isolateModulesAsync(async () => {
    await import('./sidebar-home-prefetch');
    await window.sidebarHomeReady;
  });
  expect(() => receiveA(null)).not.toThrow();
  expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
  document.body.replaceChildren();
  delete window.sidebarHomeReady;

  // 2. Early exit when #root already has settled children
  const rootB = document.createElement('div');
  rootB.id = 'root';
  rootB.append(document.createElement('span'));
  document.body.append(rootB);
  const portB = {
    disconnect: jest.fn(throwDisconnect),
    onDisconnect: { addListener: jest.fn(), removeListener: jest.fn() },
    onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
  } as unknown as chrome.runtime.Port;
  window.sidebarHomeRequest = Promise.resolve({ port: portB, model });
  await jest.isolateModulesAsync(async () => {
    await import('./sidebar-home-prefetch');
    await expect(window.sidebarHomeReady).resolves.toBeUndefined();
  });
  expect(portB.disconnect).toHaveBeenCalledTimes(1);
  document.body.replaceChildren();
  delete window.sidebarHomeReady;

  // 2b. Early exit inside paintCachedHome when visual fails validation
  const rootB2 = document.createElement('div');
  rootB2.id = 'root';
  document.body.append(rootB2);
  const portB2 = {
    disconnect: jest.fn(throwDisconnect),
    onDisconnect: { addListener: jest.fn(), removeListener: jest.fn() },
    onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
  } as unknown as chrome.runtime.Port;
  window.sidebarHomeRequest = Promise.resolve({
    port: portB2,
    model: { accountId: 'account-one', visual: { tag: 'script', attributes: {}, children: [] } }
  });
  await jest.isolateModulesAsync(async () => {
    await import('./sidebar-home-prefetch');
    await expect(window.sidebarHomeReady).resolves.toBeUndefined();
  });
  expect(portB2.disconnect).toHaveBeenCalledTimes(1);
  document.body.replaceChildren();
  delete window.sidebarHomeReady;

  // 3. Early disconnect while awaiting #root
  const savedReadyState = Object.getOwnPropertyDescriptor(document, 'readyState');
  Object.defineProperty(document, 'readyState', { value: 'loading', configurable: true });
  let disconnectC!: () => void;
  const portC = {
    disconnect: jest.fn(throwDisconnect),
    onDisconnect: {
      addListener: (listener: () => void) => (disconnectC = listener),
      removeListener: jest.fn()
    },
    onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
  } as unknown as chrome.runtime.Port;
  const marks: string[] = [];
  window.sidebarHomeRequest = Promise.resolve({ port: portC, model });
  try {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('lib/telemetry/sidebar-startup', () => ({
        markSidebarStartup: (label: string) => marks.push(label)
      }));
      await import('./sidebar-home-prefetch');
      await Promise.resolve();
      await Promise.resolve();
      disconnectC();
      const rootC = document.createElement('div');
      rootC.id = 'root';
      document.body.append(rootC);
      await expect(window.sidebarHomeReady).resolves.toBeUndefined();
    });
    expect(marks).not.toContain('home-cache-read-refused');
  } finally {
    jest.dontMock('lib/telemetry/sidebar-startup');
    if (savedReadyState) Object.defineProperty(document, 'readyState', savedReadyState);
    else Reflect.deleteProperty(document, 'readyState');
    document.body.replaceChildren();
    delete window.sidebarHomeReady;
  }

  // 4. Preserves original paintCachedHome throw, rolls back warm globals and root.hidden, and ignores disconnect error
  const rootD = document.createElement('div');
  rootD.id = 'root';
  rootD.before = () => {
    throw new Error('render failure');
  };
  document.body.append(rootD);
  const portD = {
    disconnect: jest.fn(throwDisconnect),
    onDisconnect: { addListener: jest.fn(), removeListener: jest.fn() },
    onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
  } as unknown as chrome.runtime.Port;
  const failMarks: string[] = [];
  window.sidebarHomeRequest = Promise.resolve({
    port: portD,
    model: {
      ...model,
      strips: { perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 } },
      logos: warmLogos
    }
  });
  try {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('lib/telemetry/sidebar-startup', () => ({
        markSidebarStartup: (label: string) => failMarks.push(label)
      }));
      await import('./sidebar-home-prefetch');
      await window.sidebarHomeReady;
    });
    expect(failMarks).toContain('home-cache-read-refused');
    expect(portD.disconnect).toHaveBeenCalledTimes(1);
    expect(window.sidebarWarmStrips).toBeUndefined();
    expect(window.sidebarWarmLogos).toBeUndefined();
    expect(rootD.hidden).toBe(false);
  } finally {
    jest.dontMock('lib/telemetry/sidebar-startup');
  }
});

async function mountCachedHomeForDecodeTest(
  withWarmGlobals = false
): Promise<{ root: HTMLDivElement; cleanup: () => void }> {
  globalThis.chrome = {
    runtime: { getURL: () => origin }
  } as unknown as typeof chrome;
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  const port = {
    disconnect: jest.fn(),
    onDisconnect: { addListener: jest.fn(), removeListener: jest.fn() },
    onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
  } as unknown as chrome.runtime.Port;
  window.sidebarHomeRequest = Promise.resolve({
    port,
    model: {
      accountId: 'acct-1',
      visual: { tag: 'div', attributes: {}, children: ['cached'] },
      ...(withWarmGlobals
        ? {
            strips: { perps: { totalExposureUsd: 100, positionCount: 1, totalUnrealizedPnl: 5 } },
            logos: {
              mtst1aaa: {
                uri: 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png',
                dataUrl: 'data:image/png;base64,AAAA'
              }
            }
          }
        : {})
    }
  });
  await jest.isolateModulesAsync(async () => {
    await import('./sidebar-home-prefetch');
    await window.sidebarHomeReady;
  });
  return {
    root,
    cleanup: () => {
      document.body.replaceChildren();
      delete window.sidebarHomeReady;
      delete window.sidebarWarmStrips;
      delete window.sidebarWarmLogos;
    }
  };
}

function appendReadyHome(root: HTMLDivElement, img: HTMLImageElement) {
  const balance = document.createElement('div');
  balance.dataset.testid = 'balance-card-currency';
  const ready = document.createElement('span');
  ready.setAttribute('data-sidebar-home-prompts-ready', '');
  root.append(balance, ready, img);
}

function makePendingImage(src: string, decodeImpl: () => Promise<void>) {
  const img = document.createElement('img');
  img.setAttribute('src', src);
  Object.defineProperty(img, 'complete', { value: false, configurable: true });
  Object.defineProperty(img, 'naturalWidth', { value: 0, configurable: true });
  img.decode = jest.fn(decodeImpl);
  return img;
}

it('waits briefly for pending live images to decode before removing cached Home', async () => {
  jest.useFakeTimers();
  let resolveDecode!: () => void;
  const img = makePendingImage('data:image/png;base64,AAAA', () => new Promise<void>(r => (resolveDecode = r)));
  const { root, cleanup } = await mountCachedHomeForDecodeTest();
  try {
    expect(document.querySelector('[data-sidebar-cached-home]')).not.toBeNull();
    expect(root.hidden).toBe(true);

    appendReadyHome(root, img);
    await Promise.resolve();

    expect(img.decode).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-sidebar-cached-home]')).not.toBeNull();
    expect(root.hidden).toBe(true);

    resolveDecode();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(root.hidden).toBe(false);
  } finally {
    cleanup();
    jest.useRealTimers();
  }
});

it('hands off at 150ms when a pending local image never resolves decode', async () => {
  jest.useFakeTimers();
  const img = makePendingImage('data:image/png;base64,AAAA', () => new Promise<void>(() => {}));
  const { root, cleanup } = await mountCachedHomeForDecodeTest(true);
  try {
    appendReadyHome(root, img);
    await Promise.resolve();
    jest.advanceTimersByTime(149);
    expect(document.querySelector('[data-sidebar-cached-home]')).not.toBeNull();
    jest.advanceTimersByTime(1);
    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(root.hidden).toBe(false);
    expect(window.sidebarWarmStrips).toBeDefined();
    expect(window.sidebarWarmLogos).toBeDefined();
  } finally {
    cleanup();
    jest.useRealTimers();
  }
});

it('hands off cleanly when img.decode rejects or throws synchronously', async () => {
  jest.useFakeTimers();
  const rejecting = makePendingImage('/misc/token-logos/default.svg', () => Promise.reject(new Error('bad img')));
  const first = await mountCachedHomeForDecodeTest();
  try {
    appendReadyHome(first.root, rejecting);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(rejecting.decode).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(first.root.hidden).toBe(false);
  } finally {
    first.cleanup();
  }

  const throwing = makePendingImage(`${origin}misc/token-logos/default.svg`, () => {
    throw new Error('sync decode failure');
  });
  const second = await mountCachedHomeForDecodeTest();
  try {
    appendReadyHome(second.root, throwing);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(throwing.decode).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(second.root.hidden).toBe(false);
  } finally {
    second.cleanup();
    jest.useRealTimers();
  }
});

it('cancels the 3000ms failsafe timer when decode handoff starts near timeout', async () => {
  jest.useFakeTimers();
  const img = makePendingImage('data:image/png;base64,AAAA', () => new Promise<void>(() => {}));
  const { root, cleanup } = await mountCachedHomeForDecodeTest(true);
  try {
    jest.advanceTimersByTime(2950);
    appendReadyHome(root, img);
    await Promise.resolve();
    expect(document.querySelector('[data-sidebar-cached-home]')).not.toBeNull();
    expect(window.sidebarWarmStrips).toBeDefined();
    expect(window.sidebarWarmLogos).toBeDefined();

    jest.advanceTimersByTime(50);
    expect(document.querySelector('[data-sidebar-cached-home]')).not.toBeNull();
    expect(window.sidebarWarmStrips).toBeDefined();
    expect(window.sidebarWarmLogos).toBeDefined();

    jest.advanceTimersByTime(100);
    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(root.hidden).toBe(false);
    expect(window.sidebarWarmStrips).toBeDefined();
    expect(window.sidebarWarmLogos).toBeDefined();
  } finally {
    cleanup();
    jest.useRealTimers();
  }
});

it('does not delay handoff for undecoded remote https or protocol-relative images', async () => {
  jest.useFakeTimers();
  const remoteImg = makePendingImage('https://example.com/icon.png', () => new Promise<void>(() => {}));
  const protoRelImg = makePendingImage('//cdn.example.com/icon.png', () => new Promise<void>(() => {}));
  const { root, cleanup } = await mountCachedHomeForDecodeTest();
  try {
    appendReadyHome(root, remoteImg);
    root.append(protoRelImg);
    await Promise.resolve();

    expect(remoteImg.decode).not.toHaveBeenCalled();
    expect(protoRelImg.decode).not.toHaveBeenCalled();
    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(root.hidden).toBe(false);
  } finally {
    cleanup();
    jest.useRealTimers();
  }
});

it('waits briefly for cached Home local images to decode before inserting the overlay', async () => {
  jest.useFakeTimers();
  const savedCreateElement = document.createElement.bind(document);
  let resolveDecode!: () => void;
  const decodeSpy = jest.fn(() => new Promise<void>(r => (resolveDecode = r)));
  const createElementSpy = jest.spyOn(document, 'createElement').mockImplementation(((
    tagName: string,
    options?: ElementCreationOptions
  ) => {
    const el = savedCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'img') {
      Object.defineProperty(el, 'complete', { value: false, configurable: true });
      Object.defineProperty(el, 'naturalWidth', { value: 0, configurable: true });
      (el as HTMLImageElement).decode = decodeSpy;
    }
    return el;
  }) as typeof document.createElement);

  globalThis.chrome = {
    runtime: { getURL: () => origin }
  } as unknown as typeof chrome;
  const root = savedCreateElement('div');
  root.id = 'root';
  document.body.append(root);
  const port = {
    disconnect: jest.fn(),
    onDisconnect: { addListener: jest.fn(), removeListener: jest.fn() },
    onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
  } as unknown as chrome.runtime.Port;
  window.sidebarHomeRequest = Promise.resolve({
    port,
    model: {
      accountId: 'acct-1',
      visual: {
        tag: 'div',
        attributes: {},
        children: [{ tag: 'img', attributes: { src: '/misc/token-logos/default.svg' }, children: [] }]
      }
    }
  });
  try {
    await jest.isolateModulesAsync(async () => {
      await import('./sidebar-home-prefetch');
      await window.sidebarHomeReady;
    });
    expect(decodeSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(root.hidden).toBe(false);

    resolveDecode();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.querySelector('[data-sidebar-cached-home]')).not.toBeNull();
    expect(root.hidden).toBe(true);
  } finally {
    createElementSpy.mockRestore();
    document.body.replaceChildren();
    delete window.sidebarHomeReady;
    jest.useRealTimers();
  }
});

it('cancels pending cached Home insertion if invalidated or live Home mounts before decode completes', async () => {
  jest.useFakeTimers();
  const savedCreateElement = document.createElement.bind(document);
  let resolveDecode!: () => void;
  const createElementSpy = jest.spyOn(document, 'createElement').mockImplementation(((
    tagName: string,
    options?: ElementCreationOptions
  ) => {
    const el = savedCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'img') {
      Object.defineProperty(el, 'complete', { value: false, configurable: true });
      Object.defineProperty(el, 'naturalWidth', { value: 0, configurable: true });
      (el as HTMLImageElement).decode = jest.fn(() => new Promise<void>(r => (resolveDecode = r)));
    }
    return el;
  }) as typeof document.createElement);

  globalThis.chrome = {
    runtime: { getURL: () => origin }
  } as unknown as typeof chrome;
  const root = savedCreateElement('div');
  root.id = 'root';
  document.body.append(root);
  const port = {
    disconnect: jest.fn(),
    onDisconnect: { addListener: jest.fn(), removeListener: jest.fn() },
    onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
  } as unknown as chrome.runtime.Port;
  window.sidebarHomeRequest = Promise.resolve({
    port,
    model: {
      accountId: 'acct-1',
      visual: {
        tag: 'div',
        attributes: {},
        children: [{ tag: 'img', attributes: { src: '/misc/token-logos/default.svg' }, children: [] }]
      }
    }
  });
  try {
    await jest.isolateModulesAsync(async () => {
      await import('./sidebar-home-prefetch');
      await window.sidebarHomeReady;
    });
    root.append(savedCreateElement('span'));
    resolveDecode();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.querySelector('[data-sidebar-cached-home]')).toBeNull();
    expect(root.hidden).toBe(false);
    expect(port.disconnect).toHaveBeenCalledTimes(1);
  } finally {
    createElementSpy.mockRestore();
    document.body.replaceChildren();
    delete window.sidebarHomeReady;
    jest.useRealTimers();
  }
});
