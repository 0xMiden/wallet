import { expect, test } from '@playwright/test';

const CASES = [
  ['prev_month', ''],
  ['last_30d', ''],
  ['this_year', ''],
  ['testnet', ''],
  ['prev_month', 'hidden'],
  ['this_year', 'dark']
] as const;

for (const [name, variant] of CASES) {
  test(`draws the ${name} performance answer${variant ? ` (${variant})` : ''} at phone width`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.goto(`/?case=${name}${variant ? `&${variant}` : ''}`);
    const card = page.getByTestId('command-ai-performance-result');
    await expect(card).toContainText(/Portfolio performance/);
    await expect(card).toContainText(/ to /);
    if (variant === 'hidden') {
      await expect(card).not.toContainText('$');
      await expect(page.getByTestId('command-ai-performance-chart')).toHaveCount(0);
    } else if (name !== 'testnet') {
      await expect(page.getByTestId('command-ai-performance-change')).toContainText(/^[+-]\$/);
      await expect(page.getByTestId('command-ai-performance-chart').locator('path')).toHaveCount(1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await card.screenshot({
      path: info.outputPath(`command-performance-${name}${variant ? `-${variant}` : ''}.png`),
      animations: 'disabled'
    });
  });
}
