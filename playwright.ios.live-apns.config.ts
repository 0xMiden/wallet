import { defineConfig } from '@playwright/test';

// Appium logs CDP replies by default, including the ephemeral APNs token.
process.env._TESTING = '1';
process.env._FORCE_LOGS = '0';

export default defineConfig({
  testDir: './playwright/e2e/live-apns',
  testMatch: 'live-apns.ios.spec.ts',
  timeout: 480_000,
  retries: 0,
  workers: 1,
  reporter: 'list'
});
