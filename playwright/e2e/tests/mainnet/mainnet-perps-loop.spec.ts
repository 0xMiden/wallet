import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Locator, Page } from '@playwright/test';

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
import { settledRoundTripBalance } from '../../helpers/mainnet-roundtrip-balance';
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
import { PASSWORD } from '../../helpers/wallet-page';
import { nightlyAmount, observeNightly, observedStage } from '../../reporting/nightly-observation';

const HYPERCORE_SPOT_USDC_TOKEN_ID = '0x6d1e7cde53ba9467b783cb7c530ce054';
const HYPERCORE_SPOT_USDC_ASSET_ID = `1cs_v1:hypercore:hip1:${HYPERCORE_SPOT_USDC_TOKEN_ID}`;
const ONE_CLICK_URL = 'https://1click.chaindefuser.com';
const MIDEN_USDCX_FAUCET_HEX = '0xe69e6ca6e39df1b10c1e5399399feb';
const SUMMARY_JSON_PATH = join('test-results', 'mainnet-perps-summary.json');
const SUMMARY_MD_PATH = join('test-results', 'mainnet-perps-summary.md');

test.use({ injectFeeFaucet: false });
test.describe.configure({ mode: 'serial', retries: 0, timeout: 1_200_000 });
test.skip(process.env.E2E_NETWORK !== 'mainnet', 'mainnet perps loop');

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

async function openPerpsTab(page: Page): Promise<void> {
  await waitForWalletShell(page);
  const marketsBtn = page
    .getByRole('navigation', { name: /wallet actions/i })
    .getByRole('button', { name: 'Markets', exact: true })
    .or(navButton(page, 'Markets'))
    .first();
  await expect(marketsBtn).toBeVisible({ timeout: 30_000 });
  await marketsBtn.click();
  const perpsLens = page.getByTestId('markets-lens-perps');
  await expect(perpsLens).toBeVisible({ timeout: 30_000 });
  if ((await perpsLens.getAttribute('aria-checked')) !== 'true') {
    await perpsLens.click();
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
  page: Page
): Promise<{ status?: string; errorMessage?: string } | null> {
  return page
    .evaluate(async () => {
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
                .filter(row => row.direction === 'withdraw')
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
    })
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
  const fixtureOrigin = eligibilityFixtureUrl();
  const configuredRemote = process.env.MIDEN_REMOTE_CONFIG_URL?.replace(/\/+$/, '');
  const usesLoopbackEligibilityAsConfig = !configuredRemote || configuredRemote === fixtureOrigin;
  let savedFixtureConfig: ({ network: string; version: number } & Record<string, unknown>) | undefined;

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

  try {
    await setEligibilityFixtureState('allowed', { wallet: true, earn: true, swap: true, perps: true });
    if (usesLoopbackEligibilityAsConfig) {
      const configRes = await fetch(`${fixtureOrigin}/mainnet.json`);
      if (configRes.ok) {
        const baseConfig = (await configRes.json()) as {
          network: string;
          version: number;
          features?: Record<string, boolean>;
          perps?: {
            funding?: {
              nearIntents?: { serviceUrl?: string } & Record<string, unknown>;
            } & Record<string, unknown>;
          } & Record<string, unknown>;
        } & Record<string, unknown>;
        const existingPerps = baseConfig.perps;
        const existingPerpsNear = existingPerps?.funding?.nearIntents;
        if (
          baseConfig.features?.perps !== true ||
          !existingPerpsNear ||
          existingPerpsNear.serviceUrl !== ONE_CLICK_URL
        ) {
          savedFixtureConfig = baseConfig;
          const nextPerps =
            baseConfig.features?.perps === true && existingPerps && existingPerpsNear
              ? {
                  ...existingPerps,
                  funding: {
                    ...existingPerps.funding,
                    nearIntents: {
                      ...existingPerpsNear,
                      serviceUrl: ONE_CLICK_URL
                    }
                  }
                }
              : {
                  apiUrl: 'https://api.hyperliquid.xyz',
                  wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
                  isTestnet: false,
                  platforms: { ios: true, android: true, extension: true, desktop: true },
                  maxBuilderFeeBps: 0,
                  maxLeverage: 40,
                  termsVersion: '1',
                  funding: {
                    nearIntents: {
                      serviceUrl: ONE_CLICK_URL,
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
            features: { ...(baseConfig.features ?? {}), perps: true },
            perps: nextPerps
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

    await page
      .evaluate(
        () =>
          new Promise<void>(resolve => {
            chrome.storage.local.get(['perps_prefs_v1'], res => {
              const current =
                res?.perps_prefs_v1 && typeof res.perps_prefs_v1 === 'object'
                  ? (res.perps_prefs_v1 as Record<string, unknown>)
                  : {};
              chrome.storage.local.set({ perps_prefs_v1: { ...current, proMode: false } }, () => resolve());
            });
          })
      )
      .catch(() => undefined);

    await forgetFixtureConfig(page, 'mainnet');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openPerpsTab(page);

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
    await expect(perpsRoot).toBeVisible({ timeout: 20_000 });
    await expect(perpsRoot).toHaveAttribute('data-address', /^0x[0-9a-fA-F]{40}$/, { timeout: 20_000 });
    const burnerAddress = (await perpsRoot.getAttribute('data-address'))!;
    summary.burnerAddress = burnerAddress;

    const preHl = await readHyperliquidBurnerState(burnerAddress);
    summary.preHlEquityUsd = preHl.perpEquity;
    if (preHl.activePositions.length > 0) {
      throw new Error(
        `Refusing fresh Perps run while burner ${burnerAddress} already holds ${preHl.activePositions.length} open positions`
      );
    }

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

    if (preHl.totalCombined < 4.5) {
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
          `Plain Miden USDCx balance ${initialMidenUsdcx} is below required reserve ${PERPS_MIN_DEPOSIT_RESERVE_BASE_UNITS}`
        );
      }

      await observedStage(
        observeDeposit,
        { key: 'execution', origin: 'wallet_ui', errorCode: 'bridge_failed' },
        async () => {
          await page.getByTestId('perps-action-deposit').click();
          const depositPage = page.getByTestId('perps-deposit');
          await expect(depositPage).toBeVisible({ timeout: 15_000 });
          const depositText = (await depositPage.textContent()) ?? '';
          if (!/near/i.test(depositText)) {
            throw new Error(`Expected NEAR Intents funding rail on PerpsDeposit, got: ${depositText.slice(0, 200)}`);
          }
          const amountInput = page.getByTestId('perps-deposit-amount');
          await amountInput.fill(String(PERPS_DEPOSIT_USD));
          const submitBtn = page.getByTestId('perps-deposit-submit');
          await expect(submitBtn).toBeEnabled({ timeout: 25_000 });
          const quoteSummary = (await depositPage.textContent()) ?? '';
          assertPerpsDepositQuoteInBounds(quoteSummary);
          await submitBtn.click();
          await expect(depositPage).toBeHidden({ timeout: 120_000 });
          await expect(perpsRoot).toBeVisible({ timeout: 15_000 });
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
          while (Date.now() < deadline) {
            const hlState = await readHyperliquidBurnerState(burnerAddress);
            const uiEquity = await readUiEquity(page);
            const txDiag = await readDepositDiagnostics(page);
            if (txDiag?.status === TxStatus.Failed) {
              throw new Error(`Perps deposit transaction failed: ${txDiag.error ?? 'unknown'}`);
            }
            if (hlState.perpEquity >= 4.5 && uiEquity >= 4.5) {
              summary.reconcilerSweptAutomatically = true;
              return;
            }
            if (hlState.spotAvailable >= 4.5 && hlState.perpEquity < 4.5) {
              if (spotLandedAt === null) spotLandedAt = Date.now();
              if (Date.now() - spotLandedAt > 45_000) {
                await sweepSpotToPerp(page, perpsRoot);
                return;
              }
            }
            await sleep(5_000);
          }
          throw new Error('Timed out waiting for NEAR Intents Perps deposit to settle on HyperCore Perp margin');
        }
      );
      observeDeposit({ outcome: 'bridge_completion_asserted' });
    } else {
      if (preHl.perpEquity < 4.5 && preHl.spotAvailable >= 4.5) {
        await sweepSpotToPerp(page, perpsRoot);
      }
      summary.reconcilerSweptAutomatically = true;
    }

    await expect
      .poll(() => readUiEquity(page), { timeout: 25_000, message: 'UI equity never reflected funded HL burner' })
      .toBeGreaterThanOrEqual(4.5);

    const fundedHl = await readHyperliquidBurnerState(burnerAddress);
    expect(fundedHl.perpEquity, 'HyperCore Perp equity before trade').toBeGreaterThanOrEqual(4.5);

    // ETH market detail -> Simple chart -> Pro chart + Order Book -> ETH 5x Long -> TP/SL -> Close 100%
    await observedStage(
      observeTrade,
      { key: 'execution', origin: 'wallet_ui', errorCode: 'execution_failed' },
      async () => {
        const searchInput = page.getByTestId('markets-search-input');
        if (!(await searchInput.isVisible().catch(() => false))) {
          const searchToggle = page.getByTestId('markets-search-toggle');
          if (await searchToggle.isVisible().catch(() => false)) {
            await searchToggle.click();
          }
        }
        await expect(searchInput).toBeVisible({ timeout: 10_000 });
        await searchInput.fill('ETH');
        const ethRow = page.getByTestId('search-result-perps-ETH').or(page.getByTestId('perps-market-row-ETH')).first();
        await expect(ethRow).toBeVisible({ timeout: 15_000 });
        await ethRow.click();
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

        await page.getByTestId('perps-market-pro-toggle').click();
        await expect(page.getByTestId('perps-pro-split').or(page.getByTestId('perps-pro-tabs')).first()).toBeVisible({
          timeout: 15_000
        });
        await expect(page.getByTestId('perps-candlestick-chart').locator('canvas').first()).toBeVisible({
          timeout: 15_000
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

        await page.getByTestId('perps-open-long-cta').click();
        const tradePage = page.getByTestId('perps-trade');
        await expect(tradePage).toBeVisible({ timeout: 10_000 });
        await page.getByTestId('perps-leverage-slider').getByRole('button', { name: '5x', exact: true }).click();

        const ethMid = await readHyperliquidEthMid();
        const orderSize = (15.5 / ethMid).toFixed(4);
        const notional = Number(orderSize) * ethMid;
        expect(notional).toBeGreaterThanOrEqual(14);
        expect(notional).toBeLessThan(18);
        summary.ethOrderSize = orderSize;

        await page.getByTestId('perps-size-input').fill(orderSize);
        await expect(page.getByTestId('perps-risk-ribbon')).toBeVisible({ timeout: 10_000 });

        const swipe = page.getByTestId('perps-order-swipe');
        await expect(swipe).toBeEnabled({ timeout: 20_000 });
        await swipe.focus();
        await swipe.press('Enter');
        await expect(tradePage).toBeHidden({ timeout: 30_000 });
        await expect(page.getByTestId('perps-market')).toBeVisible({ timeout: 15_000 });

        await clickHeaderBack(page);
        await expect(perpsRoot).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId('perps-position-row-ETH')).toBeVisible({ timeout: 25_000 });

        const afterOpen = await readHyperliquidBurnerState(burnerAddress);
        const ethPosition = afterOpen.activePositions.find(entry => entry.position.coin === 'ETH')?.position;
        expect(ethPosition, 'Live Hyperliquid ETH position after order submit').toBeDefined();

        await page.getByTestId('perps-position-row-ETH').click();
        await expect(page.getByTestId('perps-position')).toBeVisible({ timeout: 10_000 });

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
      }
    );
    observeTrade({ outcome: 'executed' });

    // Drain any pre-existing pending native notes before withdrawal so the post-withdraw delta is isolated.
    await walletA.triggerSync(true);
    if ((await pendingNoteTotal(page, 'USDCX')) > 0n) {
      await walletA.claimAllNotes(180_000);
      await goHome(page);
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

    const withdrawStartedSec = Math.floor(Date.now() / 1000);
    let minExpectedReturnBaseUnits = computeMinExpectedReturnBaseUnits(withdrawAmountUsd, null);

    await observedStage(
      observeWithdraw,
      { key: 'execution', origin: 'wallet_ui', errorCode: 'bridge_failed' },
      async () => {
        await page.getByTestId('perps-action-withdraw').click();
        const withdrawPage = page.getByTestId('perps-withdraw');
        await expect(withdrawPage).toBeVisible({ timeout: 10_000 });
        await page.getByTestId('perps-withdraw-amount').fill(withdrawAmountUsd);
        const submitBtn = page.getByTestId('perps-withdraw-submit');
        await expect(submitBtn).toBeEnabled({ timeout: 25_000 });
        const withdrawQuoteText = (await withdrawPage.textContent()) ?? '';
        const estimatedArrivalUsd = parsePerpsWithdrawEstimatedArrival(withdrawQuoteText);
        minExpectedReturnBaseUnits = computeMinExpectedReturnBaseUnits(withdrawAmountUsd, estimatedArrivalUsd);
        summary.minExpectedReturnBaseUnits = minExpectedReturnBaseUnits.toString();

        await submitBtn.click();
        await expect(page.getByTestId('perps-withdraw-password')).toBeVisible({ timeout: 5_000 });
        await page.getByTestId('perps-withdraw-password').fill(PASSWORD);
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
          const transfer = await readLatestWithdrawTransferStatus(page);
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
              timeout: 180_000,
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
          .getByRole('dialog', { name: 'Activity', exact: true })
          .or(page.locator('[data-tab-pane="activity"]'))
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

    const postHl = await readHyperliquidBurnerState(burnerAddress).catch(() => null);
    summary.postHlEquityUsd = postHl?.perpEquity ?? 0;
    const fills = await readHyperliquidRecentFills(burnerAddress).catch(() => []);
    summary.fillsCount = fills.length;
  } finally {
    if (savedFixtureConfig) {
      await setEligibilityFixtureConfig(savedFixtureConfig).catch(() => undefined);
    }
    await setEligibilityFixtureState('allowed').catch(() => undefined);
    mkdirSync('test-results', { recursive: true });
    writeFileSync(SUMMARY_JSON_PATH, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    writeFileSync(SUMMARY_MD_PATH, formatPerpsNightlySummary(summary), 'utf8');
  }
});
