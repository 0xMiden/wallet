import { ensureBridgePriceAllowlist, readBridgePriceAllowlist } from 'lib/miden/swap/bridge-price-allowlist';
import { canonicalFaucetId, type PricedAllowlistSnapshot, strictPriceSymbolFor } from 'lib/miden/swap/tokens';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getNativeAssetId, getNativeAssetMetadata, getSdkSyncedNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { isE2eFixtureSymbol } from 'lib/prices/constant';
import { hasNoUsdMarket } from 'lib/prices/feed';
import { fixedQuote } from 'lib/prices/fixed';
import { getPriceMicro, prefetchUsdPrices } from 'lib/prices/usd';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import { ensureTokenPriceAssets, loadTokenPriceAssets, peekTokenPriceAllowlistSnapshot } from 'lib/token-list/runtime';

import { IConsumedAssetTotal } from '../db/types';
import { fetchTokenMetadata } from '../metadata';
import { SpendingLimitPriceUnavailableError } from './types';
import { hasKnownScale } from '../metadata/scale';

/**
 * The micro-dollar value of `amount` base units, rounded UP.
 *
 * Up, because this figure is charged against an allowance: a truncated charge understates what
 * left the account, and repeated truncation is a slow leak past the cap.
 */
export const usdMicroFromAmount = (amount: bigint, decimals: number, priceMicro: bigint): bigint => {
  if (typeof amount !== 'bigint' || amount < 0n) throw new RangeError('Invalid spend amount');
  if (typeof priceMicro !== 'bigint' || priceMicro < 0n) throw new RangeError('Invalid price');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new RangeError('Invalid asset decimals');
  const scale = 10n ** BigInt(decimals);
  const product = amount * priceMicro;
  return (product + scale - 1n) / scale;
};

export interface ValuationContext {
  network: string;
  nativeId: string | undefined;
  nativeIdentityCause: unknown;
  nativeMetadata: Awaited<ReturnType<typeof getNativeAssetMetadata>> | undefined;
}

const assertNetworkUnchanged = (expected: string, label: string): void => {
  if (getEffectiveNetworkName() !== expected) {
    throw new SpendingLimitPriceUnavailableError(label);
  }
};

/** What every valuation reads once before identifying its assets. `label` names the refusal. */
export const loadValuationContext = async (label: string): Promise<ValuationContext> => {
  // Read before any await: a network change mid-valuation must not swap the verified list it matches.
  const network = getEffectiveNetworkName();
  try {
    await ensureSdkWasmReady();
  } catch (cause) {
    throw new SpendingLimitPriceUnavailableError(label, { cause });
  }
  assertNetworkUnchanged(network, label);
  // Storage-only and non-blocking: post-completion position recording runs under a 2s deadline.
  await Promise.allSettled([initBridgeConfig(), loadTokenPriceAssets(network)]);
  assertNetworkUnchanged(network, label);
  let nativeId: string | undefined;
  let nativeIdentityCause: unknown;
  let nativeMetadata;
  try {
    nativeId = await getNativeAssetId();
  } catch (cause) {
    if (cause instanceof WebAssembly.RuntimeError) {
      throw new SpendingLimitPriceUnavailableError(label, { cause });
    }
    nativeIdentityCause = cause;
  }
  assertNetworkUnchanged(network, label);
  if (nativeId !== undefined) {
    try {
      nativeMetadata = await getNativeAssetMetadata();
    } catch (cause) {
      throw new SpendingLimitPriceUnavailableError(label, { cause });
    }
    assertNetworkUnchanged(network, label);
  }
  return { network, nativeId, nativeIdentityCause, nativeMetadata };
};

/** A faucet identified by id; `priceSymbol` is undefined for an asset nobody prices. */
export interface ValuedAsset {
  faucetId: string;
  symbol: string;
  decimals: number;
  priceSymbol: string | undefined;
  nativeId?: string;
}

/** Identifies one faucet as `resolveSpendsUsd` documents, or throws `SpendingLimitPriceUnavailableError`. */
export const identifyValuedAsset = async (
  spendFaucetId: string,
  context: ValuationContext,
  allowlist?: PricedAllowlistSnapshot
): Promise<ValuedAsset> => {
  const { network, nativeId, nativeIdentityCause, nativeMetadata } = context;
  let faucetId: string;
  let symbol: string;
  let decimals: number;
  let scaleKnown: boolean;
  let authenticatedNativeUsdcx = false;
  try {
    // Canonicalized to the cache's own bech32 key BEFORE the lookup: a caller that folded
    // several spellings of this faucet into one canonical hex id (the dApp custom path's
    // `netOutflowByFaucet`) would otherwise miss a cache entry that exists under its bech32
    // spelling and fail identification for a faucet the wallet has already met. An id the SDK
    // cannot parse refuses the spend: its raw text would miss the allowlist and count a priced
    // spend as nothing. `strictPriceSymbolFor` canonicalizes it again at match time, alongside
    // the allowlist, so a network switch during the metadata await cannot turn a priced spend
    // into $0.
    faucetId = canonicalFaucetId(spendFaucetId);
    const isNative = nativeId !== undefined && faucetId === canonicalFaucetId(nativeId);
    const base = isNative
      ? nativeMetadata && { ...nativeMetadata, name: nativeMetadata.symbol }
      : await fetchTokenMetadata(faucetId);
    if (!base) throw new Error('native asset metadata is unresolved');
    if (isNative && base.symbol === 'USDCX') {
      const syncedId = getSdkSyncedNativeAssetIdSync();
      if (!syncedId || canonicalFaucetId(syncedId) !== faucetId) {
        throw new Error('native protocol identity has not been synchronized');
      }
      authenticatedNativeUsdcx = true;
    }
    symbol = base.symbol;
    decimals = base.decimals;
    scaleKnown = hasKnownScale(base);
  } catch (cause) {
    throw new SpendingLimitPriceUnavailableError(spendFaucetId, { cause });
  }
  if (!scaleKnown) throw new SpendingLimitPriceUnavailableError(symbol);
  let priceSymbol: string | undefined;
  try {
    priceSymbol = authenticatedNativeUsdcx ? 'USDCX' : strictPriceSymbolFor(faucetId, symbol, network, allowlist);
  } catch (cause) {
    throw new SpendingLimitPriceUnavailableError(symbol, { cause });
  }
  if (nativeId === undefined && (priceSymbol === undefined || priceSymbol === 'USDCX')) {
    throw new SpendingLimitPriceUnavailableError(symbol, { cause: nativeIdentityCause });
  }
  return { faucetId, symbol, decimals, priceSymbol, ...(authenticatedNativeUsdcx ? { nativeId: faucetId } : {}) };
};

/**
 * What this transaction is worth, in micro-dollars.
 *
 * Coverage is decided by faucet id through the allowlist (`strictPriceSymbolFor`), never by the
 * symbol a faucet reports for itself (#1131); the one exception is the E2E fixture symbol, in
 * `MIDEN_E2E_TEST` builds. Identification still runs FIRST: an allowlisted faucet is valued only
 * with trustworthy decimals, and a faucet the wallet cannot identify at all (`fetchTokenMetadata`
 * failed or returned its cached `Unknown` placeholder) is challenged on a limited account (step-up
 * is available) rather than assumed uncovered, keeping fail-closed the default.
 *
 * Once identified, an asset outside the allowlist contributes nothing, which is the product
 * decision: only priced assets are capped. An allowlisted asset must be valued or the transaction
 * cannot be judged, so one without a fresh price (a symbol the feed does not quote included) or
 * with untrustworthy decimals still raises rather than quietly counting as nothing - otherwise
 * "make the price lookup fail" is the way past the cap. A registry token is valued at the asset it
 * stands for (IETH at ETH), as the rest of the wallet prices it (#1133).
 *
 * The SDK is loaded before any faucet id is parsed: its statics throw until then, and a freshly
 * woken service worker with cached metadata would otherwise miss the allowlist match and count a
 * priced spend as nothing, so a load that fails refuses the spend instead. Once it is loaded, a
 * spend id or allowlist entry it cannot parse refuses the spend too, since a raw-text fallback
 * would miss the allowlist and count a priced spend as nothing. The allowlist sources wait on
 * initial network loads when needed and report their readiness state so an uncached or failed
 * allowlist refuses unpriced assets rather than counting covered spends as zero, and verified basket
 * tokens are refused rather than treated as unmarketed zero-value assets.
 */
const isBasketFaucet = (faucetId: string, declaredBasketIds: ReadonlySet<string>): boolean => {
  if (declaredBasketIds.size === 0) return false;
  const target = canonicalFaucetId(faucetId);
  for (const listedId of declaredBasketIds) {
    if (canonicalFaucetId(listedId) === target) return true;
  }
  return false;
};

export const resolveSpendsUsd = async (spends: readonly IConsumedAssetTotal[], now?: number): Promise<bigint> => {
  const [first] = spends;
  if (first === undefined) return 0n;
  const context = await loadValuationContext(first.faucetId);
  const [bridgeResult, tokenResult] = await Promise.allSettled([
    ensureBridgePriceAllowlist(context.network),
    ensureTokenPriceAssets(context.network)
  ]);
  assertNetworkUnchanged(context.network, first.faucetId);
  // Snapshot both allowlists atomically before any per-spend metadata await so a refresh, version bump, or transient
  // storage error cannot swap, tear, or clear pricing data mid-valuation.
  const tokenSnapshot = peekTokenPriceAllowlistSnapshot(context.network);
  const bridgeSnapshot = readBridgePriceAllowlist(context.network);
  const declaredBasketIds = tokenSnapshot.declaredBasketIds;
  const bridgeReady =
    bridgeResult.status === 'fulfilled' &&
    (bridgeResult.value === 'ready' || bridgeResult.value === 'none') &&
    (bridgeSnapshot.status === 'ready' || bridgeSnapshot.status === 'none');
  const tokenListReady = tokenResult.status === 'fulfilled' && tokenResult.value === 'ready';
  const tokenReady =
    tokenResult.status === 'fulfilled' &&
    (tokenResult.value === 'none' || (tokenResult.value === 'ready' && tokenSnapshot.priceAssets instanceof Map));
  const basketSnapshotReady = !tokenListReady || declaredBasketIds instanceof Set;
  const allowlistReady = bridgeReady && tokenReady && basketSnapshotReady;
  const allowlist: PricedAllowlistSnapshot = {
    tokenPriceAssets: tokenSnapshot.priceAssets,
    bridgeEntries: bridgeSnapshot.entries
  };
  const allowlistCause =
    bridgeResult.status === 'rejected'
      ? bridgeResult.reason
      : tokenResult.status === 'rejected'
        ? tokenResult.reason
        : undefined;
  const priced: (ValuedAsset & { label: string; amount: bigint; priceSymbol: string })[] = [];
  for (const spend of spends) {
    const asset = await identifyValuedAsset(spend.faucetId, context, allowlist);
    if (declaredBasketIds instanceof Set) {
      let basket = false;
      try {
        basket = isBasketFaucet(asset.faucetId, declaredBasketIds);
      } catch (cause) {
        throw new SpendingLimitPriceUnavailableError(asset.symbol, { cause });
      }
      if (basket) throw new SpendingLimitPriceUnavailableError(asset.symbol);
    } else if (tokenListReady) {
      throw new SpendingLimitPriceUnavailableError(asset.symbol);
    }
    if (asset.priceSymbol === undefined) {
      if (!allowlistReady) {
        throw new SpendingLimitPriceUnavailableError(
          asset.symbol,
          allowlistCause !== undefined ? { cause: allowlistCause } : undefined
        );
      }
      continue;
    }
    priced.push({ ...asset, priceSymbol: asset.priceSymbol, label: spend.faucetId, amount: spend.amount });
  }
  const prefetched = await prefetchUsdPrices([...new Set(priced.map(entry => entry.priceSymbol))], now);
  let total = 0n;
  for (const entry of priced) {
    if (entry.nativeId !== undefined) {
      // The native proof must still hold after every price await, not only when the spend was identified.
      try {
        const syncedId = getSdkSyncedNativeAssetIdSync();
        if (!syncedId || canonicalFaucetId(syncedId) !== entry.nativeId) {
          throw new Error('native protocol identity has not been synchronized');
        }
      } catch (cause) {
        throw new SpendingLimitPriceUnavailableError(entry.label, { cause });
      }
    }
    const allowsUnlistedZero = fixedQuote(entry.priceSymbol) === undefined && !isE2eFixtureSymbol(entry.priceSymbol);
    const noUsdMarket = allowsUnlistedZero && hasNoUsdMarket(entry.priceSymbol);
    const priceMicro = noUsdMarket
      ? undefined
      : (prefetched?.get(entry.priceSymbol) ?? (await getPriceMicro(entry.priceSymbol, now)));
    if (priceMicro === undefined) {
      // A verified symbol that neither market lists has no price, like a faucet the wallet does not price.
      if (noUsdMarket) continue;
      throw new SpendingLimitPriceUnavailableError(entry.symbol);
    }
    total += usdMicroFromAmount(entry.amount, entry.decimals, priceMicro);
  }
  return total;
};
