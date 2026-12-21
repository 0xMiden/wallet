import { defineConfig } from '@playwright/test';

import base from './playwright.ios.config';

export default defineConfig({
  ...base,
  testIgnore: undefined,
  testMatch: '**/force-update.ios.spec.ts'
});
