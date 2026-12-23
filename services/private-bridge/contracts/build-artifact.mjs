// Makes passthrough.testnet.json. It needs no network.
// Usage: npm run build:artifact [-- --update-root]
import * as sdk from '@miden-sdk/miden-sdk';
import fs from 'node:fs';

import { buildContracts, updateNoteScriptRoot } from './contracts.mjs';
import { NETWORK, PROVER_URL, RPC_URL, USDCX_FAUCET_ID } from './network.mjs';

const client = await sdk.MidenClient.createMock();

if (process.argv.includes('--update-root')) await updateNoteScriptRoot({ client });
const { script, passthrough } = await buildContracts({ client, sdk });

const artifact = {
  network: NETWORK,
  rpcUrl: RPC_URL,
  proverUrl: PROVER_URL,
  usdcxFaucetId: USDCX_FAUCET_ID,
  passthroughId: passthrough.id().toString(),
  noteScriptRoot: script.root().toHex(),
  passthroughAccount: Buffer.from(passthrough.serialize()).toString('hex')
};
fs.writeFileSync(new URL('./passthrough.testnet.json', import.meta.url), JSON.stringify(artifact, null, 2) + '\n');
console.log('passthrough', artifact.passthroughId, '| note script root', artifact.noteScriptRoot);

await client.terminate?.();
process.exit(0);
