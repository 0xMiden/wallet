import { expect, type Locator, type Page } from '@playwright/test';

async function acceptPredictionsOnboardingIfShown(page: Page, expectedTarget: Locator): Promise<void> {
  const onboarding = page.getByTestId('predictions-onboarding');
  await expect(onboarding.or(expectedTarget).first()).toBeVisible({ timeout: 20_000 });
  if (await onboarding.isVisible().catch(() => false)) {
    await page.getByTestId('predictions-onboarding-consent').click();
    await page.getByTestId('predictions-onboarding-continue').click();
    await onboarding.waitFor({ state: 'hidden', timeout: 10_000 });
  }
  await expect(expectedTarget).toBeVisible({ timeout: 20_000 });
}

export async function completePredictionsOnboarding(page: Page): Promise<void> {
  const enableTrigger = page.getByTestId('predictions-enable-trigger');
  const onboarding = page.getByTestId('predictions-onboarding');
  const depositBtn = page.getByTestId('predictions-deposit-btn');
  const predictionsRoot = page.getByTestId('predictions-root');
  await expect(predictionsRoot).toBeVisible({ timeout: 20_000 });
  await expect(predictionsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 20_000 });
  await expect(enableTrigger.or(onboarding).or(depositBtn).first()).toBeVisible({ timeout: 20_000 });
  if (await enableTrigger.isVisible().catch(() => false)) {
    await enableTrigger.click();
  }
  await acceptPredictionsOnboardingIfShown(page, depositBtn);
}
