import type { Page } from '@playwright/test';

import { parseBridgeConfig } from '../../../../src/lib/remote-config/schema';
import { expect, test } from '../../fixtures/two-wallets';
import { importWallet } from '../../helpers/import-wallet';
import { loadMainnetDocument } from '../../helpers/mainnet-bridge-read';
import { blockMainnetConsumeAuthorization } from '../../helpers/mainnet-consume-authorization';
import { PERPS_DEPOSIT_USD } from '../../helpers/mainnet-perps';
import { PREDICTIONS_DEPOSIT_USD } from '../../helpers/mainnet-predictions';
import { setAutoConsume } from '../../helpers/test-dapp';

test.use({ injectFeeFaucet: false });
test.describe.configure({ retries: 0, timeout: 240_000 });

async function expectFundingQuote(page: Page, venue: 'perps' | 'predictions', serviceUrl: string, amount: number) {
  await page.getByTestId(`markets-lens-${venue}`).click();
  await page.getByTestId(venue === 'perps' ? 'perps-action-deposit' : 'predictions-deposit-btn').click();
  const deposit = page.getByTestId(`${venue}-deposit`);
  const input = deposit.getByTestId(`${venue}-deposit-amount`);
  const onboarding = page.getByTestId(`${venue}-onboarding`);
  await expect(input.or(onboarding).first()).toBeVisible();
  if (await onboarding.isVisible()) {
    await onboarding.getByTestId(`${venue}-onboarding-consent`).click();
    await onboarding.getByTestId(`${venue}-onboarding-continue`).click();
  }
  await expect(input).toHaveValue('');

  const endpoint = `${serviceUrl.replace(/\/$/, '')}/v0/quote`;
  await Promise.all([
    page.waitForResponse(response => {
      const request = response.request();
      return (
        response.ok() &&
        response.url() === endpoint &&
        request.method() === 'POST' &&
        request.postDataJSON()?.dry === true
      );
    }),
    input.fill(String(amount))
  ]);
  await expect(deposit.getByTestId(`${venue}-deposit-quote`)).toBeVisible();
  await expect(deposit.getByRole('alert')).toHaveCount(0);
}

test('an eligible mainnet customer can find Markets and get live funding quotes in the sidebar', async ({
  walletA
}) => {
  const seed = process.env.E2E_MAINNET_PLAIN_SEED;
  if (process.env.E2E_NETWORK !== 'mainnet' || !seed) throw new Error('The mainnet preview account is required');

  const config = parseBridgeConfig(await loadMainnetDocument(), 'mainnet');
  const perpsUrl = config?.perps?.funding.nearIntents?.serviceUrl;
  if (!config?.features.perps || !config.perps?.platforms.extension || !perpsUrl) {
    throw new Error('Published mainnet policy does not enable extension Perps funding');
  }

  await blockMainnetConsumeAuthorization(walletA.page);
  await setAutoConsume(walletA, false);
  await importWallet(walletA.page.context(), walletA.extensionId, seed.trim().split(/\s+/));
  const page = walletA.page;
  await page.goto(`chrome-extension://${walletA.extensionId}/sidepanel.html#/`);
  await expect(page.locator('html')).toHaveAttribute('data-network', 'mainnet');
  const markets = page.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Markets', exact: true });
  await expect(markets, 'Markets must be available to the runner under the published eligibility policy').toBeVisible();
  await markets.click();
  await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
  await page.getByTestId('markets-lens-spot').click();
  await expect(page.getByTestId('markets-spot-row-ETH').first()).toBeVisible();

  await test.step('Perps deposit estimate uses the published endpoint', () =>
    expectFundingQuote(page, 'perps', perpsUrl, PERPS_DEPOSIT_USD));
  await page.getByRole('button', { name: 'Back', exact: true }).first().click();

  await test.step('Predictions is published and quotes from its published endpoint', async () => {
    const predictionsUrl = config.predictions?.funding.nearIntents?.serviceUrl;
    if (!config.features.predictions || !config.predictions?.platforms.extension || !predictionsUrl) {
      throw new Error('Published mainnet policy does not enable extension Predictions funding');
    }
    await expectFundingQuote(page, 'predictions', predictionsUrl, PREDICTIONS_DEPOSIT_USD);
  });
});
