import { defineConfig } from '@playwright/test';

import android from './playwright.android.config';
import ios from './playwright.ios.config';

const platform = process.env.E2E_FALCON_PLATFORM;
if (platform !== 'ios' && platform !== 'android') {
  throw new Error('E2E_FALCON_PLATFORM must be ios or android');
}

export default defineConfig({
  ...(platform === 'ios' ? ios : android),
  testDir: './playwright/e2e/' + platform + '/release',
  testMatch: '**/guardian-falcon-signature-release.' + platform + '.spec.ts',
  testIgnore: [],
  reporter: [['list'], ['json', { outputFile: 'test-results-' + platform + '/falcon-results.json' }]]
});
