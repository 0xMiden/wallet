import { appendFileSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';

import {
  AGGLAYER_INDEXER,
  isMainnetAgglayerConfigured,
  mainnetEvmKey,
  probeIndexedDeposits
} from '../playwright/e2e/helpers/mainnet-bridge-read';

async function main() {
  if (process.env.E2E_NETWORK !== 'mainnet' || !process.env.GITHUB_OUTPUT) throw new Error('Expected mainnet CI');
  if (await isMainnetAgglayerConfigured()) {
    const { address } = privateKeyToAccount(mainnetEvmKey());
    await probeIndexedDeposits(AGGLAYER_INDEXER, address);
    appendFileSync(process.env.GITHUB_OUTPUT, 'indexed=true\n');
  }
}

main().catch(() => {
  console.error('AggLayer indexer preflight failed before opening the wallet.');
  process.exitCode = 1;
});
