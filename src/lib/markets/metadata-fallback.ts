import type { AssetMetadata } from 'lib/miden/metadata';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import type { SwapToken } from 'lib/miden/swap/tokens';
import { peekTokenDecimals, peekTokenSymbols } from 'lib/token-list/runtime';

export interface SpotTokenListSnapshot {
  verifiedFaucetIds?: Set<string> | null;
  logos?: Map<string, string> | null;
  decimals?: Map<string, number> | null;
  symbols?: Map<string, string> | null;
}

export interface SpotMetadataLookupInput {
  balanceMeta?: AssetMetadata;
  allTokensMetadata?: Record<string, AssetMetadata>;
  swapTokens?: readonly SwapToken[];
  tokenList?: SpotTokenListSnapshot;
  network: string;
}

export function findMetadataByFaucetId(
  allTokensMetadata: Record<string, AssetMetadata> | undefined,
  rawId: string,
  canonicalId: string
): AssetMetadata | undefined {
  if (!allTokensMetadata) return undefined;
  const direct = allTokensMetadata[rawId] ?? allTokensMetadata[canonicalId];
  if (direct) return direct;
  for (const [key, meta] of Object.entries(allTokensMetadata)) {
    if (normalizedFaucetId(key) === canonicalId) return meta;
  }
  return undefined;
}

export function findMapValueByFaucetId<V>(
  map: Map<string, V> | null | undefined,
  rawId: string,
  canonicalId: string
): V | undefined {
  if (!map) return undefined;
  if (map.has(rawId)) return map.get(rawId);
  if (map.has(canonicalId)) return map.get(canonicalId);
  for (const [key, value] of map.entries()) {
    if (normalizedFaucetId(key) === canonicalId) return value;
  }
  return undefined;
}

/**
 * Resolves Spot token metadata across held balances, IndexedDB/allTokensMetadata, swap pairs,
 * and the verified token-list before falling back to undefined ("Unknown" in the UI).
 */
export function resolveSpotTokenMetadata(
  tokenId: string,
  { balanceMeta, allTokensMetadata, swapTokens, network, tokenList }: SpotMetadataLookupInput
): AssetMetadata | undefined {
  if (!tokenId) return undefined;
  const canonicalId = normalizedFaucetId(tokenId);

  if (balanceMeta) return balanceMeta;

  const fromStored = findMetadataByFaucetId(allTokensMetadata, tokenId, canonicalId);
  if (fromStored && hasKnownScale(fromStored)) return fromStored;

  const swapMatch = swapTokens?.find(token => normalizedFaucetId(token.faucetId) === canonicalId);
  if (swapMatch) {
    return {
      symbol: swapMatch.symbol,
      name: swapMatch.symbol,
      decimals: swapMatch.decimals
    };
  }

  const listSymbol = findMapValueByFaucetId(tokenList?.symbols ?? peekTokenSymbols(network), tokenId, canonicalId);
  if (listSymbol) {
    const listDecimals = findMapValueByFaucetId(
      tokenList?.decimals ?? peekTokenDecimals(network),
      tokenId,
      canonicalId
    );
    const decimalsKnown = typeof listDecimals === 'number' && Number.isFinite(listDecimals);
    return {
      symbol: listSymbol,
      name: listSymbol,
      decimals: decimalsKnown ? listDecimals : 6,
      ...(decimalsKnown ? {} : { scaleIsUnknown: true })
    };
  }

  return fromStored;
}
