import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

const LOCAL_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const useLocalChrome = !process.env.CI && existsSync(LOCAL_CHROME);

export default defineConfig({
  testDir: './playwright/visual/markets',
  testMatch: ['visual.spec.ts', 'perps-live-candles.spec.ts'],
  timeout: 150_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: [['list']],
  outputDir: 'test-results/markets-visual',
  use: {
    baseURL: 'http://127.0.0.1:5197',
    headless: true,
    ...(useLocalChrome
      ? {
          launchOptions: {
            executablePath: LOCAL_CHROME,
            args: ['--headless=new']
          }
        }
      : {})
  },
  webServer: {
    command: 'yarn vite --config playwright/visual/markets/vite.config.mts',
    url: 'http://127.0.0.1:5197',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000
  }
});
