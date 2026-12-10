import { expect, type Page } from '@playwright/test';

export async function completePerpsOnboarding(page: Page): Promise<void> {
  const enableTrigger = page.getByTestId('perps-enable-trigger');
  const onboarding = page.getByTestId('perps-onboarding');
  const perpsRoot = page.getByTestId('perps-root');
  await expect(enableTrigger.or(onboarding).or(perpsRoot).first()).toBeVisible({ timeout: 20_000 });
  if (await enableTrigger.isVisible().catch(() => false)) {
    await enableTrigger.click();
  }
  if (await onboarding.isVisible().catch(() => false)) {
    await page.getByTestId('perps-onboarding-consent').click();
    await page.getByTestId('perps-onboarding-continue').click();
  }
}
