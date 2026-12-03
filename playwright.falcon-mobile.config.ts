import { defineConfig } from '@playwright/test';

import android from './playwright.android.config';
import ios from './playwright.ios.config';

const platform = process.env.E2E_FALCON_PLATFORM;
if (platform !== 'ios' && platform !== 'android') {
  throw new Error('E2E_FALCON_PLATFORM must be ios or android');
}

if (platform === 'ios') {
  // Appium's test logger drops raw WebKit requests and responses before they reach stderr.
  process.env._TESTING = '1';
  process.env._FORCE_LOGS = '0';
}

const baseConfig = platform === 'ios' ? ios : android;

export default defineConfig<{ captureWalletDiagnostics: boolean }>({
  ...baseConfig,
  testDir: './playwright/e2e/' + platform + '/release',
  testMatch: '**/guardian-falcon-signature-release.' + platform + '.spec.ts',
  testIgnore: [],
  use: {
    ...baseConfig.use,
    captureWalletDiagnostics: false,
    screenshot: 'off',
    trace: 'off',
    video: 'off'
  },
  reporter: [['list'], ['json', { outputFile: 'test-results-' + platform + '/falcon-results.json' }]]
});
