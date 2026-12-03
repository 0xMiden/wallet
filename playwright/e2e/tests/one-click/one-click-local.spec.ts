import bs58 from 'bs58';

import {
  expect,
  MIDEN_ASSET_ID,
  MIDEN_SYMBOL,
  ORIGIN_CHAIN_ID,
  ORIGIN_TOKEN_ASSET_ID,
  ORIGIN_TOKEN_SYMBOL,
  test
} from '../../fixtures/hermetic-one-click';
import { fundBridgeToken } from '../../helpers/bridge';
import { forgetFixtureConfig, setEligibilityFixtureConfig } from '../../helpers/feature-eligibility';
import { readTransactionRows, type TransactionRowSnapshot } from '../../helpers/history';
import { BRIDGE_DEPOSIT_LAYER } from '../../helpers/send-flow-scripts';

/**
 * NEAR Intents on the Deposit page (`/bridge/deposit`), against the local node and the fake 1Click service. The user
 * picks SOL on Solana, types an amount and a Solana refund address, slides to show the address, and gets a Solana
 * deposit address. Nobody pays it here: the fake service reports the provider states that a payment from an external
 * wallet causes, with no deposit-submit call. The wallet must follow the tracked row to `delivered` once the Miden note
 * that the receipt names arrives.
 *
 * The suite opens the side panel page, not the full page: on the full page, `/bridge/deposit` is the Command bridge,
 * which has no NEAR Intents route.
 */

const GUARDIAN_URL = process.env.GUARDIAN_URL ?? 'http://localhost:3000';
const AMOUNT_SOL = '1.5';
const AMOUNT_SOL_BASE = 1_500_000_000n;
// The fake scales 9 SOL decimals down to the 6 decimals of the local token.
const AMOUNT_MIDEN_OUTPUT = 1_500_000n;
const MIDEN_DECIMALS = 6;
// A Solana public key: the base58 form of 32 bytes.
const REFUND_ADDRESS = bs58.encode(Uint8Array.from({ length: 32 }, (_, index) => (index * 13 + 5) % 256));
const DESTINATION_TX_HASH = `0x${'cd'.repeat(32)}`;

test.use({ injectFeeFaucet: false });
test.describe.configure({ mode: 'serial', timeout: 900_000 });

function trackingOf(row: TransactionRowSnapshot | undefined): Record<string, unknown> | undefined {
  const tracking = row?.extraInputs?.oneClick;
  return typeof tracking === 'object' && tracking !== null && !Array.isArray(tracking) ? { ...tracking } : undefined;
}

/** The token sheet row of one NEAR Intents pair: `deposit-token-<id>`, with the id of `nearPairId` (deposit-pairs.ts). */
function nearDepositTokenTestId(chainId: string, originAssetId: string, outputAssetId: string): string {
  return `deposit-token-near:${chainId}:${originAssetId}:${outputAssetId}`;
}

test('Deposit gives a NEAR Intents deposit address and follows the row to delivery', async ({
  walletA,
  midenCli,
  oneClick
}) => {
  await walletA.createGuardianWallet(GUARDIAN_URL);
  const accountAddress = await walletA.getAccountAddress();
  const funded = await fundBridgeToken(midenCli, walletA, {
    symbol: MIDEN_SYMBOL,
    decimals: MIDEN_DECIMALS,
    amount: 1_000_000
  });
  const document = oneClick.configureNearIntents(funded.faucetHex, funded.decimals);
  await setEligibilityFixtureConfig(document);
  await forgetFixtureConfig(walletA.page, 'localnet');
  await walletA.page.reload({ waitUntil: 'domcontentloaded' });

  const page = walletA.page;
  await page.goto(`chrome-extension://${walletA.extensionId}/sidepanel.html#/bridge/deposit`, {
    waitUntil: 'domcontentloaded'
  });
  // The Home tabs stay mounted under the Deposit page, so the form is read in its own layer. The token sheet is a
  // portal on the body.
  const form = page.locator(BRIDGE_DEPOSIT_LAYER);
  // The document has no relay, so the deposit mode is `connect-wallet`: the page shows the connect walkthrough, and its
  // second action opens NEAR Intents, which needs no wallet.
  await form.getByTestId('bridge-connect-other-chain').click({ timeout: 120_000 });
  // The token sheet lists the tokens of one network at a time; its network chip picks the chain. The chip of the 1Click
  // chain `sol` is `solana` (`chainLogoNetwork`).
  await form.getByTestId('deposit-token-selector').click({ timeout: 120_000 });
  await page.getByTestId('deposit-token-network-solana').click();
  await page.getByTestId(nearDepositTokenTestId(ORIGIN_CHAIN_ID, ORIGIN_TOKEN_ASSET_ID, MIDEN_ASSET_ID)).click();
  await expect(form.getByTestId('deposit-token-selector')).toContainText(ORIGIN_TOKEN_SYMBOL);
  await form.getByTestId('deposit-amount-input').fill(AMOUNT_SOL);
  // Solana is not an EVM chain, so the form asks for the refund address.
  await form.getByTestId('near-deposit-refund').fill(REFUND_ADDRESS);

  // Review enables once the dry quote has loaded for a usable refund address. The review asks for the deposit address
  // with its slide; the keyboard confirms the slide.
  const review = form.getByTestId('deposit-amount-review');
  await expect(review).toBeEnabled({ timeout: 60_000 });
  await review.click();
  const slide = form.getByTestId('deposit-review-slide-knob');
  await expect(slide).toBeEnabled({ timeout: 60_000 });
  await slide.press('Enter');

  // The wet quote names the account as recipient and the typed refund address, for the typed amount.
  await expect
    .poll(() => oneClick.service.latestDeposit()?.request ?? null, { timeout: 60_000 })
    .toMatchObject({
      dry: false,
      originAsset: ORIGIN_TOKEN_ASSET_ID,
      destinationAsset: MIDEN_ASSET_ID,
      amount: AMOUNT_SOL_BASE.toString(),
      refundTo: REFUND_ADDRESS,
      recipient: accountAddress
    });
  const deposit = oneClick.service.latestDeposit();
  if (!deposit) throw new Error('The fake 1Click service gave no deposit address');
  const depositAddress = deposit.depositAddress;

  // The page shows the Solana deposit address that the service gave, never an EVM one: the address lines on screen and
  // the full address on the page box.
  const depositPage = page.getByTestId('near-intents-deposit-page');
  await expect(depositPage).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/#\/receive\/near-intents\//);
  await expect(depositPage).toHaveAttribute('data-deposit-address', depositAddress);
  await expect(page.getByTestId('deposit-address-lines')).toHaveText(depositAddress);
  expect(depositAddress).not.toMatch(/^0x/);
  expect(bs58.decode(depositAddress)).toHaveLength(32);
  expect(oneClick.service.requests.some(request => request.path === '/v0/deposit/submit')).toBe(false);

  const rowId = async (): Promise<string | undefined> =>
    (await readTransactionRows(page)).find(row => trackingOf(row)?.depositAddress === depositAddress)?.id;
  await expect.poll(rowId, { timeout: 60_000 }).toBeTruthy();
  const trackedId = await rowId();
  const phase = async (): Promise<unknown> =>
    trackingOf((await readTransactionRows(page)).find(row => row.id === trackedId))?.phase;

  oneClick.service.setDepositStatus(depositAddress, 'PENDING_DEPOSIT');
  await expect.poll(phase, { timeout: 90_000 }).toBe('pending-deposit');

  oneClick.service.setDepositStatus(depositAddress, 'PROCESSING', { depositedAmount: AMOUNT_SOL_BASE.toString() });
  await expect.poll(phase, { timeout: 90_000 }).toBe('processing');
  // The page box carries the tracking phase that the page shows.
  await expect(depositPage).toHaveAttribute('data-phase', 'processing', { timeout: 30_000 });
  // `processing` is the bridging step (step 1) of the processing view.
  await expect(page.getByTestId('deposit-processing-step-1')).toHaveAttribute('data-state', 'now');

  oneClick.service.setDepositStatus(depositAddress, 'SUCCESS', {
    depositedAmount: AMOUNT_SOL_BASE.toString(),
    amountIn: AMOUNT_SOL_BASE.toString(),
    amountOut: AMOUNT_MIDEN_OUTPUT.toString(),
    destinationChainTxHashes: [{ hash: DESTINATION_TX_HASH, explorerUrl: 'http://localhost/tx' }]
  });
  await expect.poll(phase, { timeout: 90_000 }).toBe('arriving');

  // The receipt links the destination transaction to the exact note that the faucet minted for the account.
  const linked = await midenCli.mint(funded.faucetHex, accountAddress, AMOUNT_MIDEN_OUTPUT, 'public');
  oneClick.service.setReceipts([{ transactionHash: DESTINATION_TX_HASH, noteIds: [linked.noteId] }]);
  await walletA.triggerSync(true);
  await walletA.claimAllNotes(120_000);
  await expect.poll(phase, { timeout: 120_000 }).toBe('delivered');
  // Claiming leaves the deposit page for Activity, so open the row's page again to read its final status.
  if (!trackedId) throw new Error('The tracked NEAR Intents row id is missing');
  await walletA.navigateTo(`/receive/near-intents/${encodeURIComponent(trackedId)}`);
  await expect(depositPage).toHaveAttribute('data-phase', 'delivered', { timeout: 30_000 });
  await expect(page.getByTestId('deposit-success')).toBeVisible();
  expect(oneClick.service.requests.some(request => request.path === '/v0/deposit/submit')).toBe(false);
});
