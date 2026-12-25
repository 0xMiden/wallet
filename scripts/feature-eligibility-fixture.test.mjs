import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { createEligibilityFixture } from './feature-eligibility-fixture.mjs';

const fixtures = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(fixture => fixture.close()));
});
const document = (network = 'testnet', version = 13) => ({
  network,
  version,
  features: { earn: true },
  swap: { etaUrl: 'https://quotes.test' }
});
const usdcx = { assetId: 'miden:usdc', faucetId: `0x${'ab'.repeat(15)}`, decimals: 6 };
const nearIntents = {
  serviceUrl: 'https://one-click.example/api',
  midenAssets: { usdcx },
  chains: {
    eth: { name: 'Ethereum', addressKind: 'evm', tokens: { USDC: { assetId: 'eth:usdc', decimals: 6, miden: ['usdcx'] } } }
  }
};
const nearIntentsDocument = (network = 'testnet', version = 13, serviceUrl = nearIntents.serviceUrl) => ({
  network,
  version,
  features: { earn: false, nearIntents: true },
  nearIntents: { ...nearIntents, serviceUrl },
  geo: { wallet: {} }
});
async function start(options = {}) {
  const fixture = await createEligibilityFixture({
    networks: ['testnet'],
    fetchImpl: async () => new Response(JSON.stringify(document())),
    ...options
  });
  fixtures.push(fixture);
  await fixture.listen(0);
  return fixture;
}

test('freezes one upstream policy and serves identical versions in config and decision routes', async () => {
  let calls = 0;
  const fixture = await start({
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify(document()));
    }
  });
  const config = await (await fetch(`${fixture.url}/testnet.json`)).json();
  const decision = await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json();
  assert.equal(calls, 1);
  assert.deepEqual(config.geo.wallet, {});
  assert.deepEqual(decision, {
    network: 'testnet',
    version: 13,
    allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
  });
  assert.equal((await fetch(`${fixture.url}/v1/eligibility?network=devnet`)).status, 400);
});

test('exposes only the most recent eligibility Origin and can clear the observation', async () => {
  const fixture = await start();
  const observationUrl = `${fixture.url}/_fixture/origin`;
  assert.deepEqual(await (await fetch(observationUrl)).json(), { observed: false, origin: null });

  await fetch(`${fixture.url}/v1/eligibility?network=testnet`, { headers: { Origin: 'chrome-extension://test-id' } });
  assert.deepEqual(await (await fetch(observationUrl)).json(), {
    observed: true,
    origin: 'chrome-extension://test-id'
  });

  const reset = await fetch(observationUrl, { method: 'POST' });
  assert.equal(reset.status, 200);
  assert.deepEqual(await (await fetch(observationUrl)).json(), { observed: false, origin: null });
});

test('generates localnet explicitly without requesting a nonexistent published document', async () => {
  const fixture = await start({
    networks: ['localnet'],
    fetchImpl: () => {
      throw new Error('unexpected fetch');
    }
  });
  const config = await (await fetch(`${fixture.url}/localnet.json`)).json();
  assert.equal(config.network, 'localnet');
  assert.deepEqual(config.geo.wallet, {});
  assert.deepEqual(await (await fetch(`${fixture.url}/v1/eligibility?network=localnet`)).json(), {
    network: 'localnet',
    version: 1,
    allowed: { wallet: true, earn: false, swap: false, perps: false, predictions: false }
  });
});

test('lazy source starts before the upstream and follows intentional policy version updates', async () => {
  let current;
  const fixture = await start({
    source: 'http://127.0.0.1:8550',
    lazySource: true,
    fetchImpl: async () => {
      if (!current) throw new Error('not listening');
      return new Response(JSON.stringify(current));
    }
  });
  assert.equal((await fetch(`${fixture.url}/healthz`)).status, 200);
  assert.equal((await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).status, 503);
  current = document('testnet', 14);
  assert.equal((await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json()).version, 14);
  current = document('testnet', 15);
  assert.equal((await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json()).version, 15);
});

test('config overrides update both realms and strict decisions together', async () => {
  const fixture = await start();
  const updated = nearIntentsDocument('testnet', 14);
  const response = await fetch(`${fixture.url}/_fixture/config`, { method: 'POST', body: JSON.stringify(updated) });
  assert.equal(response.status, 200);
  assert.deepEqual(await (await fetch(`${fixture.url}/testnet.json`)).json(), { ...updated, geo: { wallet: {} } });
  assert.deepEqual(await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json(), {
    network: 'testnet',
    version: 14,
    allowed: { wallet: true, earn: false, swap: true, perps: false, predictions: false }
  });
});

test('a Near Intents section alone is eligible only with nearIntents and a valid Miden mapping', async () => {
  const oneClickDocument = {
    network: 'testnet',
    version: 13,
    features: { earn: false, nearIntents: true },
    nearIntents: { ...nearIntents, serviceUrl: 'https://oneclick.example' }
  };
  const fixture = await start({ fetchImpl: async () => new Response(JSON.stringify(oneClickDocument)) });
  const eligible = await fetch(`${fixture.url}/v1/eligibility?network=testnet`);
  assert.deepEqual((await eligible.json()).allowed, { wallet: true, earn: false, swap: true, perps: false, predictions: false });

  const nearIntentsOff = { ...oneClickDocument, version: 14, features: { earn: false, nearIntents: false } };
  await fetch(`${fixture.url}/_fixture/config`, { method: 'POST', body: JSON.stringify(nearIntentsOff) });
  const disabled = await fetch(`${fixture.url}/v1/eligibility?network=testnet`);
  assert.deepEqual((await disabled.json()).allowed, { wallet: true, earn: false, swap: false, perps: false, predictions: false });

  const missingMapping = {
    ...oneClickDocument,
    version: 15,
    nearIntents: { ...nearIntents, serviceUrl: 'https://oneclick.example', midenAssets: {} }
  };
  await fetch(`${fixture.url}/_fixture/config`, { method: 'POST', body: JSON.stringify(missingMapping) });
  const unusable = await fetch(`${fixture.url}/v1/eligibility?network=testnet`);
  assert.deepEqual((await unusable.json()).allowed, { wallet: true, earn: false, swap: false, perps: false, predictions: false });
});

test('HTTP eligibility follows OneClick-only Near Intents policy and validates mappings and service URLs', async () => {
  const networks = ['mainnet', 'testnet', 'devnet', 'localnet'];
  const fixture = await start({
    networks,
    fetchImpl: async url => {
      const network = new URL(url).pathname.split('/').at(-1).replace('.json', '');
      return new Response(JSON.stringify(nearIntentsDocument(network)));
    }
  });
  const update = async (network, config) => {
    const response = await fetch(`${fixture.url}/_fixture/config`, { method: 'POST', body: JSON.stringify(config) });
    assert.equal(response.status, 200);
    return (await fetch(`${fixture.url}/v1/eligibility?network=${network}`)).json();
  };
  for (const network of ['mainnet', 'testnet', 'devnet']) {
    assert.deepEqual(await (await fetch(`${fixture.url}/v1/eligibility?network=${network}`)).json(), {
      network,
      version: 13,
      allowed: { wallet: true, earn: false, swap: true, perps: false, predictions: false }
    });
  }
  assert.deepEqual(await (await fetch(`${fixture.url}/v1/eligibility?network=localnet`)).json(), {
    network: 'localnet',
    version: 1,
    allowed: { wallet: true, earn: false, swap: false, perps: false, predictions: false }
  });

  for (const network of ['mainnet', 'testnet', 'devnet']) {
    for (const [version, serviceUrl] of [[14, 'http://localhost:8551'], [15, 'http://127.0.0.1:8551'], [16, 'http://[::1]:8551']]) {
      const result = await update(network, nearIntentsDocument(network, version, serviceUrl));
      assert.equal(result.version, version);
      assert.equal(result.allowed.swap, false, `${network} must reject HTTP OneClick service URLs`);
    }
  }

  for (const [version, serviceUrl] of [[2, 'http://localhost:8551'], [3, 'http://127.0.0.1:8551'], [4, 'http://[::1]:8551']]) {
    const result = await update('localnet', nearIntentsDocument('localnet', version, serviceUrl));
    assert.equal(result.allowed.swap, true, `${serviceUrl} is a permitted localnet loopback`);
  }
  for (const [version, serviceUrl] of [[5, 'http://one-click.example'], [6, 'http://192.168.1.4:8551']]) {
    const result = await update('localnet', nearIntentsDocument('localnet', version, serviceUrl));
    assert.equal(result.allowed.swap, false, `${serviceUrl} is not an allowed localnet loopback`);
  }

  for (const config of [
    { ...nearIntentsDocument('testnet', 16), features: { earn: false } },
    { ...nearIntentsDocument('testnet', 17), features: { nearIntents: false } },
    { ...nearIntentsDocument('testnet', 18), nearIntents: { ...nearIntents, midenAssets: {} } },
    { ...nearIntentsDocument('testnet', 19), nearIntents: { ...nearIntents, midenAssets: { usdcx: { ...usdcx, assetId: '' } } } },
    { ...nearIntentsDocument('testnet', 20), nearIntents: { ...nearIntents, midenAssets: { usdcx, other: { ...usdcx, faucetId: `0x${'cd'.repeat(15)}` } } } },
    { ...nearIntentsDocument('testnet', 21), nearIntents: { ...nearIntents, midenAssets: { usdcx, other: { ...usdcx, assetId: 'miden:other' } } } },
    { ...nearIntentsDocument('testnet', 22), nearIntents: { ...nearIntents, chains: {} } }
  ]) {
    const result = await update('testnet', config);
    assert.equal(result.allowed.swap, false);
  }
});

test('explicit restricted and failed modes fail closed', async () => {
  const fixture = await start();
  const configured = await fetch(`${fixture.url}/_fixture/config`, {
    method: 'POST',
    body: JSON.stringify(nearIntentsDocument('testnet', 14))
  });
  assert.equal(configured.status, 200);
  assert.equal((await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json()).allowed.swap, true);
  const set = state => fetch(`${fixture.url}/_fixture/response`, { method: 'POST', body: JSON.stringify({ state }) });
  await set('restricted');
  assert.deepEqual((await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json()).allowed, {
    wallet: false,
    earn: false,
    swap: false,
    perps: false,
    predictions: false
  });
  await set('unavailable');
  assert.equal((await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).status, 503);
  assert.equal((await set('invalid')).status, 400);
});

test('loading waits for a state change before allowing wallet access', { timeout: 10_000 }, async () => {
  let onRequestWaiting;
  const enteredWaiting = new Promise(resolve => {
    onRequestWaiting = resolve;
  });
  const fixture = await start({ onRequestWaiting });
  const configured = await fetch(`${fixture.url}/_fixture/config`, {
    method: 'POST',
    body: JSON.stringify(nearIntentsDocument('testnet', 14))
  });
  assert.equal(configured.status, 200);
  const set = state => fetch(`${fixture.url}/_fixture/response`, { method: 'POST', body: JSON.stringify({ state }) });
  await set('loading');
  let settled = false;
  const pending = fetch(`${fixture.url}/v1/eligibility?network=testnet`, {
    signal: AbortSignal.timeout(5_000)
  }).finally(() => {
    settled = true;
  });
  const first = await Promise.race([
    enteredWaiting.then(() => 'waiting'),
    pending.then(
      () => 'responded',
      () => 'rejected'
    )
  ]);
  assert.equal(first, 'waiting', 'loading request must enter waiting before responding');
  assert.equal(settled, false, 'loading response must remain pending before allowing');
  await set('allowed');
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    network: 'testnet',
    version: 14,
    allowed: { wallet: true, earn: false, swap: true, perps: false, predictions: false }
  });
});

test('rejects IP parameters and malformed or foreign config overrides', async () => {
  const fixture = await start();
  assert.equal((await fetch(`${fixture.url}/v1/eligibility?network=testnet&ip=example`)).status, 400);
  assert.equal((await fetch(`${fixture.url}/v1/eligibility?network=testnet&network=testnet`)).status, 400);
  assert.equal(
    (await fetch(`${fixture.url}/_fixture/config`, { method: 'POST', body: JSON.stringify(document('devnet')) }))
      .status,
    400
  );
});

test('explicit prelaunch testnet keeps general onboarding after the published launch without changing eligibility', async () => {
  const published = {
    ...document(),
    mainnetCountdown: { enabled: true, launchAt: '2026-10-26T13:00:00Z' },
    geo: { wallet: {}, earn: { US: true } }
  };
  const fixture = await start({
    prelaunchTestnet: true,
    fetchImpl: async () => new Response(JSON.stringify(published))
  });
  const config = await (await fetch(`${fixture.url}/testnet.json`)).json();
  assert.deepEqual(config, { ...published, mainnetCountdown: { ...published.mainnetCountdown, enabled: false } });
  assert.equal(published.mainnetCountdown.enabled, true);
  assert.deepEqual(await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json(), {
    network: 'testnet',
    version: 13,
    allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
  });
  const updated = { ...published, version: 14, features: { earn: false } };
  await fetch(`${fixture.url}/_fixture/config`, { method: 'POST', body: JSON.stringify(updated) });
  assert.deepEqual(await (await fetch(`${fixture.url}/testnet.json`)).json(), {
    ...updated, mainnetCountdown: { ...published.mainnetCountdown, enabled: false }
  });
  assert.deepEqual(await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json(), {
    network: 'testnet', version: 14, allowed: { wallet: true, earn: false, swap: true, perps: false, predictions: false }
  });
  await fetch(`${fixture.url}/_fixture/response`, { method: 'POST', body: JSON.stringify({ state: 'restricted' }) });
  assert.deepEqual((await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json()).allowed, {
    wallet: false,
    earn: false,
    swap: false,
    perps: false,
    predictions: false
  });
  assert.equal((await fetch(`${fixture.url}/mainnet.json`)).status, 404);
  assert.equal((await fetch(`${fixture.url}/v1/eligibility?network=mainnet`)).status, 400);
});

test('ordinary fixtures retain the real launch state and explicit config updates', async () => {
  const published = { ...document(), mainnetCountdown: { enabled: true, launchAt: '2026-10-26T13:00:00Z' } };
  const fixture = await start({ fetchImpl: async () => new Response(JSON.stringify(published)) });
  assert.equal((await (await fetch(`${fixture.url}/testnet.json`)).json()).mainnetCountdown.enabled, true);
  const updated = { ...published, version: 14, mainnetCountdown: { enabled: false } };
  await fetch(`${fixture.url}/_fixture/config`, { method: 'POST', body: JSON.stringify(updated) });
  assert.deepEqual(await (await fetch(`${fixture.url}/testnet.json`)).json(), { ...updated, geo: { wallet: {} } });
});

test('prelaunch mode refuses Mainnet and mixed-network fixtures', async () => {
  for (const networks of [['mainnet'], ['testnet', 'mainnet'], ['devnet']]) {
    await assert.rejects(
      createEligibilityFixture({
        networks,
        prelaunchTestnet: true,
        fetchImpl: async () => new Response(JSON.stringify(document(networks[0])))
      })
    );
  }
});

test('supports Perps and Predictions capability detection and per-feature allowed overrides on /_fixture/response', async () => {
  const perpsDoc = {
    ...document('testnet', 14),
    features: { earn: true, perps: true, predictions: true },
    perps: { apiUrl: 'http://127.0.0.1:8560', wsBaseUrl: 'ws://127.0.0.1:8560/ws' },
    predictions: { apiUrl: 'http://127.0.0.1:8560', wsBaseUrl: 'ws://127.0.0.1:8560/ws' }
  };
  const fixture = await start({ fetchImpl: async () => new Response(JSON.stringify(perpsDoc)) });
  assert.deepEqual((await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json()).allowed, {
    wallet: true,
    earn: true,
    swap: true,
    perps: true,
    predictions: true
  });

  const override = await fetch(`${fixture.url}/_fixture/response`, {
    method: 'POST',
    body: JSON.stringify({ state: 'allowed', allowed: { perps: false, predictions: false } })
  });
  assert.equal(override.status, 200);
  assert.deepEqual((await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json()).allowed, {
    wallet: true,
    earn: true,
    swap: true,
    perps: false,
    predictions: false
  });

  const reset = await fetch(`${fixture.url}/_fixture/response`, {
    method: 'POST',
    body: JSON.stringify({ state: 'allowed' })
  });
  assert.equal(reset.status, 200);
  assert.deepEqual((await (await fetch(`${fixture.url}/v1/eligibility?network=testnet`)).json()).allowed, {
    wallet: true,
    earn: true,
    swap: true,
    perps: true,
    predictions: true
  });

  const badOverride = await fetch(`${fixture.url}/_fixture/response`, {
    method: 'POST',
    body: JSON.stringify({ state: 'allowed', allowed: { predictions: 'no' } })
  });
  assert.equal(badOverride.status, 400);
});

test('retries transient fetch errors, HTTP 429, and HTTP 5xx up to 3 attempts when reading upstream policy', async () => {
  const scenarios = [
    [
      () => Promise.reject(new TypeError('fetch failed')),
      () => Promise.resolve(new Response('rate limited', { status: 429 })),
      () => Promise.resolve(new Response(JSON.stringify(document())))
    ],
    [
      () => Promise.resolve(new Response('bad gateway', { status: 502 })),
      () => Promise.resolve(new Response('unavailable', { status: 503 })),
      () => Promise.resolve(new Response(JSON.stringify(document('testnet', 17))))
    ]
  ];
  for (const [index, responses] of scenarios.entries()) {
    let calls = 0;
    const fixture = await start({
      retryDelayMs: 0,
      fetchImpl: () => {
        const next = responses[calls];
        calls += 1;
        return next();
      }
    });
    assert.equal(calls, 3, `scenario ${index} must retry until attempt 3 succeeds`);
    const config = await (await fetch(`${fixture.url}/testnet.json`)).json();
    assert.equal(config.version, index === 0 ? 13 : 17);
  }
});

test('fails with HTTP status after exhausting retries on 5xx and immediately on non-retryable 4xx', async () => {
  let calls503 = 0;
  await assert.rejects(
    createEligibilityFixture({
      networks: ['testnet'],
      retryDelayMs: 0,
      fetchImpl: async () => {
        calls503 += 1;
        return new Response('unavailable', { status: 503 });
      }
    }),
    /fixture policy source failed for testnet \(HTTP 503\)/
  );
  assert.equal(calls503, 3);

  let calls404 = 0;
  await assert.rejects(
    createEligibilityFixture({
      networks: ['testnet'],
      retryDelayMs: 0,
      fetchImpl: async () => {
        calls404 += 1;
        return new Response('not found', { status: 404 });
      }
    }),
    /fixture policy source failed for testnet \(HTTP 404\)/
  );
  assert.equal(calls404, 1);
});

test('retries transient body-read failures, fails fast on invalid JSON, and cancels terminal non-ok bodies', async () => {
  let bodyCalls = 0;
  const fixture = await start({
    retryDelayMs: 0,
    fetchImpl: async () => {
      bodyCalls += 1;
      if (bodyCalls === 1) {
        return {
          ok: true,
          status: 200,
          text: async () => {
            throw new TypeError('body stream reset');
          },
          body: { cancel: async () => {} }
        };
      }
      return new Response(JSON.stringify(document('testnet', 19)));
    }
  });
  assert.equal(bodyCalls, 2);
  assert.equal((await (await fetch(`${fixture.url}/testnet.json`)).json()).version, 19);

  let badJsonCalls = 0;
  await assert.rejects(
    createEligibilityFixture({
      networks: ['testnet'],
      retryDelayMs: 0,
      fetchImpl: async () => {
        badJsonCalls += 1;
        return new Response('{not-json', { status: 200 });
      }
    }),
    SyntaxError
  );
  assert.equal(badJsonCalls, 1);

  for (const status of [404, 503]) {
    let cancelled = 0;
    await assert.rejects(
      createEligibilityFixture({
        networks: ['testnet'],
        retryDelayMs: 0,
        fetchImpl: async () => ({
          ok: false,
          status,
          body: {
            cancel: async () => {
              cancelled += 1;
            }
          }
        })
      }),
      new RegExp(`HTTP ${status}`)
    );
    assert.equal(cancelled, status === 404 ? 1 : 3, `HTTP ${status} must cancel response.body on every attempt`);
  }
});

test('keeps default eager retry budget below start-e2e-eligibility 30s readiness deadline', async () => {
  const { readFile } = await import('node:fs/promises');
  const fixtureSource = await readFile(new URL('./feature-eligibility-fixture.mjs', import.meta.url), 'utf8');
  const launcherSource = await readFile(new URL('./start-e2e-eligibility.mjs', import.meta.url), 'utf8');
  const maxAttempts = Number(/const maxAttempts = (\d+);/.exec(fixtureSource)?.[1]);
  const attemptTimeoutMs = Number(/const attemptTimeoutMs = ([\d_]+);/.exec(fixtureSource)?.[1].replaceAll('_', ''));
  const retryDelayMs = Number(/retryDelayMs = ([\d_]+)/.exec(fixtureSource)?.[1].replaceAll('_', ''));
  const launcherDeadlineMs = Number(/Date\.now\(\) \+ ([\d_]+)/.exec(launcherSource)?.[1].replaceAll('_', ''));
  assert.ok(maxAttempts > 0 && attemptTimeoutMs > 0 && retryDelayMs >= 0 && launcherDeadlineMs > 0);
  const worstCaseMs = maxAttempts * attemptTimeoutMs + (maxAttempts - 1) * retryDelayMs;
  assert.ok(
    worstCaseMs < launcherDeadlineMs,
    `worst-case retry budget ${worstCaseMs}ms must stay below launcher deadline ${launcherDeadlineMs}ms`
  );
});

test('aborts retrying siblings on eager failure and coalesces or cancels lazySource retries on close', async () => {
  let siblingAborted = false;
  const startedEager = Date.now();
  await assert.rejects(
    createEligibilityFixture({
      networks: ['mainnet', 'testnet'],
      retryDelayMs: 5_000,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/mainnet.json')) {
          return new Response('missing', { status: 404 });
        }
        init.signal.addEventListener('abort', () => {
          siblingAborted = true;
        });
        return new Response('unavailable', { status: 503 });
      }
    }),
    /HTTP 404/
  );
  assert.equal(siblingAborted, true);
  assert.ok(Date.now() - startedEager < 1_000, 'eager failure must abort sibling retryDelayMs immediately');

  let lazyCalls = 0;
  let releaseFirst;
  const firstStarted = new Promise(resolve => {
    releaseFirst = resolve;
  });
  let lazyAborted = false;
  const fixture = await createEligibilityFixture({
    networks: ['testnet'],
    lazySource: true,
    retryDelayMs: 5_000,
    fetchImpl: async (_url, init) => {
      lazyCalls += 1;
      init.signal.addEventListener('abort', () => {
        lazyAborted = true;
      });
      releaseFirst();
      return new Response('unavailable', { status: 503 });
    }
  });
  await fixture.listen(0);
  const req1 = fetch(`${fixture.url}/testnet.json`).catch(() => undefined);
  const req2 = fetch(`${fixture.url}/testnet.json`).catch(() => undefined);
  await firstStarted;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(lazyCalls, 1);
  const startedClose = Date.now();
  await fixture.close();
  await Promise.all([req1, req2]);
  assert.equal(lazyAborted, true);
  assert.ok(Date.now() - startedClose < 1_000, 'close() must abort retryDelayMs immediately');

  let coalesceCalls = 0;
  let releaseDoc;
  let markStarted;
  const docStarted = new Promise(resolve => {
    markStarted = resolve;
  });
  const docReady = new Promise(resolve => {
    releaseDoc = resolve;
  });
  const coalescingFixture = await createEligibilityFixture({
    networks: ['testnet'],
    lazySource: true,
    retryDelayMs: 0,
    fetchImpl: async () => {
      coalesceCalls += 1;
      markStarted();
      await docReady;
      return new Response(
        JSON.stringify({
          network: 'testnet',
          version: 1,
          'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
          supportedEvmChains: {},
          features: { earn: false },
          geo: { wallet: {} }
        }),
        { status: 200 }
      );
    }
  });
  await coalescingFixture.listen(0);
  const both = Promise.all([
    fetch(`${coalescingFixture.url}/testnet.json`).then(res => res.json()),
    fetch(`${coalescingFixture.url}/testnet.json`).then(res => res.json())
  ]);
  await docStarted;
  await new Promise(resolve => setTimeout(resolve, 50));
  releaseDoc();
  const [doc1, doc2] = await both;
  await coalescingFixture.close();
  assert.equal(coalesceCalls, 1);
  assert.equal(doc1.version, 1);
  assert.equal(doc2.version, 1);
});
