import './main.css';

import { readSidebarHomeModel, SIDEBAR_HOME_PORT, type SidebarHomeModel } from 'lib/extension/sidebar-home-cache';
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
  root.before(page);
  window.addEventListener('hashchange', remove, { once: true });
  // Fail open to the normal UI if its error or loading state has no transition marker.
  timer = window.setTimeout(() => {
    remove();
    port.disconnect();
  }, 3000);
  markSidebarStartup('cached-home-inserted');
}

async function prefetchHome() {
  const root = document.getElementById('root');
  if (!root || (location.hash && location.hash !== '#/')) return;

  markSidebarStartup('home-cache-read-request');
  const port = chrome.runtime.connect({ name: SIDEBAR_HOME_PORT });
  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      markSidebarStartup('home-cache-read-timeout');
      port.onMessage.removeListener(onRead);
      port.disconnect();
      resolve();
    }, 100);
    const onRead = (message: unknown) => {
      clearTimeout(timer);
      port.onMessage.removeListener(onRead);
      const model = readSidebarHomeModel(message);
      markSidebarStartup(model ? 'home-cache-hit' : 'home-cache-miss');
      try {
        if (model) paintCachedHome(root, model, port);
        else port.disconnect();
        resolve();
      } catch (error) {
        port.disconnect();
        reject(error);
      }
    };
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      clearTimeout(timer);
      resolve();
    });
    port.onMessage.addListener(onRead);
    port.postMessage('read');
  });
}

markSidebarStartup('home-cache-bootstrap');
// Let the worker see the previous closure timestamp before the normal app updates it.
void prefetchHome()
  .catch(() => markSidebarStartup('home-cache-read-refused'))
  .then(() => import('./sidepanel'));
