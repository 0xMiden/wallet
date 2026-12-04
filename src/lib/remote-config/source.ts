import type { StorageProvider } from 'lib/platform/storage-adapter';
import { versionedDocumentSource } from 'lib/versioned-document';

import { type BridgeConfig, parseBridgeConfig } from './schema';

const PUBLISHED_BASE_URL = 'https://raw.githubusercontent.com/0xMiden/wallet-config/main';

// Keep local development config versions separate from the published versions.
const developmentConfigUrl = process.env.MODE_ENV === 'development' ? e2eBaseUrl() : null;
export const BRIDGE_CONFIG_CACHE_SCOPE = developmentConfigUrl === null ? '' : `development:${developmentConfigUrl}:`;

/** The highest document version each network has accepted, as `{ [network]: number }`. A wallet reset keeps it. */
export const BRIDGE_CONFIG_FLOOR_KEY = `${BRIDGE_CONFIG_CACHE_SCOPE}bridge_config_floor_v1`;

export interface StoredBridgeConfig {
  config: BridgeConfig;
  fetchedAt: number;
}

/** `bridge_config_v1:<network>`, holding `{ fetchedAt, body }` with the body as fetched. */
export function bridgeConfigCacheKey(network: string): string {
  return `${BRIDGE_CONFIG_CACHE_SCOPE}bridge_config_v1:${network}`;
}

// Vite folds both reads to literals, and a production build's MIDEN_E2E_TEST is 'false', so a leaked
// MIDEN_REMOTE_CONFIG_URL can never point a shipped wallet at another document.
function e2eBaseUrl(): string | null {
  if (process.env.MIDEN_E2E_TEST !== 'true') return null;
  const base = process.env.MIDEN_REMOTE_CONFIG_URL;
  return base ? base.replace(/\/+$/, '') : null;
}

/**
 * The base URL the document of `network` is fetched from, with no trailing slash: `bridgeConfigUrl` without its
 * `/<network>.json`. A path the document names (an Earn vault's `logo`) is relative to it.
 */
export function bridgeConfigBaseUrl(_network: string): string {
  return e2eBaseUrl() ?? PUBLISHED_BASE_URL;
}

export function bridgeConfigUrl(network: string): string {
  return `${bridgeConfigBaseUrl(network)}/${network}.json`;
}

// Local http only in a document an E2E build serves itself; reading the published repo, it validates as production.
const parseOptions = (network: string) => {
  const enabled =
    process.env.MIDEN_E2E_ONE_CLICK_TESTNET === 'true' &&
    process.env.MIDEN_E2E_TEST === 'true' &&
    process.env.MIDEN_NETWORK === 'localhost' &&
    network === 'localnet';
  return { allowLocalHttp: e2eBaseUrl() !== null, allowOneClickLocalE2E: enabled };
};

const source = versionedDocumentSource<BridgeConfig>({
  label: 'bridge config',
  logTag: 'remote-config',
  floorKey: BRIDGE_CONFIG_FLOOR_KEY,
  cacheKey: bridgeConfigCacheKey,
  url: bridgeConfigUrl,
  maxBytes: 32 * 1_024,
  timeoutMs: 10_000,
  parse: (body, network) => parseBridgeConfig(body, network, parseOptions(network))
});

/** Test-only: swap the storage, fetch and clock; with no argument, restore the defaults. */
export function _setBridgeConfigSourceDepsForTest(
  overrides: { storage?: StorageProvider; fetch?: typeof fetch; now?: () => number } = {}
): void {
  source.setDepsForTest(overrides);
}

/** The accepted document stored for `network`, validated again, or null when there is none or it no longer validates. */
export async function readStoredBridgeConfig(network: string): Promise<StoredBridgeConfig | null> {
  const stored = await source.readStored(network);
  return stored && { config: stored.document, fetchedAt: stored.fetchedAt };
}

/** Fetches, validates, enforces the floor, stores; rejects on any failure (see `VersionedDocumentSource`). */
export async function fetchAndStoreBridgeConfig(network: string): Promise<StoredBridgeConfig> {
  const { document, fetchedAt } = await source.fetchAndStore(network);
  return { config: document, fetchedAt };
}
