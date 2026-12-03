import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { readTransactionRowsInPage } from './history';
import type { MidenCli } from './miden-cli';
import { stashAndPoll } from './mobile-store-reads';
import { nodeAccount } from './node-account';
import { dismissTelemetryConsent, type TelemetryConsentCdpDriver } from './telemetry-consent';
import type { GuardianAuthInfo, SendTokensParams } from './wallet-page';
import { isGuardianKeyCommitment } from '../../../src/lib/miden/guardian/key-commitment';
import type { EnvironmentConfig } from '../harness/types';

interface MobileFalconWallet extends TelemetryConsentCdpDriver {
  getAccountAddress(): Promise<string>;
  getGuardianAuthInfo(address: string): Promise<GuardianAuthInfo>;
  getBalance(tokenSymbol?: string): Promise<number>;
  claimAllNotes(timeoutMs?: number, knownFaucetIds?: string[]): Promise<void>;
  sendTokens(params: SendTokensParams): Promise<void>;
  navigateHome(): Promise<void>;
  unlockWallet(passcode: string): Promise<void>;
}

const PASSCODE = '839104';
const READY_TIMEOUT_MS = 120_000;
const TRANSACTION_TIMEOUT_MS = 300_000;
const byId = (id: string) => '[data-testid="' + id + '"]';
const HOME = byId('explore-page');
const PQ_BADGE = byId('wallet-pq-badge');

async function isVisible(wallet: MobileFalconWallet, selector: string): Promise<boolean> {
  return wallet.evalJs(
    'var el = document.querySelector(' +
      JSON.stringify(selector) +
      '); ' +
      'return Boolean(el && el.getClientRects().length && !el.closest("[inert]"));'
  );
}

async function see(wallet: MobileFalconWallet, selector: string, timeout = READY_TIMEOUT_MS): Promise<void> {
  await expect.poll(() => isVisible(wallet, selector), { timeout, message: 'Visible ' + selector }).toBe(true);
}

async function expectGuardian(wallet: MobileFalconWallet, guardianEndpoint: string): Promise<void> {
  await expect
    .poll(() => wallet.evalJs('return window.__TEST_STORE__.getState().currentAccount?.guardianEndpoint;'))
    .toBe(guardianEndpoint);
}

async function tap(wallet: MobileFalconWallet, selector: string): Promise<void> {
  const enabled = ':not(:disabled):not([aria-disabled="true"])';
  await see(wallet, selector + enabled);
  await wallet.click(selector + enabled);
}

async function tapButtonLabel(wallet: MobileFalconWallet, label: string, timeout = READY_TIMEOUT_MS): Promise<void> {
  const click =
    'var button = Array.from(document.querySelectorAll("button:not(:disabled)")).find(function (el) { ' +
    'return el.textContent.trim() === ' +
    JSON.stringify(label) +
    ' && el.getClientRects().length && !el.closest("[inert]"); }); ' +
    'if (!button) return false; button.click(); return true;';
  await expect.poll(() => wallet.evalJs(click), { timeout, message: 'Button ' + label }).toBe(true);
}

async function enterPasscode(wallet: MobileFalconWallet): Promise<void> {
  for (const digit of PASSCODE) {
    await tap(wallet, byId('numpad-' + digit));
  }
}

async function setPasscode(wallet: MobileFalconWallet): Promise<void> {
  await enterPasscode(wallet);
  await expect
    .poll(
      () =>
        wallet.evalJs(
          'return document.querySelector(\'[data-testid="onboarding-setup-passcode"] h1\')?.textContent.trim();'
        ),
      { timeout: READY_TIMEOUT_MS }
    )
    .toBe('Confirm your passcode');
  await enterPasscode(wallet);
}

async function acknowledgeNetworkNotice(wallet: MobileFalconWallet, next: string): Promise<void> {
  const notice = byId('onboarding-network-notice-acknowledge');
  await see(wallet, notice + ', ' + next);
  if (await isVisible(wallet, notice)) await tap(wallet, notice);
}

async function createWallet(wallet: MobileFalconWallet, guardianEndpoint: string): Promise<string> {
  await tap(wallet, byId('onboarding-get-started'));
  const chooseProtection = byId('onboarding-choose-protection');
  const setupPasscode = byId('onboarding-setup-passcode');
  await acknowledgeNetworkNotice(wallet, chooseProtection + ', ' + setupPasscode);
  await see(wallet, chooseProtection + ', ' + setupPasscode);
  if (await isVisible(wallet, chooseProtection)) await tapButtonLabel(wallet, 'Set up your passcode');
  await see(wallet, setupPasscode);
  await expect(isVisible(wallet, byId('signature-scheme-picker'))).resolves.toBe(false);
  await setPasscode(wallet);
  await tap(wallet, byId('guardian-intro-continue'));
  await tap(wallet, byId('meet-guardian-choose-different'));
  await tap(wallet, '[data-guardian-endpoint=' + JSON.stringify(guardianEndpoint) + ']');
  await tap(wallet, byId('meet-guardian-continue'));
  await tap(wallet, byId('onboarding-confirmation-submit'));
  await dismissTelemetryConsent(wallet, { nextSurface: HOME, timeoutMs: READY_TIMEOUT_MS });
  await see(wallet, HOME);
  const address = await wallet.getAccountAddress();
  await expectGuardian(wallet, guardianEndpoint);
  return address;
}

async function readRecoveryPhrase(wallet: MobileFalconWallet): Promise<string[]> {
  await wallet.navigateHome();
  await tap(wallet, 'button[aria-label="Profile"]');
  await tap(wallet, byId('Settings/RecoveryPhraseButton'));
  await tap(wallet, byId('recovery-phrase-reveal'));
  await see(wallet, byId('reveal-seed-warning'));
  await tapButtonLabel(wallet, 'View');
  await see(wallet, byId('passcode-entry'));
  await enterPasscode(wallet);
  await see(wallet, byId('reveal-seed-review') + ' ' + byId('seed-word-11'));
  const words = await wallet
    .evalJs<
      string[]
    >('return Array.from(document.querySelectorAll("[data-testid^=seed-word-]"), el => el.textContent.trim());')
    .catch(() => {
      throw new Error('Could not read the disposable recovery phrase');
    });
  expect(words.length).toBe(12);
  expect(words.every(word => /^[a-z]+$/.test(word))).toBe(true);
  await tapButtonLabel(wallet, 'Hide Recovery Phrase');
  await wallet.navigateHome();
  return words;
}

async function submitPhrase(wallet: MobileFalconWallet, words: readonly string[]): Promise<void> {
  await see(wallet, byId('import-seed-phrase'));
  const script =
    'var words = ' +
    JSON.stringify(words) +
    '; ' +
    'var value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; ' +
    'words.forEach(function (word, index) { ' +
    'var input = document.getElementById("seed-phrase-input-" + index); ' +
    'value.call(input, word); input.dispatchEvent(new Event("input", { bubbles: true })); }); return true;';
  try {
    if (!(await wallet.evalJs(script))) throw new Error('Phrase entry did not complete');
  } catch {
    throw new Error('Could not enter the disposable recovery phrase');
  }
  await tap(wallet, byId('import-seed-submit'));
}

async function readSwitchDiagnostics(wallet: MobileFalconWallet): Promise<string> {
  const screen = await wallet
    .evalJs(
      `var review = document.querySelector('[data-testid="signature-scheme-review"]');
       var notice = review?.querySelector('[role="status"]')?.textContent || '';
       return { review: !!review, startFailed: notice.includes('could not start'), reviewExpired: notice.includes('has expired'),
         rotation: location.hash.startsWith('#/generating-transaction-full/'),
         passcode: !!document.querySelector('[data-testid="passcode-entry"]') };`
    )
    .catch(() => 'unavailable');
  const rows = await stashAndPoll(
    js => wallet.evalJs(js),
    '__falcon_switch_diagnostics',
    `(${readTransactionRowsInPage.toString()})({dbName:'TridentMain', storeName:'transactions', type:'switch-signature-scheme'})
      .then(rows => (rows || []).map(row => {
        var error = (row.error || '') + ' ' + (row.rawError || '');
        var reason = [
          ['missing-finalizer', /Replacement Wallet keys are unavailable/i],
          ['account-verification', /Could not confirm the signature change|Guardian has not confirmed the replacement/i],
          ['native-key', /hardware|enclave|secure hot|hot key|falcon|biometric/i],
          ['guardian-request', /guardian|cosign/i],
          ['wasm', /wasm|unreachable/i],
          ['fee', /fee|funds|balance/i]
        ].find(entry => entry[1].test(error))?.[0] || (error.trim() ? 'other' : null);
        var stage = /^[a-z-]{1,30}$/.test(row.stage || '') ? row.stage : null;
        return { status: row.status, stage, hasId: !!row.transactionId,
          stagedKeys: Boolean(row.extraInputs?.newHotPublicKey && row.extraInputs?.newColdPublicKey),
          hasSubmitEvidence: !!row.submitEvidence?.length, reason };
      })).catch(() => 'unavailable')`,
    15_000
  ).catch(() => 'unavailable');
  return JSON.stringify({ screen, rows });
}

async function applyFalcon(wallet: MobileFalconWallet, words: readonly string[]): Promise<void> {
  await wallet.navigateHome();
  await tap(wallet, 'button[aria-label="Profile"]');
  await tap(wallet, byId('Settings/CryptographyButton'));
  await tap(wallet, byId('signature-scheme-open'));
  await see(wallet, byId('signature-scheme-picker') + ' input[value="ecdsa"]:checked');
  await expect(
    wallet.evalJs('return document.querySelector(\'input[value="sphincs"]\')?.disabled === true;')
  ).resolves.toBe(true);
  await tap(wallet, 'label:has(input[value="falcon"])');
  await tap(wallet, byId('signature-scheme-review-button'));
  await see(wallet, byId('signature-scheme-review'));
  await see(wallet, byId('signature-scheme-fee-maximum'));
  await tap(wallet, byId('signature-scheme-confirm'));
  await expect
    .poll(
      () =>
        wallet.evalJs(
          'return document.querySelector(\'[data-testid="import-seed-submit"]\') ? "phrase" : ' +
            'Array.from(document.querySelectorAll("button")).some(el => el.textContent.trim() === "Back to homepage") ' +
            '? "receipt" : null;'
        ),
      { timeout: TRANSACTION_TIMEOUT_MS, message: 'Authorization or confirmed Falcon receipt' }
    )
    .not.toBeNull()
    .catch(async () => {
      throw new Error(
        'Falcon switch did not reach authorization or its receipt. ' + (await readSwitchDiagnostics(wallet))
      );
    });
  if (await isVisible(wallet, byId('import-seed-submit'))) await submitPhrase(wallet, words);
  await tapButtonLabel(wallet, 'Back to homepage', TRANSACTION_TIMEOUT_MS);
  await see(wallet, PQ_BADGE);
}

async function restoreWallet(wallet: MobileFalconWallet, words: readonly string[]): Promise<string> {
  await tap(wallet, byId('onboarding-recover-account'));
  const importType = byId('import-type-seed-phrase');
  await acknowledgeNetworkNotice(wallet, importType);
  await tap(wallet, importType);
  await submitPhrase(wallet, words);
  const protection = byId('onboarding-setup-passcode');
  const recovery = byId('import-recovery-method');
  await see(wallet, protection + ', ' + recovery);
  if (await isVisible(wallet, protection)) await setPasscode(wallet);
  await see(wallet, byId('guardian-detected'));
  await tap(wallet, byId('recovery-method-continue'));
  const role = byId('device-role-main');
  const confirmation = byId('onboarding-confirmation-submit');
  await see(wallet, role + ', ' + confirmation);
  if (await isVisible(wallet, role)) {
    await tap(wallet, role);
    await tap(wallet, byId('device-role-continue'));
  }
  await tap(wallet, confirmation);
  // A seed restore replaces the everyday key before the wallet is operable again.
  await expect
    .poll(
      async () =>
        wallet.evalJs(
          'var account = window.__TEST_STORE__?.getState().currentAccount; ' +
            'return Boolean(account?.hotPublicKey && !account.requiresHotKeyRotation);'
        ),
      { timeout: TRANSACTION_TIMEOUT_MS, message: 'Restored Wallet finalizes the new everyday key' }
    )
    .toBe(true);
  await dismissTelemetryConsent(wallet, { nextSurface: HOME, timeoutMs: READY_TIMEOUT_MS });
  await see(wallet, PQ_BADGE);
  return wallet.getAccountAddress();
}

const recipientScript = [
  'import { AccountId, Address, NetworkId } from "@miden-sdk/miden-sdk";',
  'const network = process.argv[2];',
  'const id = network === "localhost" ? NetworkId.custom("mlcl") :',
  '  network === "devnet" ? NetworkId.devnet() : NetworkId.testnet();',
  'console.log(Address.fromAccountId(AccountId.fromHex(process.argv[1])).toBech32(id));'
].join('\n');

export async function runFalconSignatureRelease({
  walletA,
  walletB,
  envConfig,
  midenCli
}: {
  walletA: MobileFalconWallet;
  walletB: MobileFalconWallet;
  envConfig: EnvironmentConfig;
  midenCli: MidenCli;
}): Promise<void> {
  const expectedGuardian = process.env.E2E_FALCON_GUARDIAN_URL;
  if (!expectedGuardian || envConfig.name === 'mainnet') {
    throw new Error('The Falcon release journey requires its explicitly qualified non-mainnet Guardian');
  }
  const guardian = new URL(expectedGuardian);
  if (
    guardian.username ||
    guardian.password ||
    (envConfig.name === 'localhost' ? expectedGuardian !== envConfig.guardianUrl : guardian.protocol !== 'https:')
  ) {
    throw new Error('The Falcon release Guardian URL does not match the test network profile');
  }
  const address = await test.step('Create a fresh ECDSA Wallet through onboarding', () =>
    createWallet(walletA, expectedGuardian));
  const words = await test.step('Record the disposable recovery phrase', () => readRecoveryPhrase(walletA));
  await midenCli.init();
  const faucetId = await midenCli.createFaucet();
  const faucetAddress = (
    await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '--eval', recipientScript, faucetId, envConfig.name],
      { timeout: 15_000 }
    )
  ).stdout.trim();
  await midenCli.mint(faucetId, address, 100_000_000_000, 'public');
  await walletA.claimAllNotes(TRANSACTION_TIMEOUT_MS, [faucetId]);
  const ecdsa = await walletA.getGuardianAuthInfo(address);
  expect(ecdsa.error).toBeUndefined();
  expect(ecdsa.signerSchemes).toEqual(['ecdsa', 'ecdsa']);
  expect(ecdsa.guardianScheme).toBe('ecdsa');
  expect(isGuardianKeyCommitment(ecdsa.guardianCommitment)).toBe(true);
  const initial = await nodeAccount(envConfig.rpcUrl, address);
  expect(initial.isPrivate).toBe(true);

  async function readMixedPolicy(wallet: MobileFalconWallet): Promise<void> {
    await expect
      .poll(
        async () => {
          const policy = await wallet.getGuardianAuthInfo(address);
          return {
            ...policy,
            error: policy.error,
            replacesBothKeys:
              policy.signerCommitments.length === 2 &&
              policy.signerCommitments.every(commitment => !ecdsa.signerCommitments.includes(commitment))
          };
        },
        { timeout: READY_TIMEOUT_MS }
      )
      .toMatchObject({
        error: undefined,
        signerSchemes: ['falcon', 'falcon'],
        guardianScheme: 'ecdsa',
        guardianCommitment: ecdsa.guardianCommitment,
        procedureThresholds: ecdsa.procedureThresholds,
        replacesBothKeys: true
      });
  }

  async function spend(wallet: MobileFalconWallet): Promise<void> {
    const before = await nodeAccount(envConfig.rpcUrl, address);
    const tokenBalance = await wallet.getBalance('TST');
    expect(tokenBalance).toBeGreaterThanOrEqual(1);
    await wallet.sendTokens({ recipientAddress: faucetAddress, amount: '1', tokenSymbol: 'TST', isPrivate: false });
    await expect
      .poll(async () => (await nodeAccount(envConfig.rpcUrl, address, 1)).commitment, {
        timeout: TRANSACTION_TIMEOUT_MS
      })
      .not.toBe(before.commitment);
    await expect.poll(() => wallet.getBalance('TST'), { timeout: READY_TIMEOUT_MS }).toBe(tokenBalance - 1);
  }

  await test.step('Switch both Wallet keys and keep the ECDSA Guardian at the same address', async () => {
    await applyFalcon(walletA, words);
    expect(await walletA.getAccountAddress()).toBe(address);
    await readMixedPolicy(walletA);
    await expect
      .poll(async () => (await nodeAccount(envConfig.rpcUrl, address, 1)).commitment, {
        timeout: READY_TIMEOUT_MS
      })
      .not.toBe(initial.commitment);
  });

  await test.step('Prove and confirm a Falcon spend', () => spend(walletA));

  await test.step('Reload the Wallet and verify the Falcon badge and policy', async () => {
    await walletA.evalJs(
      'window.__FALCON_RELEASE_PRE_RELOAD__ = true; setTimeout(function () { location.reload(); }, 0); return null;'
    );
    await expect
      .poll(() => walletA.evalJs('return window.__FALCON_RELEASE_PRE_RELOAD__ !== true;'), {
        timeout: READY_TIMEOUT_MS
      })
      .toBe(true);
    await see(walletA, HOME + ', ' + byId('unlock-passcode'));
    if (await isVisible(walletA, byId('unlock-passcode'))) await walletA.unlockWallet(PASSCODE);
    await walletA.navigateHome();
    await see(walletA, PQ_BADGE);
    await readMixedPolicy(walletA);
  });

  await test.step('Recover the same address on a fresh mobile Wallet and confirm a new Falcon spend', async () => {
    expect(await restoreWallet(walletB, words)).toBe(address);
    await expectGuardian(walletB, expectedGuardian);
    await readMixedPolicy(walletB);
    await spend(walletB);
  });
}
