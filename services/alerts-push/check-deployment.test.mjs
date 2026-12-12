import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkAlertsDeployment, validateAlertsEndpoint } from './check-deployment.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('validateAlertsEndpoint enforces HTTPS without trailing slash or credentials', () => {
  assert.equal(validateAlertsEndpoint('https://alerts.bread.example'), 'https://alerts.bread.example');
  assert.throws(() => validateAlertsEndpoint('http://alerts.bread.example'));
  assert.throws(() => validateAlertsEndpoint('https://alerts.bread.example/'));
});

test('checkAlertsDeployment validates /healthz ok response', async () => {
  const res = await checkAlertsDeployment({
    endpoint: 'https://alerts.bread.example',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://alerts.bread.example/healthz');
      assert.equal(init.method, 'GET');
      return new Response(JSON.stringify({ ok: true, service: 'alerts-push' }), { status: 200 });
    }
  });
  assert.deepEqual(res, { ok: true, service: 'alerts-push' });
});

test('checkAlertsDeployment rejects a non-OK HTTP response', async () => {
  await assert.rejects(
    checkAlertsDeployment({
      endpoint: 'https://alerts.bread.example',
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'alerts-push' }), { status: 503 })
    }),
    /healthz failed: 503/
  );
});

test('checkAlertsDeployment rejects an OK HTTP response without boolean health', async () => {
  await assert.rejects(
    checkAlertsDeployment({
      endpoint: 'https://alerts.bread.example',
      fetchImpl: async () => new Response(JSON.stringify({ ok: 'true', service: 'alerts-push' }), { status: 200 })
    }),
    /returned unhealthy payload/
  );
});

test('checkAlertsDeployment rejects a different healthy service', async () => {
  await assert.rejects(
    checkAlertsDeployment({
      endpoint: 'https://alerts.bread.example',
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'other-service' }), { status: 200 })
    }),
    /returned unhealthy payload/
  );
});

test('the relay template uses the official Android Firebase project', () => {
  const config = fs.readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
  const projectId = /^\s*"FCM_PROJECT_ID"\s*:\s*"([^"]+)"/m.exec(config)?.[1];
  assert.equal(projectId, 'miden-wallet-push');
});

test('docs/alerts-push-release.md documents exact Worker Env secret names', () => {
  const doc = fs.readFileSync(path.join(ROOT_DIR, 'docs/alerts-push-release.md'), 'utf8');
  const types = fs.readFileSync(path.join(ROOT_DIR, 'services/alerts-push/src/types.ts'), 'utf8');
  assert.match(types, /\bAPNS_PRIVATE_KEY_PEM\b/);
  assert.match(types, /\bFCM_SERVICE_ACCOUNT_JSON\b/);
  assert.match(doc, /\bAPNS_PRIVATE_KEY_PEM\b/);
  assert.match(doc, /\bFCM_SERVICE_ACCOUNT_JSON\b/);
  assert.doesNotMatch(doc, /\bAPNS_PRIVATE_KEY\b|\bFCM_CLIENT_EMAIL\b|\bFCM_PRIVATE_KEY\b/);
});
