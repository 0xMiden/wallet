// The chains of a gas bridge. The source is always ETH on Ethereum (BRIDGE_SOURCE_CHAIN_ID): the relayer disperses gas
// from there to the other chains. The chain card (chains) and the bridge sheet (bridge) both use these rules, so they
// live here. Pure: no DOM access.
import { BRIDGE_SOURCE_CHAIN_ID } from './api';
import type { Chain, ChainOk } from './api';
import { toBigInt } from './format';

/** True when the chain can take part in a gas bridge now: the Worker read it and NEAR Intents lists its coin. */
export function bridgeable(chain: Chain): chain is ChainOk {
  return chain.status === 'ok' && chain.gasBridge;
}

/** The native balance of a chain in wei. An unreadable balance is zero. */
export function nativeBalance(chain: ChainOk): bigint {
  return toBigInt(chain.native.balance) ?? 0n;
}

/** True for a chain that can receive gas through a bridge: a bridge chain that is not the source. */
export function isBridgeDestination(chain: Chain): chain is ChainOk {
  return bridgeable(chain) && chain.chainId !== BRIDGE_SOURCE_CHAIN_ID;
}

/** The chains that can receive gas through a bridge, in the order of the overview. */
export function bridgeDestinations(chains: readonly Chain[]): ChainOk[] {
  return chains.filter(isBridgeDestination);
}

/**
 * The state of the source chain. `absent`: the Worker does not serve Ethereum. `unavailable`: the Worker could not
 * read it. `closed`: NEAR Intents does not list ETH on Ethereum now. `empty`: the relayer holds no ETH there.
 */
export type BridgeSource =
  | { kind: 'absent' }
  | { kind: 'unavailable'; name: string }
  | { kind: 'closed'; chain: ChainOk }
  | { kind: 'empty'; chain: ChainOk }
  | { kind: 'ok'; chain: ChainOk };

export function bridgeSource(chains: readonly Chain[]): BridgeSource {
  const chain = chains.find(item => item.chainId === BRIDGE_SOURCE_CHAIN_ID);
  if (chain === undefined) return { kind: 'absent' };
  if (chain.status !== 'ok') return { kind: 'unavailable', name: chain.name };
  if (!chain.gasBridge) return { kind: 'closed', chain };
  if (nativeBalance(chain) <= 0n) return { kind: 'empty', chain };
  return { kind: 'ok', chain };
}

/** Why no bridge can start now, as a sentence. Null when the source can pay. */
export function bridgeSourceProblem(source: BridgeSource): string | null {
  switch (source.kind) {
    case 'absent':
      return 'Add Ethereum on the Configuration tab to bridge gas.';
    case 'unavailable':
      return `The Worker could not read ${source.name} now, so it cannot send ETH from there.`;
    case 'closed':
      return `NEAR Intents does not take ETH on ${source.chain.name} now.`;
    case 'empty':
      return `The relayer holds no ETH on ${source.chain.name}. Top it up there first.`;
    default:
      return null;
  }
}
