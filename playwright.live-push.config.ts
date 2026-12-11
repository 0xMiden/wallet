import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './playwright/e2e/live-push',
  testMatch: 'live-push.android.spec.ts',
  timeout: 560_000,
  retries: 0,
  workers: 1,
  reporter: 'list'
});
