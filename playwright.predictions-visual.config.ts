import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

const LOCAL_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const useLocalChrome = !process.env.CI && existsSync(LOCAL_CHROME);

export default defineConfig({
  testDir: './playwright/visual/predictions',
  testMatch: 'visual.spec.ts',
  timeout: 30_000,
  workers: 1,
  reporter: [['list']],
  outputDir: 'test-results/predictions-visual-fast',
  use: {
    baseURL: 'http://127.0.0.1:5196',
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
    command: 'yarn vite --config playwright/visual/predictions/vite.config.mts',
    url: 'http://127.0.0.1:5196',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000
  }
});
