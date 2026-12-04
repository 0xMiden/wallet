import { defineConfig } from '@playwright/test';

import base from './playwright.e2e.config';

// Same real-network harness as the blockchain E2E config, but runs ONLY the
// deposit-address specs (which the base config ignores via testIgnore). The
// suite runs against Miden testnet and Ethereum Sepolia on the dedicated
// e2e-deposit-address.yml job. Each spec uses the testnet-deposit-address
// fixture: the evm-relay Worker under `wrangler dev` (:8788, deduct gas mode)
// against a Sepolia RPC, and the published testnet document with a relay and a
// deposit section (:8550). A run spends real Sepolia ETH, so it never retries.
export default defineConfig({
  ...base,
  testDir: './playwright/e2e/tests/deposit-address',
  testIgnore: undefined,
  retries: 0
});
