import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const scenario = 'reference/playwright/e2e/live-push/live-push.android.spec.ts';
const endpoint = 'https://push.example';
const network = 'testnet';
const url = `${endpoint}/v1/devices/device-fixture`;
const source = readFileSync(scenario, 'utf8');
const template = source.match(/await wallet\.evalJs\(`\n(\s*const endpoint = \$\{JSON\.stringify\(endpoint\)\};[\s\S]*?)\n\s*`\);/)?.[1];

test('the frozen live observer cannot accept a relay-declined cleanup', async () => {
  assert.ok(template);
  const shellResponse = Response.json({ deleted: false });
  Object.defineProperty(shellResponse, 'url', { value: url });
  const window = { fetch: async () => shellResponse };
  const browserScript = template
    .replace('${JSON.stringify(endpoint)}', JSON.stringify(endpoint))
    .replace('${JSON.stringify(network)}', JSON.stringify(network));
  vm.runInNewContext(`(() => { ${browserScript} })()`, { window });
  window.livePushProof.deviceId = 'device-fixture';
  const result = await window.fetch(url, { method: 'DELETE' });
  assert.equal(result, shellResponse);
  assert.equal(window.livePushProof.unregistered, false, '2xx with deleted:false must not prove cleanup');
});
