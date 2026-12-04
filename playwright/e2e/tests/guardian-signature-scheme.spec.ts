import { appendFileSync, mkdirSync } from 'node:fs';

import type { Page } from '@playwright/test';

import { expect, test, type GuardianAwareWalletPage } from '../fixtures/two-wallets';
import { readRealmMarkers } from '../harness/prove-telemetry-probe';
import { suspendScreenCapture } from '../harness/screen-capture';
import { toBaseUnits, waitForVaultBalance } from '../helpers/balance-truth';
import { loadMidenSdk } from '../helpers/dapp-confirm';
import { readTransactionRows } from '../helpers/history';
import { openGuardianPickerFromMeetGuardian } from '../helpers/meet-guardian';
import { acknowledgeNetworkNotice } from '../helpers/network-notice';
import { dismissTelemetryConsent } from '../helpers/telemetry-consent';
import { fillRecoveryPhraseFields, type ChromeWalletPageApi } from '../helpers/wallet-page';

const PASSWORD = 'Test1234!Wallet';
const TOKEN = 'TST';
const DECIMALS = 8;
const INITIAL_BALANCE = toBaseUnits('1000', DECIMALS);
const SEND_AMOUNT = toBaseUnits('200', DECIMALS);
const BALANCE_AFTER_SEND = INITIAL_BALANCE - SEND_AMOUNT;
const BADGE = 'wallet-pq-badge';
const OFFSCREEN_PROVE_PREFIX = '[prove-timing] [offscreen-prover] ';

// The real create and recovery screens handle disposable credentials in memory.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

async function createWalletThroughUi(page: Page, guardianUrl: string) {
  await expect(page.getByTestId('onboarding-welcome')).toBeVisible();
  await page.getByTestId('onboarding-get-started').click();
  await acknowledgeNetworkNotice(page);
  await page.getByTestId('create-password-input').fill(PASSWORD);
  await page.getByTestId('create-password-verify-input').fill(PASSWORD);
  await page.getByTestId('create-password-submit').click();
  await openGuardianPickerFromMeetGuardian(page);
  await page.locator(`[data-guardian-endpoint="${guardianUrl}"]`).click();
  await page.getByTestId('meet-guardian-continue').click();
  await page.getByTestId('onboarding-confirmation-submit').click();
  await dismissTelemetryConsent(page, { nextSurface: '[data-testid="command-shell"]', timeoutMs: 120_000 });
  await expect(page.getByTestId('command-shell')).toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId(BADGE)).toHaveCount(0);
}

async function openPopup(wallet: ChromeWalletPageApi): Promise<Page> {
  const popup = await wallet.page.context().newPage();
  await popup.addInitScript(() => {
    const getViews = chrome.extension.getViews.bind(chrome.extension);
    chrome.extension.getViews = options => (options?.type === 'popup' ? [window] : getViews(options));
  });
  await popup.setViewportSize({ width: 360, height: 600 });
  await popup.goto(`chrome-extension://${wallet.extensionId}/popup.html`, { waitUntil: 'domcontentloaded' });
  return popup;
}

async function openCryptography(page: Page) {
  const security = page
    .getByTestId('profile-scroll')
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Security', exact: true }) });
  await security.getByTestId('Settings/CryptographyButton').click();
  await expect(page.getByRole('heading', { name: 'Cryptography', exact: true })).toBeVisible();
}

async function openPicker(page: Page) {
  await page.getByRole('button', { name: /Switch signature scheme/ }).click();
  await expect(page.getByRole('heading', { name: 'Switch signature scheme', exact: true })).toBeVisible();
}

async function readRecoveryPhrase(popup: Page) {
  await popup.getByRole('button', { name: 'Profile', exact: true }).click();
  await popup.getByTestId('Settings/RecoveryPhraseButton').click();
  await popup.getByTestId('recovery-phrase-reveal').click();
  await popup.getByTestId('reveal-seed-warning').getByRole('button', { name: 'View', exact: true }).click();
  await popup.locator('#reveal-seed-password').fill(PASSWORD);
  await popup.getByRole('button', { name: 'Continue', exact: true }).click();
  await popup.getByTestId('seed-reveal-toggle').click();
  const words = popup.getByTestId(/^seed-word-\d+$/);
  await words.last().waitFor({ state: 'visible' });
  const mnemonic = (await words.allTextContents()).join(' ');
  if (mnemonic.split(' ').length !== 12) throw new Error('The recovery phrase screen did not expose 12 words');
  await popup.getByRole('button', { name: 'Hide Recovery Phrase', exact: true }).click();
  await popup.getByTestId('recovery-phrase-settings').getByTestId('page-back').click();
  await expect(popup.getByTestId('profile-scroll')).toBeVisible();
  return mnemonic;
}

async function proveSpend(wallet: GuardianAwareWalletPage, recipientAddress: string, delegate: boolean) {
  await wallet.setDelegateProofEnabled(delegate);
  await wallet.prepareSendReview({ recipientAddress, amount: '200', tokenSymbol: TOKEN, isPrivate: false });
  const startedAt = await wallet.page.evaluate(() => Date.now());
  await wallet.submitSendReview();
  await wallet.waitForSendSubmissionAccepted();

  let pipeline: string[] = [];
  await expect
    .poll(
      async () => {
        pipeline = (await readRealmMarkers(wallet.page, 'offscreen'))
          .filter(({ ts, line }) => ts >= startedAt && line.startsWith(`${OFFSCREEN_PROVE_PREFIX}guardianPipeline `))
          .map(({ line }) => line.slice(OFFSCREEN_PROVE_PREFIX.length));
        return pipeline.includes('guardianPipeline submit returned; applying');
      },
      { timeout: 180_000, message: 'The Falcon spend never completed an offscreen proof and submit' }
    )
    .toBe(true);
  expect(pipeline).toContain(`guardianPipeline entered delegateTransaction=${delegate}`);
  expect(pipeline.some(line => line.startsWith('guardianPipeline delegated prove FAILED'))).toBe(false);
  expect(pipeline.some(line => line.startsWith('guardianPipeline delegated prove'))).toBe(delegate);
  expect(pipeline.includes('guardianPipeline delegated prove, remoteProver=set')).toBe(delegate);
  expect(pipeline.includes('guardianPipeline proving in the prove worker')).toBe(!delegate);
  await wallet.waitForGuardianSettled();
  await waitForVaultBalance(wallet.page, TOKEN, BALANCE_AFTER_SEND, { decimals: DECIMALS, timeoutMs: 120_000 });
}

test('switches both Wallet keys to Falcon and spends after recovery', async ({
  walletA,
  walletB,
  envConfig,
  midenCli
}, testInfo) => {
  test.setTimeout(1_200_000);
  expect(envConfig.name).toBe('localhost');

  await test.step('Create an ECDSA Guardian wallet from the real welcome screen', async () => {
    await createWalletThroughUi(walletA.page, envConfig.guardianUrl);
  });
  const address = await walletA.getAccountAddress();
  const faucet = await midenCli.createFaucet(TOKEN, DECIMALS);
  walletA.trackGuardianCommitments();
  await midenCli.mint(faucet, address, INITIAL_BALANCE, 'public');
  await walletA.claimAllNotes(180_000);
  await walletA.waitForGuardianSettled();
  await waitForVaultBalance(walletA.page, TOKEN, INITIAL_BALANCE, { decimals: DECIMALS, timeoutMs: 120_000 });
  const before = await walletA.getGuardianAuthInfo(address);
  expect(before.error).toBeUndefined();
  expect(before.signerCommitments).toHaveLength(2);
  expect(before.signerSchemes).toEqual(['ecdsa', 'ecdsa']);
  expect(before.guardianScheme).toBe('ecdsa');
  expect(before.guardianCommitment).toBeTruthy();

  const popup = await openPopup(walletA);
  let mnemonic = '';
  try {
    await test.step('Back up the original recovery phrase', async () => {
      mnemonic = await readRecoveryPhrase(popup);
    });
    await test.step('Review Falcon from Profile and complete the key rotation', async () => {
      await openCryptography(popup);
      await openPicker(popup);
      await expect(popup.getByRole('radio', { name: 'ECDSA', exact: true })).toBeChecked();
      await expect(popup.getByRole('radio', { name: 'SPHINCS+ (coming soon)', exact: true })).toBeDisabled();
      await expect(popup.getByTestId('signature-scheme-review-button')).toBeDisabled();
      await popup.getByText('Falcon', { exact: true }).click();
      await expect(popup.getByRole('radio', { name: 'Falcon', exact: true })).toBeChecked();
      const reviewButton = popup.getByRole('button', { name: 'Review switch', exact: true });
      await expect(reviewButton).toBeEnabled();
      await popup.screenshot({ path: testInfo.outputPath('falcon-picker.png'), scale: 'css' });
      await reviewButton.click();
      const review = popup.getByTestId('signature-scheme-review');
      await expect(review).toContainText(address);
      await expect(review).toContainText('Guardian acknowledgement');
      await expect(review).toContainText('ECDSA');
      await expect(review.getByTestId('signature-scheme-fee-maximum')).toContainText(/\d.*MIDEN/);
      await popup.getByRole('button', { name: 'Confirm switch', exact: true }).click();
      await popup.waitForURL(/generating-transaction-full/);
      const success = popup.getByRole('heading', { name: 'Signature scheme switched', exact: true });
      const firstSeedWord = popup.locator('#seed-phrase-input-0');
      await expect(success.or(firstSeedWord)).toBeVisible({ timeout: 180_000 });
      if (await firstSeedWord.isVisible()) {
        await fillRecoveryPhraseFields(popup, mnemonic.split(' '));
        await popup.getByTestId('import-seed-submit').click();
      }
      await expect(success).toBeVisible({ timeout: 180_000 });
      await popup.getByRole('button', { name: 'Back to homepage', exact: true }).click();
      await expect(popup.getByTestId(BADGE)).toBeVisible({ timeout: 120_000 });
      await popup.getByRole('button', { name: 'Profile', exact: true }).click();
      await openCryptography(popup);
      await openPicker(popup);
      await expect(popup.getByRole('radio', { name: 'Falcon', exact: true })).toBeChecked();
    });
  } finally {
    await popup.close();
  }

  await test.step('Confirm the exact on-chain replacement of both Wallet approvers', async () => {
    const rows = (await readTransactionRows(walletA.page)).filter(row => row.type === 'switch-signature-scheme');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.transactionId).toBeTruthy();
    const target = [rows[0]?.extraInputs?.newHotCommitment, rows[0]?.extraInputs?.newColdCommitment];
    expect(target).toEqual([expect.any(String), expect.any(String)]);
    expect(new Set(target).size).toBe(2);
    expect(target.some(commitment => before.signerCommitments.includes(String(commitment)))).toBe(false);
    await expect
      .poll(() => walletA.getGuardianAuthInfo(address), { timeout: 120_000 })
      .toMatchObject({
        signerCommitments: target,
        signerSchemes: ['falcon', 'falcon'],
        guardianScheme: 'ecdsa',
        guardianCommitment: before.guardianCommitment,
        threshold: before.threshold,
        procedureThresholds: before.procedureThresholds
      });
    expect(await walletA.getAccountAddress()).toBe(address);
  });

  // The disposable faucet has BasicWallet and can receive the public P2ID note.
  const sdk = await loadMidenSdk();
  const recipient = faucet.startsWith('0x')
    ? sdk.Address.fromAccountId(sdk.AccountId.fromHex(faucet), 'BasicWallet').toBech32(sdk.NetworkId.custom('mlcl'))
    : faucet;
  await test.step('Spend from the Falcon wallet through delegated proving', async () => {
    await walletA.navigateTo('/');
    await walletA.page.reload({ waitUntil: 'domcontentloaded' });
    await expect(walletA.page.getByTestId(BADGE)).toBeVisible({ timeout: 120_000 });
    await proveSpend(walletA, recipient, true);
  });

  await test.step('Recover at the same address, claim a new note and prove locally', async () => {
    // The fixture's frame recorder is separate from Playwright's screenshot option.
    await suspendScreenCapture(walletB.page);
    try {
      await walletB.recoverGuardianFromSeed(mnemonic, { viaUI: true, guardianUrl: envConfig.guardianUrl });
    } finally {
      mnemonic = '';
    }
    expect(await walletB.getAccountAddress()).toBe(address);
    await expect(walletB.page.getByTestId(BADGE)).toBeVisible({ timeout: 120_000 });
    await walletB.setDelegateProofEnabled(false);
    walletB.trackGuardianCommitments();
    await midenCli.mint(faucet, address, SEND_AMOUNT, 'public');
    await walletB.claimAllNotes(180_000);
    await walletB.waitForGuardianSettled();
    await waitForVaultBalance(walletB.page, TOKEN, INITIAL_BALANCE, { decimals: DECIMALS, timeoutMs: 120_000 });
    await proveSpend(walletB, recipient, false);
  });
});

test('returns both Wallet keys to ECDSA and spends after phrase recovery', async ({
  walletA,
  walletB,
  envConfig,
  midenCli
}, testInfo) => {
  test.setTimeout(1_200_000);
  expect(envConfig.name).toBe('localhost');

  await createWalletThroughUi(walletA.page, envConfig.guardianUrl);
  const address = await walletA.getAccountAddress();
  const faucet = await midenCli.createFaucet(TOKEN, DECIMALS);
  walletA.trackGuardianCommitments();
  await midenCli.mint(faucet, address, INITIAL_BALANCE, 'public');
  await walletA.claimAllNotes(180_000);
  await walletA.waitForGuardianSettled();
  await waitForVaultBalance(walletA.page, TOKEN, INITIAL_BALANCE, { decimals: DECIMALS, timeoutMs: 120_000 });
  const before = await walletA.getGuardianAuthInfo(address);

  const popup = await openPopup(walletA);
  try {
    const mnemonic = await readRecoveryPhrase(popup);

    for (const scheme of ['Falcon', 'ECDSA'] as const) {
      await test.step(`Switch both Wallet keys to ${scheme}`, async () => {
        await openCryptography(popup);
        await openPicker(popup);
        const target = popup.getByRole('radio', { name: scheme, exact: true });
        await expect(target).toBeEnabled();
        await popup.getByText(scheme, { exact: true }).click();
        await expect(target).toBeChecked();
        await popup.getByRole('button', { name: 'Review switch', exact: true }).click();
        const review = popup.getByTestId('signature-scheme-review');
        await expect(review.getByRole('heading', { name: `Switch to ${scheme}`, exact: true })).toBeVisible();
        await expect(review).toContainText(address);
        await expect(review.getByTestId('signature-scheme-fee-maximum')).toContainText(/\d.*MIDEN/);
        if (scheme === 'ECDSA') {
          await popup.screenshot({ path: testInfo.outputPath('ecdsa-switch-review.png'), scale: 'css' });
        }
        await popup.getByRole('button', { name: 'Confirm switch', exact: true }).click();
        const success = popup.getByRole('heading', { name: 'Signature scheme switched', exact: true });
        const firstSeedWord = popup.locator('#seed-phrase-input-0');
        await expect(success.or(firstSeedWord)).toBeVisible({ timeout: 180_000 });
        if (await firstSeedWord.isVisible()) {
          await fillRecoveryPhraseFields(popup, mnemonic.split(' '));
          await popup.getByTestId('import-seed-submit').click();
        }
        await expect(success).toBeVisible({ timeout: 180_000 });
        await popup.getByRole('button', { name: 'Back to homepage', exact: true }).click();
        await expect.poll(() => popup.getByTestId(BADGE).isVisible(), { timeout: 120_000 }).toBe(scheme === 'Falcon');
        await popup.getByRole('button', { name: 'Profile', exact: true }).click();
      });
    }

    const rows = (await readTransactionRows(walletA.page)).filter(row => row.type === 'switch-signature-scheme');
    expect(rows).toHaveLength(2);
    const reverse = rows.find(row => row.extraInputs?.targetScheme === 'ecdsa');
    const target = [reverse?.extraInputs?.newHotCommitment, reverse?.extraInputs?.newColdCommitment];
    expect(reverse?.transactionId).toBeTruthy();
    expect(target).toEqual([expect.any(String), expect.any(String)]);
    expect(before.signerCommitments.includes(String(target[0]))).toBe(false);
    expect(before.signerCommitments).toContain(target[1]);
    await expect
      .poll(() => walletA.getGuardianAuthInfo(address), { timeout: 120_000 })
      .toMatchObject({
        signerCommitments: target,
        signerSchemes: ['ecdsa', 'ecdsa'],
        guardianScheme: 'ecdsa',
        guardianCommitment: before.guardianCommitment,
        threshold: before.threshold,
        procedureThresholds: before.procedureThresholds
      });
    expect(await walletA.getAccountAddress()).toBe(address);

    await suspendScreenCapture(walletB.page);
    await walletB.recoverGuardianFromSeed(mnemonic, { viaUI: true, guardianUrl: envConfig.guardianUrl });
    expect(await walletB.getAccountAddress()).toBe(address);
    await expect(walletB.page.getByTestId(BADGE)).toHaveCount(0);
    walletB.trackGuardianCommitments();
    const sdk = await loadMidenSdk();
    const recipient = faucet.startsWith('0x')
      ? sdk.Address.fromAccountId(sdk.AccountId.fromHex(faucet), 'BasicWallet').toBech32(sdk.NetworkId.custom('mlcl'))
      : faucet;
    await proveSpend(walletB, recipient, false);
  } finally {
    await popup.close();
  }
});

test('Testnet signature send benchmark', async ({ walletA, envConfig, midenCli }) => {
  test.setTimeout(3_600_000);
  expect(envConfig.name).toBe('testnet');
  expect(envConfig.guardianUrl).toBe('https://guardian-testnet.openzeppelin.com');
  await suspendScreenCapture(walletA.page);
  await createWalletThroughUi(walletA.page, envConfig.guardianUrl);
  const address = await walletA.getAccountAddress();
  const faucet = await midenCli.createFaucet(TOKEN, DECIMALS);
  walletA.trackGuardianCommitments();
  await midenCli.mint(faucet, address, toBaseUnits('100', DECIMALS), 'public');
  await walletA.claimAllNotes(180_000);
  await walletA.waitForGuardianSettled();
  const original = await walletA.getGuardianAuthInfo(address);
  const sdk = await loadMidenSdk();
  const recipient = faucet.startsWith('0x')
    ? sdk.Address.fromAccountId(sdk.AccountId.fromHex(faucet), 'BasicWallet').toBech32(sdk.NetworkId.testnet())
    : faucet;

  const popup = await openPopup(walletA);
  await suspendScreenCapture(popup);
  let mnemonic = '';
  try {
    mnemonic = await readRecoveryPhrase(popup);
    async function rotate(scheme: 'Falcon' | 'ECDSA') {
      await openCryptography(popup);
      await openPicker(popup);
      await expect(popup.getByRole('radio', { name: scheme, exact: true })).toBeEnabled();
      await popup.getByText(scheme, { exact: true }).click();
      await popup.getByRole('button', { name: 'Review switch', exact: true }).click();
      await popup.getByRole('button', { name: 'Confirm switch', exact: true }).click();
      const success = popup.getByRole('heading', { name: 'Signature scheme switched', exact: true });
      const firstSeedWord = popup.locator('#seed-phrase-input-0');
      await expect(success.or(firstSeedWord)).toBeVisible({ timeout: 180_000 });
      if (await firstSeedWord.isVisible()) {
        await fillRecoveryPhraseFields(popup, mnemonic.split(' '));
        await popup.getByTestId('import-seed-submit').click();
      }
      await expect(success).toBeVisible({ timeout: 180_000 });
      await popup.getByRole('button', { name: 'Back to homepage', exact: true }).click();
      await popup.getByRole('button', { name: 'Profile', exact: true }).click();
    }

    mkdirSync('test-results', { recursive: true });
    let sent = 0;
    for (const [scheme, count] of [
      ['ecdsa', 5],
      ['falcon', 10],
      ['ecdsa', 5]
    ] as const) {
      if (sent > 0) await rotate(scheme === 'falcon' ? 'Falcon' : 'ECDSA');
      await expect
        .poll(() => walletA.getGuardianAuthInfo(address), { timeout: 120_000 })
        .toMatchObject({
          signerSchemes: [scheme, scheme],
          guardianScheme: 'ecdsa',
          guardianCommitment: original.guardianCommitment
        });
      expect(await walletA.getAccountAddress()).toBe(address);
      for (const delegate of [true, false]) {
        await walletA.setDelegateProofEnabled(delegate);
        for (let i = 0; i < count; i++) {
          await walletA.prepareSendReview({
            recipientAddress: recipient,
            amount: '1',
            tokenSymbol: TOKEN,
            isPrivate: false
          });
          const before = new Set((await readTransactionRows(walletA.page)).map(row => row.id));
          const markerStart = Date.now();
          const start = performance.now();
          await walletA.submitSendReview();
          await walletA.waitForSendSubmissionAccepted();
          const acceptedMs = Math.round(performance.now() - start);
          await walletA.waitForGuardianSettled();
          const settledMs = Math.round(performance.now() - start);
          const fresh = (await readTransactionRows(walletA.page)).filter(
            row => row.type === 'send' && !before.has(row.id)
          );
          expect(fresh).toHaveLength(1);
          expect(fresh[0]).toMatchObject({
            status: 2,
            delegateTransaction: delegate,
            transactionId: expect.any(String)
          });
          await waitForVaultBalance(walletA.page, TOKEN, toBaseUnits(String(99 - sent), DECIMALS), {
            decimals: DECIMALS,
            timeoutMs: 120_000
          });
          const pipeline = async () =>
            (await readRealmMarkers(walletA.page, 'offscreen')).filter(
              marker => marker.ts >= markerStart && marker.line.startsWith(OFFSCREEN_PROVE_PREFIX + 'guardianPipeline ')
            );
          const marker = (markers: Awaited<ReturnType<typeof pipeline>>, text: string) =>
            markers.find(entry => entry.line === OFFSCREEN_PROVE_PREFIX + 'guardianPipeline ' + text)?.ts;
          await expect.poll(async () => marker(await pipeline(), 'submit returned; applying')).toBeDefined();
          const markers = await pipeline();
          expect(markers.filter(entry => entry.line.includes('guardianPipeline entered')).length).toBe(1);
          expect(markers.some(entry => entry.line.includes('delegated prove FAILED'))).toBe(false);
          expect(marker(markers, 'delegated prove, remoteProver=set') !== undefined).toBe(delegate);
          expect(marker(markers, 'proving in the prove worker') !== undefined).toBe(!delegate);
          const executeStart = marker(markers, 'calling executeRequest at current tip');
          const executeEnd = marker(markers, 'executeRequest returned; proving');
          const proofStart = marker(
            markers,
            delegate ? 'delegated prove, remoteProver=set' : 'proving in the prove worker'
          );
          const proofEnd = marker(markers, 'prove returned; submitting');
          const submitEnd = marker(markers, 'submit returned; applying');
          if (
            executeStart === undefined ||
            executeEnd === undefined ||
            proofStart === undefined ||
            proofEnd === undefined ||
            submitEnd === undefined
          )
            throw new Error('Missing exact send-stage markers');
          appendFileSync(
            'test-results/falcon-send-benchmark.ndjson',
            JSON.stringify({
              sample: ++sent,
              scheme,
              mode: delegate ? 'delegated' : 'local',
              acceptedMs,
              settledMs,
              preExecuteMs: executeStart - markerStart,
              executeMs: executeEnd - executeStart,
              proveMs: proofEnd - proofStart,
              submitMs: submitEnd - proofEnd
            }) + '\n'
          );
        }
      }
    }
    expect(sent).toBe(40);
  } finally {
    mnemonic = '';
    await popup.close();
  }
});
