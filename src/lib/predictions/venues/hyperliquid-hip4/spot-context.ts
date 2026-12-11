export interface RawSpotMetaToken {
  name: string;
  index: number;
  tokenId?: string;
}

export interface RawSpotMetaUniverseEntry {
  name?: string;
  tokens: [number, number];
  index: number;
}

export interface RawSpotAssetCtx {
  coin?: string;
  midPx?: string | null;
  markPx?: string | null;
  prevDayPx?: string | null;
  dayNtlVlm?: string | null;
}

export interface RawSpotMetaAndAssetCtxsResponse extends Array<unknown> {
  0: {
    tokens?: RawSpotMetaToken[];
    universe?: RawSpotMetaUniverseEntry[];
  };
  1: RawSpotAssetCtx[];
}

function normalizeOutcomeCoin(coin: string | undefined): string | undefined {
  if (!coin || !/^[+#]\d*[01]$/.test(coin) || !Number.isSafeInteger(Number(coin.slice(1)))) return undefined;
  return `#${coin.slice(1)}`;
}

export function buildUsdcSpotCtxMap(spotTuple: RawSpotMetaAndAssetCtxsResponse): Map<string, RawSpotAssetCtx> {
  const map = new Map<string, RawSpotAssetCtx>();
  const meta = spotTuple[0];
  const ctxs = Array.isArray(spotTuple[1]) ? spotTuple[1] : [];
  const tokens = Array.isArray(meta?.tokens) ? meta.tokens : [];
  const universe = Array.isArray(meta?.universe) ? meta.universe : [];
  const tokenByIndex = new Map(tokens.map(token => [token.index, token]));
  const usdcPairCoins = new Set<string>();
  const allUniverseBaseCoins = new Set<string>();
  const usdcPairNameByIndex = new Map<number, string>();
  const outcomeCoinByPairName = new Map<string, string>();

  for (const pair of universe) {
    const baseToken = tokenByIndex.get(pair.tokens[0]);
    const quoteToken = tokenByIndex.get(pair.tokens[1]);
    const pairName = pair.name ?? baseToken?.name;
    if (!pairName) continue;
    const pairBase = pairName.split('/')[0] ?? pairName;
    const baseCoin = normalizeOutcomeCoin(baseToken?.name);
    const aliases = baseCoin ? [pairName, pairBase, baseCoin] : [pairName, pairBase];
    for (const alias of aliases) allUniverseBaseCoins.add(alias);
    if (quoteToken?.name.toUpperCase() !== 'USDC') continue;
    for (const alias of aliases) usdcPairCoins.add(alias);
    usdcPairNameByIndex.set(pair.index, pairName);
    if (baseCoin) outcomeCoinByPairName.set(pairName, baseCoin);
  }

  for (let i = 0; i < ctxs.length; i += 1) {
    const ctx = ctxs[i];
    if (!ctx) continue;
    const rawCoin = ctx.coin ?? usdcPairNameByIndex.get(i);
    if (!rawCoin) continue;
    const pairKey = rawCoin.split('/')[0] ?? rawCoin;
    const resolvedBase =
      outcomeCoinByPairName.get(rawCoin) ?? (pairKey.startsWith('#') ? normalizeOutcomeCoin(pairKey) : undefined);
    if (!resolvedBase) continue;

    // A bare outcome context without a universe entry is the provider's live USDC quote.
    const listedInUniverse = allUniverseBaseCoins.has(rawCoin) || allUniverseBaseCoins.has(pairKey);
    const explicitNonUsdcPair = rawCoin.includes('/') && !rawCoin.toUpperCase().endsWith('/USDC');
    const isUsdcPair = explicitNonUsdcPair
      ? usdcPairCoins.has(rawCoin)
      : !listedInUniverse || usdcPairCoins.has(rawCoin) || usdcPairCoins.has(pairKey);
    if (isUsdcPair) map.set(resolvedBase, ctx);
  }

  return map;
}

/** Accepts a real 0 or 1 before Number() can turn a blank, boolean, or other junk value into 0. */
export function readBoundedUnitInterval(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
  }
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

export function readObservedYesProbability(ctx: { midPx?: unknown; markPx?: unknown } | undefined): number | null {
  if (!ctx) return null;
  if (ctx.midPx !== undefined && ctx.midPx !== null) return readBoundedUnitInterval(ctx.midPx);
  return readBoundedUnitInterval(ctx.markPx);
}
