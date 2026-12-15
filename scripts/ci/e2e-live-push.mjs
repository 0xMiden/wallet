import { pathToFileURL } from 'node:url';

const CONFIG_ROOT = 'https://raw.githubusercontent.com/0xMiden/wallet-config/main';
const EXPECTED_TITLE = 'Bread';
const EXPECTED_BODY = 'Open Bread to view your test alert.';

export async function checkLivePushRelay(network, fetchConfig = fetch) {
  if (network !== 'mainnet' && network !== 'testnet') throw new Error('Expected mainnet or testnet');

  async function readJson(url) {
    const response = await fetchConfig(url, {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error(`Live push prerequisite returned HTTP ${response.status}`);
    return response.json();
  }

  const config = await readJson(`${CONFIG_ROOT}/${network}.json`);
  const rawUrl = config?.alerts?.serviceUrl;
  const url = typeof rawUrl === 'string' && URL.canParse(rawUrl) ? new URL(rawUrl) : null;
  if (
    config?.network !== network ||
    config?.features?.alertsPush !== true ||
    config?.alerts?.platforms?.android !== true ||
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  ) {
    throw new Error(`Published ${network} config does not enable an HTTPS Android alerts relay`);
  }

  const endpoint = url.href.replace(/\/+$/, '');
  const health = await readJson(`${endpoint}/healthz`);
  if (health?.ok !== true || health?.service !== 'alerts-push') {
    throw new Error(`${network} alerts relay did not return its expected health response`);
  }
  return endpoint;
}

export function hasNewRelayNotification(before, delivered) {
  const previous = new Set(before.map(notification => notification.id));
  return delivered.some(
    notification =>
      Number.isInteger(notification.id) &&
      notification.id > 0 &&
      !previous.has(notification.id) &&
      notification.title === EXPECTED_TITLE &&
      notification.body === EXPECTED_BODY
  );
}

export function livePushDeleteAcknowledged(body) {
  return body !== null && typeof body === 'object' && body.deleted === true;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [, , mode, network] = process.argv;
  const run =
    mode === '--preflight'
      ? checkLivePushRelay(network)
      : Promise.reject(new Error('Usage: e2e-live-push.mjs --preflight <mainnet|testnet>'));
  run.then(() => console.log(`${network} Android alerts relay is configured and healthy`)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
