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
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
  });
  assert.equal(res.ok, true);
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
