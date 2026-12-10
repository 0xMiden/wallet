import type { Locator, Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '../../fixtures/two-wallets';
import { pendingNoteTotal, vaultBalanceByFaucetId, walletDiscoveredNativeFaucetId } from '../../helpers/balance-truth';
import {
  eligibilityFixtureUrl,
  forgetFixtureConfig,
  setEligibilityFixtureConfig,
  setEligibilityFixtureState
} from '../../helpers/feature-eligibility';
import { readTransactionRows, TxStatus, type TransactionRowSnapshot } from '../../helpers/history';
import { landedVaultSample } from '../../helpers/mainnet-bridge-plan';
import { openPlainAccount } from '../../helpers/mainnet-bridge-run';
import {
  HYPERCORE_SPOT_USDC_ASSET_ID,
  HYPERCORE_SPOT_USDC_TOKEN_ID,
  HYPERLIQUID_MAINNET_API_URL,
  HYPERLIQUID_MAINNET_WS_URL,
  MAINNET_NIGHTLY_ONE_CLICK_URL
} from '../../helpers/mainnet-loop-config';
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
import { PASSWORD } from '../../helpers/wallet-page';
import { nightlyAmount, observeNightly, observedStage } from '../../reporting/nightly-observation';

const MIDEN_USDCX_FAUCET_HEX = '0xe69e6ca6e39df1b10c1e5399399feb';
const SUMMARY_JSON_PATH = join('test-results', 'mainnet-predictions-summary.json');
const SUMMARY_MD_PATH = join('test-results', 'mainnet-predictions-summary.md');

test.use({ injectFeeFaucet: false });
test.describe.configure({ mode: 'serial', retries: 0, timeout: 1_200_000 });
test.skip(process.env.E2E_NETWORK !== 'mainnet', 'mainnet predictions loop');

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitForWalletShell(page: Page): Promise<void> {
  const anyNav = page
    .getByRole('navigation', { name: /wallet actions/i })
    .or(page.locator('[data-tabbar-footer="true"]'))
    .first();
  await expect(anyNav).toBeVisible({ timeout: 30_000 });
}

function navButton(page: Page, name: string | RegExp) {
  return page.locator('[data-tabbar-footer="true"]').getByRole('button', { name });
}

async function openPredictionsTab(page: Page): Promise<void> {
  await waitForWalletShell(page);
  const marketsBtn = page
    .getByRole('navigation', { name: /wallet actions/i })
    .getByRole('button', { name: 'Markets', exact: true })
    .or(navButton(page, 'Markets'))
    .first();
  await expect(marketsBtn).toBeVisible({ timeout: 30_000 });
  await marketsBtn.click();
  const predictionsLens = page.getByTestId('markets-lens-predictions');
  await expect(predictionsLens).toBeVisible({ timeout: 30_000 });
  if ((await predictionsLens.getAttribute('aria-checked')) !== 'true') {
    await predictionsLens.click();
  }
}

async function clickHeaderBack(page: Page): Promise<void> {
  const workbench = page.getByTestId('command-workbench');
  if (await workbench.isVisible().catch(() => false)) {
    await workbench.getByRole('button', { name: 'Back', exact: true }).click();
    return;
  }
  const byAria = page.getByRole('button', { name: /back/i }).first();
  if (await byAria.isVisible().catch(() => false)) {
    await byAria.click();
    return;
  }
  await page.locator('button').first().click();
}

async function goHome(page: Page): Promise<void> {
  const workbench = page.getByTestId('command-workbench');
  if (await workbench.isVisible().catch(() => false)) {
    await workbench.getByRole('button', { name: 'Minimize', exact: true }).click();
  } else if (
    !(await page
      .getByTestId('command-shell')
      .isVisible()
      .catch(() => false))
  ) {
    await navButton(page, 'Home').click();
  }
  const homeTarget = page
    .getByTestId('command-dashboard')
    .or(page.locator('[data-tab-pane="home"]').getByTestId('asset-list'))
    .first();
  await expect(homeTarget).toBeVisible({ timeout: 15_000 });
}

async function goActivity(page: Page): Promise<void> {
  if (
    await page
      .getByTestId('command-dashboard')
      .isVisible()
      .catch(() => false)
  ) {
    await page
      .getByRole('region', { name: 'Recent actions' })
      .getByRole('button', { name: 'Activity', exact: true })
      .click();
    return;
  }
  await navButton(page, 'Activity').click();
}

async function confirmSwipe(locator: Locator): Promise<void> {
  await expect(locator).toBeEnabled({ timeout: 25_000 });
  await locator.focus();
  await locator.press('Enter');
}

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
  const fixtureOrigin = eligibilityFixtureUrl();
  const configuredRemote = process.env.MIDEN_REMOTE_CONFIG_URL?.replace(/\/+$/, '');
  const usesLoopbackEligibilityAsConfig = !configuredRemote || configuredRemote === fixtureOrigin;
  let savedFixtureConfig: ({ network: string; version: number } & Record<string, unknown>) | undefined;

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

  try {
    await setEligibilityFixtureState('allowed', {
      wallet: true,
      earn: true,
      swap: true,
      perps: true,
      predictions: true
    });
    if (usesLoopbackEligibilityAsConfig) {
      const configRes = await fetch(`${fixtureOrigin}/mainnet.json`);
      if (configRes.ok) {
        const baseConfig = (await configRes.json()) as {
          network: string;
          version: number;
          features?: Record<string, boolean>;
          predictions?: {
            funding?: {
              nearIntents?: { serviceUrl?: string } & Record<string, unknown>;
            } & Record<string, unknown>;
          } & Record<string, unknown>;
        } & Record<string, unknown>;
        const existingPredictions = baseConfig.predictions;
        const existingPredictionsNear = existingPredictions?.funding?.nearIntents;
        if (
          baseConfig.features?.predictions !== true ||
          !existingPredictionsNear ||
          existingPredictionsNear.serviceUrl !== MAINNET_NIGHTLY_ONE_CLICK_URL
        ) {
          savedFixtureConfig = baseConfig;
          const nextPredictions =
            baseConfig.features?.predictions === true && existingPredictions && existingPredictionsNear
              ? {
                  ...existingPredictions,
                  funding: {
                    ...existingPredictions.funding,
                    nearIntents: {
                      ...existingPredictionsNear,
                      serviceUrl: MAINNET_NIGHTLY_ONE_CLICK_URL
                    }
                  }
                }
              : {
                  venue: 'hyperliquid-hip4',
                  apiUrl: HYPERLIQUID_MAINNET_API_URL,
                  wsBaseUrl: HYPERLIQUID_MAINNET_WS_URL,
                  isTestnet: false,
                  platforms: { ios: true, android: true, extension: true, desktop: true },
                  maxBuilderFeeBps: 0,
                  minOrderNotionalUsd: 10,
                  termsVersion: '1',
                  funding: {
                    nearIntents: {
                      serviceUrl: MAINNET_NIGHTLY_ONE_CLICK_URL,
                      spotUsdcTokenId: HYPERCORE_SPOT_USDC_TOKEN_ID,
                      midenAssets: {
                        usdcx: {
                          assetId: `1cs_v1:miden:ft:${MIDEN_USDCX_FAUCET_HEX}`,
                          faucetId: MIDEN_USDCX_FAUCET_HEX,
                          decimals: 6
                        }
                      },
                      chains: {
                        hypercore: {
                          name: 'HyperCore',
                          addressKind: 'evm',
                          tokens: {
                            USDC: {
                              assetId: HYPERCORE_SPOT_USDC_ASSET_ID,
                              decimals: 8,
                              contractAddress: HYPERCORE_SPOT_USDC_TOKEN_ID,
                              miden: ['usdcx']
                            }
                          }
                        }
                      }
                    }
                  }
                };
          await setEligibilityFixtureConfig({
            ...baseConfig,
            version: baseConfig.version + 100,
            features: { ...(baseConfig.features ?? {}), predictions: true },
            predictions: nextPredictions
          });
        }
      }
    }

    await openPlainAccount(walletA);
    const nativeFaucetId = await walletDiscoveredNativeFaucetId(page);
    if (!nativeFaucetId) {
      throw new Error('Wallet did not discover the native Miden USDCx faucet');
    }
    const initialMidenUsdcx = await settledRoundTripBalance(
      () => walletA.refreshBalancesLanded(60_000),
      () => vaultBalanceByFaucetId(page, nativeFaucetId)
    );
    summary.initialMidenUsdcxBaseUnits = initialMidenUsdcx.toString();

    await forgetFixtureConfig(page, 'mainnet');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openPredictionsTab(page);

    const enableTrigger = page.getByTestId('predictions-enable-trigger');
    const onboarding = page.getByTestId('predictions-onboarding');
    const depositBtn = page.getByTestId('predictions-deposit-btn');
    const predictionsRoot = page.getByTestId('predictions-root');
    await expect(predictionsRoot).toBeVisible({ timeout: 20_000 });
    await expect(predictionsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 20_000 });
    const burnerAddress = (await predictionsRoot.getAttribute('data-address'))!;
    summary.burnerAddress = burnerAddress;

    await expect(enableTrigger.or(onboarding).or(depositBtn).first()).toBeVisible({ timeout: 20_000 });
    if (await enableTrigger.isVisible().catch(() => false)) {
      await enableTrigger.click();
    }
    await acceptPredictionsOnboardingIfShown(page, depositBtn);

    const preHl = await readHyperliquidPredictionsBurnerState(burnerAddress);
    summary.preHlSpotUsd = preHl.spotAvailable;
    if (preHl.activeHoldings.length > 0) {
      throw new Error(
        `Refusing fresh Predictions run while burner ${burnerAddress} already holds ${preHl.activeHoldings.length} outcome holdings`
      );
    }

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

    if (preHl.totalCombined < PREDICTIONS_MIN_FUNDED_SPOT_USD) {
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
          `Plain Miden USDCx balance ${initialMidenUsdcx} is below required reserve ${PREDICTIONS_MIN_DEPOSIT_RESERVE_BASE_UNITS}`
        );
      }

      await observedStage(
        observeDeposit,
        { key: 'execution', origin: 'wallet_ui', errorCode: 'bridge_failed' },
        async () => {
          await page.getByTestId('predictions-deposit-btn').click();
          const depositPage = page.getByTestId('predictions-deposit');
          await acceptPredictionsOnboardingIfShown(page, depositPage);
          await page.getByTestId('predictions-deposit-amount').fill(String(PREDICTIONS_DEPOSIT_USD));
          const submitBtn = page.getByTestId('predictions-deposit-submit');
          await expect(submitBtn).toBeEnabled({ timeout: 25_000 });
          const quoteSummary = (await depositPage.textContent()) ?? '';
          if (!/near/i.test(quoteSummary)) {
            throw new Error(
              `Expected NEAR Intents funding rail on PredictionsDeposit, got: ${quoteSummary.slice(0, 200)}`
            );
          }
          assertPredictionsDepositQuoteInBounds(quoteSummary);
          await confirmSwipe(submitBtn);
          await expect(depositPage).toBeHidden({ timeout: 120_000 });
          await expect(predictionsRoot).toBeVisible({ timeout: 15_000 });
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
          while (Date.now() < deadline) {
            const hlState = await readHyperliquidPredictionsBurnerState(burnerAddress);
            const uiSpot = await readUiSpotAvailable(page);
            const txDiag = await readDepositDiagnostics(page);
            if (txDiag?.status === TxStatus.Failed) {
              throw new Error(`Predictions deposit transaction failed: ${txDiag.error ?? 'unknown'}`);
            }
            if (hlState.spotAvailable >= PREDICTIONS_MIN_FUNDED_SPOT_USD && uiSpot >= PREDICTIONS_MIN_FUNDED_SPOT_USD) {
              summary.reconcilerSweptAutomatically = true;
              return;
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
                await sweepPerpToSpot(page, predictionsRoot);
                return;
              }
            }
            await sleep(5_000);
          }
          throw new Error('Timed out waiting for NEAR Intents Predictions deposit to settle on HyperCore Spot USDC');
        }
      );
      observeDeposit({ outcome: 'bridge_completion_asserted' });
    } else {
      if (
        preHl.spotAvailable < PREDICTIONS_MIN_FUNDED_SPOT_USD &&
        preHl.perpWithdrawable >= PREDICTIONS_MIN_FUNDED_SPOT_USD
      ) {
        await sweepPerpToSpot(page, predictionsRoot);
      } else {
        summary.reconcilerSweptAutomatically = true;
      }
    }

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

    const selected = await selectLiquidHip4Outcome({
      maxBuyNotionalUsd: Math.min(13.0, Math.max(10.8, fundedHl.spotAvailable * 0.96))
    });
    summary.selectedOutcomeId = selected.outcomeId;
    summary.selectedYesEncoding = selected.yesEncoding;
    summary.sharesTraded = selected.sharesToBuy;

    await observedStage(
      observeTrade,
      { key: 'execution', origin: 'wallet_ui', errorCode: 'execution_failed' },
      async () => {
        const marketCard = page.getByTestId(`predictions-market-card-${selected.outcomeId}`);
        await expect(marketCard).toBeVisible({ timeout: 25_000 });
        await marketCard.scrollIntoViewIfNeeded();
        await marketCard.locator('button').first().click();

        const detailPage = page.getByTestId('predictions-event-detail');
        await expect(detailPage).toBeVisible({ timeout: 15_000 });
        await expect(
          page
            .getByTestId('predictions-detail-probability')
            .or(page.getByTestId('predictions-scalar-implied-card'))
            .first()
        ).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId('predictions-order-book')).toBeVisible({ timeout: 15_000 });

        await page.getByTestId('predictions-detail-buy-yes').click();
        const orderEntry = page.getByTestId('predictions-order-entry');
        await acceptPredictionsOnboardingIfShown(page, orderEntry);

        await page.getByTestId('predictions-shares-input').fill(String(selected.sharesToBuy));
        await confirmSwipe(page.getByTestId('predictions-order-submit'));
        await expect(orderEntry).toBeHidden({ timeout: 30_000 });
        await expect(predictionsRoot).toBeVisible({ timeout: 15_000 });

        const positionRow = page.getByTestId(`predictions-position-row-${selected.yesEncoding}`);
        await expect(positionRow).toBeVisible({ timeout: 25_000 });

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
        await page.getByTestId('predictions-position-sell-btn').click();
        await expect(orderEntry).toBeVisible({ timeout: 10_000 });
        await page.getByTestId('predictions-max-shares-btn').click();
        await confirmSwipe(page.getByTestId('predictions-order-submit'));
        await expect(orderEntry).toBeHidden({ timeout: 30_000 });
        await expect(predictionsRoot).toBeVisible({ timeout: 15_000 });

        await expect(positionRow).toHaveCount(0, { timeout: 25_000 });
        await expect
          .poll(() => readHyperliquidPredictionsBurnerState(burnerAddress).then(state => state.activeHoldings.length), {
            timeout: 25_000,
            message: 'HIP-4 outcome holding was not cleared after 100% sell'
          })
          .toBe(0);
      }
    );
    observeTrade({ outcome: 'executed' });

    // Drain any pre-existing pending native notes before withdrawal so the post-withdraw delta is isolated.
    await walletA.triggerSync(true);
    if ((await pendingNoteTotal(page, 'USDCX')) > 0n) {
      await walletA.claimAllNotes(180_000);
      await goHome(page);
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
        await page.getByTestId('predictions-withdraw-amount').fill(withdrawAmountUsd);
        const submitBtn = page.getByTestId('predictions-withdraw-submit');
        await expect(submitBtn).toBeEnabled({ timeout: 25_000 });
        const withdrawQuoteText = (await withdrawPage.textContent()) ?? '';
        const estimatedReceivedUsd = parsePredictionsWithdrawEstimatedReceived(withdrawQuoteText);
        minExpectedReturnBaseUnits = computePredictionsMinExpectedReturnBaseUnits(
          withdrawAmountUsd,
          estimatedReceivedUsd
        );
        summary.minExpectedReturnBaseUnits = minExpectedReturnBaseUnits.toString();

        await confirmSwipe(submitBtn);
        await expect(page.getByTestId('predictions-withdraw-password')).toBeVisible({ timeout: 5_000 });
        await page.getByTestId('predictions-withdraw-password').fill(PASSWORD);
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
    await page.getByRole('radio', { name: /trades/i }).click();
    await expect(historyPage.getByText(/buy|sell/i).first()).toBeVisible({ timeout: 15_000 });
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
              await walletA.triggerSync(true);
              await page
                .evaluate(async () => {
                  const intercom = (
                    window as unknown as {
                      __TEST_INTERCOM__?: { request(payload: { type: string }): Promise<unknown> };
                    }
                  ).__TEST_INTERCOM__;
                  await intercom?.request({ type: 'PROCESS_TRANSACTIONS_REQUEST' });
                })
                .catch(() => undefined);
              const vault = await landedVaultSample(
                () => walletA.refreshBalances(),
                () => vaultBalanceByFaucetId(page, nativeFaucetId)
              );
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

        const postWithdrawMidenUsdcx = await settledRoundTripBalance(
          () => walletA.refreshBalancesLanded(60_000),
          () => vaultBalanceByFaucetId(page, nativeFaucetId)
        );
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
        const assetContainer = page
          .getByTestId('command-dashboard')
          .locator('[aria-label="Assets"]')
          .or(page.locator('[data-tab-pane="home"]').getByTestId('asset-list'))
          .first();
        await expect(assetContainer).toBeVisible({ timeout: 20_000 });
        await expect
          .poll(async () => (await assetContainer.textContent()) ?? '', {
            timeout: 20_000,
            message: `Home asset list did not show credited USDCx >= ${expectedFloorDisplay}`
          })
          .toMatch(new RegExp(`${groupedWhole}[.,]${fracPart}\\s*USDCX?`, 'i'));
        summary.homeUiVerified = true;

        await goActivity(page);
        const activityPane = page
          .locator('[data-tab-pane="activity"]')
          .or(page.getByRole('dialog', { name: 'Activity' }))
          .first();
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
  } finally {
    if (savedFixtureConfig) {
      await setEligibilityFixtureConfig(savedFixtureConfig).catch(() => undefined);
    }
    await setEligibilityFixtureState('allowed').catch(() => undefined);
    mkdirSync('test-results', { recursive: true });
    writeFileSync(SUMMARY_JSON_PATH, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    writeFileSync(SUMMARY_MD_PATH, formatPredictionsNightlySummary(summary), 'utf8');
  }
});
