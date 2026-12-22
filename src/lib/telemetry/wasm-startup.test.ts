/**
 * @jest-environment node
 */
import { wasmStartupEvidence } from './wasm-startup';

// Each replaced global goes back as it was, whether it was an own property or not.
const restores: Array<() => void> = [];
function replace(target: object, key: string, value: unknown): void {
  const own = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  restores.push(() => {
    if (own === undefined) Reflect.deleteProperty(target, key);
    else Object.defineProperty(target, key, own);
  });
}

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

const trap = () => new WebAssembly.RuntimeError('unreachable');
const workerTrap = (message = 'unreachable') => {
  const error = new Error(message);
  error.name = 'RuntimeError';
  return error;
};
const growingMemory = () => jest.fn(() => ({ grow: () => 1 }));

function isolated(memory: unknown): void {
  replace(globalThis, 'crossOriginIsolated', true);
  replace(WebAssembly, 'Memory', memory);
}

function views(count: number, pathnames?: string[]): void {
  const list = Array.from({ length: count }, (_, index) => ({
    location: { pathname: pathnames?.[index] ?? '/popup.html' }
  }));
  replace(globalThis, 'chrome', { extension: { getViews: () => list } });
}

function locationPath(pathname: unknown): void {
  replace(globalThis, 'location', { pathname });
}

describe('wasmStartupEvidence', () => {
  it('adds nothing for a failure that is not a WebAssembly trap', () => {
    const memory = growingMemory();
    isolated(memory);
    views(1);
    locationPath('/popup.html');
    for (const failure of [
      new Error('unreachable'),
      new RangeError('Maximum memory size exceeded'),
      workerTrap(),
      { name: 'RuntimeError', message: 'unreachable' },
      'unreachable',
      null
    ]) {
      expect(wasmStartupEvidence(failure)).toEqual({});
    }
    expect(memory).not.toHaveBeenCalled();
  });

  it('recognizes worker-deserialized RuntimeError only when fromWorker is enabled', () => {
    const memory = growingMemory();
    isolated(memory);
    views(2, ['/sidepanel.html', '/offscreen.html']);
    locationPath('/sidepanel.html');

    expect(wasmStartupEvidence(workerTrap(), { fromWorker: false })).toEqual({});
    expect(wasmStartupEvidence(new Error('unreachable'), { fromWorker: true })).toEqual({});
    expect(wasmStartupEvidence({ name: 'RuntimeError', message: 'unreachable' }, { fromWorker: true })).toEqual({});
    expect(memory).not.toHaveBeenCalled();

    const error = workerTrap();
    expect(wasmStartupEvidence(error, { fromWorker: true })).toEqual({
      sharedMemoryProbe: 'grew',
      nonSharedMemoryProbe: 'grew',
      sharedSmallMemoryProbe: 'grew',
      extensionViews: '2-3',
      currentExtensionView: 'sidepanel',
      offscreenViewOpen: 'yes'
    });
    expect(wasmStartupEvidence(error, { fromWorker: true })).toEqual({});
    expect(memory).toHaveBeenCalledTimes(3);
  });

  it('probes shared, non-shared, and smaller shared memories in order', () => {
    const grow = jest.fn(() => 1);
    const memory = jest.fn(() => ({ grow }));
    isolated(memory);
    views(1);
    locationPath('/popup.html');
    expect(wasmStartupEvidence(trap())).toEqual({
      sharedMemoryProbe: 'grew',
      nonSharedMemoryProbe: 'grew',
      sharedSmallMemoryProbe: 'grew',
      extensionViews: '1',
      currentExtensionView: 'popup',
      offscreenViewOpen: 'no'
    });
    expect(memory.mock.calls).toEqual([
      [{ initial: 1, maximum: 65536, shared: true }],
      [{ initial: 1, maximum: 65536 }],
      [{ initial: 1, maximum: 256, shared: true }]
    ]);
    expect(grow.mock.calls).toEqual([[1], [1], [1]]);
  });

  it('reports refused independently for each memory shape', () => {
    isolated(
      jest.fn((descriptor: WebAssembly.MemoryDescriptor) => ({
        grow: () => {
          if (descriptor.shared && descriptor.maximum === 65536) {
            throw new RangeError('WebAssembly.Memory.grow(): Maximum memory size exceeded');
          }
          return 1;
        }
      }))
    );
    views(1);
    locationPath('/popup.html');
    expect(wasmStartupEvidence(trap())).toMatchObject({
      sharedMemoryProbe: 'refused',
      nonSharedMemoryProbe: 'grew',
      sharedSmallMemoryProbe: 'grew'
    });

    isolated(
      jest.fn((descriptor: WebAssembly.MemoryDescriptor) => ({
        grow: () => {
          if (!descriptor.shared) {
            throw new RangeError('non-shared refused');
          }
          if (descriptor.maximum === 256) {
            throw new RangeError('small shared refused');
          }
          return 1;
        }
      }))
    );
    expect(wasmStartupEvidence(trap())).toMatchObject({
      sharedMemoryProbe: 'grew',
      nonSharedMemoryProbe: 'refused',
      sharedSmallMemoryProbe: 'refused'
    });
  });

  it('reports shared probes unavailable without SharedArrayBuffer while still probing non-shared memory', () => {
    const memory = growingMemory();
    isolated(memory);
    views(1);
    locationPath('/popup.html');
    replace(globalThis, 'SharedArrayBuffer', undefined);
    expect(wasmStartupEvidence(trap())).toMatchObject({
      sharedMemoryProbe: 'unavailable',
      nonSharedMemoryProbe: 'grew',
      sharedSmallMemoryProbe: 'unavailable'
    });
    expect(memory.mock.calls).toEqual([[{ initial: 1, maximum: 65536 }]]);
  });

  it.each([
    new TypeError('WebAssembly.Memory(): shared memory is not supported'),
    new RangeError('WebAssembly.Memory(): could not allocate memory')
  ])('reports all memory probes unavailable when memory cannot be built at all: %s', failure => {
    isolated(
      jest.fn(() => {
        throw failure;
      })
    );
    views(1);
    locationPath('/popup.html');
    expect(wasmStartupEvidence(trap())).toMatchObject({
      sharedMemoryProbe: 'unavailable',
      nonSharedMemoryProbe: 'unavailable',
      sharedSmallMemoryProbe: 'unavailable'
    });
  });

  it('does not probe shared memories outside a cross-origin isolated realm', () => {
    const memory = growingMemory();
    replace(WebAssembly, 'Memory', memory);
    views(1);
    locationPath('/popup.html');
    for (const isolation of [false, undefined]) {
      replace(globalThis, 'crossOriginIsolated', isolation);
      expect(wasmStartupEvidence(trap())).toMatchObject({
        sharedMemoryProbe: 'unavailable',
        nonSharedMemoryProbe: 'grew',
        sharedSmallMemoryProbe: 'unavailable'
      });
    }
    expect(memory.mock.calls).toEqual([[{ initial: 1, maximum: 65536 }], [{ initial: 1, maximum: 65536 }]]);
  });

  it.each([
    [1, '1'],
    [2, '2-3'],
    [3, '2-3'],
    [4, '4+'],
    [9, '4+'],
    [0, 'unavailable']
  ])('buckets %i extension views as %s', (count, bucket) => {
    isolated(growingMemory());
    views(count);
    locationPath('/popup.html');
    expect(wasmStartupEvidence(trap()).extensionViews).toBe(bucket);
  });

  it.each([
    ['/popup.html', 'popup'],
    ['/sidepanel.html', 'sidepanel'],
    ['/fullpage.html', 'fullpage'],
    ['/confirm.html', 'confirm'],
    ['/options.html', 'options'],
    ['/offscreen.html', 'offscreen'],
    ['/other.html', 'other'],
    ['/__proto__', 'other'],
    ['', 'unavailable'],
    [undefined, 'unavailable']
  ])('maps current extension pathname %s to %s', (pathname, expected) => {
    isolated(growingMemory());
    views(1);
    locationPath(pathname);
    expect(wasmStartupEvidence(trap()).currentExtensionView).toBe(expected);
  });

  it('reports whether the offscreen view is open without leaking pathnames', () => {
    isolated(growingMemory());
    locationPath('/popup.html');

    views(2, ['/popup.html', '/offscreen.html']);
    expect(wasmStartupEvidence(trap()).offscreenViewOpen).toBe('yes');

    views(2, ['/popup.html', '/sidepanel.html']);
    expect(wasmStartupEvidence(trap()).offscreenViewOpen).toBe('no');

    views(0);
    expect(wasmStartupEvidence(trap()).offscreenViewOpen).toBe('unavailable');

    const throwingView = {
      get location() {
        throw new Error('cross-origin view');
      }
    };
    replace(globalThis, 'chrome', {
      extension: { getViews: () => [throwingView, { location: { pathname: '/offscreen.html' } }] }
    });
    expect(wasmStartupEvidence(trap()).offscreenViewOpen).toBe('yes');

    replace(globalThis, 'chrome', {
      extension: { getViews: () => [throwingView, { location: { pathname: '/popup.html' } }] }
    });
    expect(wasmStartupEvidence(trap()).offscreenViewOpen).toBe('unavailable');

    replace(globalThis, 'chrome', { extension: { getViews: () => [{ location: {} }] } });
    expect(wasmStartupEvidence(trap()).offscreenViewOpen).toBe('unavailable');
  });

  it('reports the views as unavailable without the extension API, or when it throws', () => {
    isolated(growingMemory());
    locationPath('/popup.html');
    replace(globalThis, 'chrome', {
      extension: {
        getViews: () => {
          throw new Error('getViews is not available in this context');
        }
      }
    });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'popup',
      offscreenViewOpen: 'unavailable'
    });
    replace(globalThis, 'chrome', { extension: { getViews: undefined } });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'unavailable',
      offscreenViewOpen: 'unavailable'
    });
    replace(globalThis, 'chrome', { extension: undefined });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'unavailable',
      offscreenViewOpen: 'unavailable'
    });
    replace(globalThis, 'chrome', undefined);
    expect(wasmStartupEvidence(trap())).toEqual({
      sharedMemoryProbe: 'grew',
      nonSharedMemoryProbe: 'grew',
      sharedSmallMemoryProbe: 'grew',
      extensionViews: 'unavailable',
      currentExtensionView: 'unavailable',
      offscreenViewOpen: 'unavailable'
    });
  });

  it('reports offscreen and extension views without chrome.extension.getViews while rejecting service worker and web origins', () => {
    isolated(growingMemory());

    replace(globalThis, 'chrome', { runtime: { id: 'ext-id' } });
    replace(globalThis, 'location', { protocol: 'chrome-extension:', pathname: '/offscreen.html' });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'offscreen',
      offscreenViewOpen: 'yes'
    });

    replace(globalThis, 'chrome', undefined);
    replace(globalThis, 'location', { protocol: 'chrome-extension:', pathname: '/offscreen.html' });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'offscreen',
      offscreenViewOpen: 'yes'
    });

    replace(globalThis, 'location', { protocol: 'moz-extension:', pathname: '/popup.html' });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'popup',
      offscreenViewOpen: 'unavailable'
    });

    replace(globalThis, 'location', { protocol: 'safari-web-extension:', pathname: '/sidepanel.html' });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'sidepanel',
      offscreenViewOpen: 'unavailable'
    });

    replace(globalThis, 'chrome', { runtime: { id: 'ext-id' } });
    replace(globalThis, 'location', { pathname: '/popup.html' });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'popup',
      offscreenViewOpen: 'unavailable'
    });

    replace(globalThis, 'chrome', undefined);
    replace(globalThis, 'browser', { runtime: { id: 'ext-id' } });
    replace(globalThis, 'location', { pathname: '/popup.html' });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'popup',
      offscreenViewOpen: 'unavailable'
    });
    replace(globalThis, 'browser', undefined);

    replace(globalThis, 'chrome', { runtime: { id: 'ext-id' } });
    replace(globalThis, 'location', { protocol: 'https:', pathname: '/popup.html' });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'unavailable',
      offscreenViewOpen: 'unavailable'
    });

    replace(globalThis, 'location', { protocol: 'chrome-extension:', pathname: '/background.js' });
    expect(wasmStartupEvidence(trap())).toMatchObject({
      extensionViews: 'unavailable',
      currentExtensionView: 'unavailable',
      offscreenViewOpen: 'unavailable'
    });

    for (const protocol of ['moz-extension:', 'safari-web-extension:']) {
      replace(globalThis, 'location', { protocol, pathname: '/_generated_background_page.html' });
      expect(wasmStartupEvidence(trap())).toMatchObject({
        extensionViews: 'unavailable',
        currentExtensionView: 'unavailable',
        offscreenViewOpen: 'unavailable'
      });
    }

    replace(globalThis, 'location', { protocol: 'chrome-extension:', pathname: '/offscreen.html' });
    for (const [getViews, expectedCount] of [
      [
        () => {
          throw new Error('getViews unavailable');
        },
        'unavailable'
      ],
      [() => [], 'unavailable'],
      [() => null, 'unavailable'],
      [() => [{ location: {} }], '1']
    ] as const) {
      replace(globalThis, 'chrome', { extension: { getViews } });
      expect(wasmStartupEvidence(trap())).toMatchObject({
        extensionViews: expectedCount,
        currentExtensionView: 'offscreen',
        offscreenViewOpen: 'yes'
      });
    }
  });

  it('still emits memory and view evidence when worker RuntimeError is checked without WebAssembly global', () => {
    views(1, ['/confirm.html']);
    locationPath('/confirm.html');
    replace(globalThis, 'WebAssembly', undefined);
    expect(wasmStartupEvidence(workerTrap(), { fromWorker: true })).toEqual({
      sharedMemoryProbe: 'unavailable',
      nonSharedMemoryProbe: 'unavailable',
      sharedSmallMemoryProbe: 'unavailable',
      extensionViews: '1',
      currentExtensionView: 'confirm',
      offscreenViewOpen: 'no'
    });
  });

  it('probes once per failure, since the SDK hands every caller the same rejected start', () => {
    const memory = growingMemory();
    isolated(memory);
    views(2, ['/popup.html', '/sidepanel.html']);
    locationPath('/popup.html');
    const failure = trap();
    expect(wasmStartupEvidence(failure)).toEqual({
      sharedMemoryProbe: 'grew',
      nonSharedMemoryProbe: 'grew',
      sharedSmallMemoryProbe: 'grew',
      extensionViews: '2-3',
      currentExtensionView: 'popup',
      offscreenViewOpen: 'no'
    });
    expect(wasmStartupEvidence(failure)).toEqual({});
    expect(memory).toHaveBeenCalledTimes(3);
  });

  it('cannot throw for a failure that rejects instanceof checks', () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('hostile object');
        }
      }
    );
    expect(wasmStartupEvidence(hostile)).toEqual({});
  });
});
