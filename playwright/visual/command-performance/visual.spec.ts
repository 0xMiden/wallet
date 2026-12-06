import { expect, test, type Page, type TestInfo } from '@playwright/test';

import { PERFORMANCE_CASES } from './fixture';

async function open(page: Page, query: string, width = 390) {
  await page.setViewportSize({ width, height: 1000 });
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
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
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

for (const width of [390, 1280]) {
  test(`keeps a steep drop inset with an even stroke at ${width}px viewport width`, async ({ page }, info) => {
    const card = await open(page, 'case=steep_drop', width);
    const line = card.getByTestId('command-ai-performance-chart').locator('path');
    await expect(line).toBeVisible();
    await capture(page, info, `steep-drop-${width}`);

    const { topInset, bottomInset, strokeSamples } = await line.evaluate((path: SVGPathElement) => {
      const svgBounds = path.ownerSVGElement!.getBoundingClientRect();
      const transform = path.getScreenCTM()!;
      const inverse = transform.inverse();
      const bounds = path.getBBox();
      const top = new DOMPoint(bounds.x, bounds.y).matrixTransform(transform).y;
      const bottom = new DOMPoint(bounds.x, bounds.y + bounds.height).matrixTransform(transform).y;
      const length = path.getTotalLength();
      const screenPoint = (at: number) => path.getPointAtLength(at).matrixTransform(transform);

      // Check both flat segments and the drop, using their normals in screen pixels.
      const strokeSamples = [0.25, 0.5, 0.75].map(fraction => {
        const at = length * fraction;
        const point = screenPoint(at);
        const before = screenPoint(at - 0.1);
        const after = screenPoint(at + 0.1);
        const dx = after.x - before.x;
        const dy = after.y - before.y;
        const norm = Math.hypot(dx, dy);
        return [-1.25, -0.75, 0.75, 1.25].map(offset =>
          path.isPointInStroke(
            new DOMPoint(point.x - (offset * dy) / norm, point.y + (offset * dx) / norm).matrixTransform(inverse)
          )
        );
      });
      return { topInset: top - svgBounds.top, bottomInset: svgBounds.bottom - bottom, strokeSamples };
    });

    expect.soft(topInset, 'top extremum leaves room for the 2px stroke').toBeGreaterThan(1);
    expect.soft(bottomInset, 'bottom extremum leaves room for the 2px stroke').toBeGreaterThan(1);
    expect(strokeSamples, 'both plateaus and the drop have a 2px stroke').toEqual(
      Array.from({ length: 3 }, () => [false, true, true, false])
    );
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
