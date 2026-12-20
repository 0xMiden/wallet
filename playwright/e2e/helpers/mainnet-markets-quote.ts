import { expect, type Locator, type Page } from '@playwright/test';
import BigNumber from 'bignumber.js';

import type { NearIntentsConfig } from '../../../src/lib/one-click/types';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD } from '../../../src/lib/perps/config';
import { PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD } from '../../../src/lib/predictions/config';

export async function fillPublishedMarketsQuote(
  page: Page,
  input: Locator,
  amount: string,
  quoteUrl: string,
  expected: { funding: NearIntentsConfig; direction: 'deposit' | 'withdraw'; venue: 'perps' | 'predictions' }
) {
  const miden = expected.funding.midenAssets[0];
  const hyper = expected.funding.chains[0]?.tokens[0];
  if (!miden || !hyper) throw new Error('Published Markets funding pair is incomplete');

  const reserve =
    expected.venue === 'perps' ? PERPS_HYPERCORE_ACTIVATION_FEE_USD : PREDICTIONS_HYPERCORE_ACTIVATION_FEE_USD;
  const withdrawing = expected.direction === 'withdraw';
  const origin = withdrawing ? hyper : miden;
  const destination = withdrawing ? miden : hyper;
  const quoteAmount = new BigNumber(amount).minus(withdrawing ? reserve : 0);
  if (!quoteAmount.isFinite() || !quoteAmount.gt(0)) throw new Error('Invalid Markets quote amount');
  const amountIn = quoteAmount.shiftedBy(origin.decimals).toFixed(0, BigNumber.ROUND_DOWN);

  const [response] = await Promise.all([
    page.waitForResponse(
      response => {
        if (response.url() !== quoteUrl) return false;
        const request = response.request();
        if (request.method() !== 'POST') return false;
        const body = request.postDataJSON();
        return (
          body?.dry === true &&
          body.amount === amountIn &&
          body.originAsset === origin.assetId &&
          body.destinationAsset === destination.assetId
        );
      },
      { timeout: 25_000 }
    ),
    input.fill(amount)
  ]);
  expect(response.ok(), `Published Markets quote returned HTTP ${response.status()}`).toBe(true);
}
