import { defineConfig } from '@playwright/test';

import base from './playwright.e2e.config';

// Same real-network harness as the blockchain E2E config, but runs ONLY the
// deposit-address specs (which the base config ignores via testIgnore). The
// suite runs against Miden testnet and Ethereum Sepolia on the dedicated
// e2e-deposit-address.yml job. Each spec uses the testnet-deposit-address
// fixture: the evm-relay Worker under `wrangler dev` (:8788, deduct gas mode)
// against a Sepolia RPC, and the published testnet document with a relay and a
// deposit section (:8550). A run spends real Sepolia ETH, so it never retries.
//
// The projects give the order of a full run, with one worker: Epoch first (its
// solver delivers in minutes), then AggLayer (its delivery takes about 30
// minutes), then the deposit-mode specs. `--project=epoch` runs one of them.
// `maxFailures` is 0: the routes use different external services, so a failed
// route must not hide the result of the next one.
export default defineConfig({
  ...base,
  testDir: './playwright/e2e/tests/deposit-address',
  testIgnore: undefined,
  retries: 0,
  maxFailures: 0,
  projects: [
    { name: 'epoch', testMatch: /deposit-address-epoch\.spec\.ts$/ },
    { name: 'agglayer', testMatch: /deposit-address-agglayer\.spec\.ts$/ },
    { name: 'deposit-mode', testMatch: /deposit-mode\.spec\.ts$/ }
  ]
});
