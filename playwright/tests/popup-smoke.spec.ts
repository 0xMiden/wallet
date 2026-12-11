import type { BrowserContext } from '@playwright/test';

import { openImportTypeScreen } from '../e2e/helpers/onboarding-entry';
import { passImportConfirmation } from '../e2e/helpers/onboarding-confirmation';
import { dismissTelemetryConsent } from '../e2e/helpers/telemetry-consent';
import { expect, test } from '../fixtures/extension';

test.describe.configure({ mode: 'serial' });

/**
 * Console errors that are noise in the extension build and are not wallet
 * regressions:
 *  - The wallet-connect / AppKit dependency chain (pulled in for the bridge
 *    flows) probes for an inline script and for Coinbase's COOP header. Neither
 *    path is reachable from the extension fullpage, and MV3's CSP blocking the
 *    inline script is the intended behaviour, not a failure.
 */
const IGNORED_CONSOLE_ERRORS = [
  /Executing inline script violates the following Content Security Policy directive/i,
  // Emitted as either "Coinbase Wallet SDK" or "Base Account SDK" depending on
  // the resolved SDK version.
  /SDK requires the Cross-Origin-Opener-Policy header/i
];

const isIgnoredConsoleError = (text: string) => IGNORED_CONSOLE_ERRORS.some(pattern => pattern.test(text));

// Only known static routes are safe to print: never log extension IDs, query values or dynamic paths.
const safeRequestLocation = (rawUrl: string) => {
  try {
    const url = new URL(rawUrl);
    const origin =
      url.protocol === 'chrome-extension:'
        ? 'chrome-extension://[id]'
        : url.origin === 'http://127.0.0.1:8551'
          ? url.origin
          : '[other-origin]';
    const path = [
      '/fullpage.html',
      '/healthz',
      '/v1/eligibility',
      '/_fixture/config',
      '/_fixture/response',
      '/mainnet.json',
      '/testnet.json',
      '/devnet.json',
      '/localnet.json'
    ].includes(url.pathname)
      ? url.pathname
      : '/[other-path]';
    return `${origin}${path}`;
  } catch {
    return '[unavailable]';
  }
};

/**
 * `OpenSidePanel.tsx`'s root, and the only unambiguous hook for the side-panel
 * handoff screen: its "Your Wallet is ready!" title and its "Open wallet" button
 * are both rendered verbatim by `Confirmation.tsx` too, so neither of those on
 * its own can tell "handed off" apart from "still on the confirmation screen".
 */
const HANDOFF_SELECTOR = '[data-testid="finish-side-panel"]';

const openSeedPhraseImport = async (extensionContext: BrowserContext, extensionId: string) => {
  const page = await extensionContext.newPage();
  await page.goto(`chrome-extension://${extensionId}/fullpage.html`, { waitUntil: 'domcontentloaded' });

  await openImportTypeScreen(page);
  await page.getByTestId('import-type-seed-phrase').click();
  const seedForm = page.getByTestId('import-seed-phrase');
  await seedForm.waitFor({ timeout: 15000 });
  return { page, seedForm };
};

test.describe('Fullpage UI', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Extension UI only runs in Chromium');

  test('loads UI without console errors', async ({ extensionContext, extensionId }) => {
    const fullpageUrl = `chrome-extension://${extensionId}/fullpage.html`;
    const errors: string[] = [];
    const missing: string[] = [];
    const failedResponses: string[] = [];
    const errorSources: string[] = [];
    const startedAt = Date.now();
    expect(safeRequestLocation('https://user:private@untrusted.example/note/private?token=private')).toBe(
      '[other-origin]/[other-path]'
    );
    expect(safeRequestLocation('http://127.0.0.1:8551/v1/eligibility?network=testnet')).toBe(
      'http://127.0.0.1:8551/v1/eligibility'
    );

    extensionContext.on('page', page => {
      page.on('response', response => {
        const status = response.status();
        if (status < 400) return;
        const requestUrl = new URL(response.url());
        const host = requestUrl.hostname;
        const serviceLabels: ReadonlyArray<readonly [string, string]> = [
          ['walletconnect.org', 'WalletConnect'],
          ['walletconnect.com', 'WalletConnect'],
          ['reown.com', 'Reown'],
          ['coingecko.com', 'CoinGecko'],
          ['hyperliquid.xyz', 'Hyperliquid'],
          ['hyperliquid-testnet.xyz', 'Hyperliquid testnet'],
          ['miden.xyz', 'Miden public services'],
          ['miden.io', 'Miden public services'],
          ['0xmiden.github.io', 'Miden public static files'],
          ['aptabase.com', 'Aptabase'],
          ['gateway.fm', 'Gateway'],
          ['chaindefuser.com', 'NEAR Intents'],
          ['getpara.com', 'Para'],
          ['epochprotocol.xyz', 'Epoch'],
          ['googleapis.com', 'Google APIs']
        ];
        const service = serviceLabels.find(([suffix]) => host === suffix || host.endsWith('.' + suffix))?.[1];
        const epochRoute = ['/pools', '/positions', '/vaults', '/metadata', '/chains', '/tokens', '/config'].includes(
          requestUrl.pathname
        )
          ? requestUrl.pathname
          : '/[other-route]';
        const epochHost =
          host === 'positions-testnet-dev.epochprotocol.xyz'
            ? 'testnet positions'
            : host === 'testnet-dev.epochprotocol.xyz'
              ? 'testnet allocator'
              : 'other public Epoch service';
        const expectedMockMarket =
          requestUrl.searchParams.get('chainId') === '11155111' &&
          requestUrl.searchParams.get('underlyings')?.toLowerCase() === '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69';
        const location =
          service === 'Epoch'
            ? `Epoch ${epochHost}${epochRoute} mockMarket=${expectedMockMarket}`
            : (service ?? safeRequestLocation(response.url()));
        if (status === 404 && missing.length < 8) missing.push(location);
        if (failedResponses.length < 8) {
          const request = response.request();
          failedResponses.push(
            `${Date.now() - startedAt}ms ${status} ${request.method()} ${request.resourceType()} ${location}`
          );
        }
      });
      page.on('console', message => {
        if (message.type() === 'error' && !isIgnoredConsoleError(message.text())) {
          errors.push(message.text());
          if (errorSources.length < 8) {
            const source = message.location();
            errorSources.push(`${Date.now() - startedAt}ms ${safeRequestLocation(source.url)}:${source.lineNumber}`);
          }
        }
      });
    });

    const page = await extensionContext.newPage();
    await page.goto(fullpageUrl, { waitUntil: 'domcontentloaded' });

    await expect(page).toHaveTitle('Miden Wallet');
    // Wait for React to render content into #root (not just for #root to exist)
    await page.waitForSelector('#root > *', { timeout: 30000 });

    expect(
      errors,
      `Missing request paths: ${JSON.stringify(missing)}; HTTP failures: ${JSON.stringify(failedResponses)}; console sources: ${JSON.stringify(errorSources)}`
    ).toHaveLength(0);
  });

  // SKIPPED for the v0 UI: the create flow is now Guardian-mandatory (no "Fully
  // Private" option), so a wallet can't be created in this smoke build without a
  // live guardian backend. The create → "Open wallet" → side-panel handoff path
  // is covered by the blockchain E2E harness (which uses the onboarding bypass).
  test.skip('onboarding create flow completes and hands off to the side panel', async ({
    extensionContext,
    extensionId
  }) => {
    const fullpageUrl = `chrome-extension://${extensionId}/fullpage.html`;
    const page = await extensionContext.newPage();

    await page.goto(fullpageUrl, { waitUntil: 'domcontentloaded' });

    const welcome = page.getByTestId('onboarding-welcome');
    await welcome.waitFor({ timeout: 30000 });
    if (page.isClosed()) {
      throw new Error('Page closed before onboarding');
    }
    await welcome.getByRole('button', { name: /create a new wallet/i }).click();

    await page.getByText(/back up your wallet/i).waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: /show/i }).click();

    // Extract the first and last words from the seed phrase display
    // The structure is: article > label (Chip) > label > [p (index), p (word)]
    // We get all the word paragraphs (second p in each inner label)
    const seedWords = await page.$$eval('article > label > label > p:last-child', paragraphs =>
      paragraphs.map(p => p.textContent?.trim() || '')
    );
    const firstWord = seedWords[0];
    const lastWord = seedWords[11];

    if (!firstWord || !lastWord) {
      throw new Error('Failed to read first/last seed words from backup screen');
    }

    await page.getByRole('button', { name: /continue/i }).click();

    await page.getByTestId('verify-seed-phrase').waitFor({ timeout: 15000 });

    // Select the correct words (first and last) and continue
    const verifyContainer = page.getByTestId('verify-seed-phrase');
    // Click the buttons containing the words (the word is inside a Chip/label inside a button)
    await verifyContainer.locator(`button:has-text("${firstWord}")`).first().click();
    await verifyContainer.locator(`button:has-text("${lastWord}")`).first().click();
    await verifyContainer.getByRole('button', { name: /continue/i }).click();

    // Set password
    await expect(page).toHaveURL(/create-password/);
    await page.locator('input[placeholder="Enter password"]').first().fill('Password123!');
    await page.locator('input[placeholder="Enter password again"]').first().fill('Password123!');
    await page.getByRole('button', { name: /continue/i }).click();

    // Recovery method step — pick "Fully Private" to avoid the guardian backend.
    await page.getByRole('heading', { name: /set up account recovery/i }).waitFor({ timeout: 15000 });
    await page
      .getByText(/fully private/i)
      .first()
      .click();
    await page.getByRole('button', { name: /continue/i }).click();

    // New-wallet onboarding hands the wallet off to the Chrome side panel: the
    // wallet is created in the background ("Creating your wallet…"), then once
    // it's ready an "Open wallet" CTA appears. Clicking it opens the side panel
    // (a separate context) and closes this tab, so we assert the ready handoff
    // screen here rather than driving the side panel. The "Open wallet" button
    // is gated on the store reaching Ready, so seeing it confirms the wallet was
    // created and is functional. Recovery/import completes the same way (#428) —
    // see the import flow test below.
    //
    // The consent prompt sits between creation and the handoff for a profile
    // that has never answered it, and creation runs for as long as it runs —
    // hence the race rather than a bare wait. See `dismissTelemetryConsent`.
    const handoff = page.locator(HANDOFF_SELECTOR);
    await dismissTelemetryConsent(page, { nextSurface: HANDOFF_SELECTOR, timeoutMs: 30000 });

    await expect(handoff).toBeVisible({ timeout: 30000 });
    // Both of these are now scoped to the handoff container, so they can no
    // longer be satisfied by the screen this test has just left.
    await expect(handoff.getByText(/your wallet is ready/i)).toBeVisible({ timeout: 30000 });
    await expect(handoff.getByRole('button', { name: /open wallet/i })).toBeVisible({ timeout: 30000 });
  });

  test('onboarding import flow completes and hands off to the side panel', async ({
    extensionContext,
    extensionId
  }) => {
    const { page } = await openSeedPhraseImport(extensionContext, extensionId);

    const words = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'.split(
      ' '
    );
    for (let i = 0; i < words.length; i++) {
      await page.locator(`#seed-phrase-input-${i}`).fill(words[i]!);
    }
    await page.getByRole('button', { name: /continue/i }).click();

    await expect(page).toHaveURL(/create-password/);
    await page.locator('input[placeholder="Enter password"]').first().fill('Password123!');
    await page.locator('input[placeholder="Enter password again"]').first().fill('Password123!');
    await page.getByRole('button', { name: /continue/i }).click();

    // Import-recovery-method step — pick "Import public account".
    await page.getByTestId('import-recovery-method').waitFor({ timeout: 15000 });
    await page.getByText(/import public account/i).click();
    // A public import creates an account when none exists, so it waits for the reused-phrase acknowledgement.
    await page.getByTestId('reused-phrase-acknowledge').click();
    await page.getByRole('button', { name: /continue/i }).click();

    // Complete onboarding. Recovery hands off to the Chrome side panel just like
    // first-run create (#428), and registers as soon as Confirmation appears, so
    // there is no tap (#1097): the wallet becomes Ready in the background and the
    // "Open wallet" handoff screen appears (rather than the classic in-tab
    // Explore page). The in-tab path still applies to non-extension builds and builds
    // with MIDEN_E2E_DISABLE_SIDEPANEL, and is covered by the Welcome/ForgotPassword
    // unit tests. The helper fails if a Confirmation button, or the Retry of a failed
    // auto-register, shows instead.
    await passImportConfirmation(page, 30000);

    // …by way of the one-time telemetry consent prompt, which this profile has
    // never answered. Raced against the handoff screen because the helper returns
    // on whichever of the two showed first; see `dismissTelemetryConsent`.
    const handoff = page.locator(HANDOFF_SELECTOR);
    await dismissTelemetryConsent(page, { nextSurface: HANDOFF_SELECTOR, timeoutMs: 30000 });

    await expect(handoff).toBeVisible({ timeout: 30000 });
    // Scoped to the handoff container, which is what the two assertions below
    // were missing: unscoped they match the confirmation screen as well, and
    // cannot tell "handed off" from "never left". That is exactly what happened
    // when the consent screen was inserted — the text assertion passed on the
    // confirmation screen while the button assertion failed.
    await expect(handoff.getByText(/your wallet is ready/i)).toBeVisible({ timeout: 30000 });
    await expect(handoff.getByRole('button', { name: /open wallet/i })).toBeVisible({ timeout: 30000 });
  });

  test('import seed phrase enforces valid words before continue', async ({ extensionContext, extensionId }) => {
    const { page, seedForm } = await openSeedPhraseImport(extensionContext, extensionId);

    const continueButton = page.getByRole('button', { name: /continue/i });
    await seedForm.locator('#seed-phrase-input-0').fill('notaword');
    await expect(continueButton).toBeDisabled();

    const words = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'.split(
      ' '
    );
    for (let i = 0; i < words.length; i++) {
      await seedForm.locator(`#seed-phrase-input-${i}`).fill(words[i]!);
    }

    await expect(continueButton).toBeEnabled();
  });

  test('import seed phrase: Enter moves to the next word, and on the last word focus stays (desktop)', async ({
    extensionContext,
    extensionId
  }) => {
    const { seedForm } = await openSeedPhraseImport(extensionContext, extensionId);

    const first = seedForm.locator('#seed-phrase-input-0');
    await first.fill('abandon');
    await first.press('Enter');
    await expect(seedForm.locator('#seed-phrase-input-1')).toBeFocused();

    // The extension is a desktop surface: there is no soft keyboard for Done to dismiss, so
    // Enter on the last word keeps focus there instead of blurring to body.
    const last = seedForm.locator('#seed-phrase-input-11');
    await last.fill('about');
    await last.press('Enter');
    await expect(last).toBeFocused();
  });

  test('send flow renders and stays disabled without inputs', async ({ extensionContext, extensionId }) => {
    const fullpageUrl = `chrome-extension://${extensionId}/fullpage.html`;
    const page = await extensionContext.newPage();

    await page.goto(fullpageUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#root > *', { timeout: 30000 });

    await page.goto(`${fullpageUrl}#/send`, { waitUntil: 'domcontentloaded' });
    const sendFlow = page.getByTestId('send-flow');
    const sendVisible = await sendFlow.isVisible().catch(() => false);

    if (sendVisible) {
      const continueButtons = await sendFlow.getByRole('button', { name: /continue/i }).all();
      if (continueButtons.length > 0) {
        const disabledStates = await Promise.all(continueButtons.map(btn => btn.isDisabled()));
        expect(disabledStates.some(Boolean)).toBeTruthy();
      }
    } else {
      await expect(page.getByTestId('onboarding-welcome')).toBeVisible({ timeout: 10000 });
    }
  });

  test('receive page shows address and upload affordance', async ({ extensionContext, extensionId }) => {
    const fullpageUrl = `chrome-extension://${extensionId}/fullpage.html`;
    const page = await extensionContext.newPage();

    await page.goto(fullpageUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#root > *', { timeout: 30000 });

    await page.goto(`${fullpageUrl}#/receive`, { waitUntil: 'domcontentloaded' });

    const receiveContainer = page.getByTestId('receive-page');
    const receiveVisible = await receiveContainer.isVisible().catch(() => false);

    if (receiveVisible) {
      await expect(page.getByText(/your address/i)).toBeVisible();
      await expect(page.getByRole('button', { name: /upload/i })).toBeVisible();
    } else {
      await expect(page.getByTestId('onboarding-welcome')).toBeVisible({ timeout: 10000 });
    }
  });
});
