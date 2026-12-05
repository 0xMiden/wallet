import './main.css';

import { readSidebarHomeModel, SIDEBAR_HOME_PORT, type SidebarHomeModel } from 'lib/extension/sidebar-home-cache';
import { renderSidebarVisual } from 'lib/extension/sidebar-home-visual';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

const CARD_SURFACES: Record<string, string> = {
  slate: 'bg-card-slate dark:bg-card-slate/50',
  orange: 'bg-card-orange dark:bg-card-orange/50',
  blue: 'bg-card-blue dark:bg-card-blue/50',
  green: 'bg-card-green dark:bg-card-green/50',
  purple: 'bg-card-purple dark:bg-card-purple/50'
};

function element(tag: string, className: string, text?: string, testId?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  if (testId) node.dataset.testid = testId;
  return node;
}

function paintCachedHome(root: HTMLElement, model: SidebarHomeModel, port: chrome.runtime.Port) {
  // A settled render owns the screen if it won the race against the cache.
  if (root.childElementCount) {
    port.disconnect();
    return;
  }

  const visual = model.visual && renderSidebarVisual(model.visual, chrome.runtime.getURL(''));
  const page = element('main', 'h-full bg-app-bg font-inter', undefined, visual ? undefined : 'explore-page');
  page.dataset.sidebarCachedHome = '';
  if (visual) {
    page.appendChild(visual);
    page.inert = true;
  } else {
    page.classList.add('px-4', 'pt-3');
    const card = element(
      'div',
      'w-full overflow-hidden rounded-lg-token text-surface-balance-fg ' + CARD_SURFACES[model.cardColor]
    );
    const body = element('div', 'px-5 pt-6 pb-5');
    const total = element('div', 'min-w-0 text-value', model.totalLabel);
    const amount = element('div', 'mt-2 flex items-baseline gap-1.5 leading-none');
    amount.append(
      element('span', 'text-display whitespace-nowrap', model.balance),
      element('span', 'shrink-0 text-entry-unit', model.currency, 'balance-card-currency')
    );
    const footer = element(
      'div',
      'flex min-h-11 items-center justify-between gap-3 bg-surface-balance-footer px-5'
    );
    footer.append(
      element('span', 'min-w-0 truncate text-caption-heading font-bold', model.accountName),
      element('span', 'text-caption-heading', model.accountLabel, 'balance-card-copy-address')
    );
    body.append(total, amount);
    card.append(body, footer);
    page.append(card);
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
    const promptsReady = !visual || root.querySelector('[data-sidebar-home-prompts-ready]');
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
  .then(() => {
    if (!document.querySelector('[data-sidebar-cached-home]')) return;
    // Give the cached view a frame before importing the live app.
    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        cancelAnimationFrame(frame);
        resolve();
      };
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(done);
      });
      const timer = window.setTimeout(done, 200);
    });
  })
  .then(() => {
    markSidebarStartup('live-app-import');
    return import('./sidepanel');
  });
