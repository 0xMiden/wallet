import type { SyncData } from 'lib/shared/types';

import {
  canonicalLogoFaucetKey,
  isPngDataUrl,
  isVerifiedTokenLogoUrlForFaucet,
  MAX_CACHED_SIDEBAR_LOGOS,
  MAX_TOTAL_LOGO_DATA_URL_CHARS,
  type SidebarHomeLogos
} from './sidebar-home-logos';
import type { SidebarVisual } from './sidebar-home-visual';

export type { SidebarCachedLogo, SidebarHomeLogos } from './sidebar-home-logos';

export const SIDEBAR_HOME_PORT = 'sidebar-home';
export const SIDEBAR_HOME_REFRESH = 'refresh';
export const SIDEBAR_SYNC_VAULT_KEY = 'sidebar_sync_vault';
const SIDEBAR_HOME_READER_PORT = 'sidebar-home-read';

export interface SidebarPerpsStripSnapshot {
  totalExposureUsd: number;
  positionCount: number;
  totalUnrealizedPnl: number;
}

export interface SidebarPredictionsStripSnapshot {
  totalExposureUsd: number;
  positionCount: number;
  totalUnrealizedPnl: number;
  hasCostBasis: boolean;
  closeOnly: boolean;
}

export interface SidebarHomeStrips {
  perps?: SidebarPerpsStripSnapshot;
  predictions?: SidebarPredictionsStripSnapshot;
}

export interface SidebarHomeModel {
  accountId: string;
  visual: SidebarVisual;
  networkName?: string;
  strips?: SidebarHomeStrips;
  logos?: SidebarHomeLogos;
}

interface SidebarHomeScope {
  accountId: string;
  session: object;
  network: string;
  networkName?: string;
}

function readSidebarPerpsStripSnapshot(value: unknown): SidebarPerpsStripSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Partial<SidebarPerpsStripSnapshot>;
  if (
    typeof v.totalExposureUsd !== 'number' ||
    !Number.isFinite(v.totalExposureUsd) ||
    v.totalExposureUsd < 0 ||
    typeof v.positionCount !== 'number' ||
    !Number.isSafeInteger(v.positionCount) ||
    v.positionCount < 0 ||
    typeof v.totalUnrealizedPnl !== 'number' ||
    !Number.isFinite(v.totalUnrealizedPnl)
  ) {
    return undefined;
  }
  return {
    totalExposureUsd: v.totalExposureUsd,
    positionCount: v.positionCount,
    totalUnrealizedPnl: v.totalUnrealizedPnl
  };
}

function readSidebarPredictionsStripSnapshot(value: unknown): SidebarPredictionsStripSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Partial<SidebarPredictionsStripSnapshot>;
  if (
    typeof v.totalExposureUsd !== 'number' ||
    !Number.isFinite(v.totalExposureUsd) ||
    v.totalExposureUsd < 0 ||
    typeof v.positionCount !== 'number' ||
    !Number.isSafeInteger(v.positionCount) ||
    v.positionCount < 0 ||
    typeof v.totalUnrealizedPnl !== 'number' ||
    !Number.isFinite(v.totalUnrealizedPnl) ||
    typeof v.hasCostBasis !== 'boolean' ||
    typeof v.closeOnly !== 'boolean'
  ) {
    return undefined;
  }
  return {
    totalExposureUsd: v.totalExposureUsd,
    positionCount: v.positionCount,
    totalUnrealizedPnl: v.totalUnrealizedPnl,
    hasCostBasis: v.hasCostBasis,
    closeOnly: v.closeOnly
  };
}

function readSidebarHomeStrips(value: unknown): SidebarHomeStrips | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const perps = readSidebarPerpsStripSnapshot(raw.perps);
  const predictions = readSidebarPredictionsStripSnapshot(raw.predictions);
  if (!perps && !predictions) return undefined;
  return {
    ...(perps ? { perps } : {}),
    ...(predictions ? { predictions } : {})
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readSidebarHomeLogos(value: unknown): SidebarHomeLogos | undefined {
  if (!isPlainObject(value)) return undefined;
  const logos: SidebarHomeLogos = {};
  let count = 0;
  let totalChars = 0;
  for (const [faucetId, entry] of Object.entries(value)) {
    if (count >= MAX_CACHED_SIDEBAR_LOGOS) break;
    const key = canonicalLogoFaucetKey(faucetId);
    if (!key || !isPlainObject(entry) || Object.prototype.hasOwnProperty.call(logos, key)) continue;
    const { uri, dataUrl } = entry;
    if (typeof uri !== 'string' || typeof dataUrl !== 'string') continue;
    if (!isVerifiedTokenLogoUrlForFaucet(key, uri) || !isPngDataUrl(dataUrl)) continue;
    if (totalChars + dataUrl.length > MAX_TOTAL_LOGO_DATA_URL_CHARS) continue;
    logos[key] = { uri, dataUrl };
    count += 1;
    totalChars += dataUrl.length;
  }
  return count > 0 ? logos : undefined;
}

export function readSidebarHomeModel(value: unknown): SidebarHomeModel | null {
  if (!value || typeof value !== 'object') return null;
  const model = value as Record<keyof SidebarHomeModel, unknown>;
  const { accountId, visual } = model;
  if (typeof accountId !== 'string' || !accountId || accountId.length > 256 || !visual || typeof visual !== 'object') {
    return null;
  }
  const strips = readSidebarHomeStrips(model.strips);
  const logos = readSidebarHomeLogos(model.logos);
  return {
    accountId,
    visual: visual as SidebarVisual,
    ...(typeof model.networkName === 'string' && /^(mainnet|testnet|devnet|localnet)$/.test(model.networkName)
      ? { networkName: model.networkName }
      : {}),
    ...(strips ? { strips } : {}),
    ...(logos ? { logos } : {})
  };
}

export function hiddenTokenStorageKey(network: string, accountId: string): string {
  return `hidden-tokens:v1:${network}:${accountId}`;
}

export function sidebarVisibilityKey(value: unknown): string | null {
  if (value === undefined) return '[]';
  if (!Array.isArray(value) || !value.every(id => typeof id === 'string')) return null;
  return JSON.stringify([...new Set(value)].sort());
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
  subscribeState: (invalidate: (revokePublishers?: boolean) => void) => void,
  canRead: (accountId: string, vaultKey: string, visibilityKey: string) => Promise<boolean>
) {
  let cached: { scope: SidebarHomeScope; model: SidebarHomeModel; vaultKey: string; visibilityKey: string } | null =
    null;
  const readers = new Set<chrome.runtime.Port>();
  const publishers = new Map<chrome.runtime.Port, SidebarHomeScope>();
  let generation = 0;

  const disconnectPort = (port: chrome.runtime.Port) => {
    try {
      port.disconnect?.();
    } catch {
      // Ignore already-closed ports.
    }
  };

  const sendReaderMessage = (port: chrome.runtime.Port, payload: SidebarHomeModel | null) => {
    try {
      port.postMessage(payload);
    } catch {
      readers.delete(port);
      disconnectPort(port);
    }
  };

  subscribeState((revokePublishers = true) => {
    generation++;
    cached = null;
    const scope = getScope();
    for (const [port, publishedScope] of publishers) {
      if (revokePublishers || !sameScope(publishedScope, scope)) {
        publishers.delete(port);
        disconnectPort(port);
        continue;
      }
      try {
        port.postMessage(SIDEBAR_HOME_REFRESH);
      } catch {
        publishers.delete(port);
        disconnectPort(port);
      }
    }
    for (const port of readers) {
      sendReaderMessage(port, null);
    }
  });

  return async (port: chrome.runtime.Port) => {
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
      const allowed =
        snapshot &&
        (await canRead(snapshot.model.accountId, snapshot.vaultKey, snapshot.visibilityKey).catch(() => false));
      if (!readers.has(port)) return;
      const scope = allowed && generation === connectedGeneration ? getScope() : null;
      const matches =
        snapshot?.vaultKey === cached?.vaultKey &&
        snapshot?.visibilityKey === cached?.visibilityKey &&
        sameScope(connectedScope, scope) &&
        sameScope(cached?.scope, scope);
      sendReaderMessage(port, matches && cached ? { ...cached.model, networkName: scope?.networkName } : null);
      return;
    }

    if (!connectedScope) {
      disconnectPort(port);
      return;
    }
    publishers.set(port, connectedScope);
    port.onDisconnect.addListener(() => publishers.delete(port));
    port.onMessage.addListener((message: unknown) => {
      const scope = getScope();
      if (!scope || !sameScope(publishers.get(port), scope)) {
        publishers.delete(port);
        disconnectPort(port);
        return;
      }
      const model = readSidebarHomeModel(message);
      if (!model || model.accountId !== scope.accountId) return;
      const { vaultKey, visibilityKey } = message as { vaultKey?: unknown; visibilityKey?: unknown };
      if (typeof vaultKey === 'string' && typeof visibilityKey === 'string') {
        cached = { scope, model, vaultKey, visibilityKey };
      }
    });
  };
}
