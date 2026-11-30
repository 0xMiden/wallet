import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './playwright/visual/command-performance',
  testMatch: 'visual.spec.ts',
  timeout: 30_000,
  workers: 1,
  reporter: [['list']],
  outputDir: 'test-results/command-performance-visual',
  use: { baseURL: 'http://127.0.0.1:5195' },
  webServer: {
    command: 'yarn vite --config playwright/visual/command-performance/vite.config.mts',
    url: 'http://127.0.0.1:5195',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000
  }
});
