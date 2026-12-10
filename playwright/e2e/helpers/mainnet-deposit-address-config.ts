/**
 * The config overlay of the mainnet deposit-address job. The job serves the published mainnet document with a
 * `relay` section and a `deposit` section added, so that the wallet opens the deposit-address form. The values come
 * from repository variables, never from a secret. The rules are the rules of `readRelay` and `readDeposit` in
 * `src/lib/remote-config/schema.ts`.
 */
import type { CaliburPin } from '../../../src/lib/evm-relay/batch/calibur';

export { startMainnetLoopConfigServer } from './mainnet-loop-config';

/** The Calibur pin of `services/evm-relay/wrangler.jsonc`. The same contract and code is on each served chain. */
export const MAINNET_RELAY_CALIBUR: Readonly<CaliburPin> = Object.freeze({
  address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
  runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
  domainName: 'Calibur',
  domainVersion: '1.0.0'
});

export interface MainnetRelayGate {
  /** The relay service, `https:`, with no credentials, query, fragment or trailing slash. */
  baseUrl: string;
  /** The account that executes the batches, in lower case. */
  executor: string;
  /** The account that the wallet pays in `deduct` mode, in lower case. Without it the wallet pays the executor. */
  feeRecipient?: string;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

function nonZeroAddress(value: string | undefined, name: string): string {
  const trimmed = value?.trim() ?? '';
  if (!ADDRESS.test(trimmed) || trimmed.toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`${name} must be a non-zero EVM address`);
  }
  return trimmed.toLowerCase();
}

/** The base URL as the wallet accepts it, or an error. */
function relayBaseUrl(value: string | undefined): string {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '' || trimmed.endsWith('/') || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('E2E_MAINNET_RELAY_BASE_URL must be an https URL with no trailing slash, query or fragment');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('E2E_MAINNET_RELAY_BASE_URL is not a URL');
  }
  if (url.protocol !== 'https:' || url.hostname === '' || url.username !== '' || url.password !== '') {
    throw new Error('E2E_MAINNET_RELAY_BASE_URL must be an https URL with no credentials');
  }
  return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
}

/**
 * The relay values of the job, from the job's environment (the repository variables). The base URL and the executor
 * are necessary; the fee recipient is optional.
 */
export function readMainnetRelayGate(env: Readonly<Record<string, string | undefined>>): MainnetRelayGate {
  const baseUrl = relayBaseUrl(env.E2E_MAINNET_RELAY_BASE_URL);
  const executor = nonZeroAddress(env.E2E_MAINNET_RELAY_EXECUTOR, 'E2E_MAINNET_RELAY_EXECUTOR');
  const recipient = env.E2E_MAINNET_RELAY_FEE_RECIPIENT?.trim() ?? '';
  return recipient === ''
    ? { baseUrl, executor }
    : { baseUrl, executor, feeRecipient: nonZeroAddress(recipient, 'E2E_MAINNET_RELAY_FEE_RECIPIENT') };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A copy of the published mainnet `document` with the deposit-address relay on: `features.relayDeposit`, the `relay`
 * section of `gate` with the pinned Calibur, and a `deposit` section that makes the deposit-address form the default
 * and hides the setting. The fee limits stay the defaults of the wallet (`DEFAULT_RELAY_MAX_FEE`). The input is not
 * changed.
 */
export function overlayMainnetDepositAddressConfig(document: unknown, gate: MainnetRelayGate): Record<string, unknown> {
  if (
    !isObject(document) ||
    document.network !== 'mainnet' ||
    typeof document.version !== 'number' ||
    !Number.isSafeInteger(document.version) ||
    document.version < 1 ||
    !isObject(document.features)
  ) {
    throw new Error('Only a versioned mainnet document with features takes the deposit-address overlay');
  }
  // The job variables replace a `relay` or `deposit` section that the published document has: the job tests the relay
  // that its variables name.
  const relay: Record<string, unknown> = {
    baseUrl: gate.baseUrl,
    executor: gate.executor,
    calibur: { ...MAINNET_RELAY_CALIBUR }
  };
  if (gate.feeRecipient !== undefined) relay.feeRecipient = gate.feeRecipient;
  return {
    ...document,
    features: { ...document.features, relayDeposit: true },
    relay,
    deposit: { defaultMode: 'deposit-address', userSelectable: false }
  };
}
