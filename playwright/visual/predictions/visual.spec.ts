import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

const OUTPUT_DIR = 'test-results/predictions-visual-fast';

async function snap(page: Page, filename: string): Promise<void> {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
  const outPath = join(OUTPUT_DIR, filename);
  const buffer = await page.screenshot({ path: outPath, animations: 'disabled', caret: 'hide' });
  await sharp(buffer).resize(1800, 1800, { fit: 'inside', withoutEnlargement: true }).toFile(outPath);
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }));
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth + 1);
}

async function waitForChartCanvas(page: Page): Promise<void> {
  const chart = page.getByTestId('predictions-candlestick-chart');
  await expect(chart).toBeVisible({ timeout: 10_000 });
  await expect(chart.locator('canvas').first()).toBeVisible({ timeout: 10_000 });
  await page.waitForFunction(() => {
    const canvas = document.querySelector('[data-testid="predictions-candlestick-chart"] canvas');
    if (!canvas) return false;
    const rect = canvas.getBoundingClientRect();
    return rect.width >= 100 && rect.height >= 100;
  });
}

test('captures full predictions visual matrix locally under headless Chrome', async ({ page }) => {
  // 01 Home discovery (desktop 1280x800)
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?screen=home-discovery-desktop&state=unexposed');
  await expect(page.getByTestId('predictions-discovery-strip')).toBeVisible();
  await snap(page, '01-home-discovery-desktop.png');

  // 02 Explore card (mobile 390x844)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?screen=explore-mobile&state=unexposed');
  await expect(page.getByTestId('predictions-explore-card')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '02-explore-card-mobile.png');

  // 03 Desktop Command Workbench markets root (1280x800)
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?screen=root-desktop&state=unexposed');
  await expect(page.getByTestId('predictions-root')).toBeVisible();
  const groupCardDesktop = page.getByTestId('predictions-group-card-102');
  await expect(groupCardDesktop).toContainText('Cut 25bps');
  await expect(groupCardDesktop).toContainText('Hold Steady');
  await expect(page.getByTestId('predictions-root')).not.toContainText('fed_decision');
  await expect(page.getByTestId('predictions-root')).not.toContainText('category:');
  await snap(page, '03-markets-root-desktop-light.png');

  // 04 Mobile markets root light (390x844)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?screen=root-mobile&state=unexposed');
  await expect(page.getByTestId('predictions-group-card-102')).toContainText('Cut 25bps');
  await assertNoHorizontalOverflow(page);
  await snap(page, '04-markets-root-mobile-light.png');

  // 05 Mobile markets root dark (390x844)
  await page.goto('/?screen=root-mobile&state=unexposed&dark=1');
  await expect(page.getByTestId('predictions-market-card-101')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '05-markets-root-mobile-dark.png');

  // 06 Binary event detail + CandlestickChart canvas (390x844)
  await page.goto('/?screen=event-binary&state=unexposed');
  await expect(page.getByTestId('predictions-detail-buy-yes')).toBeVisible();
  await waitForChartCanvas(page);
  await assertNoHorizontalOverflow(page);
  await snap(page, '06-event-detail-binary-mobile.png');

  // 07 Scalar event detail + $98,400 hero + chart (390x844)
  await page.goto('/?screen=event-scalar&state=unexposed');
  await expect(page.getByTestId('predictions-detail-probability')).toContainText('$98,400');
  await expect(page.getByTestId('predictions-scalar-implied-card')).toContainText('$80,000');
  await expect(page.getByTestId('predictions-scalar-implied-card')).toContainText('$120,000');
  await waitForChartCanvas(page);
  await assertNoHorizontalOverflow(page);
  await snap(page, '07-event-detail-scalar-mobile.png');

  // 08 Onboarding drawer with unclipped CTA (390x844)
  await page.goto('/?screen=onboarding&state=onboarding');
  await expect(page.getByTestId('predictions-onboarding')).toBeVisible();
  const cta = page.getByTestId('predictions-onboarding-continue');
  await expect
    .poll(async () => {
      const box = await cta.boundingBox();
      return box ? box.y + box.height : 9999;
    })
    .toBeLessThanOrEqual(844);
  await assertNoHorizontalOverflow(page);
  await snap(page, '08-onboarding-drawer-mobile.png');

  // 09 Order entry Buy screen (390x844)
  await page.goto('/?screen=order-entry&state=active&side=0&action=buy');
  await expect(page.getByTestId('predictions-order-entry')).toBeVisible();
  await page.getByTestId('predictions-shares-input').fill('50');
  await page.getByTestId('predictions-shares-input').blur();
  await assertNoHorizontalOverflow(page);
  await snap(page, '09-order-entry-buy-mobile.png');

  // 10 Desktop active Home strip (1280x800)
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?screen=home-active-desktop&state=active');
  await expect(page.getByTestId('predictions-home-strip')).toBeVisible();
  await snap(page, '10-home-active-portfolio-desktop.png');

  // 11 Position detail live (mobile 390x844)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?screen=position-live&state=active');
  await expect(page.getByTestId('predictions-position-detail')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '11-position-detail-live-mobile.png');

  // 12 Settled position receipt (mobile 390x844)
  await page.goto('/?screen=position-settled&state=active');
  await expect(page.getByTestId('predictions-settled-receipt')).toBeVisible();
  await expect(page.getByTestId('predictions-settled-receipt')).toContainText('$1.00');
  await assertNoHorizontalOverflow(page);
  await snap(page, '12-settled-receipt-mobile.png');

  // 13 Close-Only Safe Mode (mobile 390x844)
  await page.goto('/?screen=root-mobile&state=closeOnly');
  await expect(page.getByTestId('predictions-close-only-banner')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '13-close-only-mobile.png');

  // 14 Recovery scanner (mobile 390x844)
  await page.goto('/?screen=recovery&state=active');
  await expect(page.getByTestId('predictions-recovery')).toBeVisible();
  await page.getByTestId('predictions-recovery-scan').click();
  await expect(page.getByTestId('predictions-recovered-burner-0')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '14-recovery-mobile.png');

  // 15 Deposit screen (mobile 390x844)
  await page.goto('/?screen=deposit&state=active');
  await expect(page.getByTestId('predictions-deposit')).toBeVisible();
  await expect(page.getByTestId('predictions-deposit')).toContainText('$49.75');
  await assertNoHorizontalOverflow(page);
  await snap(page, '15-deposit-mobile.png');

  // 16 Withdraw screen (mobile 390x844)
  await page.goto('/?screen=withdraw&state=active');
  await expect(page.getByTestId('predictions-withdraw')).toBeVisible();
  await expect(page.getByTestId('predictions-withdraw')).toContainText('$24.00');
  await assertNoHorizontalOverflow(page);
  await snap(page, '16-withdraw-mobile.png');

  // 17 Narrow 360px phone layout & zero-overflow check
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/?screen=root-mobile&state=active');
  await expect(page.getByTestId('predictions-root')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '17-markets-root-mobile-360px.png');
});
