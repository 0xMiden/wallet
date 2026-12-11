import { expect, test, type Locator, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

function timeScaleImage(chart: Locator): Promise<string | null> {
  return chart.evaluate(element => {
    const axis = Array.from(element.querySelectorAll('canvas')).find(
      canvas => canvas.clientWidth >= 100 && canvas.clientHeight > 0 && canvas.clientHeight <= 35
    );
    return axis?.toDataURL() ?? null;
  });
}

function chartScroll(chart: Locator): Promise<number[]> {
  return chart.evaluate(element => {
    const positions = [window.scrollY];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) positions.push(parent.scrollTop);
    return positions;
  });
}

async function emitCandle(page: Page, factor: number) {
  await page.evaluate(
    value => window.dispatchEvent(new CustomEvent('markets-fixture-perps-candle', { detail: value })),
    factor
  );
}

function imageHash(image: Buffer): string {
  return createHash('sha256').update(image).digest('hex');
}

test('updates live Perps charts without disturbing the Pro viewport', async ({ page }, testInfo) => {
  page.on('pageerror', error => console.log('pageerror', error.message));
  page.on('console', message => {
    if (message.type() === 'error') console.log('browser error', message.text());
  });
  page.on('requestfailed', request => console.log('failed request', request.url(), request.failure()?.errorText));
  await page.setViewportSize({ width: 960, height: 840 });
  await page.goto('/?screen=detail-perps&surface=mobile&dark=1');

  const area = page.getByTestId('perps-simple-chart').locator('.recharts-area-area');
  await expect(area).toBeVisible();
  const initialPath = await area.getAttribute('d');
  expect(initialPath).not.toBeNull();
  await emitCandle(page, 0.96);
  await expect.poll(() => area.getAttribute('d')).not.toBe(initialPath);

  await page.goto('/?screen=detail-perps&surface=mobile&dark=1&perpsPro=1');
  const pro = page.getByTestId('perps-candlestick-chart');
  try {
    await expect(pro).toBeVisible();
    await expect(pro.locator('canvas').first()).toBeAttached();
  } finally {
    console.log('Pro fixture', await page.getByTestId('perps-market-pro-toggle').getAttribute('aria-checked'),
      await pro.count(), await pro.allTextContents(), await page.locator('body canvas').count());
    await sharp(await page.screenshot()).resize(1800, 1800, { fit: 'inside', withoutEnlargement: true })
      .toFile(testInfo.outputPath('pro-diagnostic.png'));
  }
  const host = await pro.elementHandle();
  expect(host).not.toBeNull();

  await pro.scrollIntoViewIfNeeded();
  await expect.poll(() => timeScaleImage(pro)).not.toBeNull();
  const initialScale = await timeScaleImage(pro);
  const bounds = (await pro.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width * 0.85, bounds.y + bounds.height / 2);
  await page.mouse.wheel(0, -720);
  await page.mouse.move(4, 4);
  await expect.poll(() => timeScaleImage(pro)).not.toBe(initialScale);
  const zoomedScale = await timeScaleImage(pro);
  const before = await pro.screenshot({ animations: 'disabled' });
  const scroll = await chartScroll(pro);

  await emitCandle(page, 0.93);
  await expect.poll(async () => imageHash(await pro.screenshot({ animations: 'disabled' }))).not.toBe(imageHash(before));
  expect(await timeScaleImage(pro)).toBe(zoomedScale);
  expect(await host?.evaluate(element => element.isConnected)).toBe(true);
  expect(await chartScroll(pro)).toEqual(scroll);

  await sharp(before)
    .resize(1800, 1800, { fit: 'inside', withoutEnlargement: true })
    .toFile(testInfo.outputPath('before.png'));
  await sharp(await pro.screenshot({ animations: 'disabled' }))
    .resize(1800, 1800, { fit: 'inside', withoutEnlargement: true })
    .toFile(testInfo.outputPath('after.png'));
});
