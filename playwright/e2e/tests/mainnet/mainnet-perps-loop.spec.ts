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
  assertPerpsDepositQuoteInBounds,
  computeMinExpectedReturnBaseUnits,
  computeWithdrawAmountUsd,
  formatPerpsNightlySummary,
  parsePerpsWithdrawEstimatedArrival,
  PERPS_DEPOSIT_USD,
  PERPS_MIN_DEPOSIT_RESERVE_BASE_UNITS,
  PERPS_MIN_RETURN_FLOOR_BASE_UNITS,
  PERPS_MIN_WITHDRAW_USD,
  readHyperliquidBurnerState,
  readHyperliquidEthMid,
  readHyperliquidOpenOrders,
  readHyperliquidRecentFills,
  type PerpsNightlySummary
} from '../../helpers/mainnet-perps';
import { settledRoundTripBalance } from '../../helpers/mainnet-roundtrip-balance';
import { completeSettledMarketConsent, prepareMarketHubConsent } from '../../helpers/onboarding-entry';
import { nightlyAmount, observeNightly, observedStage } from '../../reporting/nightly-observation';

const MIDEN_USDCX_FAUCET_HEX = '0xe69e6ca6e39df1b10c1e5399399feb';
const SUMMARY_JSON_PATH = join('test-results', 'mainnet-perps-summary.json');
const SUMMARY_MD_PATH = join('test-results', 'mainnet-perps-summary.md');

test.use({ injectFeeFaucet: false });
test.describe.configure({ mode: 'serial', retries: 0, timeout: 1_200_000 });
test.skip(process.env.E2E_NETWORK !== 'mainnet', 'mainnet perps loop');

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function navButton(page: Page, name: string) {
  return page.locator('[data-tabbar-footer="true"]').getByRole('button', { name: new RegExp(`^${name}(?:,|$)`) });
}

async function openPerpsTab(page: Page): Promise<void> {
  const marketsBtn = page.getByTestId('topbar-markets-button');
  await expect(marketsBtn).toBeVisible({ timeout: 30_000 });
  await marketsBtn.click();
  const perpsLens = page.getByTestId('markets-lens-perps');
  await expect(perpsLens).toBeVisible({ timeout: 30_000 });
  if ((await perpsLens.getAttribute('aria-checked')) !== 'true') {
    await perpsLens.click();
  }
}

async function clickHeaderBack(page: Page): Promise<void> {
  await page.getByTestId('page-back').click();
}

async function closeMarketsSearchIfOpen(page: Page): Promise<void> {
  const marketsRoot = page.getByTestId('markets-root');
  if ((await marketsRoot.getAttribute('data-markets-search-active').catch(() => null)) === 'true') {
    await page.getByTestId('markets-search-toggle').click();
    await page
      .locator('[data-testid="markets-root"]:not([data-markets-search-active="true"])')
      .waitFor({ state: 'visible', timeout: 5_000 });
  }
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
    const backBtn = page.getByTestId('page-back');
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    }
    await page.waitForTimeout(300);
  }
  await expect.poll(() => isOnActiveHome(page), { timeout: 15_000 }).toBe(true);
}

async function sweepSpotToPerp(page: Page, perpsRoot: Locator): Promise<void> {
  await page.getByTestId('perps-action-withdraw').click();
  await page.getByTestId('perps-withdraw').waitFor({ state: 'visible', timeout: 10_000 });
  const sweepBtn = page.getByTestId('perps-transfer-spot-to-perp');
  await sweepBtn.waitFor({ state: 'visible', timeout: 15_000 });
  await sweepBtn.click();
  await sweepBtn.waitFor({ state: 'detached', timeout: 25_000 });
  await clickHeaderBack(page);
  await perpsRoot.waitFor({ state: 'visible', timeout: 10_000 });
}

async function readUiEquity(page: Page): Promise<number> {
  const text = await page
    .getByTestId('perps-equity-value')
    .textContent()
    .catch(() => '');
  const value = Number((text ?? '').replace(/[^0-9.-]/g, ''));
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

async function readLatestWithdrawTransferStatus(
  page: Page,
  sinceMs: number
): Promise<{ status?: string; errorMessage?: string } | null> {
  return page
    .evaluate(async since => {
      return await new Promise<{ status?: string; errorMessage?: string } | null>(resolve => {
        const req = indexedDB.open('TridentMain');
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction('perpsTransfers', 'readonly');
            const getAll = tx.objectStore('perpsTransfers').getAll();
            getAll.onsuccess = () => {
              const rows = (getAll.result || []) as Array<{
                direction?: string;
                status?: string;
                errorMessage?: string;
                createdAt?: number;
              }>;
              const latest = rows
                .filter(row => row.direction === 'withdraw' && (row.createdAt ?? 0) >= since)
                .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
              resolve(latest ? { status: latest.status, errorMessage: latest.errorMessage } : null);
            };
            getAll.onerror = () => resolve(null);
          } catch {
            resolve(null);
          } finally {
            db.close();
          }
        };
      });
    }, sinceMs)
    .catch(() => null);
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

test('loops a Hyperliquid perps deposit, trade, withdrawal, and Miden USDCx claim', async ({ walletA }, info) => {
  const { page } = walletA;
  const sidebarHomeUrl = `chrome-extension://${walletA.extensionId}/sidepanel.html#/`;
  let finishRecording: (() => Promise<void>) | undefined;
  const summary: PerpsNightlySummary = {
    burnerAddress: '',
    initialMidenUsdcxBaseUnits: '0',
    preWithdrawMidenUsdcxBaseUnits: '0',
    postWithdrawMidenUsdcxBaseUnits: '0',
    gainedMidenUsdcxBaseUnits: '0',
    minExpectedReturnBaseUnits: PERPS_MIN_RETURN_FLOOR_BASE_UNITS.toString(),
    preHlEquityUsd: 0,
    postHlEquityUsd: 0,
    depositExecuted: false,
    reconcilerSweptAutomatically: false,
    ethOrderSize: '',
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
    throw new Error('The published mainnet configuration could not be parsed');
  }
  if (published.features.perps !== true) {
    test.skip(true, 'Published mainnet configuration disables Perps');
    return;
  }
  const perps = published.perps;
  const funding = perps?.funding?.nearIntents;
  const serviceUrl = funding?.serviceUrl;
  if (perps?.isTestnet !== false || !perps.platforms.extension || !funding || !serviceUrl) {
    throw new Error('The published mainnet configuration does not enable the Perps NEAR funding path');
  }
  const quoteUrl = `${serviceUrl.replace(/\/+$/, '')}/v0/quote`;

  try {
    const restoredAfter = Date.now();
    await openMainnetMarketsSidebar(walletA);
    const recording = await createPrivateMarketsRecording(page, walletA.extensionId, 'perps');
    finishRecording = recording.finish;
    const nativeFaucetId = await waitForMarketsFundingAccount(page, restoredAfter);
    const initialMidenUsdcx = await settledRoundTripBalance(
      () => walletA.refreshBalancesLanded(60_000),
      () => vaultBalanceByFaucetId(page, nativeFaucetId)
    );
    summary.initialMidenUsdcxBaseUnits = initialMidenUsdcx.toString();

    await openPerpsTab(page);
    await prepareMarketHubConsent(page, 'perps');

    const perpsRoot = page.getByTestId('perps-root');
    await expect(perpsRoot).toBeVisible({ timeout: 20_000 });
    await expect(perpsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 20_000 });
    const burnerAddress = (await perpsRoot.getAttribute('data-address'))!;
    summary.burnerAddress = burnerAddress;

    const preHl = await readHyperliquidBurnerState(burnerAddress);
    summary.preHlEquityUsd = preHl.perpEquity;

    const observeTrade = observeNightly(info, {
      key: 'perps-trade',
      kind: 'other',
      surface: 'wallet_ui_and_helper',
      provider: 'Hyperliquid',
      sourceNetwork: 'HyperCore',
      destinationNetwork: 'HyperCore'
    });
    const observeWithdraw = observeNightly(info, {
      key: 'perps-withdraw',
      kind: 'bridge',
      surface: 'wallet_ui_and_helper',
      provider: 'NEAR',
      sourceNetwork: 'HyperCore',
      destinationNetwork: 'Miden'
    });

    if (preHl.activePositions.length === 0 && preHl.totalCombined < 4.5) {
      const observeDeposit = observeNightly(info, {
        key: 'perps-deposit',
        kind: 'bridge',
        surface: 'wallet_ui_and_helper',
        provider: 'NEAR',
        sourceNetwork: 'Miden',
        destinationNetwork: 'HyperCore'
      });
      if (initialMidenUsdcx < PERPS_MIN_DEPOSIT_RESERVE_BASE_UNITS) {
        throw new Error(
          `Guardian Miden USDCx balance ${initialMidenUsdcx} is below required reserve ${PERPS_MIN_DEPOSIT_RESERVE_BASE_UNITS}`
        );
      }

      await observedStage(
        observeDeposit,
        { key: 'execution', origin: 'wallet_ui', errorCode: 'bridge_failed' },
        async () => {
          await prepareMarketHubConsent(page, 'perps');
          await page.getByTestId('perps-action-deposit').click();
          const depositPage = page.getByTestId('perps-deposit');
          const amountInput = page.getByTestId('perps-deposit-amount');
          await completeSettledMarketConsent(page, 'perps', amountInput);
          await expect(depositPage).toBeVisible({ timeout: 15_000 });
          await fillPublishedMarketsQuote(page, amountInput, String(PERPS_DEPOSIT_USD), quoteUrl, {
            funding,
            direction: 'deposit',
            venue: 'perps'
          });
          const depositQuote = depositPage.getByTestId('perps-deposit-quote');
          await expect(depositQuote).toBeVisible({ timeout: 25_000 });
          assertPerpsDepositQuoteInBounds((await depositQuote.textContent()) ?? '');
          const submitBtn = page.getByTestId('perps-deposit-submit');
          await expect(submitBtn).toBeEnabled({ timeout: 25_000 });
          await submitBtn.click();
          await expect(depositPage).toBeHidden({ timeout: 120_000 });
          await expect
            .poll(() => page.url(), {
              timeout: 15_000,
              message: 'Perps deposit did not route to /generating-transaction'
            })
            .toContain('#/generating-transaction/');
          await expect(
            page
              .getByRole('heading', { name: 'Depositing to Perps' })
              .or(page.getByTestId('market-deposit-success'))
              .first()
          ).toBeVisible({ timeout: 15_000 });
          summary.depositExecuted = true;
        }
      );

      observeDeposit({
        outcome: 'executed',
        offered: nightlyAmount({ symbol: 'USDCx', decimals: 6 }, BigInt(PERPS_DEPOSIT_USD * 1_000_000))
      });

      await observedStage(
        observeDeposit,
        { key: 'bridge_finality', origin: 'wallet_assertion', errorCode: 'bridge_failed' },
        async () => {
          const deadline = Date.now() + 420_000;
          let spotLandedAt: number | null = null;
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
            const hlState = await readHyperliquidBurnerState(burnerAddress);
            const txDiag = await readDepositDiagnostics(page);
            if (txDiag?.status === TxStatus.Failed) {
              throw new Error(`Perps deposit transaction failed: ${txDiag.error ?? 'unknown'}`);
            }
            if (hlState.spotAvailable >= 4.5 && hlState.perpEquity < 4.5) {
              if (spotLandedAt === null) spotLandedAt = Date.now();
              if (Date.now() - spotLandedAt > 60_000) {
                const closeBtn = page.getByTestId('flow-close');
                if (await closeBtn.isVisible().catch(() => false)) {
                  await closeBtn.click();
                } else {
                  await page.goto(`chrome-extension://${walletA.extensionId}/sidepanel.html#/perps`, {
                    waitUntil: 'domcontentloaded'
                  });
                }
                await perpsRoot.waitFor({ state: 'visible', timeout: 15_000 });
                await sweepSpotToPerp(page, perpsRoot);
                return;
              }
            }
            await sleep(3_000);
          }
          if (!sawReceipt) {
            throw new Error(
              'Timed out waiting for NEAR Intents Perps deposit receipt and HyperCore Perp margin credit'
            );
          }
          const doneBtn = page.getByTestId('market-deposit-done');
          await expect(doneBtn).toBeVisible({ timeout: 10_000 });
          await doneBtn.click();
          await expect(perpsRoot).toBeVisible({ timeout: 15_000 });
          const hlState = await readHyperliquidBurnerState(burnerAddress);
          expect(hlState.perpEquity, 'HyperCore Perp equity right after closing receipt').toBeGreaterThanOrEqual(4.5);
          await expect
            .poll(() => readUiEquity(page), {
              timeout: 15_000,
              message: 'UI equity did not reflect funded HL burner immediately after closing receipt'
            })
            .toBeGreaterThanOrEqual(4.5);
          summary.reconcilerSweptAutomatically = true;
        }
      );
      observeDeposit({ outcome: 'bridge_completion_asserted' });
    }

    const nominalFunding = summary.depositExecuted && summary.reconcilerSweptAutomatically;
    if (nominalFunding) {
      // ETH market detail -> Simple chart -> Pro chart + Order Book -> ETH 5x Long -> TP/SL -> Close 100%
      await observedStage(
        observeTrade,
        { key: 'execution', origin: 'wallet_ui', errorCode: 'execution_failed' },
        async () => {
          await expect
            .poll(() => readUiEquity(page), { timeout: 25_000, message: 'UI equity never reflected funded HL burner' })
            .toBeGreaterThanOrEqual(4.5);

          const fundedHl = await readHyperliquidBurnerState(burnerAddress);
          expect(fundedHl.perpEquity, 'HyperCore Perp equity before trade').toBeGreaterThanOrEqual(4.5);
          await recording.shot('01-funded', 'perps-equity-value');

          const directEthRow = page.getByTestId('perps-market-row-ETH');
          if (await directEthRow.isVisible().catch(() => false)) {
            await directEthRow.click();
          } else {
            const searchInput = page.getByTestId('markets-search-input');
            if (!(await searchInput.isVisible().catch(() => false))) {
              const searchToggle = page.getByTestId('markets-search-toggle');
              if (await searchToggle.isVisible().catch(() => false)) {
                await searchToggle.click();
              }
            }
            await searchInput.waitFor({ state: 'visible', timeout: 10_000 });
            await searchInput.fill('ETH');
            const ethRow = page
              .getByTestId('search-result-perps-ETH')
              .or(page.getByTestId('perps-market-row-ETH'))
              .first();
            await ethRow.waitFor({ state: 'visible', timeout: 15_000 });
            await ethRow.click();
          }
          await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
          if (
            await page
              .getByTestId('perps-pro-split')
              .or(page.getByTestId('perps-pro-tabs'))
              .first()
              .isVisible()
              .catch(() => false)
          ) {
            await page.getByTestId('perps-market-pro-toggle').click();
          }
          await expect(page.getByTestId('perps-simple-chart')).toBeVisible({ timeout: 15_000 });

          await recording.motion('02-market', ['perps-market'], async () => {
            await page.getByTestId('perps-market-pro-toggle').click();
            await expect(
              page.getByTestId('perps-pro-split').or(page.getByTestId('perps-pro-tabs')).first()
            ).toBeVisible({
              timeout: 15_000
            });
            await expect(page.getByTestId('perps-candlestick-chart').locator('canvas').first()).toBeVisible({
              timeout: 15_000
            });
          });
          if (
            await page
              .getByTestId('perps-pro-tabs')
              .isVisible()
              .catch(() => false)
          ) {
            await page.getByRole('radio', { name: /book/i }).click();
          }
          await expect(page.getByTestId('perps-order-book')).toBeVisible({ timeout: 15_000 });
          await recording.shot('02-market', 'perps-order-book');

          await page.getByTestId('perps-open-long-cta').click();
          const tradePage = page.getByTestId('perps-trade');
          await expect(tradePage).toBeVisible({ timeout: 10_000 });
          await completeSettledMarketConsent(page, 'perps', page.getByTestId('perps-size-input'));
          await page.getByTestId('perps-leverage-slider').getByRole('button', { name: '5x', exact: true }).click();

          const ethMid = await readHyperliquidEthMid();
          const orderSize = (15.5 / ethMid).toFixed(4);
          const notional = Number(orderSize) * ethMid;
          expect(notional).toBeGreaterThanOrEqual(14);
          expect(notional).toBeLessThan(18);
          summary.ethOrderSize = orderSize;

          await page.getByTestId('perps-size-input').fill(orderSize);
          await expect(page.getByTestId('perps-risk-ribbon')).toBeVisible({ timeout: 10_000 });

          const submit = page.getByTestId('perps-order-swipe');
          await expect(submit).toBeEnabled({ timeout: 20_000 });
          await recording.shot('03-order', 'perps-order-swipe');
          await recording.motion('04-position', ['perps-trade', 'perps-market'], async () => {
            await submit.click();
            await expect(tradePage).toBeHidden({ timeout: 30_000 });
            await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });
          });

          await clickHeaderBack(page);
          await closeMarketsSearchIfOpen(page);
          await expect(perpsRoot).toBeVisible({ timeout: 15_000 });
          await expect(page.getByTestId('perps-position-row-ETH')).toBeVisible({ timeout: 25_000 });

          const afterOpen = await readHyperliquidBurnerState(burnerAddress);
          const ethPosition = afterOpen.activePositions.find(entry => entry.position.coin === 'ETH')?.position;
          expect(ethPosition, 'Live Hyperliquid ETH position after order submit').toBeDefined();

          await page.getByTestId('perps-position-row-ETH').click();
          await expect(page.getByTestId('perps-position')).toBeVisible({ timeout: 10_000 });
          await recording.shot('04-position', 'perps-position');

          const latestEthMid = await readHyperliquidEthMid();
          const entryNum = Number(ethPosition!.entryPx);
          const tpPrice = String(Math.round(Math.max(entryNum, latestEthMid) * 1.1));
          const slPrice = String(Math.round(Math.min(entryNum, latestEthMid) * 0.9));
          await page.getByTestId('perps-position-tpsl-btn').click();
          await expect(page.getByTestId('perps-edit-tp-input')).toBeVisible({ timeout: 5_000 });
          await page.getByTestId('perps-edit-tp-input').fill(tpPrice);
          await page.getByTestId('perps-edit-sl-input').fill(slPrice);
          await page.getByTestId('perps-tpsl-drawer-submit').click();
          await expect(page.getByTestId('perps-edit-tp-input')).toBeHidden({ timeout: 25_000 });

          await expect
            .poll(() => readHyperliquidOpenOrders(burnerAddress).then(orders => orders.length), {
              timeout: 25_000,
              message: 'TP/SL trigger orders never appeared on Hyperliquid'
            })
            .toBeGreaterThanOrEqual(2);

          await page.getByTestId('perps-position-close-btn').click();
          const closeSubmit = page.getByTestId('perps-close-drawer-submit');
          await expect(closeSubmit).toBeVisible({ timeout: 5_000 });
          await closeSubmit.click();
          await expect(closeSubmit).toBeHidden({ timeout: 25_000 });

          await clickHeaderBack(page);
          await expect(perpsRoot).toBeVisible({ timeout: 15_000 });
          await expect(page.getByTestId('perps-position-row-ETH')).toHaveCount(0, { timeout: 25_000 });
          await expect
            .poll(() => readHyperliquidBurnerState(burnerAddress).then(state => state.activePositions.length), {
              timeout: 25_000
            })
            .toBe(0);
          await recording.shot('05-closed', 'perps-root');
        }
      );
      observeTrade({ outcome: 'executed' });
    } else {
      if (preHl.activePositions.length > 0) {
        for (const entry of preHl.activePositions) {
          const posRow = page.getByTestId(`perps-position-row-${entry.position.coin}`);
          await posRow.waitFor({ state: 'visible', timeout: 20_000 });
          await posRow.click();
          await page.getByTestId('perps-position').waitFor({ state: 'visible', timeout: 10_000 });
          await page.getByTestId('perps-position-close-btn').click();
          const closeSubmit = page.getByTestId('perps-close-drawer-submit');
          await closeSubmit.waitFor({ state: 'visible', timeout: 5_000 });
          await closeSubmit.click();
          await closeSubmit.waitFor({ state: 'hidden', timeout: 25_000 });
          await clickHeaderBack(page);
          await perpsRoot.waitFor({ state: 'visible', timeout: 15_000 });
        }
        const closeDeadline = Date.now() + 25_000;
        while ((await readHyperliquidBurnerState(burnerAddress)).activePositions.length > 0) {
          if (Date.now() >= closeDeadline) {
            throw new Error('Prior Hyperliquid position did not close within 25s');
          }
          await sleep(2_000);
        }
      }
      info.annotations.push({
        type: 'perps-recovery',
        description:
          preHl.activePositions.length > 0
            ? 'Prior HyperCore position'
            : summary.depositExecuted
              ? 'Manual Spot sweep'
              : 'Prior HyperCore principal'
      });
    }

    // Drain any pre-existing pending native notes before withdrawal so the post-withdraw delta is isolated.
    await walletA.triggerSync(true);
    if ((await pendingNoteTotal(page, 'USDCX')) > 0n) {
      await walletA.claimAllNotes(180_000);
      await page.goto(sidebarHomeUrl, { waitUntil: 'domcontentloaded' });
      await openPerpsTab(page);
    }
    await expect(perpsRoot).toBeVisible({ timeout: 20_000 });
    const preWithdrawMidenUsdcx = await settledRoundTripBalance(
      () => walletA.refreshBalancesLanded(60_000),
      () => vaultBalanceByFaucetId(page, nativeFaucetId)
    );
    summary.preWithdrawMidenUsdcxBaseUnits = preWithdrawMidenUsdcx.toString();

    const preWithdrawHl = await readHyperliquidBurnerState(burnerAddress);
    const withdrawAmountUsd = computeWithdrawAmountUsd(preWithdrawHl.withdrawable, preWithdrawHl.spotAvailable);
    summary.withdrawAmountUsd = withdrawAmountUsd;
    expect(Number(withdrawAmountUsd), 'Remaining HL equity too small to withdraw').toBeGreaterThanOrEqual(
      PERPS_MIN_WITHDRAW_USD
    );

    const withdrawStartedMs = Date.now();
    const withdrawStartedSec = Math.floor(withdrawStartedMs / 1000);
    let minExpectedReturnBaseUnits = computeMinExpectedReturnBaseUnits(withdrawAmountUsd, null);

    await observedStage(
      observeWithdraw,
      { key: 'execution', origin: 'wallet_ui', errorCode: 'bridge_failed' },
      async () => {
        await page.getByTestId('perps-action-withdraw').click();
        const withdrawPage = page.getByTestId('perps-withdraw');
        await expect(withdrawPage).toBeVisible({ timeout: 10_000 });
        await fillPublishedMarketsQuote(
          page,
          withdrawPage.getByTestId('perps-withdraw-amount'),
          withdrawAmountUsd,
          quoteUrl,
          { funding, direction: 'withdraw', venue: 'perps' }
        );
        const withdrawQuote = withdrawPage.getByTestId('perps-withdraw-quote');
        await expect(withdrawQuote).toBeVisible({ timeout: 25_000 });
        const estimatedArrivalUsd = parsePerpsWithdrawEstimatedArrival((await withdrawQuote.textContent()) ?? '');
        if (
          estimatedArrivalUsd === null ||
          estimatedArrivalUsd * 1_000_000 < Number(PERPS_MIN_RETURN_FLOOR_BASE_UNITS)
        ) {
          throw new Error('The Perps withdrawal quote did not cover the minimum return');
        }
        const submitBtn = page.getByTestId('perps-withdraw-submit');
        await expect(submitBtn).toBeEnabled({ timeout: 25_000 });
        minExpectedReturnBaseUnits = computeMinExpectedReturnBaseUnits(withdrawAmountUsd, estimatedArrivalUsd);
        summary.minExpectedReturnBaseUnits = minExpectedReturnBaseUnits.toString();

        await submitBtn.click();
        await expect(page.getByTestId('perps-withdraw-password')).toBeVisible({ timeout: 5_000 });
        await page.getByTestId('perps-withdraw-password').fill(MARKETS_WALLET_PASSWORD);
        await page.getByTestId('perps-withdraw-auth-confirm').click();

        await expect(withdrawPage).toBeHidden({ timeout: 60_000 });
        await expect(perpsRoot).toBeVisible({ timeout: 15_000 });
        await expect.poll(() => readUiEquity(page), { timeout: 25_000 }).toBeLessThan(1.0);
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
          const transfer = await readLatestWithdrawTransferStatus(page, withdrawStartedMs);
          if (transfer?.status === 'completed') {
            summary.withdrawCompleted = true;
            return;
          }
          if (transfer?.status === 'failed' || transfer?.status === 'refunded') {
            throw new Error(`Withdraw row reached ${transfer.status}: ${transfer.errorMessage ?? 'unknown'}`);
          }
          await sleep(5_000);
        }
        throw new Error('Timed out after 240s waiting for NEAR Intents Perps withdrawal to complete');
      }
    );
    expect(summary.withdrawCompleted).toBe(true);

    await page.getByTestId('perps-action-history').click();
    await expect(page.getByTestId('perps-history')).toBeVisible({ timeout: 10_000 });
    await page.getByRole('radio', { name: /transfers/i }).click();
    await expect(
      page
        .getByTestId('perps-history')
        .getByText(/completed/i)
        .first()
    ).toBeVisible({ timeout: 15_000 });
    await recording.shot('06-withdrawal', 'perps-history');
    await clickHeaderBack(page);
    await expect(perpsRoot).toBeVisible({ timeout: 10_000 });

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
              timeout: 180_000,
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

    const postHl = await readHyperliquidBurnerState(burnerAddress).catch(() => null);
    summary.postHlEquityUsd = postHl?.perpEquity ?? 0;
    const fills = await readHyperliquidRecentFills(burnerAddress).catch(() => []);
    summary.fillsCount = fills.length;

    expect(nominalFunding, 'Perps principal was recovered after bypassing the automatic funding flow').toBe(true);
  } finally {
    mkdirSync('test-results', { recursive: true });
    writeFileSync(SUMMARY_JSON_PATH, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    writeFileSync(SUMMARY_MD_PATH, formatPerpsNightlySummary(summary), 'utf8');
  }
  await finishRecording?.();
});
