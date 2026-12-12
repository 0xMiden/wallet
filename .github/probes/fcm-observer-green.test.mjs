import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';

import { livePushDeleteAcknowledged } from '../../reference/scripts/ci/e2e-live-push.mjs';

const endpoint = 'https://push.example';
const network = 'testnet';
const url = `${endpoint}/v1/devices/device-fixture`;
const source = readFileSync('reference/playwright/e2e/live-push/live-push.android.spec.ts', 'utf8');
const template = source.match(/await wallet\.evalJs\(`\n(\s*const endpoint = \$\{JSON\.stringify\(endpoint\)\};[\s\S]*?)\n\s*`\);/)?.[1];

test('the actual live observer checks the DELETE body and leaves the response untouched', async () => {
  assert.ok(template);
  const pageScript = template
    .replace('${JSON.stringify(endpoint)}', JSON.stringify(endpoint))
    .replace('${JSON.stringify(network)}', JSON.stringify(network))
    .replace('${livePushDeleteAcknowledged.toString()}', livePushDeleteAcknowledged.toString());
  for (const [body, valid] of [['{"deleted":false}', false], ['malformed JSON', false], ['{"deleted":true}', true]]) {
    const providerResponse = new Response(body);
    Object.defineProperty(providerResponse, 'url', { value: url });
    const window = { fetch: async () => providerResponse };
    vm.runInNewContext(`(() => { ${pageScript} })()`, { window });
    window.livePushProof.deviceId = 'device-fixture';
    assert.equal(await window.fetch(url, { method: 'DELETE' }), providerResponse);
    assert.equal(await providerResponse.text(), body);
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await setTimeout(5);
      if (window.livePushProof.unregistered) break;
    }
    assert.equal(window.livePushProof.unregistered, valid, body);
  }
});

for (const filename of ['e2e-live-push.yml', 'build-store-artifacts.yml']) {
  test(`${filename} requires the exact Firebase project and Android package`, () => {
    const yaml = readFileSync(`reference/.github/workflows/${filename}`, 'utf8');
    const jq = yaml.match(/jq -e '([^']*android_client_info\.package_name[^']*)' "\$firebase"/)?.[1];
    assert.ok(jq);
    for (const [project, app, expected] of [
      ['miden-wallet-push', 'com.miden.wallet', 0],
      ['other-project', 'com.miden.wallet', 1],
      ['miden-wallet-push', 'com.miden.other', 1]
    ]) {
      const config = {
        project_info: { project_id: project },
        client: [{ client_info: { android_client_info: { package_name: app } } }]
      };
      const checked = spawnSync('jq', ['-e', jq], { input: JSON.stringify(config), encoding: 'utf8' });
      assert.equal(checked.error, undefined);
      assert.equal(checked.status, expected, `${project}/${app}`);
    }
  });
}
