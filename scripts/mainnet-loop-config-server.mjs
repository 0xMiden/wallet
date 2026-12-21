import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';

import {
  MAINNET_NIGHTLY_ONE_CLICK_URL,
  qualifyMainnetLoopConfig,
  startMainnetLoopConfigServer
} from '../node_modules/.cache/nightly-loop-config.mjs';
import { readMainnetJson } from './mainnet-read-json.mjs';

assert.equal(process.env.E2E_NETWORK, 'mainnet', 'Nightly config startup requires mainnet');
assert.ok(process.env.GITHUB_ENV, 'Nightly config startup requires a workflow environment file');
assert.match(
  process.env.GITHUB_RUN_ID ?? '',
  /^\d{1,20}$/,
  'Nightly config startup requires a numeric workflow identity'
);

async function json(label, url) {
  try {
    return await readMainnetJson(url, {
      label,
      headers: { Accept: 'application/json' },
      timeoutMs: 8_000,
      delays: [1_000, 3_000]
    });
  } catch {
    throw new Error(label);
  }
}

const reads = await Promise.allSettled([
  json('Wallet config', 'https://raw.githubusercontent.com/0xMiden/wallet-config/main/mainnet.json'),
  json('1Click catalog', `${MAINNET_NIGHTLY_ONE_CLICK_URL}/v0/tokens`),
  json('Miden token list', 'https://raw.githubusercontent.com/0xMiden/token-list/main/mainnet.json')
]);
if (reads.some(result => result.status === 'rejected')) {
  const failed = reads.filter(result => result.status === 'rejected').map(result => result.reason.message);
  console.error(`Nightly mainnet snapshot failed to read ${failed.join(', ')}.`);
  process.exitCode = 1;
} else {
  let server;
  try {
    const snapshot = qualifyMainnetLoopConfig(...reads.map(result => result.value));
    server = await startMainnetLoopConfigServer(snapshot);
    const address = server.address();
    assert.ok(address && typeof address !== 'string', 'Missing owned loopback listener');
    const source = `http://127.0.0.1:${address.port}`;
    appendFileSync(process.env.GITHUB_ENV, `MIDEN_REMOTE_CONFIG_URL=${source}\n`);
    process.once('SIGTERM', () => server.close());
    console.log(`Nightly mainnet snapshot ready at ${source}`);
  } catch {
    server?.close();
    console.error('Nightly mainnet snapshot failed qualification or listener setup.');
    process.exitCode = 1;
  }
}
