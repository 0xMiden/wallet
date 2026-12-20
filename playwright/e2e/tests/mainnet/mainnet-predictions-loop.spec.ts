import type { Locator, Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseBridgeConfig } from '../../../../src/lib/remote-config/schema';
import { expect, test } from '../../fixtures/two-wallets';
import { pendingNoteTotal, vaultBalanceByFaucetId } from '../../helpers/balance-truth';
import { readTransactionRows, TxStatus, type TransactionRowSnapshot } from '../../helpers/history';
import { loadMainnetDocument } from '../../helpers/mainnet-bridge-read';
import { fillPublishedMarketsQuote } from '../../helpers/mainnet-markets-quote';
import { createPrivateMarketsRecording } from '../../helpers/mainnet-markets-recording';
import {
  MARKETS_WALLET_PASSWORD,
  openMainnetMarketsSidebar,
  waitForMarketsFundingAccount
} from '../../helpers/mainnet-markets-sidebar';
import {
  assertPredictionsDepositQuoteInBounds,
  computePredictionsMinExpectedReturnBaseUnits,
  computePredictionsWithdrawAmountUsd,
  formatPredictionsNightlySummary,
  parsePredictionsWithdrawEstimatedReceived,
  PREDICTIONS_DEPOSIT_USD,
  PREDICTIONS_MIN_DEPOSIT_RESERVE_BASE_UNITS,
  PREDICTIONS_MIN_FUNDED_SPOT_USD,
  PREDICTIONS_MIN_RETURN_FLOOR_BASE_UNITS,
  PREDICTIONS_MIN_WITHDRAW_USD,
  readHyperliquidPredictionsBurnerState,
  readHyperliquidPredictionsRecentFills,
  selectLiquidHip4Outcome,
  type PredictionsNightlySummary
} from '../../helpers/mainnet-predictions';
import { settledRoundTripBalance } from '../../helpers/mainnet-roundtrip-balance';
import { completeSettledMarketConsent, prepareMarketHubConsent } from '../../helpers/onboarding-entry';
import { nightlyAmount, observeNightly, observedStage } from '../../reporting/nightly-observation';

const MIDEN_USDCX_FAUCET_HEX = '0xe69e6ca6e39df1b10c1e5399399feb';
const SUMMARY_JSON_PATH = join('test-results', 'mainnet-predictions-summary.json');
const SUMMARY_MD_PATH = join('test-results', 'mainnet-predictions-summary.md');

test.use({ injectFeeFaucet: false });
test.describe.configure({ mode: 'serial', retries: 0, timeout: 1_200_000 });
test.skip(process.env.E2E_NETWORK !== 'mainnet', 'mainnet predictions loop');

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function navButton(page: Page, name: string) {
  return page.locator('[data-tabbar-footer="true"]').getByRole('button', { name: new RegExp(`^${name}(?:,|$)`) });
}

async function openPredictionsTab(page: Page): Promise<void> {
  await page.getByTestId('topbar-markets-button').click();
  const predictionsLens = page.getByTestId('markets-lens-predictions');
  await expect(predictionsLens).toBeVisible({ timeout: 30_000 });
  if ((await predictionsLens.getAttribute('aria-checked')) !== 'true') {
    await predictionsLens.click();
  }
}

async function clickHeaderBack(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Back', exact: true }).click();
}

async function isOnActiveHome(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const homePane = document.querySelector('[data-tab-pane="home"]');
    const homeAsset = homePane?.querySelector('[data-testid="asset-list"]');
    return (
      Boolean(homeAsset) &&
      homePane !== null &&
      !homePane.closest('[inert], [aria-hidden="true"]') &&
      window.getComputedStyle(homePane).visibility !== 'hidden' &&
      (window.location.hash === '' || window.location.hash === '#/' || window.location.hash === '#')
    );
  });
}

async function goHome(page: Page): Promise<void> {
  for (let i = 0; i < 4; i++) {
    if (await isOnActiveHome(page)) return;
    const canClickHome = await page.evaluate(() => {
      if (document.body.hasAttribute('data-hide-navbar')) return false;
      const footer = document.querySelector('[data-tabbar-footer="true"]');
      if (!footer || footer.closest('[inert], [aria-hidden="true"]')) return false;
      const btn = Array.from(footer.querySelectorAll('button')).find(el =>
        /^Home(?:,|$)/.test(el.getAttribute('aria-label') ?? el.textContent ?? '')
      );
      if (!btn || btn.closest('[inert], [aria-hidden="true"]')) return false;
      const style = window.getComputedStyle(btn);
      return style.visibility !== 'hidden' && style.pointerEvents !== 'none';
    });
    if (canClickHome) {
      try {
        await navButton(page, 'Home').click({ timeout: 2_000 });
        await expect.poll(() => isOnActiveHome(page), { timeout: 15_000 }).toBe(true);
        return;
      } catch {
        continue;
      }
    }
    const backBtn = page.getByRole('button', { name: 'Back', exact: true });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    }
    await page.waitForTimeout(300);
  }
  await expect.poll(() => isOnActiveHome(page), { timeout: 15_000 }).toBe(true);
}

async function revealPredictionsPositionRow(page: Page, row: Locator): Promise<void> {
  const toggle = page.getByTestId('predictions-positions-compact-toggle');
  await expect
    .poll(async () => (await row.isVisible().catch(() => false)) || (await toggle.isVisible().catch(() => false)), {
      timeout: 25_000,
      message: 'Predictions position row or compact toggle did not become visible'
    })
    .toBe(true);
  if (await toggle.isVisible().catch(() => false)) {
    if ((await toggle.getAttribute('aria-expanded').catch(() => null)) !== 'true') {
      await toggle.click();
      await page.getByTestId('predictions-positions-section').waitFor({ state: 'visible', timeout: 5_000 });
    }
  }
  await row.waitFor({ state: 'visible', timeout: 25_000 });
}

async function confirmSubmit(locator: Locator): Promise<void> {
  await expect(locator).toBeEnabled({ timeout: 25_000 });
  await locator.click();
}

async function sweepPerpToSpot(page: Page, predictionsRoot: Locator): Promise<void> {
  await page.getByTestId('predictions-withdraw-btn').click();
  await page.getByTestId('predictions-withdraw').waitFor({ state: 'visible', timeout: 10_000 });
  const sweepBtn = page.getByRole('button', { name: /move to spot/i });
  await sweepBtn.waitFor({ state: 'visible', timeout: 15_000 });
  await sweepBtn.click();
  await sweepBtn.waitFor({ state: 'detached', timeout: 25_000 });
  await clickHeaderBack(page);
  await predictionsRoot.waitFor({ state: 'visible', timeout: 10_000 });
}

async function readUiPortfolioEquity(page: Page): Promise<number> {
  const text = await page
    .getByTestId('predictions-portfolio-equity')
    .textContent()
    .catch(() => '');
  const value = Number((text ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(value) ? value : 0;
}

async function readUiSpotAvailable(page: Page): Promise<number> {
  const text = await page
    .getByTestId('predictions-root')
    .textContent()
    .catch(() => '');
  const match = text?.match(/Available\s*\$([0-9][0-9,]*(?:\.[0-9]+)?)/i);
  const value = match?.[1] ? Number(match[1].replace(/,/g, '')) : 0;
  return Number.isFinite(value) ? value : 0;
}

async function readDepositDiagnostics(page: Page): Promise<{ status?: number; error?: string } | null> {
  return page
    .evaluate(async () => {
      return await new Promise<{ status?: number; error?: string } | null>(resolve => {
        const req = indexedDB.open('TridentMain');
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction('transactions', 'readonly');
            const getAll = tx.objectStore('transactions').getAll();
            getAll.onsuccess = () => {
              const rows = (getAll.result || []) as Array<{
                type?: string;
                status?: number;
                error?: string;
                initiatedAt?: number;
              }>;
              const latest = rows
                .filter(row => row.type === 'bridged-send')
                .sort((a, b) => (b.initiatedAt ?? 0) - (a.initiatedAt ?? 0))[0];
              resolve(latest ? { status: latest.status, error: latest.error } : null);
            };
            getAll.onerror = () => resolve(null);
          } catch {
            resolve(null);
          } finally {
            db.close();
          }
        };
      });
    })
    .catch(() => null);
}

async function readLatestPredictionsTransferStatus(
  page: Page,
  direction: 'deposit' | 'withdraw'
): Promise<{ status?: string; substage?: string; errorMessage?: string } | null> {
  return page
    .evaluate(async dir => {
      return await new Promise<{ status?: string; substage?: string; errorMessage?: string } | null>(resolve => {
        const req = indexedDB.open('TridentMain');
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction('predictionsTransfers', 'readonly');
            const getAll = tx.objectStore('predictionsTransfers').getAll();
            getAll.onsuccess = () => {
              const rows = (getAll.result || []) as Array<{
                direction?: string;
                status?: string;
                substage?: string;
                errorMessage?: string;
                createdAt?: number;
              }>;
              const latest = rows
                .filter(row => row.direction === dir)
                .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
              resolve(
                latest ? { status: latest.status, substage: latest.substage, errorMessage: latest.errorMessage } : null
              );
            };
            getAll.onerror = () => resolve(null);
          } catch {
            resolve(null);
          } finally {
            db.close();
          }
        };
      });
    }, direction)
    .catch(() => null);
}

function readLatestPredictionsWithdrawStatus(page: Page) {
  return readLatestPredictionsTransferStatus(page, 'withdraw');
}

function findMatchingConsumeRow(
  rows: readonly TransactionRowSnapshot[],
  faucetIds: readonly string[],
  sinceSec: number,
  minAmountBaseUnits: bigint
): TransactionRowSnapshot | undefined {
  const wanted = new Set(faucetIds.map(id => id.toLowerCase()));
  return rows
    .filter(
      row =>
        row.type === 'consume' &&
        row.status === TxStatus.Completed &&
        typeof row.transactionId === 'string' &&
        row.transactionId.length > 0 &&
        (row.completedAt ?? 0) >= sinceSec &&
        (!row.faucetId || wanted.has(row.faucetId.toLowerCase())) &&
        (row.amount === undefined || BigInt(row.amount) >= minAmountBaseUnits)
    )
    .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))[0];
}

test('loops a Hyperliquid predictions deposit, trade, withdrawal, and Miden USDCx claim', async ({ walletA }, info) => {
  const { page } = walletA;
  let finishRecording: (() => Promise<void>) | undefined;
  const summary: PredictionsNightlySummary = {
    burnerAddress: '',
    selectedOutcomeId: null,
    selectedYesEncoding: null,
    sharesTraded: 0,
    initialMidenUsdcxBaseUnits: '0',
    preWithdrawMidenUsdcxBaseUnits: '0',
    postWithdrawMidenUsdcxBaseUnits: '0',
    gainedMidenUsdcxBaseUnits: '0',
    minExpectedReturnBaseUnits: PREDICTIONS_MIN_RETURN_FLOOR_BASE_UNITS.toString(),
    preHlSpotUsd: 0,
    postHlSpotUsd: 0,
    depositExecuted: false,
    reconcilerSweptAutomatically: false,
    withdrawAmountUsd: '0.00',
    withdrawCompleted: false,
    pendingNotesAfterClaim: 'unknown',
    consumeTxId: null,
    fillsCount: 0,
    homeUiVerified: false,
    activityUiVerified: false
  };

  const published = parseBridgeConfig(await loadMainnetDocument(), 'mainnet');
  if (!published) {
    throw new Error('Published Wallet mainnet configuration could not be parsed');
  }
  const recoveryOnly = process.env.MAINNET_PREDICTIONS_RECOVERY_ONLY === 'true';
  if (!recoveryOnly && published.features.predictions !== true) {
    test.skip(true, 'Published Wallet mainnet configuration disables Predictions');
    return;
  }
  const predictions = published.predictions;
  const funding = predictions?.funding?.nearIntents;
  if (predictions?.isTestnet !== false || predictions.platforms.extension !== true || !funding) {
    throw new Error('Published Wallet mainnet configuration must enable Predictions and its extension funding route');
  }
  const quoteUrl = `${funding.serviceUrl}/v0/quote`;

  try {
    const restoredAfter = Date.now();
    await openMainnetMarketsSidebar(walletA);
    const recording = await createPrivateMarketsRecording(page, walletA.extensionId, 'predictions');
    finishRecording = recording.finish;
    const nativeFaucetId = await waitForMarketsFundingAccount(page, restoredAfter);
    const initialMidenUsdcx = await settledRoundTripBalance(
      () => walletA.refreshBalancesLanded(60_000),
      () => vaultBalanceByFaucetId(page, nativeFaucetId)
    );
    summary.initialMidenUsdcxBaseUnits = initialMidenUsdcx.toString();

    await openPredictionsTab(page);

    const predictionsRoot = page.getByTestId('predictions-root');
    await expect(predictionsRoot).toBeVisible({ timeout: 20_000 });
    await expect(predictionsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 20_000 });
    const burnerAddress = (await predictionsRoot.getAttribute('data-address'))!;
    summary.burnerAddress = burnerAddress;
    await prepareMarketHubConsent(page, 'predictions');

    const preHl = await readHyperliquidPredictionsBurnerState(burnerAddress);
    summary.preHlSpotUsd = preHl.spotAvailable;

    const observeTrade = observeNightly(info, {
      key: 'predictions-trade',
      kind: 'other',
      surface: 'wallet_ui_and_helper',
      provider: 'Hyperliquid',
      sourceNetwork: 'HyperCore',
      destinationNetwork: 'HyperCore'
    });
    const observeWithdraw = observeNightly(info, {
      key: 'predictions-withdraw',
      kind: 'bridge',
      surface: 'wallet_ui_and_helper',
      provider: 'NEAR',
      sourceNetwork: 'HyperCore',
      destinationNetwork: 'Miden'
    });

    const reusedFunds = preHl.activeHoldings.length > 0 || preHl.totalCombined >= PREDICTIONS_MIN_FUNDED_SPOT_USD;
    if (!reusedFunds && process.env.MAINNET_PREDICTIONS_RECOVERY_ONLY === 'true') {
      throw new Error('Predictions recovery requested, but burner has no open holding or Spot USDC to recover');
    }
    if (!reusedFunds) {
      const observeDeposit = observeNightly(info, {
        key: 'predictions-deposit',
        kind: 'bridge',
        surface: 'wallet_ui_and_helper',
        provider: 'NEAR',
        sourceNetwork: 'Miden',
        destinationNetwork: 'HyperCore'
      });
      if (initialMidenUsdcx < PREDICTIONS_MIN_DEPOSIT_RESERVE_BASE_UNITS) {
        throw new Error(
          `Guardian Miden USDCx balance ${initialMidenUsdcx} is below required reserve ${PREDICTIONS_MIN_DEPOSIT_RESERVE_BASE_UNITS}`
        );
      }

      await observedStage(
        observeDeposit,
        { key: 'execution', origin: 'wallet_ui', errorCode: 'bridge_failed' },
        async () => {
          await prepareMarketHubConsent(page, 'predictions');
          await page.getByTestId('predictions-deposit-btn').click();
          const depositPage = page.getByTestId('predictions-deposit');
          const depositAmount = page.getByTestId('predictions-deposit-amount');
          await completeSettledMarketConsent(page, 'predictions', depositAmount);
          await fillPublishedMarketsQuote(page, depositAmount, String(PREDICTIONS_DEPOSIT_USD), quoteUrl, {
            funding,
            direction: 'deposit',
            venue: 'predictions'
          });
          const submitBtn = page.getByTestId('predictions-deposit-submit');
          await expect(submitBtn).toBeEnabled({ timeout: 25_000 });
          const quote = depositPage.getByTestId('predictions-deposit-quote');
          await expect(quote).toBeVisible();
          await expect(quote).toContainText('(NEAR)');
          assertPredictionsDepositQuoteInBounds((await quote.textContent()) ?? '');
          await confirmSubmit(submitBtn);
          await expect(depositPage).toBeHidden({ timeout: 120_000 });
          await expect
            .poll(() => page.url(), {
              timeout: 15_000,
              message: 'Predictions deposit did not route to /generating-transaction'
            })
            .toContain('#/generating-transaction/');
          await expect(
            page
              .getByRole('heading', { name: 'Depositing to Predictions' })
              .or(page.getByTestId('market-deposit-success'))
              .first()
          ).toBeVisible({ timeout: 15_000 });
          summary.depositExecuted = true;
        }
      );

      observeDeposit({
        outcome: 'executed',
        offered: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, BigInt(PREDICTIONS_DEPOSIT_USD * 1_000_000))
      });

      await observedStage(
        observeDeposit,
        { key: 'bridge_finality', origin: 'wallet_assertion', errorCode: 'bridge_failed' },
        async () => {
          const deadline = Date.now() + 420_000;
          let perpLandedAt: number | null = null;
          let sawReceipt = false;
          while (Date.now() < deadline) {
            if (
              await page
                .getByTestId('market-deposit-success')
                .isVisible()
                .catch(() => false)
            ) {
              sawReceipt = true;
              break;
            }
            const hlState = await readHyperliquidPredictionsBurnerState(burnerAddress);
            const txDiag = await readDepositDiagnostics(page);
            if (txDiag?.status === TxStatus.Failed) {
              throw new Error(`Predictions deposit transaction failed: ${txDiag.error ?? 'unknown'}`);
            }
            if (
              hlState.perpWithdrawable >= PREDICTIONS_MIN_FUNDED_SPOT_USD &&
              hlState.spotAvailable < PREDICTIONS_MIN_FUNDED_SPOT_USD
            ) {
              if (perpLandedAt === null) perpLandedAt = Date.now();
              if (Date.now() - perpLandedAt > 120_000) {
                const transferDiag = await readLatestPredictionsTransferStatus(page, 'deposit');
                console.warn(
                  '[mainnet-predictions-loop] Auto reconciler sweep did not land within 120s; falling back to manual sweep:',
                  JSON.stringify(transferDiag)
                );
                const closeBtn = page.getByTestId('flow-close');
                if (await closeBtn.isVisible().catch(() => false)) {
                  await closeBtn.click();
                } else {
                  await page.goto(`chrome-extension://${walletA.extensionId}/sidepanel.html#/predictions`, {
                    waitUntil: 'domcontentloaded'
                  });
                }
                await predictionsRoot.waitFor({ state: 'visible', timeout: 15_000 });
                await sweepPerpToSpot(page, predictionsRoot);
                return;
              }
            }
            await sleep(3_000);
          }
          if (!sawReceipt) {
            throw new Error(
              'Timed out waiting for NEAR Intents Predictions deposit receipt and HyperCore Spot USDC credit'
            );
          }
          const doneBtn = page.getByTestId('market-deposit-done');
          await expect(doneBtn).toBeVisible({ timeout: 10_000 });
          await doneBtn.click();
          await expect(predictionsRoot).toBeVisible({ timeout: 15_000 });
          const hlState = await readHyperliquidPredictionsBurnerState(burnerAddress);
          expect(hlState.spotAvailable, 'HyperCore Spot USDC right after closing receipt').toBeGreaterThanOrEqual(
            PREDICTIONS_MIN_FUNDED_SPOT_USD
          );
          await expect
            .poll(() => readUiSpotAvailable(page), {
              timeout: 15_000,
              message: 'UI Spot available balance did not reflect swept HyperCore Spot USDC after closing receipt'
            })
            .toBeGreaterThanOrEqual(PREDICTIONS_MIN_FUNDED_SPOT_USD);
          summary.reconcilerSweptAutomatically = true;
        }
      );
      if (summary.reconcilerSweptAutomatically) observeDeposit({ outcome: 'bridge_completion_asserted' });
    } else {
      if (
        preHl.spotAvailable < PREDICTIONS_MIN_FUNDED_SPOT_USD &&
        preHl.perpWithdrawable >= PREDICTIONS_MIN_FUNDED_SPOT_USD
      ) {
        await sweepPerpToSpot(page, predictionsRoot);
      }
    }

    const nominalFunding = summary.depositExecuted && summary.reconcilerSweptAutomatically;
    if (nominalFunding) {
      await observedStage(
        observeTrade,
        { key: 'execution', origin: 'wallet_ui', errorCode: 'execution_failed' },
        async () => {
          await expect
            .poll(() => readUiPortfolioEquity(page), {
              timeout: 25_000,
              message: 'UI equity never reflected funded HyperCore balance'
            })
            .toBeGreaterThanOrEqual(PREDICTIONS_MIN_FUNDED_SPOT_USD);

          await expect
            .poll(() => readUiSpotAvailable(page), {
              timeout: 25_000,
              message: 'UI Spot available balance never reflected swept HyperCore Spot USDC'
            })
            .toBeGreaterThanOrEqual(PREDICTIONS_MIN_FUNDED_SPOT_USD);

          const fundedHl = await readHyperliquidPredictionsBurnerState(burnerAddress);
          expect(fundedHl.spotAvailable, 'HyperCore Spot USDC before trade').toBeGreaterThanOrEqual(
            PREDICTIONS_MIN_FUNDED_SPOT_USD
          );
          await recording.shot('01-funded', 'predictions-portfolio-equity');

          const selected = await selectLiquidHip4Outcome({
            maxBuyNotionalUsd: Math.min(13.0, Math.max(10.8, fundedHl.spotAvailable * 0.96))
          });
          summary.selectedOutcomeId = selected.outcomeId;
          summary.selectedYesEncoding = selected.yesEncoding;
          summary.sharesTraded = selected.sharesToBuy;

          const marketCard = page.getByTestId(`predictions-market-card-${selected.outcomeId}`);
          await expect(marketCard).toBeVisible({ timeout: 25_000 });
          await marketCard.scrollIntoViewIfNeeded();
          const detailPage = page.getByTestId('predictions-event-detail');
          await recording.motion('02-market', ['predictions-root', 'predictions-event-detail'], async () => {
            await marketCard.locator('button').first().click();
            await expect(detailPage).toBeVisible({ timeout: 15_000 });
          });
          await expect(
            page
              .getByTestId('predictions-detail-probability')
              .or(page.getByTestId('predictions-scalar-implied-card'))
              .first()
          ).toBeVisible({ timeout: 15_000 });
          await expect(page.getByTestId('predictions-order-book')).toBeVisible({ timeout: 15_000 });
          await recording.shot('02-market', 'predictions-order-book');

          await page.getByTestId('predictions-detail-buy-yes').click();
          const orderEntry = page.getByTestId('predictions-order-entry');
          await completeSettledMarketConsent(page, 'predictions', page.getByTestId('predictions-shares-input'));

          await page.getByTestId('predictions-shares-input').fill(String(selected.sharesToBuy));
          await recording.shot('03-order', 'predictions-order-submit');
          await recording.motion('04-position', ['predictions-order-entry', 'predictions-root'], async () => {
            await confirmSubmit(page.getByTestId('predictions-order-submit'));
            await expect(orderEntry).toBeHidden({ timeout: 30_000 });
            await expect(predictionsRoot).toBeVisible({ timeout: 15_000 });
          });

          const positionRow = page.getByTestId(`predictions-position-row-${selected.yesEncoding}`);
          await revealPredictionsPositionRow(page, positionRow);

          await expect
            .poll(
              () =>
                readHyperliquidPredictionsBurnerState(burnerAddress).then(state =>
                  Number(state.activeHoldings.find(h => h.encoding === selected.yesEncoding)?.total ?? '0')
                ),
              { timeout: 25_000, message: `HIP-4 holding +${selected.yesEncoding} never appeared on HyperCore` }
            )
            .toBeGreaterThanOrEqual(selected.sharesToBuy);

          await positionRow.click();
          await expect(page.getByTestId('predictions-position-detail')).toBeVisible({ timeout: 10_000 });
          await recording.shot('04-position', 'predictions-position-detail');
          await page.getByTestId('predictions-position-sell-btn').click();
          await expect(orderEntry).toBeVisible({ timeout: 10_000 });
          await completeSettledMarketConsent(page, 'predictions', page.getByTestId('predictions-shares-input'));
          await page.getByTestId('predictions-max-shares-btn').click();
          await recording.motion('05-closed', ['predictions-order-entry', 'predictions-root'], async () => {
            await confirmSubmit(page.getByTestId('predictions-order-submit'));
            await expect(orderEntry).toBeHidden({ timeout: 30_000 });
            await expect(predictionsRoot).toBeVisible({ timeout: 15_000 });
          });

          await expect(positionRow).toHaveCount(0, { timeout: 25_000 });
          await expect
            .poll(
              () => readHyperliquidPredictionsBurnerState(burnerAddress).then(state => state.activeHoldings.length),
              {
                timeout: 25_000,
                message: 'HIP-4 outcome holding was not cleared after 100% sell'
              }
            )
            .toBe(0);
          await recording.shot('05-closed', 'predictions-root');
        }
      );
      observeTrade({ outcome: 'executed' });
    } else {
      if (preHl.activeHoldings.length > 0) {
        const orderEntry = page.getByTestId('predictions-order-entry');
        for (const holding of preHl.activeHoldings) {
          const row = page.getByTestId(`predictions-position-row-${holding.encoding}`);
          await revealPredictionsPositionRow(page, row);
          await row.click();
          await page.getByTestId('predictions-position-detail').waitFor({ state: 'visible', timeout: 10_000 });
          await page.getByTestId('predictions-position-sell-btn').click();
          await orderEntry.waitFor({ state: 'visible', timeout: 10_000 });
          await completeSettledMarketConsent(page, 'predictions', page.getByTestId('predictions-shares-input'));
          await page.getByTestId('predictions-max-shares-btn').click();
          await confirmSubmit(page.getByTestId('predictions-order-submit'));
          await orderEntry.waitFor({ state: 'hidden', timeout: 30_000 });
          await predictionsRoot.waitFor({ state: 'visible', timeout: 15_000 });
        }
        const sellDeadline = Date.now() + 25_000;
        while ((await readHyperliquidPredictionsBurnerState(burnerAddress)).activeHoldings.length > 0) {
          if (Date.now() >= sellDeadline) {
            throw new Error('Prior HIP-4 outcome holding did not clear within 25s');
          }
          await sleep(2_000);
        }
      }
      info.annotations.push({
        type: 'predictions-recovery',
        description:
          preHl.activeHoldings.length > 0
            ? 'Prior HyperCore holding'
            : summary.depositExecuted
              ? 'Manual Perps-to-Spot sweep'
              : 'Prior HyperCore principal'
      });
    }

    // Drain any pre-existing pending native notes before withdrawal so the post-withdraw delta is isolated.
    await walletA.triggerSync(true);
    if ((await pendingNoteTotal(page, 'USDCX')) > 0n) {
      await walletA.claimAllNotes(180_000);
      await page.goto(`chrome-extension://${walletA.extensionId}/sidepanel.html#/`, { waitUntil: 'domcontentloaded' });
      await openPredictionsTab(page);
    }
    await expect(predictionsRoot).toBeVisible({ timeout: 20_000 });
    const preWithdrawMidenUsdcx = await settledRoundTripBalance(
      () => walletA.refreshBalancesLanded(60_000),
      () => vaultBalanceByFaucetId(page, nativeFaucetId)
    );
    summary.preWithdrawMidenUsdcxBaseUnits = preWithdrawMidenUsdcx.toString();

    const preWithdrawHl = await readHyperliquidPredictionsBurnerState(burnerAddress);
    const withdrawAmountUsd = computePredictionsWithdrawAmountUsd(
      preWithdrawHl.spotAvailable,
      preWithdrawHl.perpWithdrawable
    );
    summary.withdrawAmountUsd = withdrawAmountUsd;
    expect(Number(withdrawAmountUsd), 'Remaining HyperCore Spot USDC too small to withdraw').toBeGreaterThanOrEqual(
      PREDICTIONS_MIN_WITHDRAW_USD
    );

    const withdrawStartedSec = Math.floor(Date.now() / 1000);
    let minExpectedReturnBaseUnits = computePredictionsMinExpectedReturnBaseUnits(withdrawAmountUsd, null);

    await observedStage(
      observeWithdraw,
      { key: 'execution', origin: 'wallet_ui', errorCode: 'bridge_failed' },
      async () => {
        await page.getByTestId('predictions-withdraw-btn').click();
        const withdrawPage = page.getByTestId('predictions-withdraw');
        await expect(withdrawPage).toBeVisible({ timeout: 10_000 });
        await fillPublishedMarketsQuote(
          page,
          page.getByTestId('predictions-withdraw-amount'),
          withdrawAmountUsd,
          quoteUrl,
          { funding, direction: 'withdraw', venue: 'predictions' }
        );
        const submitBtn = page.getByTestId('predictions-withdraw-submit');
        await expect(submitBtn).toBeEnabled({ timeout: 25_000 });
        const quote = withdrawPage.getByTestId('predictions-withdraw-quote');
        await expect(quote).toBeVisible();
        const estimatedReceivedUsd = parsePredictionsWithdrawEstimatedReceived((await quote.textContent()) ?? '');
        if (estimatedReceivedUsd === null || !Number.isFinite(estimatedReceivedUsd) || estimatedReceivedUsd <= 0) {
          throw new Error('The Predictions withdrawal quote did not show a positive return estimate');
        }
        minExpectedReturnBaseUnits = computePredictionsMinExpectedReturnBaseUnits(
          withdrawAmountUsd,
          estimatedReceivedUsd
        );
        summary.minExpectedReturnBaseUnits = minExpectedReturnBaseUnits.toString();

        await confirmSubmit(submitBtn);
        await expect(page.getByTestId('predictions-withdraw-password')).toBeVisible({ timeout: 5_000 });
        await page.getByTestId('predictions-withdraw-password').fill(MARKETS_WALLET_PASSWORD);
        await page.getByTestId('predictions-withdraw-auth-confirm').click();

        await expect(withdrawPage).toBeHidden({ timeout: 60_000 });
        await expect(predictionsRoot).toBeVisible({ timeout: 15_000 });
        await expect.poll(() => readUiPortfolioEquity(page), { timeout: 25_000 }).toBeLessThan(1.0);
      }
    );

    const withdrawOfferedUnits = BigInt(Math.round(Number(withdrawAmountUsd) * 1_000_000));
    observeWithdraw({
      outcome: 'executed',
      offered: nightlyAmount({ symbol: 'USDC', decimals: 6 }, withdrawOfferedUnits),
      minimum: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, minExpectedReturnBaseUnits)
    });

    await observedStage(
      observeWithdraw,
      { key: 'bridge_finality', origin: 'wallet_assertion', errorCode: 'bridge_failed' },
      async () => {
        const deadline = Date.now() + 240_000;
        while (Date.now() < deadline) {
          const transfer = await readLatestPredictionsWithdrawStatus(page);
          if (transfer?.status === 'completed') {
            summary.withdrawCompleted = true;
            return;
          }
          if (transfer?.status === 'failed' || transfer?.status === 'refunded') {
            throw new Error(`Withdraw row reached ${transfer.status}: ${transfer.errorMessage ?? 'unknown'}`);
          }
          await sleep(5_000);
        }
        throw new Error('Timed out after 240s waiting for NEAR Intents Predictions withdrawal to complete');
      }
    );
    expect(summary.withdrawCompleted).toBe(true);

    await page.getByTestId('predictions-history-btn').click();
    const historyPage = page.getByTestId('predictions-history');
    await expect(historyPage).toBeVisible({ timeout: 10_000 });
    await page.getByRole('radio', { name: /transfers/i }).click();
    await expect(historyPage.getByText(/completed/i).first()).toBeVisible({ timeout: 15_000 });
    await recording.shot('06-withdrawal', 'predictions-history');
    if (nominalFunding) {
      await test.step('Verify trade history after the fresh round trip', async () => {
        await page.getByRole('radio', { name: /trades/i }).click();
        await expect(historyPage.getByText(/buy|sell/i).first()).toBeVisible({ timeout: 15_000 });
      });
    }
    await clickHeaderBack(page);
    await expect(predictionsRoot).toBeVisible({ timeout: 10_000 });

    // Verify Miden USDCx note arrival, auto-claim, Home balance UI, and Activity List Receive row
    await observedStage(
      observeWithdraw,
      { key: 'usable_receipt', origin: 'wallet_assertion', errorCode: 'receipt_unconfirmed' },
      async () => {
        await goHome(page);

        await expect
          .poll(
            async () => {
              const vault = await vaultBalanceByFaucetId(page, nativeFaucetId);
              const pending = await pendingNoteTotal(page, 'USDCX');
              return vault >= preWithdrawMidenUsdcx + minExpectedReturnBaseUnits && pending === 0n;
            },
            {
              timeout: 240_000,
              intervals: [2_000, 4_000, 5_000],
              message: `Miden USDCx vault did not reach ${preWithdrawMidenUsdcx + minExpectedReturnBaseUnits} with 0 pending notes`
            }
          )
          .toBe(true);

        const postWithdrawMidenUsdcx = await vaultBalanceByFaucetId(page, nativeFaucetId);
        const gainedBaseUnits = postWithdrawMidenUsdcx - preWithdrawMidenUsdcx;
        const pendingAfter = await pendingNoteTotal(page, 'USDCX');
        summary.postWithdrawMidenUsdcxBaseUnits = postWithdrawMidenUsdcx.toString();
        summary.gainedMidenUsdcxBaseUnits = gainedBaseUnits.toString();
        summary.pendingNotesAfterClaim = pendingAfter.toString();

        expect(gainedBaseUnits).toBeGreaterThanOrEqual(minExpectedReturnBaseUnits);
        expect(pendingAfter).toBe(0n);

        await expect(page.locator('[data-tab-pane="home"] [data-testid="asset-row-skeleton"]')).toHaveCount(0, {
          timeout: 20_000
        });
        const expectedFloorDisplay = (Number(postWithdrawMidenUsdcx / 10_000n) / 100).toFixed(2);
        const [wholePart = '0', fracPart = '00'] = expectedFloorDisplay.split('.');
        const groupedWhole = wholePart.replace(/\B(?=(\d{3})+(?!\d))/g, '[,\\s]?');
        const assetContainer = page.locator('[data-tab-pane="home"]').getByTestId('asset-list');
        await expect(assetContainer).toBeVisible({ timeout: 20_000 });
        await expect
          .poll(async () => (await assetContainer.textContent()) ?? '', {
            timeout: 20_000,
            message: `Home asset list did not show credited USDCx >= ${expectedFloorDisplay}`
          })
          .toMatch(new RegExp(`${groupedWhole}[.,]${fracPart}\\s*USDCX?`, 'i'));
        summary.homeUiVerified = true;

        await page.locator('[data-tabbar-footer="true"]').getByRole('button', { name: 'Activity' }).click();
        const activityPane = page.getByTestId('activity-page');
        await expect(activityPane).toBeVisible({ timeout: 15_000 });
        if (
          await activityPane
            .getByTestId('activity-groups')
            .isVisible()
            .catch(() => false)
        ) {
          await activityPane.getByTestId('activity-view-button').click();
          await page.getByTestId('activity-view-list').click();
        }
        await expect(activityPane.getByTestId('activity-groups')).toBeHidden({ timeout: 10_000 });

        let matchedConsume: TransactionRowSnapshot | undefined;
        await expect
          .poll(
            async () => {
              const rows = await readTransactionRows(page);
              matchedConsume = findMatchingConsumeRow(
                rows,
                [nativeFaucetId, MIDEN_USDCX_FAUCET_HEX],
                withdrawStartedSec,
                minExpectedReturnBaseUnits
              );
              return Boolean(matchedConsume?.transactionId);
            },
            { timeout: 30_000, message: 'Completed USDCx consume transaction row not found in Dexie' }
          )
          .toBe(true);

        summary.consumeTxId = matchedConsume?.transactionId ?? null;
        expect(matchedConsume?.transactionId).toMatch(/^0x[0-9a-f]+$/i);

        await expect
          .poll(async () => (await activityPane.textContent()) ?? '', {
            timeout: 20_000,
            message: 'Activity list did not render the Received +USDCX row'
          })
          .toMatch(/Received[\s\S]{0,160}\+[0-9][0-9.,]*[\s\S]{0,40}USDCX?/i);
        summary.activityUiVerified = true;

        observeWithdraw({
          outcome: 'bridge_completion_asserted',
          received: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, gainedBaseUnits)
        });
      }
    );

    const postHl = await readHyperliquidPredictionsBurnerState(burnerAddress).catch(() => null);
    summary.postHlSpotUsd = postHl?.spotAvailable ?? 0;
    const fills = await readHyperliquidPredictionsRecentFills(burnerAddress).catch(() => []);
    summary.fillsCount = fills.length;
    expect(nominalFunding, 'Predictions funds returned to Miden, but the fresh deposit flow required recovery').toBe(
      true
    );
  } finally {
    mkdirSync('test-results', { recursive: true });
    writeFileSync(SUMMARY_JSON_PATH, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    writeFileSync(SUMMARY_MD_PATH, formatPredictionsNightlySummary(summary), 'utf8');
  }
  await finishRecording?.();
});
