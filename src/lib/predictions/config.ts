import type { PredictionsConfig } from 'lib/remote-config/schema';

export const PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD = 1;
export const PREDICTIONS_WITHDRAW3_FEE_USD = 1;
export const PREDICTIONS_WITHDRAW3_MIN_USD = 2;
export const PREDICTIONS_MIN_ORDER_NOTIONAL_USD = 10;

export const PREDICTIONS_GAP_LIMIT = 5;
export const PREDICTIONS_MAX_CONSECUTIVE_UNFUNDED_BURNERS = 5;
export const PREDICTIONS_RECOVERY_BATCH_SIZE = 10;

/**
 * Heartbeat MUST stay strictly shorter than stale-price timeout so an open
 * silent socket with prior price activity stays healthy without triggering false
 * stale alarms between sparse outcome updates.
 */
export const PREDICTIONS_WS_HEARTBEAT_MS = 10_000;
export const PREDICTIONS_STALE_PRICE_MS = 15_000;

export const PREDICTIONS_SLIPPAGE_DEFAULT_BPS = 100;
export const PREDICTIONS_SLIPPAGE_MIN_BPS = 10;
export const PREDICTIONS_SLIPPAGE_MAX_BPS = 500;

export const PREDICTIONS_DUST_EXPOSURE_USD = 0.01;
export const PREDICTIONS_MAX_PRICE_DECIMALS = 5;

export const PREDICTIONS_DEFAULT_MAINNET_API_URL = 'https://api.hyperliquid.xyz';
export const PREDICTIONS_DEFAULT_MAINNET_WS_URL = 'wss://api.hyperliquid.xyz/ws';
export const PREDICTIONS_DEFAULT_TESTNET_API_URL = 'https://api.hyperliquid-testnet.xyz';
export const PREDICTIONS_DEFAULT_TESTNET_WS_URL = 'wss://api.hyperliquid-testnet.xyz/ws';

export function predictionsProviderKey(config: PredictionsConfig | null): string | null {
  if (!config) return null;
  return JSON.stringify([
    config.venue ?? 'hyperliquid-hip4',
    config.isTestnet,
    config.apiUrl ?? PREDICTIONS_DEFAULT_MAINNET_API_URL,
    config.wsBaseUrl ?? PREDICTIONS_DEFAULT_MAINNET_WS_URL
  ]);
}

export const PREDICTIONS_TITLE_CACHE_STORAGE_KEY = 'predictions_title_cache_v1';
export const PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY = 'predictions_pending_cloids_v1';
export const PREDICTIONS_PENDING_CLOID_TTL_MS = 10 * 60_000;
export const PREDICTIONS_PREFS_STORAGE_KEY = 'predictions_prefs_v1';
