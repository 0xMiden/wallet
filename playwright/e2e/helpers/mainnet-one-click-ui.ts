import { expect, type Page } from '@playwright/test';

import { BRIDGE_DEPOSIT_LAYER } from './send-flow-scripts';
import { parseOneClickQuoteResponse } from '../../../src/lib/one-click/client';
import type { OneClickQuoteResponse } from '../../../src/lib/one-click/types';
import type { GuardianAwareWalletPage } from '../fixtures/two-wallets';

export interface MainnetNearIntentsRoute {
  /** The 1Click blockchain name of the origin chain. */
  chainId: string;
  originAssetId: string;
  /** The Miden output: each row of the Deposit token sheet is one origin token and one Miden output. */
  outputAssetId: string;
  /** The symbol of the Miden output. The token sheet search finds the row by it on every network. */
  outputSymbol: string;
  /** The origin amount as a decimal string. */
  amount: string;
  refundAddress: string;
}

export interface MainnetNearIntentsDeposit {
  rowId: string;
  address: string;
  amountText: string;
  phase: string;
  hasMemo: boolean;
}

/** The token sheet row of one NEAR Intents pair: `deposit-token-<id>`, with the id of `nearPairId` (deposit-pairs.ts). */
export function nearDepositTokenTestId(
  route: Pick<MainnetNearIntentsRoute, 'chainId' | 'originAssetId' | 'outputAssetId'>
): string {
  return `deposit-token-near:${route.chainId}:${route.originAssetId}:${route.outputAssetId}`;
}

/**
 * Open the NEAR Intents route of the Deposit page (`/bridge/deposit`) on the side panel page. On the full page,
 * `/bridge/deposit` is the Command bridge, which has no NEAR Intents route. With no relay the deposit mode is
 * `connect-wallet`: the page shows the connect walkthrough, and its second action opens NEAR Intents.
 */
export async function openMainnetNearIntentsDeposit(wallet: GuardianAwareWalletPage): Promise<void> {
  await wallet.page.goto(`chrome-extension://${wallet.extensionId}/sidepanel.html#/bridge/deposit`, {
    waitUntil: 'domcontentloaded'
  });
  await wallet.page.locator(BRIDGE_DEPOSIT_LAYER).getByTestId('bridge-connect-other-chain').click({ timeout: 120_000 });
}

/**
 * Fill the NEAR Intents form of the Deposit page for a deposit address. It requests no wet quote. The form asks for the
 * refund address only on a chain that is not an EVM chain: on an EVM chain it names the account's own EVM address. A
 * route whose refund address the form cannot take is refused here, before any quote, and never sent to another address.
 */
export async function selectMainnetNearIntentsDeposit(page: Page, route: MainnetNearIntentsRoute): Promise<void> {
  // The Home tabs stay mounted under the Deposit page, so the form is read in its own layer. The token sheet is a
  // portal on the body.
  const form = page.locator(BRIDGE_DEPOSIT_LAYER);
  await form.getByTestId('deposit-token-selector').click({ timeout: 120_000 });
  // A search lists the rows of every network, so the row of the route's chain is in the list.
  await page.getByTestId('deposit-token-search').fill(route.outputSymbol);
  await page.getByTestId(nearDepositTokenTestId(route)).click();
  await form.getByTestId('deposit-amount-input').fill(route.amount);
  const refund = form.getByTestId('near-deposit-refund');
  try {
    await refund.waitFor({ state: 'visible', timeout: 15_000 });
  } catch (error) {
    throw new Error(
      `The Deposit form names its own refund address on ${route.chainId}; it cannot refund to the route's address`,
      { cause: error }
    );
  }
  await refund.fill(route.refundAddress);
}

/**
 * Slide to show the deposit address and return the wet quote that the wallet requested. The response listener is
 * registered before anything is selected, so the quote cannot be missed, and it matches only a wet request that
 * names the exact amount, assets, refund account and recipient.
 */
export async function captureMainnetNearIntentsQuote(
  wallet: GuardianAwareWalletPage,
  route: MainnetNearIntentsRoute,
  expected: { originAsset: string; destinationAsset: string; amount: bigint; refundTo: string; recipient: string },
  selected = false
): Promise<OneClickQuoteResponse> {
  const response = wallet.page.waitForResponse(
    response => {
      if (!response.url().includes('/v0/quote') || response.request().method() !== 'POST') return false;
      const body: unknown = response.request().postDataJSON();
      return (
        typeof body === 'object' &&
        body !== null &&
        !Array.isArray(body) &&
        Reflect.get(body, 'dry') === false &&
        Reflect.get(body, 'amount') === expected.amount.toString() &&
        Reflect.get(body, 'originAsset') === expected.originAsset &&
        Reflect.get(body, 'destinationAsset') === expected.destinationAsset &&
        Reflect.get(body, 'refundTo') === expected.refundTo &&
        Reflect.get(body, 'recipient') === expected.recipient
      );
    },
    { timeout: 120_000 }
  );
  // Observe an early rejection; awaiting the original response below still fails closed.
  void response.catch(() => {});
  if (!selected) await selectMainnetNearIntentsDeposit(wallet.page, route);
  const form = wallet.page.locator(BRIDGE_DEPOSIT_LAYER);
  // Review enables once the dry preview quote has loaded for a usable refund address.
  const review = form.getByTestId('deposit-amount-review');
  await expect(review).toBeEnabled({ timeout: 120_000 });
  await review.click();
  // The review asks for the deposit address with its slide; the keyboard confirms the slide.
  const slide = form.getByTestId('deposit-review-slide-knob');
  await expect(slide).toBeEnabled({ timeout: 120_000 });
  await slide.press('Enter');
  const quote = parseOneClickQuoteResponse(await (await response).json());
  await expect(wallet.page.getByTestId('near-intents-deposit-page')).toBeVisible({ timeout: 30_000 });
  return quote;
}

/**
 * Read the deposit page as text only: the page also draws a QR code, which is never captured. The address is the one
 * on screen, and it must be the full address on the page box.
 */
export async function readMainnetNearIntentsDeposit(page: Page): Promise<MainnetNearIntentsDeposit> {
  const rowId = /#\/receive\/near-intents\/([^/?#]+)/.exec(page.url())?.[1];
  const depositPage = page.getByTestId('near-intents-deposit-page');
  const address = (await page.getByTestId('deposit-address-lines').textContent())?.trim();
  const fullAddress = await depositPage.getAttribute('data-deposit-address');
  const amountText = (await page.getByTestId('deposit-address-amount').textContent())?.trim();
  const phase = await depositPage.getAttribute('data-phase');
  if (!rowId || !address || !amountText || !phase) throw new Error('The NEAR Intents deposit page is incomplete');
  if (address !== fullAddress) throw new Error('The NEAR Intents deposit page shows another address');
  return {
    rowId,
    address,
    amountText,
    phase,
    hasMemo: (await page.getByTestId('deposit-address-memo').count()) > 0
  };
}
