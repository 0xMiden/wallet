import { appendFileSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';

import { fetchIndexedDeposits } from '../playwright/e2e/helpers/mainnet-agglayer-exit';
import { AGGLAYER_INDEXER, isMainnetAgglayerConfigured, mainnetEvmKey } from '../playwright/e2e/helpers/mainnet-bridge-run';
import { readMainnetJson } from './mainnet-read-json.mjs';

async function main() {
  if (process.env.E2E_NETWORK !== 'mainnet' || !process.env.GITHUB_OUTPUT) throw new Error('Expected mainnet CI');
  if (await isMainnetAgglayerConfigured()) {
    const { address } = privateKeyToAccount(mainnetEvmKey());
    await fetchIndexedDeposits(AGGLAYER_INDEXER, address, async url => {
      const body: unknown = await readMainnetJson(url, {
        label: 'AggLayer indexer',
        timeoutMs: 6_000,
        delays: [1_000, 3_000]
      });
      return { ok: true, status: 200, json: async () => body };
    });
    appendFileSync(process.env.GITHUB_OUTPUT, 'indexed=true\n');
  }
}

main().catch(() => {
  console.error('AggLayer indexer preflight failed before opening the wallet.');
  process.exitCode = 1;
});
