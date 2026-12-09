import { fetchTokenMetadata } from 'lib/miden/metadata';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import { usdMicroFromAmount } from 'lib/miden/spending-limits/valuation';
import { canonicalFaucetId, strictPriceSymbolFor } from 'lib/miden/swap/tokens';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import type { TokenPrices } from 'lib/prices/binance';
import { hasNoUsdMarket } from 'lib/prices/feed';
import { fixedQuote } from 'lib/prices/fixed';
import { getPriceMicro } from 'lib/prices/usd';

export interface RewardsValuationInput {
  faucetId?: string;
  amount?: bigint;
  network: string;
  /** Optional explicit verified metadata/prices (useful in synchronous tests and batch valuation). */
  metadata?: AssetMetadata | null;
  nativeFaucetId?: string | null;
  prices?: TokenPrices;
  nowMs?: number;
}

/**
 * Fail-closed USD valuation for Miden assets.
 *
 * Returns `0` for any unverified, unknown-scale, or unpriced custom faucet. Never trusts unallowlisted
 * symbols or local token metadata overrides unless the faucet id is explicitly on the verified price
 * allowlist (`strictPriceSymbolFor`) or is the canonical native USDCx faucet.
 */
export async function valueMidenAssetUsd(input: RewardsValuationInput): Promise<number> {
  if (!input.faucetId || typeof input.amount !== 'bigint' || input.amount <= 0n) return 0;

  try {
    await ensureSdkWasmReady();
  } catch {
    // Allow canonicalFaucetId below to fail closed if WASM SDK cannot initialize.
  }

  let canonicalId: string;
  try {
    canonicalId = canonicalFaucetId(input.faucetId);
  } catch {
    return 0;
  }

  const nativeId = input.nativeFaucetId ?? getNativeAssetIdSync();
  let isCanonicalNative = false;
  if (nativeId) {
    try {
      isCanonicalNative = canonicalFaucetId(nativeId) === canonicalId;
    } catch {
      isCanonicalNative = false;
    }
  }

  let metadata: AssetMetadata | undefined = input.metadata ?? undefined;
  if (!metadata) {
    if (isCanonicalNative) {
      metadata = { decimals: 6, symbol: 'USDCX', name: 'USDCX' };
    } else {
      try {
        metadata = await fetchTokenMetadata(canonicalId);
      } catch {
        return 0;
      }
    }
  }
  if (!metadata || !hasKnownScale(metadata) || metadata.scaleFromOverride === true) return 0;

  let priceSymbol: string | undefined;
  try {
    priceSymbol = isCanonicalNative ? 'USDCX' : strictPriceSymbolFor(canonicalId, metadata.symbol, input.network);
  } catch {
    return 0;
  }
  if (!priceSymbol) return 0;

  const fixed = fixedQuote(priceSymbol);
  if (fixed) {
    const micro = usdMicroFromAmount(input.amount, metadata.decimals, BigInt(Math.round(fixed.price * 1_000_000)));
    return Number(micro) / 1_000_000;
  }

  if (hasNoUsdMarket(priceSymbol)) return 0;

  let priceMicro: bigint | undefined;
  const cachedPrice = input.prices?.[priceSymbol]?.price;
  if (typeof cachedPrice === 'number' && Number.isFinite(cachedPrice) && cachedPrice > 0) {
    priceMicro = BigInt(Math.round(cachedPrice * 1_000_000));
  } else {
    // Always use spot lookup with default Unix seconds so usd_price_cache.fetchedAt is never poisoned by ms/historical timestamps.
    priceMicro = await getPriceMicro(priceSymbol);
  }
  if (!priceMicro || priceMicro <= 0n) return 0;

  const usdMicro = usdMicroFromAmount(input.amount, metadata.decimals, priceMicro);
  return Number(usdMicro) / 1_000_000;
}

/**
 * Pure synchronous fail-closed USD helper when the caller already verified price & scale.
 */
export function valueKnownUsd(amount: bigint, decimals: number, priceUsd: number): number {
  if (typeof amount !== 'bigint' || amount <= 0n) return 0;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return 0;
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) return 0;
  const priceMicro = BigInt(Math.round(priceUsd * 1_000_000));
  if (priceMicro <= 0n) return 0;
  return Number(usdMicroFromAmount(amount, decimals, priceMicro)) / 1_000_000;
}

/**
 * Safely parses a positive finite USD amount from external quote/fill strings; returns 0 otherwise.
 */
export function parsePositiveUsd(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return 0;
}
