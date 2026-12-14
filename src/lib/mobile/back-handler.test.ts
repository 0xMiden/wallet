import { App } from '@capacitor/app';

import { isMobile } from 'lib/platform';

import { initMobileBackHandler, registerMobileBackHandler } from './back-handler';

jest.mock('@capacitor/app', () => ({
  App: {
    addListener: jest.fn(),
    minimizeApp: jest.fn()
  }
}));

jest.mock('lib/platform', () => ({
  isMobile: jest.fn(),
  isAndroid: jest.fn()
}));

const mockIsMobile = isMobile as jest.MockedFunction<typeof isMobile>;

describe('back-handler', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('initMobileBackHandler', () => {
    it('does nothing when not on mobile', async () => {
      mockIsMobile.mockReturnValue(false);

      await initMobileBackHandler();

      expect(App.addListener).not.toHaveBeenCalled();
    });

    it('adds listener when on mobile', async () => {
      // Reset modules to get fresh state
      jest.resetModules();

      // Re-setup mocks after module reset
      jest.doMock('@capacitor/app', () => ({
        App: {
          addListener: jest.fn().mockResolvedValue({ remove: jest.fn() }),
          minimizeApp: jest.fn()
        }
      }));
      jest.doMock('lib/platform', () => ({
        isMobile: jest.fn().mockReturnValue(true),
        isAndroid: jest.fn().mockReturnValue(true)
      }));

      const { initMobileBackHandler: init } = await import('./back-handler');
      const { App: MockApp } = await import('@capacitor/app');

      await init();

      expect(MockApp.addListener).toHaveBeenCalledWith('backButton', expect.any(Function));
    });
  });

  describe('registerMobileBackHandler', () => {
    it('registers a handler and returns unregister function', () => {
      const handler = jest.fn();

      const unregister = registerMobileBackHandler(handler);

      expect(typeof unregister).toBe('function');
    });

    it('unregister removes the handler', () => {
      const handler = jest.fn(() => true);

      const unregister = registerMobileBackHandler(handler);
      // Handler should be de-registerable without throwing.
      expect(() => unregister()).not.toThrow();
    });

    it('unregister is safe to call multiple times', () => {
      const handler = jest.fn();

      const unregister = registerMobileBackHandler(handler);
      unregister();
      unregister(); // Should not throw

      expect(true).toBe(true);
    });
  });

  describe('back button behavior', () => {
    it('calls handlers in reverse order', async () => {
      jest.resetModules();

      let backButtonCallback: (() => void) | null = null;

      jest.doMock('@capacitor/app', () => ({
        App: {
          addListener: jest.fn().mockImplementation((event: string, callback: () => void) => {
            if (event === 'backButton') {
              backButtonCallback = callback;
            }
            return Promise.resolve({ remove: jest.fn() });
          }),
          minimizeApp: jest.fn()
        }
      }));
      jest.doMock('lib/platform', () => ({
        isMobile: jest.fn().mockReturnValue(true),
        isAndroid: jest.fn().mockReturnValue(false)
      }));

      const { initMobileBackHandler: init, registerMobileBackHandler: register } = await import('./back-handler');
      await init();

      const order: number[] = [];
      const handler1 = jest.fn(() => {
        order.push(1);
        return false;
      });
      const handler2 = jest.fn(() => {
        order.push(2);
        return false;
      });

      register(handler1);
      register(handler2);

      // Trigger back button
      expect(backButtonCallback).not.toBeNull();
      backButtonCallback!();

      expect(order).toEqual([2, 1]); // Reverse order
    });

    it('stops calling handlers when one returns true', async () => {
      jest.resetModules();

      let backButtonCallback: (() => void) | null = null;

      jest.doMock('@capacitor/app', () => ({
        App: {
          addListener: jest.fn().mockImplementation((event: string, callback: () => void) => {
            if (event === 'backButton') {
              backButtonCallback = callback;
            }
            return Promise.resolve({ remove: jest.fn() });
          }),
          minimizeApp: jest.fn()
        }
      }));
      jest.doMock('lib/platform', () => ({
        isMobile: jest.fn().mockReturnValue(true),
        isAndroid: jest.fn().mockReturnValue(false)
      }));

      const { initMobileBackHandler: init, registerMobileBackHandler: register } = await import('./back-handler');
      await init();

      const handler1 = jest.fn(() => false);
      const handler2 = jest.fn(() => true); // This one consumes

      register(handler1);
      register(handler2);

      expect(backButtonCallback).not.toBeNull();
      backButtonCallback!();

      expect(handler2).toHaveBeenCalled();
      expect(handler1).not.toHaveBeenCalled(); // Should not be reached
    });

    it('minimizes app on Android when no handler consumes', async () => {
      jest.resetModules();

      let backButtonCallback: (() => void) | null = null;
      const mockMinimizeApp = jest.fn();

      jest.doMock('@capacitor/app', () => ({
        App: {
          addListener: jest.fn().mockImplementation((event: string, callback: () => void) => {
            if (event === 'backButton') {
              backButtonCallback = callback;
            }
            return Promise.resolve({ remove: jest.fn() });
          }),
          minimizeApp: mockMinimizeApp
        }
      }));
      jest.doMock('lib/platform', () => ({
        isMobile: jest.fn().mockReturnValue(true),
        isAndroid: jest.fn().mockReturnValue(true)
      }));

      const { initMobileBackHandler: init } = await import('./back-handler');
      await init();

      expect(backButtonCallback).not.toBeNull();
      backButtonCallback!();

      expect(mockMinimizeApp).toHaveBeenCalled();
    });

    it('does not minimize on iOS when no handler consumes', async () => {
      jest.resetModules();

      let backButtonCallback: (() => void) | null = null;
      const mockMinimizeApp = jest.fn();

      jest.doMock('@capacitor/app', () => ({
        App: {
          addListener: jest.fn().mockImplementation((event: string, callback: () => void) => {
            if (event === 'backButton') {
              backButtonCallback = callback;
            }
            return Promise.resolve({ remove: jest.fn() });
          }),
          minimizeApp: mockMinimizeApp
        }
      }));
      jest.doMock('lib/platform', () => ({
        isMobile: jest.fn().mockReturnValue(true),
        isAndroid: jest.fn().mockReturnValue(false)
      }));

      const { initMobileBackHandler: init } = await import('./back-handler');
      await init();

      expect(backButtonCallback).not.toBeNull();
      backButtonCallback!();

      expect(mockMinimizeApp).not.toHaveBeenCalled();
    });
  });
});

describe('back-handler overlay tier', () => {
  type BackPayload = { canGoBack: boolean; source?: unknown };

  async function setup(android = false, ios = !android) {
    jest.resetModules();
    let backButtonCallback: ((payload?: BackPayload) => void) | null = null;
    const minimizeApp = jest.fn();
    jest.doMock('@capacitor/app', () => ({
      App: {
        addListener: jest.fn().mockImplementation((event: string, callback: (payload?: BackPayload) => void) => {
          if (event === 'backButton') {
            backButtonCallback = callback;
          }
          return Promise.resolve({ remove: jest.fn() });
        }),
        minimizeApp
      }
    }));
    jest.doMock('lib/platform', () => ({
      isMobile: jest.fn().mockReturnValue(true),
      isAndroid: jest.fn().mockReturnValue(android),
      isIOS: jest.fn().mockReturnValue(ios)
    }));
    const { initMobileBackHandler, registerMobileBackHandler } = await import('./back-handler');
    await initMobileBackHandler();
    return {
      register: registerMobileBackHandler,
      back: (payload?: BackPayload) => backButtonCallback!(payload),
      minimizeApp
    };
  }

  it.each([
    { android: false, ios: true, source: 'edge_swipe', expected: ['edge_swipe'] },
    { android: false, ios: true, source: 'unknown', expected: [] },
    { android: true, ios: false, source: 'edge_swipe', expected: [] },
    { android: false, ios: false, source: 'edge_swipe', expected: [] }
  ])('passes closed iOS source to page handlers only (%j)', async ({ android, ios, source, expected }) => {
    const { register, back } = await setup(android, ios);
    const overlay = jest.fn(() => false);
    const page = jest.fn(() => true);
    register(overlay, { overlay: true });
    register(page);

    back({ canGoBack: true, source });

    expect(overlay.mock.calls).toEqual([[]]);
    expect(page.mock.calls).toEqual([expected]);
  });

  it('consumes iOS back before dispatch while the background lock cover is pending', async () => {
    const { register, back, minimizeApp } = await setup();
    const { backgroundLockPending } = await import('lib/lock-up/background-lock');
    const overlay = jest.fn(() => true);
    const page = jest.fn(() => true);
    register(overlay, { overlay: true });
    register(page);
    backgroundLockPending.set(true);
    try {
      back();
      expect(overlay).not.toHaveBeenCalled();
      expect(page).not.toHaveBeenCalled();
      expect(minimizeApp).not.toHaveBeenCalled();
    } finally {
      backgroundLockPending.set(false);
    }
  });

  it('runs an overlay before a page handler registered after it', async () => {
    const { register, back } = await setup();
    const order: string[] = [];
    register(
      () => {
        order.push('overlay');
        return true;
      },
      { overlay: true }
    );
    register(() => {
      order.push('page');
      return true;
    });

    back();

    expect(order).toEqual(['overlay']);
  });

  it('falls through to page handlers when the overlay passes', async () => {
    const { register, back } = await setup();
    const order: string[] = [];
    register(() => {
      order.push('page');
      return true;
    });
    register(
      () => {
        order.push('overlay');
        return false;
      },
      { overlay: true }
    );

    back();

    expect(order).toEqual(['overlay', 'page']);
  });

  it('runs overlays newest first', async () => {
    const { register, back } = await setup();
    const order: string[] = [];
    register(
      () => {
        order.push('first');
        return false;
      },
      { overlay: true }
    );
    register(
      () => {
        order.push('second');
        return false;
      },
      { overlay: true }
    );

    back();

    expect(order).toEqual(['second', 'first']);
  });

  it('unregisters an overlay from its own tier', async () => {
    const { register, back } = await setup();
    const page = jest.fn(() => true);
    const overlay = jest.fn(() => true);
    register(page);
    const unregister = register(overlay, { overlay: true });

    unregister();
    back();

    expect(overlay).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('still minimizes on Android when neither tier consumes', async () => {
    const { register, back, minimizeApp } = await setup(true);
    register(() => false, { overlay: true });
    register(() => false);

    back();

    expect(minimizeApp).toHaveBeenCalledTimes(1);
  });
});

describe('back-handler tiers (overlay -> page -> pageFallback -> root)', () => {
  type BackPayload = { canGoBack: boolean; source?: unknown };

  async function setupTiers(android = false, ios = !android) {
    jest.resetModules();
    let backButtonCallback: ((payload?: BackPayload) => void) | null = null;
    jest.doMock('@capacitor/app', () => ({
      App: {
        addListener: jest.fn().mockImplementation((event: string, callback: (payload?: BackPayload) => void) => {
          if (event === 'backButton') {
            backButtonCallback = callback;
          }
          return Promise.resolve({ remove: jest.fn() });
        }),
        minimizeApp: jest.fn()
      }
    }));
    jest.doMock('lib/platform', () => ({
      isMobile: jest.fn().mockReturnValue(true),
      isAndroid: jest.fn().mockReturnValue(android),
      isIOS: jest.fn().mockReturnValue(ios)
    }));
    const { initMobileBackHandler, registerMobileBackHandler } = await import('./back-handler');
    await initMobileBackHandler();
    return {
      register: registerMobileBackHandler,
      back: (payload?: BackPayload) => backButtonCallback!(payload)
    };
  }

  it('invokes overlay -> page -> pageFallback -> root in tier order regardless of registration order', async () => {
    const { register, back } = await setupTiers();
    const order: string[] = [];

    // Register in reverse-priority order (root, pageFallback, page, overlay), mimicking parent/child effects.
    register(
      source => {
        order.push(`root:${String(source)}`);
        return false;
      },
      { tier: 'root' }
    );
    register(
      source => {
        order.push(`pageFallback:${String(source)}`);
        return false;
      },
      { tier: 'pageFallback' }
    );
    register(
      source => {
        order.push(`page:${String(source)}`);
        return false;
      },
      { tier: 'page' }
    );
    register(
      source => {
        order.push(`overlay:${String(source)}`);
        return false;
      },
      { tier: 'overlay' }
    );

    back({ canGoBack: true, source: 'edge_swipe' });

    expect(order).toEqual(['overlay:undefined', 'page:edge_swipe', 'pageFallback:edge_swipe', 'root:edge_swipe']);
  });

  it('keeps LIFO order within pageFallback and root and unregisters from the matching tier', async () => {
    const { register, back } = await setupTiers();
    const order: string[] = [];

    register(
      () => {
        order.push('fallback-1');
        return false;
      },
      { tier: 'pageFallback' }
    );
    const unregisterFallback2 = register(
      () => {
        order.push('fallback-2');
        return false;
      },
      { tier: 'pageFallback' }
    );
    register(
      () => {
        order.push('root-1');
        return false;
      },
      { tier: 'root' }
    );
    register(
      () => {
        order.push('root-2');
        return true;
      },
      { tier: 'root' }
    );

    back();
    expect(order).toEqual(['fallback-2', 'fallback-1', 'root-2']);

    order.length = 0;
    unregisterFallback2();
    back();
    expect(order).toEqual(['fallback-1', 'root-2']);
  });

  it('drops iOS edge_swipe after overlay handlers while edgeSwipeOwnsGesture is true', async () => {
    const { register, back } = await setupTiers();
    const { holdEdgeSwipe, releaseEdgeSwipe, edgeSwipeOwnsGesture, _resetEdgeSwipeOwnershipForTest } =
      await import('./back-handler');
    _resetEdgeSwipeOwnershipForTest();

    const order: string[] = [];
    register(
      () => {
        order.push('overlay');
        return false;
      },
      { tier: 'overlay' }
    );
    register(
      () => {
        order.push('page');
        return true;
      },
      { tier: 'page' }
    );
    register(
      () => {
        order.push('pageFallback');
        return true;
      },
      { tier: 'pageFallback' }
    );
    register(
      () => {
        order.push('root');
        return true;
      },
      { tier: 'root' }
    );

    holdEdgeSwipe();
    expect(edgeSwipeOwnsGesture()).toBe(true);
    back({ canGoBack: true, source: 'edge_swipe' });
    expect(order).toEqual(['overlay']);

    order.length = 0;
    back({ canGoBack: true });
    expect(order).toEqual(['overlay', 'page']);

    releaseEdgeSwipe();
    expect(edgeSwipeOwnsGesture()).toBe(true);
    _resetEdgeSwipeOwnershipForTest();
    expect(edgeSwipeOwnsGesture()).toBe(false);

    order.length = 0;
    back({ canGoBack: true, source: 'edge_swipe' });
    expect(order).toEqual(['overlay', 'page']);
  });
});
