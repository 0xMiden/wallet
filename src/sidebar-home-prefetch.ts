import './main.css';

import { readSidebarHomeModel, SIDEBAR_HOME_PORT, type SidebarHomeModel } from 'lib/extension/sidebar-home-cache';
import { renderSidebarVisual } from 'lib/extension/sidebar-home-visual';
import { WALLET_AUTOLOCK_TIME, WALLET_LAST_PAGE_CLOSURE_KEY } from 'lib/fixed-times';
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
    if (balance || blocked) {
      remove();
      port.disconnect();
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  port.onMessage.addListener(message => {
    if (message === null) remove();
  });
  port.onDisconnect.addListener(remove);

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

function loadSidebarStyles() {
  return Promise.all(
    Array.from(document.querySelectorAll<HTMLLinkElement>('link[data-sidebar-style]'), link =>
      new Promise<void>((resolve, reject) => {
        link.addEventListener('load', () => resolve(), { once: true });
        link.addEventListener('error', () => reject(new Error('Could not load sidebar styles')), { once: true });
        link.rel = 'stylesheet';
      })
    )
  );
}

async function prefetchHome(styles: Promise<unknown>) {
  const root = document.getElementById('root');
  if (!root || (location.hash && location.hash !== '#/')) return;

  const stored = await chrome.storage.local.get(WALLET_LAST_PAGE_CLOSURE_KEY);
  const age = Date.now() - Number(stored[WALLET_LAST_PAGE_CLOSURE_KEY]);
  if (!Number.isFinite(age) || age < 0 || age >= WALLET_AUTOLOCK_TIME) return;

  markSidebarStartup('home-cache-read-request');
  const port = chrome.runtime.connect({ name: SIDEBAR_HOME_PORT });
  port.onDisconnect.addListener(() => void chrome.runtime.lastError);
  const onRead = (message: unknown) => {
    port.onMessage.removeListener(onRead);
    const model = readSidebarHomeModel(message);
    markSidebarStartup(model ? 'home-cache-hit' : 'home-cache-miss');
    if (!model) {
      port.disconnect();
      return;
    }

    let invalidated = false;
    port.onDisconnect.addListener(() => {
      invalidated = true;
    });
    port.onMessage.addListener(response => {
      if (response === null) invalidated = true;
    });
    void styles.then(
      () => {
        if (!invalidated) paintCachedHome(root, model, port);
        else port.disconnect();
      },
      () => port.disconnect()
    );
  };
  port.onMessage.addListener(onRead);
  port.postMessage('read');
}

markSidebarStartup('home-cache-bootstrap');
const styles = loadSidebarStyles();
void styles.catch(() => markSidebarStartup('sidebar-styles-error'));
void prefetchHome(styles).catch(() => markSidebarStartup('home-cache-read-refused'));
void import('./sidepanel');
