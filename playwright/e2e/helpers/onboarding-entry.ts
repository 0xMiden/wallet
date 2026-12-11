import type { Locator, Page } from '@playwright/test';

import { acknowledgeNetworkNotice } from './network-notice';

const MARKET_CONSENT_BUDGET_MS = 20_000;

type MarketVenue = 'perps' | 'predictions';

/** Reach recovery through the displayed Welcome variant without creating an invited account. */
export async function openImportTypeScreen(page: Page, timeout = 30_000, actionTimeout = timeout): Promise<void> {
  await page.getByTestId('onboarding-welcome').waitFor({ timeout });
  const recover = page.locator('#import-link');
  // Before 1.17.10 (#2051) a mainnet Welcome showed only the code options, with recovery in the no-code sheet. The
  // upgrade E2E drives those releases with this helper.
  const noCode = page.getByTestId('onboarding-no-code');
  await recover.or(noCode).first().waitFor({ state: 'visible', timeout });
  const shown = await recover.waitFor({ state: 'visible', timeout: 3_000 }).then(
    () => true,
    () => false
  );
  if (shown) {
    await recover.click({ timeout: actionTimeout });
  } else {
    await noCode.click({ timeout: actionTimeout });
    await page.getByTestId('no-code-sheet-recover').click({ timeout: actionTimeout });
  }
  const notice = page.getByTestId('onboarding-network-notice-acknowledge');
  const importType = page.getByTestId('import-select-type');
  await notice.or(importType).first().waitFor({ state: 'visible', timeout: actionTimeout });
  if (await notice.isVisible()) await acknowledgeNetworkNotice(page, actionTimeout);
  await importType.waitFor({ timeout });
}

/** Wait for either the consent UI or an action control that requires accepted terms. */
export async function completeSettledMarketConsent(page: Page, venue: MarketVenue, ready: Locator): Promise<void> {
  const onboarding = page.getByTestId(`${venue}-onboarding`);
  await onboarding.or(ready).filter({ visible: true }).first().waitFor({ timeout: MARKET_CONSENT_BUDGET_MS });
  if (await onboarding.isVisible()) {
    await page.getByTestId(`${venue}-onboarding-consent`).click();
    await page.getByTestId(`${venue}-onboarding-continue`).click();
    await onboarding.waitFor({ state: 'hidden', timeout: MARKET_CONSENT_BUDGET_MS });
  }
  await ready.waitFor({ state: 'visible', timeout: MARKET_CONSENT_BUDGET_MS });
}

/** Wait for the snapshot before treating the hub's deposit action as ready. */
export async function prepareMarketHubConsent(page: Page, venue: MarketVenue): Promise<void> {
  const root = page.getByTestId(`${venue}-root`);
  const enable = page.getByTestId(`${venue}-enable-trigger`);
  const deposit =
    venue === 'perps'
      ? root.filter({ has: page.getByTestId('perps-equity-value') }).getByTestId('perps-action-deposit')
      : root.filter({ hasNot: page.getByTestId('predictions-cash-skeleton') }).getByTestId('predictions-deposit-btn');
  await enable.or(deposit).filter({ visible: true }).first().waitFor({ timeout: MARKET_CONSENT_BUDGET_MS });
  if (await enable.isVisible()) {
    await enable.click();
    await completeSettledMarketConsent(page, venue, deposit);
  }
}
