import type { SidebarVisual } from './sidebar-home-visual';

export const SIDEBAR_HOME_PORT = 'sidebar-home';

export interface SidebarHomeModel {
  accountId: string;
  accountName: string;
  accountLabel: string;
  balance: string;
  currency: string;
  totalLabel: string;
  cardColor: string;
  visual?: SidebarVisual;
  networkName?: string;
}

interface SidebarHomeScope {
  accountId: string;
  session: object;
  network: string;
  networkName?: string;
}

export function readSidebarHomeModel(value: unknown): SidebarHomeModel | null {
  if (!value || typeof value !== 'object') return null;
  const model = value as Record<keyof SidebarHomeModel, unknown>;
  const { accountId, accountName, accountLabel, balance, currency, totalLabel, cardColor } = model;
  if (
    typeof accountId !== 'string' ||
    typeof accountName !== 'string' ||
    typeof accountLabel !== 'string' ||
    typeof balance !== 'string' ||
    typeof currency !== 'string' ||
    typeof totalLabel !== 'string' ||
    typeof cardColor !== 'string' ||
    !accountId ||
    !accountLabel ||
    !balance ||
    !currency ||
    !totalLabel ||
    !/^(slate|orange|blue|green|purple)$/.test(cardColor)
  ) {
    return null;
  }
  if ([accountId, accountName, accountLabel, balance, currency, totalLabel].some(field => field.length > 256)) return null;
  const visual = model.visual;
  return {
    accountId,
    accountName,
    accountLabel,
    balance,
    currency,
    totalLabel,
    cardColor,
    ...(typeof model.networkName === 'string' && /^(mainnet|testnet|devnet|localnet)$/.test(model.networkName)
      ? { networkName: model.networkName }
      : {}),
    ...(visual && typeof visual === 'object' ? { visual: visual as SidebarVisual } : {})
  };
}

function sameScope(a: SidebarHomeScope | null | undefined, b: SidebarHomeScope | null): boolean {
  return Boolean(a && b && a.session === b.session && a.accountId === b.accountId && a.network === b.network);
}

export function registerSidebarHomeCache(
  getScope: () => SidebarHomeScope | null,
  subscribeState: (invalidate: () => void) => void,
  canRead: () => Promise<boolean>
) {
  let cached: { scope: SidebarHomeScope; model: SidebarHomeModel } | null = null;
  const readers = new Set<chrome.runtime.Port>();
  let generation = 0;

  subscribeState(() => {
    generation++;
    cached = null;
    for (const port of readers) {
      try {
        port.postMessage(null);
      } catch {
        readers.delete(port);
      }
    }
  });

  chrome.runtime.onConnect.addListener(port => {
    if (
      port.name !== SIDEBAR_HOME_PORT ||
      !chrome.runtime.id ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL('sidepanel.html')
    ) {
      return;
    }

    const connectedGeneration = generation;
    const connectedScope = getScope();
    readers.add(port);
    port.onDisconnect.addListener(() => readers.delete(port));
    port.onMessage.addListener(async (message: unknown) => {
      if (message === 'read') {
        const allowed = await canRead().catch(() => false);
        if (!readers.has(port)) return;
        const scope = allowed && generation === connectedGeneration ? getScope() : null;
        const matches = sameScope(connectedScope, scope) && sameScope(cached?.scope, scope);
        port.postMessage(matches && cached ? { ...cached.model, networkName: scope?.networkName } : null);
        return;
      }
      const scope = generation === connectedGeneration ? getScope() : null;
      if (!scope || !sameScope(connectedScope, scope)) return;
      const model = readSidebarHomeModel(message);
      if (model?.accountId === scope.accountId) cached = { scope, model };
    });
  });
}
