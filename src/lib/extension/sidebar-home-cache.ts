import type { SidebarVisual } from './sidebar-home-visual';

export const SIDEBAR_HOME_PORT = 'sidebar-home';
const SIDEBAR_HOME_READER_PORT = 'sidebar-home-read';

export interface SidebarHomeModel {
  accountId: string;
  visual: SidebarVisual;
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
  const { accountId, visual } = model;
  if (typeof accountId !== 'string' || !accountId || accountId.length > 256 || !visual || typeof visual !== 'object') {
    return null;
  }
  return {
    accountId,
    visual: visual as SidebarVisual,
    ...(typeof model.networkName === 'string' && /^(mainnet|testnet|devnet|localnet)$/.test(model.networkName)
      ? { networkName: model.networkName }
      : {})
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

  async function readSnapshot(connectedGeneration: number, connectedScope: SidebarHomeScope | null) {
    const allowed = await canRead().catch(() => false);
    const scope = allowed && generation === connectedGeneration ? getScope() : null;
    const matches = sameScope(connectedScope, scope) && sameScope(cached?.scope, scope);
    return matches && cached ? { ...cached.model, networkName: scope?.networkName } : null;
  }

  chrome.runtime.onConnect.addListener(async port => {
    const reading = port.name === SIDEBAR_HOME_READER_PORT;
    if (
      (!reading && port.name !== SIDEBAR_HOME_PORT) ||
      !chrome.runtime.id ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL('sidepanel.html')
    ) {
      return;
    }

    const connectedGeneration = generation;
    const connectedScope = getScope();
    if (reading) {
      readers.add(port);
      port.onDisconnect.addListener(() => readers.delete(port));
      const model = await readSnapshot(connectedGeneration, connectedScope);
      if (!readers.has(port)) return;
      const stillCurrent = generation === connectedGeneration && sameScope(connectedScope, getScope());
      port.postMessage(stillCurrent ? model : null);
      return;
    }

    port.onMessage.addListener((message: unknown) => {
      const scope = generation === connectedGeneration ? getScope() : null;
      if (!scope || !sameScope(connectedScope, scope)) return;
      const model = readSidebarHomeModel(message);
      if (model?.accountId === scope.accountId) cached = { scope, model };
    });
  });

  return async () => {
    const openedGeneration = generation;
    const openedScope = getScope();
    const model = await readSnapshot(openedGeneration, openedScope);
    return () => (generation === openedGeneration && sameScope(openedScope, getScope()) ? model : null);
  };
}
