// Serves the published mainnet document with the deposit-address overlay to the wallet build of the
// mainnet deposit-address job. The relay values come from repository variables, never from a secret.
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';

import {
  overlayMainnetDepositAddressConfig,
  readMainnetRelayGate,
  startMainnetLoopConfigServer
} from '../node_modules/.cache/deposit-address-config.mjs';

assert.equal(process.env.E2E_NETWORK, 'mainnet', 'Deposit-address config startup requires mainnet');
assert.ok(process.env.GITHUB_ENV, 'Deposit-address config startup requires a workflow environment file');

const gate = readMainnetRelayGate(process.env);
const response = await fetch('https://raw.githubusercontent.com/0xMiden/wallet-config/main/mainnet.json', {
  signal: AbortSignal.timeout(15_000),
  headers: { Accept: 'application/json' }
});
assert.ok(response.ok, `Public mainnet document read failed (${response.status})`);
const document = overlayMainnetDepositAddressConfig(await response.json(), gate);
const server = await startMainnetLoopConfigServer(document);
const address = server.address();
assert.ok(address && typeof address !== 'string', 'Missing owned loopback listener');
const source = `http://127.0.0.1:${address.port}`;
appendFileSync(process.env.GITHUB_ENV, `MIDEN_REMOTE_CONFIG_URL=${source}\n`);
process.once('SIGTERM', () => server.close());
console.log(`Deposit-address mainnet document ready at ${source}`);
