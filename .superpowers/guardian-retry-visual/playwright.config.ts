import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:5198';

export default defineConfig({
  testDir: '.',
  testMatch: 'visual.spec.ts',
  timeout: 30_000,
  workers: 1,
  outputDir: '../../test-results/guardian-retry-visual',
  use: {
    baseURL,
    browserName: 'chromium',
    headless: true,
    locale: 'en-US',
    viewport: { width: 393, height: 960 },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
    trace: 'off',
    video: 'off'
  },
  projects: [
    { name: 'light', use: { colorScheme: 'light' } },
    { name: 'dark', use: { colorScheme: 'dark' } }
  ],
  webServer: {
    command: 'yarn vite --config .superpowers/guardian-retry-visual/vite.config.mts',
    cwd: '../..',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 60_000
  }
});
