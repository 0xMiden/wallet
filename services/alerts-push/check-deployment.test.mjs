import assert from 'node:assert/strict';
import test from 'node:test';

import { checkAlertsDeployment, validateAlertsEndpoint } from './check-deployment.mjs';

test('validateAlertsEndpoint enforces HTTPS without trailing slash or credentials', () => {
  assert.equal(validateAlertsEndpoint('https://alerts.bread.example'), 'https://alerts.bread.example');
  assert.throws(() => validateAlertsEndpoint('http://alerts.bread.example'));
  assert.throws(() => validateAlertsEndpoint('https://alerts.bread.example/'));
});

test('checkAlertsDeployment validates /healthz ok response', async () => {
  const res = await checkAlertsDeployment({
    endpoint: 'https://alerts.bread.example',
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
  });
  assert.equal(res.ok, true);
});
