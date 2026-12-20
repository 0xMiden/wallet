/**
 * What a crash report adds when the SDK's WebAssembly traps while starting, as fixed values only.
 *
 * The trap is the first allocation of a fresh shared memory failing to grow (BREAD-WALLET-1). Whether any new shared
 * memory can still grow, and how many of the extension's documents hold an instance, tell the wallet's own instances
 * exhausting the process apart from a platform limit and from a device out of memory. Import-free, so every realm
 * that starts the SDK can load it.
 */
export const SHARED_MEMORY_PROBES = ['grew', 'refused', 'unavailable'] as const;
export const NON_SHARED_MEMORY_PROBES = ['grew', 'refused', 'unavailable'] as const;
export const SHARED_SMALL_MEMORY_PROBES = ['grew', 'refused', 'unavailable'] as const;
export const EXTENSION_VIEW_COUNTS = ['1', '2-3', '4+', 'unavailable'] as const;
export const EXTENSION_VIEW_NAMES = [
  'popup',
  'sidepanel',
  'fullpage',
  'confirm',
  'options',
  'offscreen',
  'other',
  'unavailable'
] as const;
export const OFFSCREEN_VIEW_STATES = ['yes', 'no', 'unavailable'] as const;

type MemoryProbe = (typeof SHARED_MEMORY_PROBES)[number];
type ExtensionViewName = (typeof EXTENSION_VIEW_NAMES)[number];
type OffscreenViewState = (typeof OFFSCREEN_VIEW_STATES)[number];

export type WasmStartupEvidence = {
  sharedMemoryProbe?: MemoryProbe;
  nonSharedMemoryProbe?: (typeof NON_SHARED_MEMORY_PROBES)[number];
  sharedSmallMemoryProbe?: (typeof SHARED_SMALL_MEMORY_PROBES)[number];
  extensionViews?: (typeof EXTENSION_VIEW_COUNTS)[number];
  currentExtensionView?: ExtensionViewName;
  offscreenViewOpen?: OffscreenViewState;
};

export type WasmStartupEvidenceOptions = {
  /** True only when catching a rejection from a worker-backed SDK call that deserializes RuntimeError as Error. */
  fromWorker?: boolean;
};

const EXTENSION_VIEW_PATHNAMES = new Map<string, ExtensionViewName>([
  ['/popup.html', 'popup'],
  ['/sidepanel.html', 'sidepanel'],
  ['/fullpage.html', 'fullpage'],
  ['/confirm.html', 'confirm'],
  ['/options.html', 'options'],
  ['/offscreen.html', 'offscreen']
]);

// The SDK keeps its failed start, so every later caller catches the same error object.
const probed = new WeakSet<object>();

function isWasmStartupTrap(error: unknown, fromWorker: boolean): error is Error {
  if (typeof WebAssembly !== 'undefined' && error instanceof WebAssembly.RuntimeError) return true;
  // @miden-sdk/miden-sdk's worker deserializeError reconstructs RuntimeError as new Error(msg) with name='RuntimeError'.
  return fromWorker && error instanceof Error && error.name === 'RuntimeError';
}

function probeMemory(descriptor: WebAssembly.MemoryDescriptor): MemoryProbe {
  let memory: WebAssembly.Memory;
  try {
    if (descriptor.shared && (globalThis.crossOriginIsolated !== true || typeof SharedArrayBuffer !== 'function')) {
      return 'unavailable';
    }
    memory = new WebAssembly.Memory(descriptor);
  } catch {
    // Not one this realm can build at all, so it says nothing about a grow.
    return 'unavailable';
  }
  try {
    memory.grow(1);
    return 'grew';
  } catch {
    return 'refused';
  }
}

function readOffscreenViewOpen(views: readonly unknown[]): OffscreenViewState {
  try {
    if (views.length === 0) return 'unavailable';
    let unreadable = false;
    for (const view of views) {
      try {
        if (typeof view !== 'object' || view === null) {
          unreadable = true;
          continue;
        }
        const pathname: unknown = (view as { location?: { pathname?: unknown } }).location?.pathname;
        if (typeof pathname !== 'string') {
          unreadable = true;
          continue;
        }
        if (pathname === '/offscreen.html') return 'yes';
      } catch {
        unreadable = true;
      }
    }
    return unreadable ? 'unavailable' : 'no';
  } catch {
    return 'unavailable';
  }
}

function isExtensionContext(): boolean {
  if (typeof chrome !== 'undefined' && typeof chrome.extension?.getViews === 'function') return true;
  const protocol: unknown = globalThis.location?.protocol;
  if (typeof protocol === 'string' && protocol.length > 0) {
    return protocol === 'chrome-extension:' || protocol === 'moz-extension:' || protocol === 'safari-web-extension:';
  }
  if (typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id)) return true;
  if (!('browser' in globalThis) || typeof globalThis.browser !== 'object' || globalThis.browser === null) {
    return false;
  }
  const runtime: unknown = 'runtime' in globalThis.browser ? globalThis.browser.runtime : undefined;
  return typeof runtime === 'object' && runtime !== null && 'id' in runtime && Boolean(runtime.id);
}

function inspectExtensionViews(
  currentExtensionView: ExtensionViewName
): Pick<WasmStartupEvidence, 'extensionViews' | 'offscreenViewOpen'> {
  const fallbackOffscreen: OffscreenViewState = currentExtensionView === 'offscreen' ? 'yes' : 'unavailable';
  try {
    if (typeof chrome === 'undefined' || typeof chrome.extension?.getViews !== 'function') {
      return { extensionViews: 'unavailable', offscreenViewOpen: fallbackOffscreen };
    }
    // Every page of this extension, the offscreen document included (Chrome 153).
    const views: unknown = chrome.extension.getViews();
    if (!Array.isArray(views)) {
      return { extensionViews: 'unavailable', offscreenViewOpen: fallbackOffscreen };
    }
    const count = views.length;
    const extensionViews: (typeof EXTENSION_VIEW_COUNTS)[number] =
      count >= 4 ? '4+' : count >= 2 ? '2-3' : count === 1 ? '1' : 'unavailable';
    const observed = readOffscreenViewOpen(views);
    return {
      extensionViews,
      offscreenViewOpen: observed === 'yes' || fallbackOffscreen === 'yes' ? 'yes' : observed
    };
  } catch {
    return { extensionViews: 'unavailable', offscreenViewOpen: fallbackOffscreen };
  }
}

function readCurrentExtensionView(): ExtensionViewName {
  try {
    if (!isExtensionContext()) return 'unavailable';
    const pathname: unknown = globalThis.location?.pathname;
    if (typeof pathname !== 'string' || pathname.length === 0 || pathname === '/background.js') return 'unavailable';
    return EXTENSION_VIEW_PATHNAMES.get(pathname) ?? 'other';
  } catch {
    return 'unavailable';
  }
}

export function wasmStartupEvidence(error: unknown, options?: WasmStartupEvidenceOptions): WasmStartupEvidence {
  try {
    if (!isWasmStartupTrap(error, options?.fromWorker === true) || probed.has(error)) return {};
    probed.add(error);
    // Probe the SDK's full shared-memory shape first so existing sharedMemoryProbe semantics stay untouched.
    const sharedMemoryProbe = probeMemory({ initial: 1, maximum: 65536, shared: true });
    const nonSharedMemoryProbe = probeMemory({ initial: 1, maximum: 65536 });
    const sharedSmallMemoryProbe = probeMemory({ initial: 1, maximum: 256, shared: true });
    const currentExtensionView = readCurrentExtensionView();
    const { extensionViews, offscreenViewOpen } = inspectExtensionViews(currentExtensionView);
    return {
      sharedMemoryProbe,
      nonSharedMemoryProbe,
      sharedSmallMemoryProbe,
      extensionViews,
      currentExtensionView,
      offscreenViewOpen
    };
  } catch {
    return {};
  }
}
