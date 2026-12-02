import { expect, test, type Page, type TestInfo } from '@playwright/test';

import { PERFORMANCE_CASES } from './fixture';

async function open(page: Page, query: string) {
  await page.setViewportSize({ width: 390, height: 1000 });
  await page.goto(`/?${query}`);
  const card = page.getByTestId('command-ai-performance-result');
  await expect(card).toContainText('Portfolio performance');
  const result = PERFORMANCE_CASES[new URLSearchParams(query).get('case') ?? 'prev_month'];
  if (result === undefined) throw new Error(`No performance case for ${query}`);
  const label = await page.evaluate(
    ({ startMs, endMs }) => {
      const format = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      return `${format(startMs)} to ${format(endMs - 1)}`;
    },
    { startMs: result.startMs, endMs: result.endMs }
  );
  await expect(card).toContainText(label);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  return card;
}

async function capture(page: Page, info: TestInfo, name: string) {
  await page.getByTestId('command-ai-performance-result').screenshot({
    path: info.outputPath(`command-performance-${name}.png`),
    animations: 'disabled'
  });
}

for (const [name, query] of [
  ['prev_month', 'case=prev_month'],
  ['last_30d', 'case=last_30d'],
  ['this_year', 'case=this_year'],
  ['this_year-dark', 'case=this_year&dark']
] as const) {
  test(`draws the ${name} answer with its change and value chart at phone width`, async ({ page }, info) => {
    await open(page, query);
    await expect(page.getByTestId('command-ai-performance-change')).toHaveText(/^[+-]\$/);
    await expect(page.getByTestId('command-ai-performance-chart').locator('path')).toHaveCount(1);
    await capture(page, info, name);
  });
}

test('draws token amounts when no token has a USD price', async ({ page }, info) => {
  const card = await open(page, 'case=testnet');
  await expect(card).toContainText('MIDEN');
  await expect(card).toContainText('These tokens have no USD price, so amounts are shown instead.');
  await capture(page, info, 'testnet');
});

test('masks every figure and the chart while balances are hidden', async ({ page }, info) => {
  const card = await open(page, 'case=prev_month&hidden');
  await expect(card).not.toContainText('$');
  await expect(page.getByTestId('command-ai-performance-chart')).toHaveCount(0);
  await capture(page, info, 'prev_month-hidden');
});
