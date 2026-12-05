import type { SyncData } from 'lib/shared/types';

import type { SidebarVisual } from './sidebar-home-visual';

export const SIDEBAR_HOME_PORT = 'sidebar-home';
export const SIDEBAR_HOME_REFRESH = 'refresh';
export const SIDEBAR_SYNC_VAULT_KEY = 'sidebar_sync_vault';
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

export function sidebarVaultKey(assets: readonly (readonly [string, string | undefined])[]) {
  const holdings: string[] = [];
  for (const [id, amount] of assets) {
    if (!id || amount === undefined || !/^\d+$/.test(amount)) return null;
    const units = amount.replace(/^0+(?=\d)/, '');
    if (units !== '0') holdings.push(JSON.stringify([id, units]));
  }
  return holdings.sort().join(',');
}

export function sidebarVaultProof(sync: SyncData | undefined) {
  const snapshot = sync?.balanceSnapshot;
  if (
    !sync?.accountPublicKey ||
    !snapshot?.rpcUrl ||
    !snapshot.effectiveNetwork ||
    snapshot.network === 'changed' ||
    !Array.isArray(sync.vaultAssets)
  ) {
    return null;
  }
  const vaultKey = sidebarVaultKey(sync.vaultAssets.map(asset => [asset.faucetId, asset.amountBaseUnits]));
  return vaultKey === null
    ? null
    : {
        accountId: sync.accountPublicKey,
        rpcUrl: snapshot.rpcUrl,
        effectiveNetwork: snapshot.effectiveNetwork,
        vaultKey
      };
}

function sameScope(a: SidebarHomeScope | null | undefined, b: SidebarHomeScope | null): boolean {
  return Boolean(a && b && a.session === b.session && a.accountId === b.accountId && a.network === b.network);
}

export function registerSidebarHomeCache(
  getScope: () => SidebarHomeScope | null,
  subscribeState: (invalidate: (revokePublishers?: boolean, reason?: string) => void) => void,
  canRead: (accountId: string, vaultKey: string) => Promise<boolean>
) {
  let cached: { scope: SidebarHomeScope; model: SidebarHomeModel; vaultKey: string } | null = null;
  const readers = new Set<chrome.runtime.Port>();
  const publishers = new Map<chrome.runtime.Port, SidebarHomeScope>();
  let generation = 0;
  const evidence: { at: number; event: string }[] = [];
  if (process.env.MIDEN_USE_MOCK_CLIENT === 'true') {
    Reflect.set(globalThis, '__sidebarCacheEvidence', evidence);
  }
  const trace = (event: string) => {
    if (process.env.MIDEN_USE_MOCK_CLIENT !== 'true') return;
    evidence.push({ at: Date.now(), event });
    if (evidence.length > 100) evidence.shift();
  };

  subscribeState((revokePublishers = true, reason = 'lock-or-reset') => {
    trace(`invalidate:${reason}:${cached ? 'had-snapshot' : 'empty'}`);
    generation++;
    cached = null;
    const scope = getScope();
    for (const [port, publishedScope] of publishers) {
      if (revokePublishers || !sameScope(publishedScope, scope)) {
        publishers.delete(port);
        continue;
      }
      try {
        port.postMessage(SIDEBAR_HOME_REFRESH);
      } catch {
        publishers.delete(port);
      }
    }
    for (const port of readers) {
      try {
        port.postMessage(null);
      } catch {
        readers.delete(port);
      }
    }
  });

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
      const snapshot = cached;
      const allowed = snapshot && (await canRead(snapshot.model.accountId, snapshot.vaultKey).catch(() => false));
      if (!readers.has(port)) return;
      const scope = allowed && generation === connectedGeneration ? getScope() : null;
      const matches =
        snapshot?.vaultKey === cached?.vaultKey && sameScope(connectedScope, scope) && sameScope(cached?.scope, scope);
      if (!snapshot) trace('read:empty');
      else if (!allowed) trace('read:proof-rejected');
      else if (generation !== connectedGeneration) trace('read:invalidated-in-flight');
      else if (!matches) trace('read:scope-changed');
      else trace('read:hit');
      port.postMessage(matches && cached ? { ...cached.model, networkName: scope?.networkName } : null);
      return;
    }

    if (!connectedScope) return;
    publishers.set(port, connectedScope);
    port.onDisconnect.addListener(() => publishers.delete(port));
    port.onMessage.addListener((message: unknown) => {
      const scope = getScope();
      if (!scope || !sameScope(publishers.get(port), scope)) return;
      const model = readSidebarHomeModel(message);
      if (!model || model.accountId !== scope.accountId) return;
      const { vaultKey } = message as { vaultKey?: unknown };
      if (typeof vaultKey === 'string') {
        cached = { scope, model, vaultKey };
        trace('publish');
      }
    });
  });
}
