import type { Page } from '@playwright/test';

import { TEST_CONSUME_AUTHORIZATION_KEY } from '../../../../src/lib/miden/sdk/test-consume-authorization';
import type { NearIntentsConfig } from '../../../../src/lib/one-click/types';
import { parseBridgeConfig } from '../../../../src/lib/remote-config/schema';
import { AUTO_CONSUME_STORAGE_KEY } from '../../../../src/lib/settings/constants';
import { expect, test } from '../../fixtures/two-wallets';
import { loadMainnetDocument } from '../../helpers/mainnet-bridge-read';
import { blockMainnetConsumeAuthorization } from '../../helpers/mainnet-consume-authorization';
import { fillPublishedMarketsQuote } from '../../helpers/mainnet-markets-quote';
import { openMainnetMarketsSidebar } from '../../helpers/mainnet-markets-sidebar';
import { PERPS_DEPOSIT_USD } from '../../helpers/mainnet-perps';
import { PREDICTIONS_DEPOSIT_USD } from '../../helpers/mainnet-predictions';
import { completeSettledMarketConsent, prepareMarketHubConsent } from '../../helpers/onboarding-entry';
import { setAutoConsume } from '../../helpers/test-dapp';

test.use({ injectFeeFaucet: false });
test.describe.configure({ retries: 0, timeout: 240_000 });

async function expectFundingQuote(
  page: Page,
  venue: 'perps' | 'predictions',
  funding: NearIntentsConfig,
  amount: number
) {
  await page.getByTestId(`markets-lens-${venue}`).click();
  await prepareMarketHubConsent(page, venue);
  await page.getByTestId(venue === 'perps' ? 'perps-action-deposit' : 'predictions-deposit-btn').click();
  const deposit = page.getByTestId(`${venue}-deposit`);
  const input = deposit.getByTestId(`${venue}-deposit-amount`);
  await completeSettledMarketConsent(page, venue, input);
  await expect(input).toHaveValue('');

  const endpoint = `${funding.serviceUrl.replace(/\/$/, '')}/v0/quote`;
  await fillPublishedMarketsQuote(page, input, String(amount), endpoint, { funding, direction: 'deposit', venue });
  await expect(deposit.getByTestId(`${venue}-deposit-quote`)).toBeVisible();
  await expect(deposit.getByRole('alert')).toHaveCount(0);
}

test('a Chrome mainnet wallet finds Markets and gets live funding quotes in the sidebar', async ({ walletA }) => {
  const config = parseBridgeConfig(await loadMainnetDocument(), 'mainnet');
  if (!config) {
    throw new Error('Published mainnet policy could not be parsed');
  }
  const perpsEnabled = config.features.perps === true;
  const predictionsEnabled = config.features.predictions === true;
  if (!perpsEnabled && !predictionsEnabled) {
    test.skip(true, 'Published mainnet policy disables Perps and Predictions');
    return;
  }
  const perpsFunding = perpsEnabled ? config.perps?.funding?.nearIntents : undefined;
  if (perpsEnabled && (!config.perps?.platforms.extension || !perpsFunding?.serviceUrl)) {
    throw new Error('Published mainnet policy does not enable extension Perps funding');
  }
  const predictionsFunding = predictionsEnabled ? config.predictions?.funding?.nearIntents : undefined;
  if (predictionsEnabled && (!config.predictions?.platforms.extension || !predictionsFunding?.serviceUrl)) {
    throw new Error('Published mainnet policy does not enable extension Predictions funding');
  }

  await blockMainnetConsumeAuthorization(walletA.page);
  await setAutoConsume(walletA, false);
  const page = walletA.page;
  await openMainnetMarketsSidebar(walletA);
  const consumeGuard = await page.evaluate(
    async ({ policyKey, autoConsumeKey }) => {
      const requiredKey = `${policyKey}_required`;
      const stored = await chrome.storage.local.get([policyKey, requiredKey, autoConsumeKey]);
      const required = stored[requiredKey];
      return {
        blocked:
          required !== null &&
          typeof required === 'object' &&
          !Array.isArray(required) &&
          Object.keys(required).length === 1 &&
          required.status === 'blocked',
        authorizationAbsent: stored[policyKey] === undefined,
        autoConsumeDisabled: stored[autoConsumeKey] === false
      };
    },
    { policyKey: TEST_CONSUME_AUTHORIZATION_KEY, autoConsumeKey: AUTO_CONSUME_STORAGE_KEY }
  );
  expect(consumeGuard, 'Quote-only setup must keep both write guards through seed recovery').toEqual({
    blocked: true,
    authorizationAbsent: true,
    autoConsumeDisabled: true
  });
  const markets = page.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Markets', exact: true });
  await expect(
    markets,
    'The Chrome nightly quote preview needs Markets under the published configuration and its test geography exception'
  ).toBeVisible();
  await markets.click();
  await expect(page.getByTestId('markets-pulse-view')).toBeVisible();
  await page.getByTestId('markets-lens-spot').click();
  await expect(page.getByTestId('markets-spot-row-ETH').first()).toBeVisible();

  if (perpsEnabled && perpsFunding?.serviceUrl) {
    await test.step('Perps deposit estimate uses the published endpoint', () =>
      expectFundingQuote(page, 'perps', perpsFunding, PERPS_DEPOSIT_USD));
    if (predictionsEnabled) {
      await page.getByRole('button', { name: 'Back', exact: true }).first().click();
    }
  }

  if (predictionsEnabled && predictionsFunding?.serviceUrl) {
    await test.step('Predictions is published and quotes from its published endpoint', () =>
      expectFundingQuote(page, 'predictions', predictionsFunding, PREDICTIONS_DEPOSIT_USD));
  }
});
