import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

const OUTPUT_DIR = 'test-results/predictions-visual-fast';

test('standalone Predictions fixture retains outcome 101 in its watchlist', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?screen=root-mobile&state=unexposed&dark=1');
  const unsavedMarket = page.getByTestId('predictions-market-card-103');
  await expect(page.getByTestId('predictions-market-card-101')).toBeVisible();
  await expect(unsavedMarket).toBeVisible();
  await expect(
    page.getByTestId('predictions-watchlist-toggle-101'),
    'fixture outcome 101 starts saved'
  ).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('predictions-cat-watchlist').click();
  await expect(page.getByTestId('predictions-market-card-101')).toBeVisible();
  await expect(unsavedMarket, 'watchlist excludes unsaved outcome 103').toHaveCount(0);
});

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

test('captures redesigned navigation + full predictions visual matrix locally under headless Chrome', async ({
  page
}) => {
  // nav-01 & nav-02: 360x600 Popup (dark & light) + 44px touch targets + Markets button X invariance across segment clicks
  await page.setViewportSize({ width: 360, height: 600 });
  await page.goto('/?screen=nav-home&state=active&surface=extension&unread=1&dark=1');
  const marketsBtn = page.getByTestId('topbar-markets-button');
  await expect(marketsBtn).toBeVisible();
  await expect(page.getByTestId('bottom-nav-unread')).toBeVisible();
  await assertNoHorizontalOverflow(page);

  const actBox = (await marketsBtn.boundingBox())!;
  expect(actBox.width).toBeGreaterThanOrEqual(43.5);
  expect(actBox.height).toBeGreaterThanOrEqual(43.5);
  const segWidths = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="tablist"] [role="tab"]')).map(el => el.getBoundingClientRect().width)
  );
  expect(segWidths).toHaveLength(5);
  for (const w of segWidths) {
    expect(w).toBeGreaterThanOrEqual(43.5);
  }
  await snap(page, 'nav-01-home-360-popup-dark.png');

  // Click through Send / Receive / Earn / Swap and verify Activity button X coordinate never shifts
  for (const label of ['Send', 'Receive', 'Earn', 'Swap', 'Home']) {
    await page.getByRole('tab', { name: label }).click();
    const movedBox = (await marketsBtn.boundingBox())!;
    expect(Math.abs(movedBox.x - actBox.x)).toBeLessThanOrEqual(0.5);
  }

  await page.goto('/?screen=nav-home&state=active&surface=extension&unread=1');
  await expect(marketsBtn).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, 'nav-02-home-360-popup-light.png');

  // Verify narrow (<346px) split/mini viewport keeps >=44px targets without horizontal overflow
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/?screen=nav-home&state=active&surface=extension&unread=1&dark=1');
  await expect(marketsBtn).toBeVisible();
  await assertNoHorizontalOverflow(page);
  const narrowWidths = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="tablist"] [role="tab"]')).map(el => el.getBoundingClientRect().width)
  );
  expect(narrowWidths).toHaveLength(5);
  for (const w of narrowWidths) {
    expect(w).toBeGreaterThanOrEqual(43.5);
  }
  expect((await marketsBtn.boundingBox())!.width).toBeGreaterThanOrEqual(43.5);

  // nav-03: 375x812 Mobile expanded BottomNav with 4 icon-only tabs (Home, Activity, Explore, Profile)
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/?screen=nav-home&state=active&surface=mobile&unread=1&dark=1');
  await expect(marketsBtn).toBeVisible();
  await assertNoHorizontalOverflow(page);
  const nav = page.locator('[data-tabbar-footer] nav');
  const navRect = (await nav.boundingBox())!;
  expect(navRect.x).toBeGreaterThanOrEqual(0);
  expect(navRect.x + navRect.width).toBeLessThanOrEqual(375);
  const navButtons = nav.locator('button');
  await expect(navButtons).toHaveCount(4);
  const navLabels = await navButtons.evaluateAll(buttons =>
    buttons.map(el => {
      const rect = el.getBoundingClientRect();
      return {
        name: (el.getAttribute('aria-label') ?? '').split(',')[0],
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
        visibleText: (() => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let node = walker.nextNode();
          while (node) {
            if ((node.textContent ?? '').trim() !== '' && !node.parentElement?.closest('.sr-only')) return true;
            node = walker.nextNode();
          }
          return false;
        })()
      };
    })
  );
  expect(navLabels.map(l => l.name)).toEqual(['Home', 'Activity', 'Explore', 'Profile']);
  for (const entry of navLabels) {
    expect(entry.left).toBeGreaterThanOrEqual(navRect.x - 0.5);
    expect(entry.right).toBeLessThanOrEqual(navRect.x + navRect.width + 0.5);
    expect(entry.width).toBeGreaterThanOrEqual(43.5);
    expect(entry.height).toBeGreaterThanOrEqual(43.5);
    expect(entry.visibleText).toBe(false);
  }
  await snap(page, 'nav-03-home-375-mobile-expanded-dark.png');

  // nav-04: 400x844 Extension sidepanel dark + capture HeaderRule Y coordinate for 60px horizon check
  await page.setViewportSize({ width: 400, height: 844 });
  await page.goto('/?screen=nav-home&state=active&surface=extension&unread=1&dark=1');
  await expect(marketsBtn).toBeVisible();
  const homeRuleY = await page.evaluate(() => {
    const rule = document.querySelector('[data-home-actions="true"] div.bg-fill.h-1');
    return rule ? rule.getBoundingClientRect().y : -1;
  });
  expect(homeRuleY).toBeGreaterThan(50);
  await snap(page, 'nav-04-home-400-sidepanel-dark.png');

  // nav-05 & nav-06: Activity tab root screen (no Back button, 60px header-rule Y parity + stationary Search button)
  await page.goto('/?screen=nav-activity&surface=mobile&dark=1');
  await expect(page.getByTestId('activity-page')).toBeVisible();
  await expect(page.getByTestId('page-back')).toHaveCount(0);
  await expect(page.getByTestId('activity-view-button')).toBeVisible();
  const searchBtn = page.getByTestId('activity-search-toggle');
  const searchBoxBefore = await searchBtn.boundingBox();
  expect(searchBoxBefore).not.toBeNull();
  const activityRuleY = await page.evaluate(() => {
    const header = document.querySelector('header');
    const rule = header?.nextElementSibling;
    return rule ? rule.getBoundingClientRect().y : -1;
  });
  expect(Math.abs(activityRuleY - homeRuleY)).toBeLessThanOrEqual(1);
  await assertNoHorizontalOverflow(page);
  await snap(page, 'nav-05-activity-open-400-dark.png');

  await searchBtn.click();
  await expect(page.getByTestId('tab-header-search')).toBeVisible();
  await expect(page.getByTestId('activity-view-button')).toBeVisible();
  const searchBoxAfter = await searchBtn.boundingBox();
  expect(searchBoxAfter).not.toBeNull();
  expect(Math.abs(searchBoxAfter!.x - searchBoxBefore!.x)).toBeLessThanOrEqual(1);
  await assertNoHorizontalOverflow(page);
  await snap(page, 'nav-06-activity-search-400-dark.png');

  // nav-07 & nav-08: PredictionsRoot in standalone harness (Back button visible; router footer absence is checked in predictions.spec.ts and PageRouter.test.tsx)
  await page.goto('/?screen=nav-predictions-tab&state=active&surface=mobile&unread=1&dark=1');
  await expect(page.getByTestId('predictions-root')).toBeVisible();
  await expect(page.getByTestId('page-back')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, 'nav-07-predictions-tab-400-dark.png');

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/?screen=nav-predictions-tab&state=active&surface=mobile&unread=1&dark=1');
  await expect(page.getByTestId('predictions-root')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, 'nav-08-predictions-tab-375-mobile-dark.png');

  // nav-09: Clean Explore tab (zero Predictions card)
  await page.setViewportSize({ width: 400, height: 844 });
  await page.goto('/?screen=nav-explore-clean&surface=mobile&unread=1&dark=1');
  await expect(page.getByTestId('predictions-explore-card')).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
  await snap(page, 'nav-09-explore-clean-400-dark.png');

  // nav-10: Command Desktop with Activity button in CommandHeader + 7-item Dock
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?screen=nav-command-desktop&state=active&surface=extension&unread=1&dark=1');
  await expect(page.getByTestId('command-activity-button')).toBeVisible();
  await expect(page.getByTestId('command-activity-unread')).toBeVisible();
  await expect(page.getByTestId('predictions-home-strip')).toBeVisible();
  await snap(page, 'nav-10-command-desktop-1280-dark.png');

  // --- Core Predictions screen regression captures (03-16) ---
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?screen=root-desktop&state=unexposed');
  await expect(page.getByTestId('predictions-root')).toBeVisible();
  const groupCardDesktop = page.getByTestId('predictions-group-card-102');
  await expect(groupCardDesktop).toContainText('Cut 25bps');
  await expect(groupCardDesktop).toContainText('Hold Steady');
  await expect(page.getByTestId('predictions-root')).not.toContainText('fed_decision');
  await expect(page.getByTestId('predictions-root')).not.toContainText('category:');
  await snap(page, '03-markets-root-desktop-light.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?screen=root-mobile&state=unexposed');
  await expect(page.getByTestId('predictions-group-card-102')).toContainText('Cut 25bps');
  await assertNoHorizontalOverflow(page);
  await snap(page, '04-markets-root-mobile-light.png');

  await page.goto('/?screen=root-mobile&state=unexposed&dark=1');
  await expect(page.getByTestId('predictions-market-card-101')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '05-markets-root-mobile-dark.png');

  await page.goto('/?screen=event-binary&state=unexposed');
  await expect(page.getByTestId('predictions-detail-buy-yes')).toBeVisible();
  await waitForChartCanvas(page);
  await assertNoHorizontalOverflow(page);
  await snap(page, '06-event-detail-binary-mobile.png');

  await page.goto('/?screen=event-scalar&state=unexposed');
  await expect(page.getByTestId('predictions-detail-probability')).toContainText('$98,400');
  await expect(page.getByTestId('predictions-scalar-implied-card')).toContainText('$80,000');
  await expect(page.getByTestId('predictions-scalar-implied-card')).toContainText('$120,000');
  await waitForChartCanvas(page);
  await assertNoHorizontalOverflow(page);
  await snap(page, '07-event-detail-scalar-mobile.png');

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

  await page.goto('/?screen=order-entry&state=active&side=0&action=buy');
  await expect(page.getByTestId('predictions-order-entry')).toBeVisible();
  await page.getByTestId('predictions-shares-input').fill('50');
  await page.getByTestId('predictions-shares-input').blur();
  await assertNoHorizontalOverflow(page);
  await snap(page, '09-order-entry-buy-mobile.png');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?screen=home-active-desktop&state=active');
  await expect(page.getByTestId('predictions-home-strip')).toBeVisible();
  await snap(page, '10-home-active-portfolio-desktop.png');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?screen=position-live&state=active');
  await expect(page.getByTestId('predictions-position-detail')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '11-position-detail-live-mobile.png');

  await page.goto('/?screen=position-settled&state=active');
  await expect(page.getByTestId('predictions-settled-receipt')).toBeVisible();
  await expect(page.getByTestId('predictions-settled-receipt')).toContainText('$1.00');
  await assertNoHorizontalOverflow(page);
  await snap(page, '12-settled-receipt-mobile.png');

  await page.goto('/?screen=root-mobile&state=closeOnly');
  await expect(page.getByTestId('predictions-close-only-banner')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '13-close-only-mobile.png');

  await page.goto('/?screen=recovery&state=active');
  await expect(page.getByTestId('predictions-recovery')).toBeVisible();
  await page.getByTestId('predictions-recovery-scan').click();
  await expect(page.getByTestId('predictions-recovered-burner-0')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await snap(page, '14-recovery-mobile.png');

  await page.goto('/?screen=deposit&state=active');
  await expect(page.getByTestId('predictions-deposit')).toBeVisible();
  await page.getByTestId('predictions-deposit-amount').fill('50');
  await expect(page.getByTestId('predictions-deposit-quote')).toContainText('$49.75');
  await assertNoHorizontalOverflow(page);
  await snap(page, '15-deposit-mobile.png');

  await page.goto('/?screen=withdraw&state=active');
  await expect(page.getByTestId('predictions-withdraw')).toBeVisible();
  await page.getByTestId('predictions-withdraw-amount').fill('25');
  await expect(page.getByTestId('predictions-withdraw-quote')).toContainText('$24.00');
  await assertNoHorizontalOverflow(page);
  await snap(page, '16-withdraw-mobile.png');
});
