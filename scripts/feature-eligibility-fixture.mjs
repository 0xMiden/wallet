import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const PUBLISHED_SOURCE = 'https://raw.githubusercontent.com/0xMiden/wallet-config/main';
const NETWORKS = new Set(['mainnet', 'testnet', 'devnet', 'localnet']);
const MODES = new Set(['allowed', 'restricted', 'unavailable', 'loading']);
const record = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'cross-origin-resource-policy': 'cross-origin'
};

const localnetDocument = () => ({
  network: 'localnet',
  version: 1,
  'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
  supportedEvmChains: {},
  features: { earn: false },
  geo: { wallet: {} }
});

function enrich(document, network) {
  if (!document || document.network !== network || !Number.isSafeInteger(document.version) || document.version < 1) {
    throw new Error('invalid fixture policy');
  }
  return { ...document, geo: { ...document.geo, wallet: document.geo?.wallet ?? {} } };
}

function hasControlCharacters(value) {
  return [...value].some(character => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });
}

// Reads the top-level `nearIntents` section. Its `midenAssets` and `chains` are maps keyed by id.
function hasNearIntents(document) {
  if (document.features?.nearIntents !== true) return false;
  const config = document.nearIntents;
  if (!record(config) || !record(config.chains) || Object.keys(config.chains).length < 1) return false;
  if (!record(config.midenAssets)) return false;
  const midenAssets = Object.values(config.midenAssets);
  if (midenAssets.length < 1 || midenAssets.length > 64) return false;
  if (typeof config.serviceUrl !== 'string' || config.serviceUrl.length > 512) return false;
  let serviceUrl;
  try {
    serviceUrl = new URL(config.serviceUrl);
  } catch {
    return false;
  }
  const localHttp =
    document.network === 'localnet' &&
    serviceUrl.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(serviceUrl.hostname);
  if (
    (serviceUrl.protocol !== 'https:' && !localHttp) ||
    serviceUrl.username ||
    serviceUrl.password ||
    serviceUrl.search ||
    serviceUrl.hash
  ) {
    return false;
  }
  const assetIds = new Set();
  const faucetIds = new Set();
  return midenAssets.every(asset => {
    if (
      !record(asset) ||
      typeof asset.assetId !== 'string' ||
      asset.assetId.length < 1 ||
      asset.assetId.length > 256 ||
      hasControlCharacters(asset.assetId) ||
      typeof asset.faucetId !== 'string' ||
      !/^0x[0-9a-f]{30}$/i.test(asset.faucetId) ||
      !Number.isSafeInteger(asset.decimals) ||
      asset.decimals < 0 ||
      asset.decimals > 38
    ) {
      return false;
    }
    const faucetId = asset.faucetId.toLowerCase();
    if (assetIds.has(asset.assetId) || faucetIds.has(faucetId)) return false;
    assetIds.add(asset.assetId);
    faucetIds.add(faucetId);
    return true;
  });
}

function hasSwapCapability(document) {
  const hasDexSolver = typeof document.swap?.etaUrl === 'string' && document.swap.etaUrl.length > 0;
  return hasDexSolver || hasNearIntents(document);
}

function hasMarketCapability(enabled, section) {
  if (enabled !== true) return false;
  if (!record(section) || typeof section.apiUrl !== 'string' || typeof section.wsBaseUrl !== 'string') return false;
  try {
    const api = new URL(section.apiUrl);
    const ws = new URL(section.wsBaseUrl);
    const localHost = value => ['localhost', '127.0.0.1', '[::1]'].includes(value.hostname);
    const apiOk = api.protocol === 'https:' || (api.protocol === 'http:' && localHost(api));
    const wsOk = ws.protocol === 'wss:' || (ws.protocol === 'ws:' && localHost(ws));
    return (
      apiOk &&
      wsOk &&
      !api.username &&
      !api.password &&
      !api.search &&
      !api.hash &&
      !ws.username &&
      !ws.password &&
      !ws.search &&
      !ws.hash
    );
  } catch {
    return false;
  }
}

/** Real HTTP decisions for explicitly compiled E2E builds, shared by page and background realms. */
export async function createEligibilityFixture({
  networks = ['mainnet', 'testnet', 'devnet'],
  source = PUBLISHED_SOURCE,
  lazySource = false,
  prelaunchTestnet = false,
  fetchImpl = fetch,
  retryDelayMs = 1000,
  onRequestWaiting
} = {}) {
  if (!networks.length || networks.some(network => !NETWORKS.has(network))) throw new Error('invalid fixture networks');
  if (prelaunchTestnet && (networks.length !== 1 || networks[0] !== 'testnet')) {
    throw new Error('Prelaunch fixture requires testnet only');
  }
  // General onboarding tests and the Home benchmark need a stable testnet scenario,
  // independent of the published launch clock. This is explicit fixture data, never
  // an eligibility override or a Mainnet access-code exemption.
  const prepare = (document, network) => {
    const policy = enrich(document, network);
    return prelaunchTestnet ? { ...policy, mainnetCountdown: { ...policy.mainnetCountdown, enabled: false } } : policy;
  };
  const selected = new Set(networks);
  const documents = new Map();
  const waiting = new Set();
  let lastEligibilityOrigin;
  let mode = 'allowed';
  let allowedOverrides;
  const maxAttempts = 3;
  const attemptTimeoutMs = 8_000;
  const shutdown = new AbortController();
  const inFlight = new Map();
  const readSource = async (network, outerSignal = shutdown.signal) => {
    const url = `${source.replace(/\/$/, '')}/${network}.json`;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (outerSignal.aborted) throw outerSignal.reason;
      let text;
      let terminalError;
      let attemptFailure;
      try {
        // 3 * 8s + 2 * 1s = 26s max, staying under start-e2e-eligibility.mjs's 30s readiness deadline.
        const response = await fetchImpl(url, {
          signal: AbortSignal.any([outerSignal, AbortSignal.timeout(attemptTimeoutMs)])
        });
        if (!response.ok) {
          await response.body?.cancel?.().catch(() => {});
          const retryable = response.status === 429 || response.status >= 500;
          if (!retryable || attempt === maxAttempts) {
            terminalError = new Error(`fixture policy source failed for ${network} (HTTP ${response.status})`);
          } else {
            attemptFailure = `HTTP ${response.status}`;
          }
        } else {
          text = await response.text();
        }
      } catch (error) {
        if (outerSignal.aborted || attempt === maxAttempts) throw error;
        attemptFailure = error instanceof Error ? error.message : String(error);
      }
      if (terminalError) throw terminalError;
      if (text !== undefined) return prepare(JSON.parse(text), network);
      if (attemptFailure) {
        process.stderr.write(
          `Eligibility fixture attempt ${attempt}/${maxAttempts} failed for ${network}: ${attemptFailure}\n`
        );
      }
      if (retryDelayMs > 0) await delay(retryDelayMs, undefined, { signal: outerSignal });
    }
  };
  if (!lazySource) {
    const startup = new AbortController();
    const startupSignal = AbortSignal.any([shutdown.signal, startup.signal]);
    let firstError;
    let hasError = false;
    await Promise.allSettled(
      networks.map(async network => {
        try {
          documents.set(
            network,
            network === 'localnet' ? localnetDocument() : await readSource(network, startupSignal)
          );
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
          startup.abort(error);
        }
      })
    );
    if (hasError) throw firstError;
  }
  const read = network => {
    if (documents.has(network)) return Promise.resolve(documents.get(network));
    if (!lazySource) return Promise.resolve(undefined);
    if (!inFlight.has(network)) {
      const pending = readSource(network).finally(() => inFlight.delete(network));
      inFlight.set(network, pending);
    }
    return inFlight.get(network);
  };
  const send = (response, status, body) => {
    if (response.destroyed) return;
    response.writeHead(status, HEADERS);
    response.end(JSON.stringify(body));
  };
  const readBody = async request => {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 256 * 1024) throw new Error('fixture body too large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  const answer = async (response, network) => {
    if (response.destroyed) return;
    if (mode === 'loading') {
      const pending = { response, network };
      waiting.add(pending);
      onRequestWaiting?.();
      response.once('close', () => waiting.delete(pending));
      return;
    }
    if (mode === 'unavailable') return send(response, 503, { error: 'eligibility_unavailable' });
    try {
      const document = await read(network);
      const wallet = allowedOverrides?.wallet ?? mode === 'allowed';
      const baseAllowed = {
        wallet,
        earn: wallet && (allowedOverrides?.earn ?? document.features?.earn === true),
        swap: wallet && (allowedOverrides?.swap ?? hasSwapCapability(document)),
        perps: wallet && (allowedOverrides?.perps ?? hasMarketCapability(document.features?.perps, document.perps)),
        predictions:
          wallet &&
          (allowedOverrides?.predictions ?? hasMarketCapability(document.features?.predictions, document.predictions))
      };
      send(response, 200, {
        network,
        version: document.version,
        allowed: wallet ? baseAllowed : { wallet: false, earn: false, swap: false, perps: false, predictions: false }
      });
    } catch {
      send(response, 503, { error: 'eligibility_unavailable' });
    }
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    try {
      if (request.method === 'OPTIONS') return send(response, 204, undefined);
      if (request.method === 'GET' && url.pathname === '/healthz') return send(response, 200, { ready: true });
      if (request.method === 'GET' && url.pathname === '/_fixture/origin') {
        return send(response, 200, {
          observed: lastEligibilityOrigin !== undefined,
          origin: lastEligibilityOrigin ?? null
        });
      }
      if (request.method === 'POST' && url.pathname === '/_fixture/origin') {
        lastEligibilityOrigin = undefined;
        return send(response, 200, { reset: true });
      }
      if (request.method === 'POST' && url.pathname === '/_fixture/response') {
        const { state, allowed } = await readBody(request);
        if (!MODES.has(state)) return send(response, 400, { error: 'invalid_state' });
        if (allowed !== undefined) {
          if (!record(allowed)) return send(response, 400, { error: 'invalid_allowed' });
          const validKeys = new Set(['wallet', 'earn', 'swap', 'perps', 'predictions']);
          for (const [key, value] of Object.entries(allowed)) {
            if (!validKeys.has(key) || typeof value !== 'boolean') {
              return send(response, 400, { error: 'invalid_allowed' });
            }
          }
          allowedOverrides = { ...allowed };
        } else {
          allowedOverrides = undefined;
        }
        mode = state;
        send(response, 200, { state, ...(allowedOverrides ? { allowed: allowedOverrides } : {}) });
        const pending = [...waiting];
        waiting.clear();
        pending.forEach(({ response, network }) => void answer(response, network));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/_fixture/config') {
        const document = await readBody(request);
        if (!selected.has(document.network)) return send(response, 400, { error: 'invalid_network' });
        documents.set(document.network, prepare(document, document.network));
        return send(response, 200, { network: document.network, version: document.version });
      }
      const configNetwork = /^\/(mainnet|testnet|devnet|localnet)\.json$/.exec(url.pathname)?.[1];
      if (request.method === 'GET' && configNetwork && selected.has(configNetwork)) {
        return send(response, 200, await read(configNetwork));
      }
      if (request.method === 'GET' && url.pathname === '/v1/eligibility') {
        const network = url.searchParams.get('network');
        if (!selected.has(network) || [...url.searchParams.keys()].length !== 1) {
          return send(response, 400, { error: 'invalid_request' });
        }
        lastEligibilityOrigin = request.headers.origin ?? null;
        return await answer(response, network);
      }
      send(response, 404, { error: 'not_found' });
    } catch {
      send(response, 400, { error: 'invalid_fixture_request' });
    }
  });
  return {
    get url() {
      return `http://127.0.0.1:${server.address().port}`;
    },
    listen: port =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      }),
    close: async () => {
      shutdown.abort(new Error('eligibility fixture closed'));
      waiting.forEach(({ response }) => response.destroy());
      const closeServer = new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      await Promise.allSettled([closeServer, ...inFlight.values()]);
      await closeServer;
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const value = key => args[args.indexOf(key) + 1];
  const fixture = await createEligibilityFixture({
    networks: args.includes('--networks') ? value('--networks').split(',') : undefined,
    source: args.includes('--source') ? value('--source') : undefined,
    lazySource: args.includes('--lazy-source'),
    prelaunchTestnet: args.includes('--prelaunch-testnet')
  });
  await fixture.listen(args.includes('--port') ? Number(value('--port')) : 8551);
  process.stdout.write(`Eligibility fixture listening at ${fixture.url}\n`);
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.once(signal, () => void fixture.close().then(() => process.exit(0)));
}
