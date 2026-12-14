import { readSidebarHomeModel, type SidebarHomeModel, type SidebarHomeStrips } from 'lib/extension/sidebar-home-cache';
import { renderSidebarVisual } from 'lib/extension/sidebar-home-visual';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

function paintCachedHome(root: HTMLElement, model: SidebarHomeModel, port: chrome.runtime.Port) {
  // A settled render owns the screen if it won the race against the cache.
  if (root.childElementCount) {
    port.disconnect();
    return;
  }

  const visual = renderSidebarVisual(model.visual, chrome.runtime.getURL(''));
  if (!visual) {
    port.disconnect();
    return;
  }

  if (model.strips) {
    window.sidebarWarmStrips = {
      accountId: model.accountId,
      networkName: model.networkName,
      strips: model.strips
    };
  }

  const page = document.createElement('main');
  page.className = 'h-full bg-app-bg font-inter';
  page.dataset.sidebarCachedHome = '';
  page.inert = true;
  page.appendChild(visual);

  let timer: number;
  const remove = () => {
    if (!page.isConnected) return;
    observer.disconnect();
    clearTimeout(timer);
    window.removeEventListener('hashchange', remove);
    page.remove();
    root.hidden = false;
    port.disconnect();
  };
  const observer = new MutationObserver(() => {
    const balance = root.querySelector('[data-testid="balance-card-currency"]');
    const blocked = root.querySelector(
      '#unlock-password, [data-testid="unlock-passcode"], [data-testid="wallet-access-gate"], ' +
        '[data-testid="force-update-gate"], [role="alertdialog"]'
    );
    const promptsReady = root.querySelector('[data-sidebar-home-prompts-ready]');
    const cardsPending = root.querySelector('[data-sidebar-home-card-pending]');
    if (blocked || (balance && promptsReady && !cardsPending)) remove();
  });
  observer.observe(root, { childList: true, subtree: true });
  port.onMessage.addListener(message => {
    if (message === null) {
      delete window.sidebarWarmStrips;
      remove();
    }
  });
  port.onDisconnect.addListener(remove);

  if (model.networkName) document.documentElement.dataset.network = model.networkName;
  root.hidden = true;
  root.before(page);
  window.addEventListener('hashchange', remove, { once: true });
  // Fail open to the normal UI if its error or loading state has no transition marker.
  timer = window.setTimeout(remove, 3000);
  markSidebarStartup('cached-home-inserted');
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
  const root = response.model ? await sidebarRoot() : null;
  const model = readSidebarHomeModel(response.model);
  markSidebarStartup(model ? 'home-cache-hit' : 'home-cache-miss');
  const { hash } = window.location;
  if (!root || !model || (hash && hash !== '#/')) {
    response.port.disconnect();
    return;
  }
  try {
    paintCachedHome(root, model, response.port);
  } catch (error) {
    response.port.disconnect();
    throw error;
  }
}

if (window.sidebarHomeRequest) {
  markSidebarStartup('home-cache-bootstrap');
  window.sidebarHomeReady = prefetchHome().catch(() => markSidebarStartup('home-cache-read-refused'));
}
