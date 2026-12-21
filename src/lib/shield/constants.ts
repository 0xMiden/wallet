import { parseAbi, type Address } from 'viem';

import { nearIntentsEvmChainId } from 'lib/one-click/chains';
import type { NearIntentsConfig, OneClickAsset } from 'lib/one-click/types';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';

export const SHIELD_DEFAULT_CHAIN_ID = 8453;

export const SHIELD_SUPPORTED_CHAIN_IDS = [8453, 42161, 1, 10, 137] as const;
export type ShieldSupportedChainId = (typeof SHIELD_SUPPORTED_CHAIN_IDS)[number];

export const SHIELD_PROVIDER_INFO = {
  uuid: '4c4f6b29-5f8d-490b-98c6-16f61f84d692',
  name: 'Bread (Burner Shield)',
  rdns: 'io.miden.bread.shield'
} as const;

export const SHIELD_CANONICAL_MULTICALL3: Address = '0xca11bde05977b3631167028862be2a173976ca11';
export const SHIELD_CANONICAL_PERMIT2: Address = '0x000000000022d473030f116ddee9f6b43ac78ba3';
export const ERC721_APPROVAL_ALL_ABI = parseAbi(['function setApprovalForAll(address operator, bool approved)']);
export const PERMIT2_APPROVE_ABI = parseAbi([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)'
]);

export interface ShieldChainMetadata {
  chainId: number;
  name: string;
  shortName: string;
  nativeSymbol: string;
  usdc: Address;
  wrappedNative: Address;
  wrappedSymbol: string;
  oneClickChain: string;
  isL2: boolean;
}

export const SHIELD_CHAIN_METADATA: Readonly<Record<number, ShieldChainMetadata>> = {
  8453: {
    chainId: 8453,
    name: 'Base',
    shortName: 'Base',
    nativeSymbol: 'ETH',
    usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    wrappedNative: '0x4200000000000000000000000000000000000006',
    wrappedSymbol: 'WETH',
    oneClickChain: 'base',
    isL2: true
  },
  42161: {
    chainId: 42161,
    name: 'Arbitrum One',
    shortName: 'Arbitrum',
    nativeSymbol: 'ETH',
    usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    wrappedNative: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
    wrappedSymbol: 'WETH',
    oneClickChain: 'arbitrum',
    isL2: true
  },
  1: {
    chainId: 1,
    name: 'Ethereum',
    shortName: 'Ethereum',
    nativeSymbol: 'ETH',
    usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    wrappedNative: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    wrappedSymbol: 'WETH',
    oneClickChain: 'ethereum',
    isL2: false
  },
  10: {
    chainId: 10,
    name: 'OP Mainnet',
    shortName: 'Optimism',
    nativeSymbol: 'ETH',
    usdc: '0x0b2c639c533813f4aa9d7837caf62653d097ff85',
    wrappedNative: '0x4200000000000000000000000000000000000006',
    wrappedSymbol: 'WETH',
    oneClickChain: 'optimism',
    isL2: true
  },
  137: {
    chainId: 137,
    name: 'Polygon PoS',
    shortName: 'Polygon',
    nativeSymbol: 'POL',
    usdc: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
    wrappedNative: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
    wrappedSymbol: 'WPOL',
    oneClickChain: 'polygon',
    isL2: true
  }
};

export function shieldChainById(chainId: number): ShieldChainMetadata | undefined {
  return SHIELD_CHAIN_METADATA[chainId];
}

export function isShieldSupportedChain(chainId: number): boolean {
  return Object.hasOwn(SHIELD_CHAIN_METADATA, chainId);
}

/** Resolves USDC address for a chain from remote bridge config first, falling back to canonical V1 constants. */
export function resolveShieldUsdcAddress(chainId: number): Address | undefined {
  const snapshot = getBridgeConfigSnapshot();
  for (const entry of Object.values(snapshot.config?.supportedEvmChains ?? {})) {
    if (entry.chainId === chainId) {
      const configured = entry.bridges.usdcx?.tokens.USDC?.contractAddress;
      if (configured) return configured.toLowerCase() as Address;
    }
  }
  return SHIELD_CHAIN_METADATA[chainId]?.usdc;
}

/** Resolves the configured 1Click Miden <-> EVM USDC pair for a target Shield chainId, or null if absent. */
export function resolveOneClickUsdcPair(
  config: NearIntentsConfig | null | undefined,
  chainId: number
): { midenAsset: OneClickAsset; evmUsdcAsset: OneClickAsset } | null {
  if (!config) return null;
  const meta = shieldChainById(chainId);
  const chainEntry = config.chains.find(c => nearIntentsEvmChainId(c.id) === chainId);
  if (!chainEntry) return null;
  const expectedUsdc = resolveShieldUsdcAddress(chainId) ?? meta?.usdc;
  const token =
    (expectedUsdc
      ? chainEntry.tokens.find(t => t.contractAddress?.toLowerCase() === expectedUsdc.toLowerCase())
      : undefined) ??
    chainEntry.tokens.find(
      t =>
        t.symbol.toUpperCase() === 'USDC' &&
        (!expectedUsdc || !t.contractAddress || t.contractAddress.toLowerCase() === expectedUsdc.toLowerCase())
    ) ??
    null;
  if (!token) return null;
  const midenCfg = config.midenAssets.find(m => token.miden.includes(m.id)) ?? config.midenAssets[0];
  if (!midenCfg) return null;
  return {
    midenAsset: {
      assetId: midenCfg.assetId,
      blockchain: 'miden',
      symbol: 'USDCx',
      decimals: midenCfg.decimals,
      faucetId: midenCfg.faucetId
    },
    evmUsdcAsset: {
      assetId: token.assetId,
      blockchain: chainEntry.id,
      symbol: token.symbol,
      decimals: token.decimals,
      ...(token.contractAddress ? { contractAddress: token.contractAddress } : {}),
      chainId
    }
  };
}
