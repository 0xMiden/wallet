import { expect, test } from '@playwright/test';

test('keeps the submitted Guardian selected after an empty lookup', async ({ page, baseURL }, testInfo) => {
  const consoleErrors: string[] = [];
  const externalRequests: string[] = [];
  page.on('pageerror', error => consoleErrors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === baseURL) return route.continue();
    externalRequests.push(url.origin);
    return route.abort();
  });

  await page.goto('/');
  const screen = page.getByTestId('import-recovery-method');
  const defaultOperator = screen.getByRole('radio', { name: /OpenZeppelin fixture/ });
  const attemptedOperator = screen.getByRole('radio', { name: /Gateway fixture/ });
  const action = screen.getByTestId('recovery-method-continue');
  await expect(defaultOperator).toBeChecked();
  await attemptedOperator.click();
  await expect(attemptedOperator).toBeChecked();
  await action.click();

  if (testInfo.project.name === 'dark') await expect(page.locator('html')).toHaveClass('dark');
  else await expect(page.locator('html')).not.toHaveClass('dark');
  await expect(screen.getByTestId('guardian-no-backup')).toBeInViewport();
  await expect(screen.getByRole('alert')).toBeVisible();
  await expect(screen.getByTestId('default-badge')).toBeInViewport();
  await expect(attemptedOperator).toBeChecked();
  await expect(attemptedOperator).toBeInViewport();
  await expect(defaultOperator).not.toBeChecked();
  await expect(screen.getByText('https://attempted-guardian.example', { exact: true })).toBeInViewport();
  await expect(action).toBeEnabled();
  await expect(action).toBeInViewport();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  expect(externalRequests).toEqual([]);
  expect(consoleErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath(`guardian-retry-${testInfo.project.name}.png`), animations: 'disabled' });
});
