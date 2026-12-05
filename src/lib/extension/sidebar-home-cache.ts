export const SIDEBAR_HOME_PORT = 'sidebar-home';

export interface SidebarHomeModel {
  accountId: string;
  accountName: string;
  accountLabel: string;
  balance: string;
  currency: string;
}

interface SidebarHomeScope {
  accountId: string;
  session: object;
  network: string;
}

function readModel(value: unknown): SidebarHomeModel | null {
  if (!value || typeof value !== 'object') return null;
  const model = value as Record<keyof SidebarHomeModel, unknown>;
  const { accountId, accountName, accountLabel, balance, currency } = model;
  if (
    typeof accountId !== 'string' ||
    typeof accountName !== 'string' ||
    typeof accountLabel !== 'string' ||
    typeof balance !== 'string' ||
    typeof currency !== 'string' ||
    !accountId ||
    !accountLabel ||
    !balance ||
    !currency
  ) {
    return null;
  }
  if ([accountId, accountName, accountLabel, balance, currency].some(field => field.length > 256)) return null;
  return { accountId, accountName, accountLabel, balance, currency };
}

export function registerSidebarHomeCache(
  getScope: () => SidebarHomeScope | null,
  subscribeState: (invalidate: () => void) => void,
  canRead: () => Promise<boolean>
) {
  let cached: { scope: SidebarHomeScope; model: SidebarHomeModel } | null = null;
  const readers = new Set<chrome.runtime.Port>();

  subscribeState(() => {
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

    readers.add(port);
    port.onDisconnect.addListener(() => readers.delete(port));
    port.onMessage.addListener(async (message: unknown) => {
      if (message === 'read') {
        const allowed = await canRead().catch(() => false);
        if (!readers.has(port)) return;
        const scope = allowed ? getScope() : null;
        const current = cached?.scope;
        const matches =
          scope &&
          current?.session === scope.session &&
          current.accountId === scope.accountId &&
          current.network === scope.network;
        port.postMessage(matches ? cached?.model : null);
        return;
      }
      const scope = getScope();
      const model = readModel(message);
      if (scope && model?.accountId === scope.accountId) cached = { scope, model };
    });
  });
}
