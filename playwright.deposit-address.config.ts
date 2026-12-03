import { defineConfig } from '@playwright/test';

import base from './playwright.e2e.config';

// Same harness as the blockchain E2E config, but runs ONLY the deposit-address
// specs (which the base config ignores via testIgnore). Used by the dedicated
// deposit-address-e2e job on workflow_dispatch, not on pull_request. Each spec
// uses the hermetic-deposit-address fixture: a local Anvil (:8545, prague), the
// evm-relay Worker under `wrangler dev` (:8788, deduct gas mode), the fake Epoch
// allocator (:8548) and the served config document (:8550).
export default defineConfig({
  ...base,
  testDir: './playwright/e2e/tests/deposit-address',
  testIgnore: undefined
});
