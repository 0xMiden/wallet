import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

for (const filename of ['e2e-live-push.yml', 'build-store-artifacts.yml']) {
  test(`${filename} rejects a same-package Firebase config from another project`, () => {
    const yaml = readFileSync(`reference/.github/workflows/${filename}`, 'utf8');
    const jq = yaml.match(/jq -e '([^']*android_client_info\.package_name[^']*)' "\$firebase"/)?.[1];
    assert.ok(jq, 'the workflow must invoke the Firebase validator');
    const config = {
      project_info: { project_id: 'other-project' },
      client: [{ client_info: { android_client_info: { package_name: 'com.miden.wallet' } } }]
    };
    const checked = spawnSync('jq', ['-e', jq], { input: JSON.stringify(config), encoding: 'utf8' });
    assert.equal(checked.error, undefined);
    assert.equal(checked.status, 1, 'correct package with the wrong project must exit 1');
  });
}
