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

export type BridgePriceAllowlistStatus = 'ready' | 'none' | 'loading' | 'unavailable';

export interface BridgePriceAllowlistState {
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

function stateFromSnapshot(snapshot: BridgeConfigSnapshot): BridgePriceAllowlistState {
  const entries = entriesForSnapshot(snapshot);
  if (snapshot.config === null && !hasPublishedBridgeConfig(snapshot.network)) {
    if (snapshot.status === 'ready' || snapshot.hydrated === true) {
      return { status: 'none', entries };
    }
    return { status: 'loading', entries };
  }
  if (snapshot.status !== 'ready') return { status: 'loading', entries };
  if (snapshot.config === null) return { status: 'unavailable', entries };
  return { status: agglayerRegistryReady(snapshot) ? 'ready' : 'unavailable', entries };
}

function isBridgeAllowlistComplete(snapshot: BridgeConfigSnapshot): boolean {
  const { status } = stateFromSnapshot(snapshot);
  return status === 'ready' || status === 'none';
}

/**
 * The bridged faucets the wallet prices, from the bridge config this realm has loaded: the Earn collateral at USDC
 * and every AggLayer chain's native-ETH faucet at ETH. Before the first load, or for a value the config cannot name,
 * an entry is missing and that faucet is unpriced like any unknown token; callers that require complete coverage read
 * `bridgePriceAllowlistState` or await `ensureBridgePriceAllowlist`.
 */
export function bridgePriceAllowlist(network?: string): PricedFaucet[] {
  return entriesForSnapshot(getBridgeConfigSnapshot(network));
}

/** Synchronous entries paired with whether the loaded config and AggLayer derivations are complete for `network`. */
export function bridgePriceAllowlistState(network?: string): BridgePriceAllowlistState {
  return stateFromSnapshot(getBridgeConfigSnapshot(network));
}

/** Hydrate `network`'s bridge config and await any needed fetch or derivation before reporting allowlist readiness. */
export async function ensureBridgePriceAllowlist(network?: string): Promise<BridgePriceAllowlistState> {
  const snapshot = await ensureBridgeConfigForNetwork(network, isBridgeAllowlistComplete);
  return stateFromSnapshot(snapshot);
}
