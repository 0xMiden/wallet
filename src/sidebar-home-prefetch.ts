import {
  readSidebarHomeModel,
  type SidebarHomeLogos,
  type SidebarHomeModel,
  type SidebarHomeStrips
} from 'lib/extension/sidebar-home-cache';
import { renderSidebarVisual } from 'lib/extension/sidebar-home-visual';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

interface PaintLifecycle {
  bindRemove: (fn: (clearWarm: boolean) => void) => void;
  cleanupListeners: () => void;
  isFinished: () => boolean;
  markFinished: () => void;
}

function clearWarmLogos() {
  delete window.sidebarWarmLogos;
  window.dispatchEvent(new Event('sidebar-warm-logos-cleared'));
}

function disconnectPort(port: chrome.runtime.Port) {
  try {
    port.disconnect?.();
  } catch {
    // Ignore already-closed ports.
  }
}

function waitForLocalImagesDecoded(
  container: ParentNode,
  origin: string,
  onDone: () => void,
  registerTimer: (id: number) => void
): boolean {
  const pendingImages = Array.from(container.querySelectorAll<HTMLImageElement>('img[src]')).filter(img => {
    const src = img.getAttribute('src') ?? '';
    const isLocalOrInline =
      src.startsWith('data:') ||
      (src.startsWith('/') && !src.startsWith('//')) ||
      (Boolean(origin) && src.startsWith(origin));
    return isLocalOrInline && !(img.complete && img.naturalWidth > 0) && typeof img.decode === 'function';
  });
  if (pendingImages.length === 0) return false;
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    onDone();
  };
  registerTimer(window.setTimeout(finish, 150));
  const safeDecode = (img: HTMLImageElement) => {
    try {
      return Promise.resolve(img.decode());
    } catch (error) {
      return Promise.reject(error);
    }
  };
  void Promise.allSettled(pendingImages.map(safeDecode)).then(finish);
  return true;
}

function paintCachedHome(root: HTMLElement, model: SidebarHomeModel, port: chrome.runtime.Port, life: PaintLifecycle) {
  // A settled render owns the screen if it won the race against the cache.
  if (root.childElementCount) {
    life.markFinished();
    life.cleanupListeners();
    disconnectPort(port);
    return;
  }

  const origin = chrome.runtime.getURL('');
  const visual = renderSidebarVisual(model.visual, origin);
  if (!visual) {
    life.markFinished();
    life.cleanupListeners();
    disconnectPort(port);
    return;
  }

  const page = document.createElement('main');
  page.className = 'h-full bg-app-bg font-inter';
  page.dataset.sidebarCachedHome = '';
  page.inert = true;
  page.appendChild(visual);

  let timer: number | undefined;
  let entryDecodeTimer: number | undefined;
  let decodeTimer: number | undefined;
  let inserted = false;
  let handoffPending = false;
  const onHashChange = () => remove(true);
  const handoffWhenDecoded = () => {
    if (handoffPending || life.isFinished()) return;
    const started = waitForLocalImagesDecoded(
      root,
      origin,
      () => remove(false),
      id => {
        decodeTimer = id;
      }
    );
    if (!started) {
      remove(false);
      return;
    }
    handoffPending = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const observer = new MutationObserver(() => {
    const balance = root.querySelector('[data-testid="balance-card-currency"]');
    const blocked = root.querySelector(
      '#unlock-password, [data-testid="unlock-passcode"], [data-testid="wallet-access-gate"], ' +
        '[data-testid="force-update-gate"], [role="alertdialog"]'
    );
    if (blocked) {
      remove(true);
      return;
    }
    const promptsReady = root.querySelector('[data-sidebar-home-prompts-ready]');
    const cardsPending = root.querySelector('[data-sidebar-home-card-pending]');
    if (balance && promptsReady && !cardsPending) handoffWhenDecoded();
  });
  const remove = (clearWarm: boolean) => {
    if (life.isFinished()) return;
    life.markFinished();
    if (clearWarm) {
      delete window.sidebarWarmStrips;
      clearWarmLogos();
    }
    life.cleanupListeners();
    observer.disconnect();
    if (timer !== undefined) clearTimeout(timer);
    if (entryDecodeTimer !== undefined) clearTimeout(entryDecodeTimer);
    if (decodeTimer !== undefined) clearTimeout(decodeTimer);
    window.removeEventListener('hashchange', onHashChange);
    if (page.isConnected) page.remove();
    root.hidden = false;
    disconnectPort(port);
  };
  life.bindRemove(remove);

  const insert = () => {
    if (inserted || life.isFinished()) return;
    if (root.childElementCount) {
      remove(false);
      return;
    }
    inserted = true;
    if (entryDecodeTimer !== undefined) {
      clearTimeout(entryDecodeTimer);
      entryDecodeTimer = undefined;
    }
    root.hidden = true;
    root.before(page);
    // Fail open to the normal UI if its error or loading state has no transition marker.
    timer = window.setTimeout(() => remove(true), 3000);
    markSidebarStartup('cached-home-inserted');
  };

  try {
    if (model.strips) {
      window.sidebarWarmStrips = {
        accountId: model.accountId,
        networkName: model.networkName,
        strips: model.strips
      };
    }
    if (model.logos) {
      window.sidebarWarmLogos = {
        accountId: model.accountId,
        networkName: model.networkName,
        logos: model.logos
      };
    }
    observer.observe(root, { childList: true, subtree: true });

    if (model.networkName) document.documentElement.dataset.network = model.networkName;
    window.addEventListener('hashchange', onHashChange, { once: true });
    const awaitingEntryDecode = waitForLocalImagesDecoded(
      page,
      origin,
      () => {
        try {
          insert();
        } catch {
          remove(true);
          markSidebarStartup('home-cache-read-refused');
        }
      },
      id => {
        entryDecodeTimer = id;
      }
    );
    if (!awaitingEntryDecode) insert();
  } catch (error) {
    remove(true);
    throw error;
  }
}

declare global {
  interface Window {
    sidebarHomeRequest?: Promise<{ port: chrome.runtime.Port; model: unknown }>;
    sidebarHomeReady?: Promise<void>;
    sidebarWarmStrips?: {
      accountId: string;
      networkName?: string;
      strips: SidebarHomeStrips;
    };
    sidebarWarmLogos?: {
      accountId: string;
      networkName?: string;
      logos: SidebarHomeLogos;
    };
  }
}

function sidebarRoot() {
  const root = document.getElementById('root');
  if (root || document.readyState !== 'loading') return Promise.resolve(root);
  return new Promise<HTMLElement | null>(resolve => {
    const finish = (element: HTMLElement | null) => {
      observer.disconnect();
      document.removeEventListener('DOMContentLoaded', afterParsing);
      resolve(element);
    };
    const afterParsing = () => finish(document.getElementById('root'));
    const observer = new MutationObserver(() => {
      const element = document.getElementById('root');
      if (element) finish(element);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', afterParsing, { once: true });
  });
}

async function prefetchHome() {
  const { sidebarHomeRequest } = window;
  delete window.sidebarHomeRequest;
  if (!sidebarHomeRequest) return;

  const response = await sidebarHomeRequest;
  let finished = false;
  let activeRemove: ((clearWarm: boolean) => void) | null = null;
  const handleInvalidation = () => {
    if (finished) return;
    if (activeRemove) {
      activeRemove(true);
      return;
    }
    finished = true;
    delete window.sidebarWarmStrips;
    clearWarmLogos();
  };
  const onPortMessage = (message: unknown) => {
    if (message === null) handleInvalidation();
  };
  const onPortDisconnect = () => handleInvalidation();
  const cleanupListeners = () => {
    response.port.onMessage?.removeListener?.(onPortMessage);
    response.port.onDisconnect?.removeListener?.(onPortDisconnect);
  };
  response.port.onMessage?.addListener?.(onPortMessage);
  response.port.onDisconnect?.addListener?.(onPortDisconnect);

  const root = response.model ? await sidebarRoot() : null;
  const model = readSidebarHomeModel(response.model);
  markSidebarStartup(model ? 'home-cache-hit' : 'home-cache-miss');
  const { hash } = window.location;
  const abort = () => {
    finished = true;
    delete window.sidebarWarmStrips;
    clearWarmLogos();
    cleanupListeners();
    disconnectPort(response.port);
  };
  if (finished || !root || !model || (hash && hash !== '#/')) {
    abort();
    return;
  }
  try {
    paintCachedHome(root, model, response.port, {
      bindRemove: fn => {
        activeRemove = fn;
      },
      cleanupListeners,
      isFinished: () => finished,
      markFinished: () => {
        finished = true;
      }
    });
  } catch (error) {
    if (!finished) abort();
    throw error;
  }
}

if (window.sidebarHomeRequest) {
  markSidebarStartup('home-cache-bootstrap');
  window.sidebarHomeReady = prefetchHome().catch(() => markSidebarStartup('home-cache-read-refused'));
}
