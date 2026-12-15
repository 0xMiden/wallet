import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/**
 * Every build-time env var read by vite.mobile.config.ts and package.json's
 * test:e2e:mobile:build script, plus WALLETCONNECT_PROJECT_ID / endpoints.
 * Any change to these values changes the built App.app bundle and must produce
 * a distinct iOS simulator app cache key.
 */
export const MOBILE_BUILD_ENV_KEYS = [
  'APTABASE_APP_KEY',
  'APTABASE_HOST',
  'COMMAND_AI_PROXY_URL',
  'DEBUG_DAPP_BRIDGE',
  'E2E_EVM_RPC_URL',
  'E2E_NETWORK',
  'FEATURE_ELIGIBILITY_URL',
  'MIDEN_ALERTS_API_URL',
  'MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES',
  'MIDEN_E2E_DISABLE_SIDEPANEL',
  'MIDEN_E2E_FALCON_GUARDIAN_URL',
  'MIDEN_E2E_NO_TRANSACTIONS',
  'MIDEN_E2E_ONE_CLICK_MANAGER_PUBLIC_KEY',
  'MIDEN_E2E_ONE_CLICK_TESTNET',
  'MIDEN_E2E_PIN_TESTNET',
  'MIDEN_E2E_TEST',
  'MIDEN_E2E_USDCX_CHAIN',
  'MIDEN_ELIGIBILITY_OPEN',
  'MIDEN_EVM_RELAY_URL',
  'MIDEN_EXPLORE_CONFIG_URL',
  'MIDEN_FEE_FAUCET_ID',
  'MIDEN_NETWORK',
  'MIDEN_NOTE_TRANSPORT_URL',
  'MIDEN_REMOTE_CONFIG_URL',
  'MIDEN_UPDATE_NOTIFICATIONS',
  'MIDEN_USE_MOCK_CLIENT',
  'MIDEN_WALLET_API_URL',
  'MIDEN_WRITE_DEADLINE_MS',
  'MODE_ENV',
  'NODE_ENV',
  'SENTRY_DSN',
  'WALLETCONNECT_PROJECT_ID'
];

/** @param {Record<string, string | undefined>} [env] */
export function hashMobileBuildEnv(env = process.env) {
  const network = env.E2E_NETWORK || env.MIDEN_NETWORK || 'testnet';
  const normalized = {
    ...env,
    E2E_NETWORK: env.E2E_NETWORK || network,
    MIDEN_NETWORK: network,
    MIDEN_E2E_TEST: env.MIDEN_E2E_TEST || 'true',
    MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES: env.MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES || 'true'
  };

  const payload = Object.fromEntries(MOBILE_BUILD_ENV_KEYS.map(key => [key, normalized[key] ?? '']));

  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${hashMobileBuildEnv()}\n`);
}
