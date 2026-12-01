import { defineConfig } from '@playwright/test';

import base from './playwright.android.config';

export default defineConfig({
  ...base,
  testIgnore: undefined,
  testMatch: '**/force-update.android.spec.ts'
});
