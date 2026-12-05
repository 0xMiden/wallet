import { readSidebarHomeModel, type SidebarHomeModel } from 'lib/extension/sidebar-home-cache';
import { renderSidebarVisual } from 'lib/extension/sidebar-home-visual';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

function paintCachedHome(root: HTMLElement, model: SidebarHomeModel, port: chrome.runtime.Port) {
  // A settled render owns the screen if it won the race against the cache.
  if (root.childElementCount) {
    port.disconnect();
    return;
  }

  const prepared = document.querySelector<HTMLElement>('[data-sidebar-navigation-home]');
  const page = prepared ?? document.createElement('main');
  if (!prepared) {
    const visual = renderSidebarVisual(model.visual, chrome.runtime.getURL(''));
    if (!visual) {
      port.disconnect();
      return;
    }
    page.className = 'h-full bg-app-bg font-inter';
    page.dataset.sidebarCachedHome = '';
    page.inert = true;
    page.appendChild(visual);
  } else {
    markSidebarStartup('worker-parsed-mock-home');
  }

  let timer: number;
  const remove = () => {
    if (!page.isConnected) return;
    observer.disconnect();
    clearTimeout(timer);
    window.removeEventListener('hashchange', remove);
    page.remove();
    root.hidden = false;
  };
  const observer = new MutationObserver(() => {
    const balance = root.querySelector('[data-testid="balance-card-currency"]');
    const blocked = root.querySelector(
      '#unlock-password, [data-testid="unlock-passcode"], [data-testid="wallet-access-gate"], ' +
        '[data-testid="force-update-gate"], [role="alertdialog"]'
    );
    const promptsReady = root.querySelector('[data-sidebar-home-prompts-ready]');
    if (blocked || (balance && promptsReady)) {
      remove();
      port.disconnect();
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  port.onMessage.addListener(message => {
    if (message === null) remove();
  });
  port.onDisconnect.addListener(remove);

  if (model.networkName) document.documentElement.dataset.network = model.networkName;
  root.hidden = true;
  if (!prepared) root.before(page);
  else {
    page.hidden = false;
    markSidebarStartup('worker-authorized-mock-home-reveal');
  }
  window.addEventListener('hashchange', remove, { once: true });
  // Fail open to the normal UI if its error or loading state has no transition marker.
  timer = window.setTimeout(() => {
    remove();
    port.disconnect();
  }, 3000);
  markSidebarStartup('cached-home-inserted');
}

declare global {
  interface Window {
    sidebarHomeRequest?: Promise<{ port: chrome.runtime.Port; model: unknown; confirmed: Promise<void> }>;
    sidebarHomeReady?: Promise<void>;
    mockSidebarHomeRevealed?: Promise<boolean>;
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
  const prepared = document.querySelector('[data-sidebar-navigation-home]');
  if (prepared && !(await window.mockSidebarHomeRevealed)) {
    prepared.remove();
    await response.confirmed;
  }
  const model = readSidebarHomeModel(response.model);
  markSidebarStartup(model ? 'home-cache-hit' : 'home-cache-miss');
  if (!root || !model || (location.hash && location.hash !== '#/')) {
    document.querySelector('[data-sidebar-navigation-home]')?.remove();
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
