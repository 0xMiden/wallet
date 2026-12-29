// The display values of each known chain for the operator dashboard: its name, the symbol of its native coin and its
// block explorer. The relay itself needs none of them. A chain that is not in the table shows as `Chain <id>`.
import type { Hex } from '../parse';
import type { ChainOverview } from './contract';

interface ChainInfo {
  name: string;
  nativeSymbol: string;
  /** The origin of the block explorer, or null when none is known. */
  explorer: string | null;
}

const CHAIN_INFO: ReadonlyMap<number, ChainInfo> = new Map([
  [1, { name: 'Ethereum', nativeSymbol: 'ETH', explorer: 'https://etherscan.io' }],
  [10, { name: 'Optimism', nativeSymbol: 'ETH', explorer: 'https://optimistic.etherscan.io' }],
  [137, { name: 'Polygon', nativeSymbol: 'POL', explorer: 'https://polygonscan.com' }],
  [4663, { name: 'Robinhood', nativeSymbol: 'ETH', explorer: null }],
  [5042, { name: 'Arc', nativeSymbol: 'USDC', explorer: null }],
  [8453, { name: 'Base', nativeSymbol: 'ETH', explorer: 'https://basescan.org' }],
  [42161, { name: 'Arbitrum One', nativeSymbol: 'ETH', explorer: 'https://arbiscan.io' }],
  [84532, { name: 'Base Sepolia', nativeSymbol: 'ETH', explorer: 'https://sepolia.basescan.org' }],
  [421614, { name: 'Arbitrum Sepolia', nativeSymbol: 'ETH', explorer: 'https://sepolia.arbiscan.io' }],
  [5042002, { name: 'Arc Testnet', nativeSymbol: 'USDC', explorer: null }],
  [11155111, { name: 'Sepolia', nativeSymbol: 'ETH', explorer: 'https://sepolia.etherscan.io' }]
]);

export function chainName(chainId: number): string {
  return CHAIN_INFO.get(chainId)?.name ?? `Chain ${chainId}`;
}

/** The name of a chain of the table, or null for another chain. */
export function knownChainName(chainId: number): string | null {
  return CHAIN_INFO.get(chainId)?.name ?? null;
}

/** The symbol of the native coin. `ETH` for a chain that the table does not have. */
export function nativeSymbol(chainId: number): string {
  return CHAIN_INFO.get(chainId)?.nativeSymbol ?? 'ETH';
}

/** `0x1234…abcd`: the first 4 and the last 4 hex digits of an address. */
export function shortAddress(address: Hex): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** The identity fields of a chain in the overview. */
export function chainIdentity(
  chainId: number
): Pick<ChainOverview, 'chainId' | 'name' | 'explorerTxUrl' | 'explorerAddressUrl'> {
  // The `rpc` field is added by the overview, which reads the settings.
  const explorer = CHAIN_INFO.get(chainId)?.explorer ?? null;
  return {
    chainId,
    name: chainName(chainId),
    explorerTxUrl: explorer === null ? null : `${explorer}/tx/`,
    explorerAddressUrl: explorer === null ? null : `${explorer}/address/`
  };
}
