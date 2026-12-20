import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import {
  type BridgeConfigSnapshot,
  ensureBridgeConfigForNetwork,
  getBridgeConfigSnapshot
} from 'lib/remote-config/runtime';
import { hasPublishedBridgeConfig } from 'lib/remote-config/source';
import { selectMidenUsdcFaucetId, selectNativeEthFaucets } from 'lib/remote-config/values';

export interface PricedFaucet {
  faucetId: string;
  priceSymbol: string;
}

export type BridgePriceAllowlistStatus = 'ready' | 'none' | 'unavailable';

export interface BridgePriceAllowlistSnapshot {
  status: BridgePriceAllowlistStatus;
  entries: PricedFaucet[];
}

function entriesForSnapshot(snapshot: BridgeConfigSnapshot): PricedFaucet[] {
  const entries = [
    { faucetId: selectMidenUsdcFaucetId(snapshot), priceSymbol: 'USDC' },
    ...selectNativeEthFaucets(snapshot).map(faucetId => ({ faucetId, priceSymbol: 'ETH' }))
  ];
  return entries.flatMap(({ faucetId, priceSymbol }) => (faucetId ? [{ faucetId, priceSymbol }] : []));
}

function agglayerRegistryReady(snapshot: BridgeConfigSnapshot): boolean {
  if (!snapshot.config || !snapshot.derived) return false;
  if (snapshot.derived.version !== snapshot.config.version) return false;
  for (const chain of Object.values(snapshot.config.supportedEvmChains)) {
    if (!chain.bridges.agglayer?.midenBridgeId) continue;
    const state = snapshot.derived.chains[chain.chainId]?.agglayer.tokens.state;
    if (state !== 'ok' && state !== 'absent') return false;
  }
  return true;
}

function statusFromSnapshot(snapshot: BridgeConfigSnapshot): BridgePriceAllowlistStatus {
  if (snapshot.config === null && !hasPublishedBridgeConfig(snapshot.network)) {
    return snapshot.status === 'ready' || snapshot.hydrated === true ? 'none' : 'unavailable';
  }
  if (snapshot.status !== 'ready' || snapshot.config === null) return 'unavailable';
  return agglayerRegistryReady(snapshot) ? 'ready' : 'unavailable';
}

function isBridgeAllowlistComplete(snapshot: BridgeConfigSnapshot): boolean {
  const status = statusFromSnapshot(snapshot);
  return status === 'ready' || status === 'none';
}

/**
 * The bridged faucets the wallet prices, from the bridge config this realm has loaded: the Earn collateral at USDC
 * and every AggLayer chain's native-ETH faucet at ETH. Before the first load, or for a value the config cannot name,
 * an entry is missing and that faucet is unpriced like any unknown token; callers that require complete coverage await
 * `ensureBridgePriceAllowlist`.
 */
export function bridgePriceAllowlist(network?: string): PricedFaucet[] {
  return entriesForSnapshot(getBridgeConfigSnapshot(network));
}

/** Read readiness status and entries from a single bridge-config snapshot for `network`. */
export function readBridgePriceAllowlist(network?: string): BridgePriceAllowlistSnapshot {
  const snapshot = getBridgeConfigSnapshot(network);
  return { status: statusFromSnapshot(snapshot), entries: entriesForSnapshot(snapshot) };
}

/** Hydrate `network`'s bridge config and await any needed fetch or derivation before reporting allowlist readiness. */
export async function ensureBridgePriceAllowlist(network?: string): Promise<BridgePriceAllowlistStatus> {
  const snapshot = await ensureBridgeConfigForNetwork(network ?? getEffectiveNetworkName(), isBridgeAllowlistComplete);
  return statusFromSnapshot(snapshot);
}
