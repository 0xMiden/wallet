import assert from 'node:assert/strict';
import test from 'node:test';

import { checkLivePushRelay, hasNewRelayNotification } from './e2e-live-push.mjs';

test('fails when published mainnet or testnet does not enable Android push', async () => {
  for (const network of ['mainnet', 'testnet']) {
    const requested = [];
    await assert.rejects(
      checkLivePushRelay(network, async url => {
        requested.push(url);
        return Response.json({ network, features: {}, alerts: { serviceUrl: 'https://push.example' } });
      }),
      /does not enable an HTTPS Android alerts relay/
    );
    assert.deepEqual(requested, [`https://raw.githubusercontent.com/0xMiden/wallet-config/main/${network}.json`]);
  }
});

test('preflight confirms the published relay identifies itself on its health route', async () => {
  const requested = [];
  const fetchConfig = async url => {
    requested.push(url);
    return url.endsWith('/healthz')
      ? Response.json({ service: 'alerts-push', ok: true })
      : Response.json({
          network: 'mainnet',
          features: { alertsPush: true },
          alerts: { serviceUrl: 'https://push.example/base', platforms: { android: true } }
        });
  };
  assert.equal(await checkLivePushRelay('mainnet', fetchConfig), 'https://push.example/base');
  assert.equal(requested.at(-1), 'https://push.example/base/healthz');
});

test('acceptance needs a new OS notification with the relay banner', () => {
  const relay = { id: 6001, title: 'Bread', body: 'Open Bread to view your test alert.' };
  const local = { id: 6002, title: 'Bread', body: 'Open Bread to verify notification settings.' };
  assert.equal(hasNewRelayNotification([], [local]), false);
  assert.equal(hasNewRelayNotification([relay], [relay]), false);
  assert.equal(hasNewRelayNotification([relay], [relay, { ...relay, id: 6003 }]), true);
});
