import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

import { completeSettledMarketConsent, prepareMarketHubConsent } from '../../e2e/helpers/onboarding-entry';

import { collectScreenAudit, installClsObserver, markClsPhase, type ScreenAuditReport } from './a11y-audit';

const OUTPUT_DIR = 'test-results/markets-visual';

async function snap(page: Page, filename: string): Promise<void> {
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
  const outPath = join(OUTPUT_DIR, filename);
  const buffer = await page.screenshot({ animations: 'disabled', caret: 'hide' });
  await sharp(buffer).resize(1800, 1800, { fit: 'inside', withoutEnlargement: true }).toFile(outPath);
}

test('shows valid sidebar order and withdrawal previews with funded fixtures', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 900 });
  mkdirSync(OUTPUT_DIR, { recursive: true });

  await page.goto('/?screen=preview-perps&surface=extension');
  await page.getByTestId('perps-size-input').fill('0.001');
  await expect(page.getByTestId('perps-order-swipe')).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await snap(page, 'sidebar-perps-order-preview.png');

  await page.goto('/?screen=preview-predict&surface=extension');
  await page.getByTestId('predictions-shares-input').fill('40');
  await expect(page.getByTestId('predictions-order-submit')).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await snap(page, 'sidebar-predictions-order-preview.png');

  await page.goto('/?screen=preview-predict-withdraw&surface=extension');
  await page.getByTestId('predictions-withdraw-amount').fill('25');
  await expect(page.getByTestId('predictions-withdraw-quote')).toBeVisible();
  await expect(page.getByTestId('predictions-withdraw-submit')).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await snap(page, 'sidebar-predictions-withdraw-preview.png');
});

test('renders cached ETH candles in the desktop Spot trend column', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?screen=markets-desktop&lens=spot&surface=command&dark=1');
  const row = page.getByTestId('markets-spot-row-ETH');
  await expect(row).toBeVisible();
  await expect(row.locator('svg[viewBox="0 0 56 22"]'), 'cached ETH sparkline').toBeVisible();
});

test('selects enabled Markets lenses with Enter and Space', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/?screen=markets-mobile&lens=pulse&surface=mobile&dark=1');
  const rail = page.getByTestId('markets-lens-rail');
  const pulse = rail.getByTestId('markets-lens-pulse');
  const spot = rail.getByTestId('markets-lens-spot');
  const perps = rail.getByTestId('markets-lens-perps');
  await expect(pulse).toHaveAttribute('aria-checked', 'true');

  await expect(spot).toBeEnabled();
  await expect(spot).toHaveAttribute('aria-checked', 'false');
  await spot.focus();
  await expect(spot).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(spot).toHaveAttribute('aria-checked', 'true');
  await expect(pulse).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('markets-spot-view')).toBeVisible();

  await expect(perps).toBeEnabled();
  await expect(perps).toHaveAttribute('aria-checked', 'false');
  await perps.focus();
  await expect(perps).toBeFocused();
  await page.keyboard.press('Space');
  await expect(perps).toHaveAttribute('aria-checked', 'true');
  await expect(spot).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('perps-root')).toBeVisible();
});

function writeAudit(reports: ScreenAuditReport[]): void {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const summary = {
    totalScreens: reports.length,
    maxHorizontalOverflowPx: Math.max(...reports.map(r => r.horizontalOverflowPx)),
    totalTouchTargetViolations: reports.reduce((s, r) => s + r.touchTargetViolations.length, 0),
    totalButtonTruncationViolations: reports.reduce((s, r) => s + r.buttonTruncationViolations.length, 0),
    totalContrastFailures: reports.reduce((s, r) => s + r.compositedContrastFailures.length, 0),
    totalCardShadowViolations: reports.reduce((s, r) => s + r.cardShadowViolations, 0),
    totalTabularNumsMissing: reports.reduce((s, r) => s + r.tabularNumsMissingCount, 0),
    totalUntranslatedKeys: reports.reduce((s, r) => s + r.untranslatedKeyViolations.length, 0),
    minAboveFoldActionable: Math.min(...reports.map(r => r.aboveFoldActionableCount)),
    maxInitialCls: Math.max(...reports.map(r => r.initialCls)),
    maxInteractionCls: Math.max(...reports.map(r => r.interactionCls)),
    maxShiftPxAcrossLenses: Math.max(0, ...reports.map(r => r.lensRailAudit.maxShiftPxAcrossLenses ?? 0))
  };

  writeFileSync(join(OUTPUT_DIR, 'audit.json'), JSON.stringify({ summary, reports }, null, 2));
}

test('waits for late Perps onboarding on a fresh burner', async ({ page }) => {
  await page.setContent(`
    <main data-testid="perps-root">Loading</main>
    <script>
      const root = document.querySelector('main');
      setTimeout(() => {
        root.innerHTML = '<button data-testid="perps-enable-trigger">Enable</button>';
        root.firstElementChild.onclick = () => {
          root.innerHTML = '<div data-testid="perps-onboarding">' +
            '<button data-testid="perps-onboarding-consent">Consent</button>' +
            '<button data-testid="perps-onboarding-continue" disabled>Continue</button></div>';
          const consent = root.querySelector('[data-testid="perps-onboarding-consent"]');
          const submit = root.querySelector('[data-testid="perps-onboarding-continue"]');
          consent.onclick = () => { submit.disabled = false; };
          submit.onclick = () => {
            root.innerHTML = '<span data-testid="perps-equity-value">$0.00</span>' +
              '<button data-testid="perps-action-deposit">Deposit</button>';
          };
        };
      }, 1_000);
    </script>
  `);
  await prepareMarketHubConsent(page, 'perps');
  await expect(page.getByTestId('perps-action-deposit'), 'late Perps onboarding accepted').toBeEnabled({
    timeout: 2_000
  });
});

test('waits for late Predictions onboarding on a fresh burner', async ({ page }) => {
  await page.setContent(`
    <main data-testid="predictions-root" data-address="0x1111111111111111111111111111111111111111">
      <span data-testid="predictions-cash-skeleton">Loading</span>
      <button data-testid="predictions-deposit-btn">Deposit before snapshot</button>
    </main>
    <script>
      const root = document.querySelector('main');
      setTimeout(() => {
        root.dataset.settled = 'true';
        root.innerHTML = '<button data-testid="predictions-enable-trigger">Enable</button>';
        root.firstElementChild.onclick = () => {
          root.innerHTML = '<div data-testid="predictions-onboarding">' +
            '<button data-testid="predictions-onboarding-consent">Consent</button>' +
            '<button data-testid="predictions-onboarding-continue" disabled>Continue</button></div>';
          const consent = root.querySelector('[data-testid="predictions-onboarding-consent"]');
          const submit = root.querySelector('[data-testid="predictions-onboarding-continue"]');
          consent.onclick = () => { submit.disabled = false; };
          submit.onclick = () => {
            root.innerHTML = '<button data-testid="predictions-deposit-btn">Deposit</button>';
          };
        };
      }, 1_000);
    </script>
  `);
  await prepareMarketHubConsent(page, 'predictions');
  await expect(page.getByTestId('predictions-root')).toHaveAttribute('data-settled', 'true', { timeout: 2_000 });
  await expect(page.getByTestId('predictions-deposit-btn'), 'late Predictions onboarding accepted').toBeEnabled({
    timeout: 2_000
  });
});

for (const route of [
  { title: 'Perps order without deposit', venue: 'perps' as const, shell: 'perps-trade', ready: 'perps-size-input' },
  {
    title: 'Predictions sell order',
    venue: 'predictions' as const,
    shell: 'predictions-order-entry',
    ready: 'predictions-max-shares-btn'
  }
]) {
  test(`waits for inline consent before ${route.title}`, async ({ page }) => {
    await page.setContent(`
      <main data-testid="${route.shell}">
        <div data-testid="${route.venue}-onboarding">
          <button data-testid="${route.venue}-onboarding-consent">Consent</button>
          <button data-testid="${route.venue}-onboarding-continue" disabled>Continue</button>
        </div>
      </main>
      <script>
        const root = document.querySelector('main');
        const actions = root.querySelectorAll('button');
        actions[0].onclick = () => { actions[1].disabled = false; };
        actions[1].onclick = () => { root.innerHTML = '<button data-testid="${route.ready}">Ready</button>'; };
      </script>
    `);

    await expect(page.getByTestId(route.shell)).toBeVisible({ timeout: 10_000 });
    await completeSettledMarketConsent(page, route.venue, page.getByTestId(route.ready));
    await expect(page.getByTestId(route.ready), 'settled order control after consent').toBeEnabled({ timeout: 2_000 });
  });
}

type LoadingVenue = 'perps' | 'predictions';

async function reachPendingBurnerSnapshot(page: Page, venue: LoadingVenue, state: string, skeletonId: string) {
  await page.clock.install();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/?screen=${venue}-loading&state=${state}&surface=mobile&dark=1`);
  const root = page.getByTestId(`${venue}-root`);
  const banner = page.getByTestId(`${venue}-enable-banner`);
  await expect(page.getByTestId(skeletonId)).toBeVisible();

  await root.evaluate((element, market) => {
    const flashes: string[] = [];
    const bannerSelector = `[data-testid="${market}-enable-banner"]`;
    const record = (node: Node) => {
      if (node.textContent?.includes('$0.00')) flashes.push('zero balance');
      if (node instanceof Element && (node.matches(bannerSelector) || node.querySelector(bannerSelector))) {
        flashes.push('onboarding');
      }
    };
    const observer = new MutationObserver(records => {
      for (const mutation of records) {
        record(mutation.target);
        mutation.addedNodes.forEach(record);
      }
    });
    record(element);
    observer.observe(element, { childList: true, characterData: true, subtree: true });
    Object.assign(window, {
      stopMarketsFlashAudit: () => {
        observer.disconnect();
        return flashes;
      }
    });
  }, venue);

  await page.clock.fastForward(650);
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
  await expect(
    page.getByTestId(skeletonId),
    'fixture remains loading without a test-triggered advance'
  ).toBeVisible();
  await expect(banner).toHaveCount(0);
  await expect(root).not.toContainText('$0.00');

  await page.evaluate(market => {
    const fixture = window.__marketsVisual!;
    if (market === 'perps') fixture.setPerpsPhase('pending');
    else fixture.setPredictionsPhase('pending');
  }, venue);
  await expect(root).toHaveAttribute('data-address', /^0x[0-9a-f]{40}$/i);
  await expect(banner).toHaveCount(0);
  await expect(root).not.toContainText('$0.00');
  return root;
}

async function resolveBurnerSnapshot(page: Page, venue: LoadingVenue) {
  const flashes = await page.evaluate(() =>
    (window as unknown as { stopMarketsFlashAudit: () => string[] }).stopMarketsFlashAudit()
  );
  expect(flashes).toEqual([]);

  await page.evaluate(market => {
    const fixture = window.__marketsVisual!;
    if (market === 'perps') fixture.setPerpsPhase('resolved');
    else fixture.setPredictionsPhase('resolved');
  }, venue);
}

test('holds the Perps balance until its burner snapshot arrives', async ({ page }) => {
  await reachPendingBurnerSnapshot(page, 'perps', 'loading', 'perps-root-loading');
  const equity = page.getByTestId('perps-equity-value');
  await expect(equity).toHaveCount(0);

  await resolveBurnerSnapshot(page, 'perps');
  await expect(equity).toContainText('$1,485.40');
});

test('holds the Predictions balance until its burner snapshot arrives', async ({ page }) => {
  const skeletonId = 'predictions-cash-skeleton';
  const root = await reachPendingBurnerSnapshot(page, 'predictions', 'predictions-loading', skeletonId);
  const skeleton = page.getByTestId(skeletonId);
  await expect(skeleton).toBeVisible();

  await resolveBurnerSnapshot(page, 'predictions');
  await expect(skeleton).toHaveCount(0);
  await expect(root).toContainText('$140.00');
});

test('detects contrast against the painted active lens', async ({ page }) => {
  const surfaces = [
    { screen: 'markets-mobile', surface: 'mobile', variant: 'compact', width: 375, height: 812 },
    { screen: 'markets-desktop', surface: 'command', variant: 'command', width: 1440, height: 900 }
  ];
  for (const { screen, surface, variant, width, height } of surfaces) {
    await page.setViewportSize({ width, height });
    await page.goto('/?screen=' + screen + '&lens=pulse&surface=' + surface + '&dark=1');
    const rail = page.getByTestId('markets-lens-rail').filter({ visible: true });
    await expect(rail).toHaveAttribute('data-variant', variant);
    const pulse = rail.getByTestId('markets-lens-pulse');
    await expect(pulse).toHaveAttribute('aria-checked', 'true');
    const ink = await pulse.getByText('Pulse', { exact: true }).evaluate(node => getComputedStyle(node).color);
    await page.addStyleTag({
      content:
        '.bg-lens-raised { background: ' + ink + ' !important; } .bg-lens-raised > span { display: none !important; }'
    });
    await expect(rail.locator('.bg-lens-raised')).toHaveCSS('background-color', ink);
    const report = await collectScreenAudit(page, {
      screen: 'active-lens-contrast-' + variant,
      viewport: { width, height },
      theme: 'dark'
    });
    expect(report.compositedContrastFailures.some(row => row.text === 'Pulse'), variant + ' label contrast').toBe(true);
  }
});

test('detects contrast loss under a translucent cover', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.setContent(`
    <div style="position:relative;width:220px;padding:10px;background:white;color:black">
      <span>Covered label</span>
      <div aria-hidden="true" style="position:absolute;inset:0;background:rgba(255,255,255,0.8)"></div>
    </div>
  `);
  await expect(page.getByText('Covered label')).toBeVisible();
  const report = await collectScreenAudit(page, {
    screen: 'translucent-cover-contrast',
    viewport: { width: 375, height: 812 },
    theme: 'light'
  });
  expect(report.compositedContrastFailures.some(row => row.text === 'Covered label'), 'covered label contrast').toBe(true);
});

test('samples glyphs around whitespace and skips clipped or covered text', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.setContent(`
    <div style="background:white;color:black">
      <p style="word-spacing:64px;color:#aaa">Faint Words</p>
      <p>Strong words</p>
      <button style="opacity:0"><span>Transparent control</span></button>
      <div style="position:relative;width:30px;height:24px;overflow:hidden">
        <span style="position:absolute;left:50px;white-space:nowrap;color:white">Clipped label</span>
      </div>
      <div style="position:relative">
        <span style="color:white">Hidden label</span>
        <div aria-hidden="true" style="position:absolute;inset:0;background:white"></div>
      </div>
      <div data-tabbar-footer="true" style="position:relative">
        <span style="color:white">Covered by navigation</span>
        <nav style="position:absolute;inset:0;background:rgba(255,255,255,0.8)"></nav>
      </div>
    </div>
  `);
  const report = await collectScreenAudit(page, {
    screen: 'contrast-sampling-bounds',
    viewport: { width: 375, height: 812 },
    theme: 'light'
  });
  expect(report.compositedContrastFailures.map(row => row.text)).toEqual(['Faint Words']);
});

test('attributes delayed layout shifts to their entry phase', async ({ page }) => {
  await page.goto('about:blank');
  await page.evaluate(() => {
    const harness = window as Window & { deliverShift?: () => void };
    Object.defineProperty(window, 'PerformanceObserver', {
      value: class {
        constructor(callback: (list: { getEntries: () => unknown[] }) => void) {
          harness.deliverShift = () => callback({ getEntries: () => [{ startTime: 0, value: 0.4 }] });
        }

        observe() {}
      }
    });
  });
  await installClsObserver({ addInitScript: script => page.evaluate(script) });
  const interactionStartMs = await markClsPhase(page);
  await page.evaluate(() => (window as Window & { deliverShift?: () => void }).deliverShift!());

  const report = await collectScreenAudit(page, {
    screen: 'layout-shift-delivery',
    viewport: page.viewportSize()!,
    theme: 'light',
    interactionStartMs
  });
  expect(report.initialCls, 'pre-phase layout shift is counted at its entry time').toBe(0.4);
  expect(report.interactionCls).toBe(0);
});

test('captures unified Markets visual matrix and runs Grader v2.0 mechanical audit', async ({ page }) => {
  await installClsObserver(page);
  page.on('pageerror', err => console.error('[pageerror]', err.message));
  const reports: ScreenAuditReport[] = [];

  const assertLensRailHealthy = (
    report: ScreenAuditReport,
    filename: string,
    opts?: { maxRailOverflowPx?: number }
  ) => {
    expect(report.lensRailAudit.present, `${filename} rail present`).toBe(true);
    expect(report.lensRailAudit.activeTabAriaSelected, `${filename} single active lens`).toBe(1);
    expect(report.lensRailAudit.singleRaisedPillCount, `${filename} single raised pill`).toBe(1);
    expect(report.lensRailAudit.activeBubbleCenterOffsetPx, `${filename} active bubble aligned`).not.toBeNull();
    expect(
      report.lensRailAudit.activeBubbleCenterOffsetPx!,
      `${filename} active bubble center offset <= 0.5px`
    ).toBeLessThanOrEqual(0.5);
    expect(report.lensRailAudit.railScrollOverflowPx, `${filename} rail overflow`).toBeLessThanOrEqual(
      opts?.maxRailOverflowPx ?? 1
    );
  };

  const captureAndAudit = async (
    filename: string,
    meta: {
      screen: string;
      viewport: { width: number; height: number };
      theme: 'light' | 'dark';
      interactionStartMs?: number;
      maxShiftPxAcrossLenses?: number;
    }
  ) => {
    await page.mouse.move(0, 0);
    const report = await collectScreenAudit(page, meta);
    if (meta.maxShiftPxAcrossLenses !== undefined) {
      report.lensRailAudit.maxShiftPxAcrossLenses = meta.maxShiftPxAcrossLenses;
    }
    reports.push(report);
    writeAudit(reports);
    await snap(page, filename);

    expect(report.horizontalOverflowPx, `${filename} horizontal overflow`).toBeLessThanOrEqual(1);
    expect(report.touchTargetViolations, `${filename} touch target violations`).toEqual([]);
    expect(report.buttonTruncationViolations, `${filename} button truncation violations`).toEqual([]);
    expect.soft(report.compositedContrastFailures, `${filename} composited contrast failures`).toEqual([]);
    expect(report.untranslatedKeyViolations, `${filename} untranslated keys`).toEqual([]);
    expect(report.cardShadowViolations, `${filename} flat card shadows`).toBe(0);

    return report;
  };

  const captureWithRail = async (
    filename: string,
    meta: {
      screen: string;
      viewport: { width: number; height: number };
      theme: 'light' | 'dark';
      interactionStartMs?: number;
      maxShiftPxAcrossLenses?: number;
      maxRailOverflowPx?: number;
    }
  ) => {
    const report = await captureAndAudit(filename, meta);
    assertLensRailHealthy(report, filename, { maxRailOverflowPx: meta.maxRailOverflowPx });
    return report;
  };

  const captureWithoutRail = async (
    filename: string,
    meta: { screen: string; viewport: { width: number; height: number }; theme: 'light' | 'dark' }
  ) => {
    const report = await captureAndAudit(filename, meta);
    expect(report.lensRailAudit.present, `${filename} rail absent`).toBe(false);
    return report;
  };

  const expectSavedPulseRows = () =>
    expect(page.getByTestId(/^pulse-watchlist-row-/), 'persisted fixture Watchlist rows').toHaveCount(3);

  // 01: 375x812 Mobile Light Pulse
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/?screen=markets-mobile&lens=pulse&surface=mobile&unread=1');
  await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
  await expectSavedPulseRows();
  await captureWithRail('01-markets-pulse-375-light.png', {
    screen: 'markets-pulse-375-light',
    viewport: { width: 375, height: 812 },
    theme: 'light'
  });

  // 02: 375x812 Mobile Dark Pulse + measure lens rail geometry & HeaderRule Y invariance
  await page.goto('/?screen=markets-mobile&lens=pulse&surface=mobile&dark=1&unread=1');
  await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
  const readRailGeometry = async () => {
    const headerRule = page.getByTestId('header-rule');
    await expect(headerRule).toBeVisible();
    const rule = await headerRule.boundingBox();
    expect(rule).not.toBeNull();
    const pills = await page.getByTestId('markets-lens-rail').getByRole('radio').evaluateAll(elements =>
      elements.map(element => {
        const { left, width, height } = element.getBoundingClientRect();
        return { id: element.getAttribute('data-testid'), left, width, height };
      })
    );
    expect(pills.map(({ id }) => id), 'lens radio identities').toEqual([
      'markets-lens-pulse',
      'markets-lens-spot',
      'markets-lens-perps',
      'markets-lens-predictions'
    ]);
    return { ruleY: rule!.y, pills };
  };
  const baseRailGeometry = await readRailGeometry();
  await expectSavedPulseRows();
  await captureWithRail('02-markets-pulse-375-dark.png', {
    screen: 'markets-pulse-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  const measureRailShift = async () => {
    const current = await readRailGeometry();
    const deltas = current.pills.flatMap(({ left, width, height }, index) => {
      const base = baseRailGeometry.pills[index]!;
      return [Math.abs(left - base.left), Math.abs(width - base.width), Math.abs(height - base.height)];
    });
    const maxDelta = Math.max(Math.abs(current.ruleY - baseRailGeometry.ruleY), ...deltas);
    return Math.round(maxDelta * 100) / 100;
  };

  // Switch Pulse -> Spot and verify <= 0.5px shift across ALL 4 lenses (Pulse -> Spot -> Perps -> Predict)
  const interactionStart = await markClsPhase(page);
  await page.getByTestId('markets-lens-spot').click();
  await expect(page.getByTestId('markets-spot-view')).toBeVisible();
  await page.waitForTimeout(220);

  const spotShift = await measureRailShift();
  expect(spotShift, 'lens rail pill shift Pulse->Spot').toBeLessThanOrEqual(0.5);

  await page.getByTestId('markets-lens-perps').click();
  await expect(page.getByTestId('perps-root')).toBeVisible();
  await page.waitForTimeout(220);
  const perpsShift = await measureRailShift();
  expect(perpsShift, 'lens rail pill shift Spot->Perps').toBeLessThanOrEqual(0.5);

  await page.getByTestId('markets-lens-predictions').click();
  await expect(page.getByTestId('predictions-root')).toBeVisible();
  await page.waitForTimeout(220);
  const predShift = await measureRailShift();
  expect(predShift, 'lens rail pill shift Perps->Predictions').toBeLessThanOrEqual(0.5);

  await page.getByTestId('markets-lens-spot').click();
  await expect(page.getByTestId('markets-spot-view')).toBeVisible();
  await page.waitForTimeout(220);
  const maxFourLensShift = Math.max(spotShift, perpsShift, predShift);

  await captureWithRail('03-markets-spot-375-dark.png', {
    screen: 'markets-spot-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark',
    interactionStartMs: interactionStart,
    maxShiftPxAcrossLenses: maxFourLensShift
  });

  // 04: 375x812 Perps browse-first (onboarding state)
  await page.goto('/?screen=markets-mobile&lens=perps&surface=mobile&state=onboarding&dark=1');
  await expect(page.getByTestId('perps-root')).toBeVisible();
  await expect(page.getByTestId('perps-enable-banner')).toBeVisible();
  await expect(page.getByTestId('perps-market-row-BTC')).toBeVisible();
  await captureWithRail('04-markets-perps-375-dark.png', {
    screen: 'markets-perps-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  // 05: Perps Enable bottom Drawer open
  await page.getByTestId('perps-enable-trigger').click();
  await expect(page.getByTestId('perps-onboarding-drawer')).toBeVisible();
  await page.waitForTimeout(200);
  await captureWithRail('05-markets-perps-onboarding-drawer-375-dark.png', {
    screen: 'markets-perps-onboarding-drawer-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  // 06: Predictions embedded in Markets (compact mobile positions summary ensures >= 2 cards above fold)
  await page.goto('/?screen=markets-mobile&lens=predictions&surface=mobile&state=active&dark=1');
  await expect(page.getByTestId('predictions-root')).toBeVisible();
  await expect(page.getByTestId('page-back')).toHaveCount(0);
  const predictReport = await captureWithRail('06-markets-predict-375-dark.png', {
    screen: 'markets-predict-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });
  expect(predictReport.aboveFoldActionableCount, '06-markets-predict-375-dark above-fold cards').toBeGreaterThanOrEqual(
    2
  );

  // 07: Unified Search overlay showing Spot + Perps + Predictions results
  await page.goto('/?screen=markets-mobile&lens=pulse&surface=mobile&dark=1');
  await page.getByTestId('markets-search-toggle').click();
  await page.getByTestId('markets-search-input').fill('btc');
  await expect(page.getByTestId('markets-search-overlay')).toBeVisible();
  await captureWithRail('07-markets-search-375-dark.png', {
    screen: 'markets-search-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  // 08: Narrow 320x568 Light
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/?screen=markets-mobile&lens=pulse&surface=mobile');
  await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
  await expectSavedPulseRows();
  await captureWithRail('08-markets-pulse-320-light.png', {
    screen: 'markets-pulse-320-light',
    viewport: { width: 320, height: 568 },
    theme: 'light'
  });

  // 09: Geo spot-only collapse at 375x812 Dark
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/?screen=markets-mobile&lens=pulse&surface=mobile&geo=spot-only&dark=1');
  await expect(page.getByTestId('markets-lens-rail')).toHaveCount(0);
  await expect(page.getByTestId('markets-spot-view')).toBeVisible();
  await captureWithoutRail('09-markets-spot-only-375-dark.png', {
    screen: 'markets-spot-only-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  // 10: 400x800 Extension Sidepanel Dark
  await page.setViewportSize({ width: 400, height: 800 });
  await page.goto('/?screen=markets-mobile&lens=pulse&surface=extension&dark=1');
  await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
  await expectSavedPulseRows();
  await captureWithRail('10-markets-sidepanel-400-dark.png', {
    screen: 'markets-sidepanel-400-dark',
    viewport: { width: 400, height: 800 },
    theme: 'dark'
  });

  // 11-14: Desktop Command 1440x900 Light & Dark
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?screen=markets-desktop&lens=pulse&surface=command');
  await expect(page.getByTestId('command-workbench')).toBeVisible();
  await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
  await expectSavedPulseRows();
  await captureWithRail('11-markets-pulse-1440-light.png', {
    screen: 'markets-pulse-1440-light',
    viewport: { width: 1440, height: 900 },
    theme: 'light'
  });

  await page.goto('/?screen=markets-desktop&lens=pulse&surface=command&dark=1');
  await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
  await expectSavedPulseRows();
  await captureWithRail('12-markets-pulse-1440-dark.png', {
    screen: 'markets-pulse-1440-dark',
    viewport: { width: 1440, height: 900 },
    theme: 'dark'
  });

  await page.getByTestId('markets-lens-spot').click();
  await expect(page.getByTestId('markets-spot-view')).toBeVisible();
  await page.waitForTimeout(220);
  await captureWithRail('22-markets-spot-1440-dark.png', {
    screen: 'markets-spot-1440-dark',
    viewport: { width: 1440, height: 900 },
    theme: 'dark'
  });

  await page.getByTestId('markets-lens-perps').click();
  await expect(page.getByTestId('perps-root')).toBeVisible();
  await page.waitForTimeout(220);
  const quickTrade = page.getByTestId('perps-quick-trade-BTC');
  await expect(quickTrade).toHaveCSS('opacity', '0');
  await page.getByTestId('perps-market-row-BTC').hover();
  await expect(quickTrade).toHaveCSS('opacity', '1');
  await page.mouse.move(0, 0);
  await expect(quickTrade).toHaveCSS('opacity', '0');
  await captureWithRail('13-markets-perps-1440-dark.png', {
    screen: 'markets-perps-1440-dark',
    viewport: { width: 1440, height: 900 },
    theme: 'dark'
  });

  await page.getByTestId('markets-lens-predictions').click();
  await expect(page.getByTestId('predictions-root')).toBeVisible();
  await page.waitForTimeout(220);
  await captureWithRail('14-markets-predict-1440-dark.png', {
    screen: 'markets-predict-1440-dark',
    viewport: { width: 1440, height: 900 },
    theme: 'dark'
  });

  // 15: Reduced motion traversal across all 4 lenses
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/?screen=markets-mobile&lens=pulse&surface=mobile&dark=1');
  for (const id of ['spot', 'perps', 'predictions', 'pulse'] as const) {
    await page.getByTestId(`markets-lens-${id}`).click();
    await page.waitForTimeout(80);
  }
  await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
  await expectSavedPulseRows();
  await captureWithRail('15-markets-reduced-motion-375-dark.png', {
    screen: 'markets-reduced-motion-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // 16: Spot detail zero balance (?from=markets)
  await page.goto('/?screen=detail-spot-zero&from=markets&surface=mobile&dark=1');
  await expect(page.getByTestId('token-detail-market-price')).toBeVisible();
  await expect(page.getByTestId('token-detail-swap')).toBeVisible();
  await expect(page.getByTestId('token-detail-send')).toHaveCount(0);
  await expect(page.getByTestId('related-markets-section')).toBeVisible();
  await page.waitForTimeout(250);
  await captureWithoutRail('16-detail-spot-zero-375-dark.png', {
    screen: 'detail-spot-zero-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  // 23: Held Spot TokenDetail opened from Markets (?from=markets) keeps balance hero AND chart price header
  await page.goto('/?screen=detail-spot-held&from=markets&surface=mobile&dark=1');
  await expect(page.getByTestId('token-detail-hero')).toBeVisible();
  await expect(page.getByTestId('token-detail-market-price')).toHaveCount(0);
  await expect(page.getByTestId('token-detail-price')).toBeVisible();
  await expect(page.getByTestId('token-detail-price-change')).toBeVisible();
  await page.waitForTimeout(250);
  await captureWithoutRail('23-detail-spot-held-from-markets-375-dark.png', {
    screen: 'detail-spot-held-from-markets-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  // 17: Perps Market Detail + RelatedMarketsSection
  await page.goto('/?screen=detail-perps&surface=mobile&dark=1');
  await expect(page.getByTestId('perps-market')).toBeVisible();
  await expect(page.getByTestId('perps-market-price')).toBeVisible();
  await page.waitForTimeout(250);
  await captureWithoutRail('17-detail-perps-375-dark.png', {
    screen: 'detail-perps-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  // 18: Predictions Event Detail + RelatedMarketsSection
  await page.goto('/?screen=detail-predict&surface=mobile&dark=1');
  await expect(page.getByTestId('predictions-event-detail')).toBeVisible();
  await page.waitForTimeout(200);
  await captureWithoutRail('18-detail-predict-375-dark.png', {
    screen: 'detail-predict-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  // 19: Mobile Home + HomeWatchlistStrip + Perps/Predictions strips
  await page.goto('/?screen=home-mobile&surface=mobile&dark=1');
  const mobileWatchlist = page.getByTestId('home-watchlist-strip');
  await expect(mobileWatchlist.getByTestId(/^home-watchlist-card-/)).toHaveCount(3);
  await captureWithoutRail('19-home-watchlist-375-dark.png', {
    screen: 'home-watchlist-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark'
  });

  // 20: Desktop Command Home + HomeWatchlistStrip + 2-col strips
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?screen=home-desktop&surface=command&dark=1');
  const desktopWatchlist = page.getByTestId('home-watchlist-strip');
  await expect(desktopWatchlist.getByTestId(/^home-watchlist-card-/)).toHaveCount(3);
  await desktopWatchlist.scrollIntoViewIfNeeded();
  await expect(desktopWatchlist).toBeInViewport();
  await captureWithoutRail('20-home-watchlist-1440-dark.png', {
    screen: 'home-watchlist-1440-dark',
    viewport: { width: 1440, height: 900 },
    theme: 'dark'
  });

  // Compare each balance branch against its visible fixture value.
  for (const { viewport, url, balances } of [
    {
      viewport: { width: 375, height: 812 },
      url: '/?screen=markets-mobile&lens=spot&surface=mobile&dark=1',
      balances: { MIDEN: '$2,627.00', ETH: '$1,584.00' }
    },
    {
      viewport: { width: 1440, height: 900 },
      url: '/?screen=markets-desktop&lens=spot&surface=command&dark=1',
      balances: { MIDEN: '$2,627.00', ETH: '$1,584.00' }
    }
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(url);
    for (const [symbol, balance] of Object.entries(balances)) {
      const row = page.getByTestId(`markets-spot-row-${symbol}`);
      await expect(row).toContainText(balance, { useInnerText: true });
    }
    await page.goto(`${url}&state=hidden-balances`);
    for (const [symbol, balance] of Object.entries(balances)) {
      const row = page.getByTestId(`markets-spot-row-${symbol}`);
      await expect(row).toContainText('••••••', { useInnerText: true });
      await expect(row).not.toContainText(balance, { useInnerText: true });
    }
  }

  await page.goto('/?screen=home-desktop&surface=command&dark=1');
  await expect(page.getByTestId('command-live-balance')).toContainText('5,460', { useInnerText: true });
  await page.goto('/?screen=home-desktop&state=hidden-balances&surface=command&dark=1');
  const desktopHome = page.getByTestId('command-portfolio-surface');
  await expect(desktopHome).toContainText('Hidden', { useInnerText: true });
  await expect(desktopHome).not.toContainText('5,460', { useInnerText: true });
  await expect(page.getByTestId('command-live-balance')).toHaveCount(0);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/?screen=home-mobile&surface=mobile&dark=1');
  const mobileHome = page.getByText('Main Wallet · Balance', { exact: true }).locator('..');
  await expect(mobileHome).toContainText('$5,460.00', { useInnerText: true });
  await page.goto('/?screen=home-mobile&state=hidden-balances&surface=mobile&dark=1');
  await expect(mobileHome).toContainText('••••••', { useInnerText: true });
  await expect(mobileHome).not.toContainText('$5,460.00', { useInnerText: true });

  // Check the separate browse-first Predictions onboarding fixture.
  await page.goto('/?screen=markets-mobile&lens=predictions&state=onboarding&surface=mobile&dark=1');
  await expect(page.getByTestId('predictions-enable-banner')).toBeVisible();

  // Mechanical check: Geo perps-only hides Predictions & close-only disables trading CTAs
  await page.goto('/?screen=markets-mobile&lens=pulse&geo=perps-only&surface=mobile&dark=1');
  await expect(page.getByTestId('markets-lens-perps')).toBeVisible();
  await expect(page.getByTestId('markets-lens-predictions')).toHaveCount(0);

  await page.goto('/?screen=markets-mobile&lens=perps&state=closeOnly&surface=mobile&dark=1');
  await expect(page.getByTestId('perps-close-only-banner')).toBeVisible();
  await expect(page.getByTestId('perps-action-deposit')).toBeDisabled();
  await expect(page.getByTestId('perps-market-row-BTC')).toBeDisabled();
  await expect(page.getByTestId('perps-action-withdraw')).toBeEnabled();
  await expect(page.getByTestId('perps-quick-trade-BTC')).toHaveCount(0);

  // 21: +30% i18n expanded labels must fit 375px viewport with horizontal overflow <= 1px, fade scrim, and scrollable rightmost pill
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/?screen=markets-mobile&lens=pulse&surface=mobile&dark=1&i18n=expanded');
  await expect(page.getByTestId('markets-lens-rail')).toBeVisible();
  await expect(page.locator('[data-testid="markets-lens-rail"] .bg-gradient-to-l')).toBeVisible();
  await page.getByTestId('markets-lens-predictions').scrollIntoViewIfNeeded();
  await page.getByTestId('markets-lens-predictions').click();
  await expect(page.getByTestId('markets-lens-predictions')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('predictions-root')).toBeVisible();
  await page.waitForTimeout(220);
  const i18nReport = await captureWithRail('21-markets-i18n-expanded-375-dark.png', {
    screen: 'markets-i18n-expanded-375-dark',
    viewport: { width: 375, height: 812 },
    theme: 'dark',
    maxRailOverflowPx: 300
  });
  expect(i18nReport.lensRailAudit.railScrollOverflowPx, 'i18n-expanded radiogroup overflow').toBeGreaterThanOrEqual(4);
});
