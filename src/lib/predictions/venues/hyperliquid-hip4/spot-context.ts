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
  type Pair = { outcomeCoin: string | undefined; isUsdc: boolean };
  const pairByIndex = new Map<number, Pair>();
  const pairByName = new Map<string, Pair>();
  const pairsByOutcome = new Map<string, Pair[]>();

  for (const market of universe) {
    const baseToken = tokenByIndex.get(market.tokens[0]);
    const quoteToken = tokenByIndex.get(market.tokens[1]);
    const outcomeCoin = normalizeOutcomeCoin(baseToken?.name) ?? normalizeOutcomeCoin(market.name?.split('/')[0]);
    const pair = { outcomeCoin, isUsdc: quoteToken?.name.toUpperCase() === 'USDC' };
    pairByIndex.set(market.index, pair);
    if (market.name) pairByName.set(market.name, pair);
    if (outcomeCoin) {
      const listed = pairsByOutcome.get(outcomeCoin);
      if (listed) listed.push(pair);
      else pairsByOutcome.set(outcomeCoin, [pair]);
    }
  }

  for (let i = 0; i < ctxs.length; i += 1) {
    const ctx = ctxs[i];
    if (!ctx) continue;
    const rawCoin = ctx.coin;
    const positional = pairByIndex.get(i);
    const bareOutcome = normalizeOutcomeCoin(rawCoin);
    let pair: Pair | undefined;
    let explicitUsdcOutcome: string | undefined;
    if (!rawCoin) {
      pair = positional;
    } else if (bareOutcome) {
      const listed = pairsByOutcome.get(bareOutcome);
      if (positional?.outcomeCoin === bareOutcome) pair = positional;
      else if (listed?.length === 1) pair = listed[0];
      else if (!listed && rawCoin.startsWith('#')) explicitUsdcOutcome = bareOutcome;
    } else {
      pair =
        pairByName.get(rawCoin) ?? (/^@\d+$/.test(rawCoin) ? pairByIndex.get(Number(rawCoin.slice(1))) : undefined);
      if (!pair && rawCoin.toUpperCase().endsWith('/USDC')) {
        const outcomeCoin = normalizeOutcomeCoin(rawCoin.split('/')[0]);
        const listed = outcomeCoin ? pairsByOutcome.get(outcomeCoin) : undefined;
        if (!listed || listed.some(candidate => candidate.isUsdc)) explicitUsdcOutcome = outcomeCoin;
      }
    }
    const outcomeCoin = pair?.isUsdc ? pair.outcomeCoin : explicitUsdcOutcome;
    if (outcomeCoin) map.set(outcomeCoin, ctx);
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
