import { expect, type Locator, type Page } from '@playwright/test';
import type { Address, Hash } from 'viem';

import { readTransactionRows, type TransactionRowSnapshot } from './history';

/**
 * UI steps of the Deposit page's deposit-address form (`DepositFlow`, `AddressDepositScreen`), by test id only.
 *
 * The page opens in the side panel entry, never in `fullpage.html`: on the extension's full page, `/bridge/deposit`
 * renders the Command bridge (`PageRouter`, `ctx.command`), not the Deposit page.
 */

const STEP_TIMEOUT_MS = 60_000;
/**
 * The time from the funding receipt to a mined relay transaction on Sepolia. The address step reads
 * `GET /v1/account` every 10 s; the start then prices the exact fee and signs, and the relay waits
 * for its own transaction to be mined (a Sepolia block is 12 s, and a block can be late).
 */
export const ARRIVAL_TIMEOUT_MS = 600_000;

/** The wallet parts that the steps use. Both wallet page classes of the two-wallet fixture have them. */
export interface DepositWallet {
  page: Page;
  extensionId: string;
}

/** A new tab of the wallet's browser on `hash` in the side panel entry. */
export async function openSidePanelPage(wallet: DepositWallet, hash: string): Promise<Page> {
  const page = await wallet.page.context().newPage();
  await page.goto(`chrome-extension://${wallet.extensionId}/sidepanel.html#${hash}`, { waitUntil: 'domcontentloaded' });
  await page.bringToFront();
  return page;
}

/** The Deposit page (`/bridge/deposit`) in a new side panel tab. */
export function openDepositPage(wallet: DepositWallet): Promise<Page> {
  return openSidePanelPage(wallet, '/bridge/deposit');
}

/** The relay must allow the wallet's origin, or every relay request is refused before the suite asserts anything. */
export function expectRelayOrigin(wallet: DepositWallet, allowedOrigin: string): void {
  expect(
    `chrome-extension://${wallet.extensionId}`,
    'the extension id differs from the one computed before launch, so the relay refuses the wallet origin'
  ).toBe(allowedOrigin);
}

/**
 * The current account's deposit address (`relayEvmAddress`), from the E2E store hook. A page that just opened has an
 * empty store until the backend state arrives, so this waits for the address and does not read the store only once.
 */
export async function relayAddressOf(page: Page): Promise<Address> {
  let value: string | false;
  try {
    const handle = await page.waitForFunction(
      () => {
        // The store hook is a function that carries `getState`, not a plain object.
        const store: unknown = Reflect.get(window, '__TEST_STORE__');
        if (typeof store !== 'function') return false;
        const getState: unknown = Reflect.get(store, 'getState');
        if (typeof getState !== 'function') return false;
        const state: unknown = getState.call(store);
        const account: unknown =
          typeof state === 'object' && state !== null ? Reflect.get(state, 'currentAccount') : undefined;
        const address: unknown =
          typeof account === 'object' && account !== null ? Reflect.get(account, 'relayEvmAddress') : undefined;
        return typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address) ? address : false;
      },
      undefined,
      { timeout: STEP_TIMEOUT_MS }
    );
    value = await handle.jsonValue();
  } catch (error) {
    throw new Error(
      `The current account showed no relay deposit address (relayEvmAddress) in ${STEP_TIMEOUT_MS / 1000} seconds`,
      { cause: error }
    );
  }
  if (value === false) throw new Error('The current account has no relay deposit address (relayEvmAddress)');
  return `0x${value.slice(2).toLowerCase()}`;
}

/** The two Deposit forms, as the page renders them. */
export type DepositForm = 'deposit-address' | 'connect-wallet';

/** The root of the form that the page shows: `DepositFlow` (its relay flow or its unavailable notice) or the walkthrough. */
function formLocator(page: Page, form: DepositForm): Locator {
  switch (form) {
    case 'deposit-address':
      return page.getByTestId(/^deposit-(relay-flow|unavailable)$/);
    case 'connect-wallet':
      return page.getByTestId('bridge-connect-wallet');
  }
}

/** The page shows `form` and not the other one. */
export async function expectDepositForm(page: Page, form: DepositForm): Promise<void> {
  const other: DepositForm = form === 'deposit-address' ? 'connect-wallet' : 'deposit-address';
  await expect(formLocator(page, form).first()).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await expect(formLocator(page, other)).toHaveCount(0);
}

/** Pick the token choice `choiceId` (`<chainId>:<depositTokenKey>`, for example `11155111:EPOCH_USDC`). */
export async function chooseDepositToken(page: Page, choiceId: string): Promise<void> {
  await expect(page.getByTestId('deposit-relay-flow')).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await page.getByTestId('deposit-token-selector').click({ timeout: STEP_TIMEOUT_MS });
  const sheet = page.getByTestId('deposit-token-sheet');
  await expect(sheet).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await sheet.getByTestId(`deposit-token-${choiceId}`).click({ timeout: STEP_TIMEOUT_MS });
  await expect(sheet).toBeHidden({ timeout: STEP_TIMEOUT_MS });
}

/** The time that one more entry of the amount waits for its quote. */
const QUOTE_ATTEMPT_TIMEOUT_MS = 30_000;
/** The amount input waits this long before it asks for a quote, so a cleared input needs this time to be seen. */
const AMOUNT_SETTLE_MS = 2_000;

/**
 * Type `amount` until the Review button is enabled. With `attempts` above 1, an entry whose quote does not come is
 * cleared and typed again: the wallet asks for a new quote only when the amount changes. The last entry waits the
 * full step time and fails the test when the button stays disabled.
 *
 * More than one attempt is for a route whose quote comes from an external test service that can fail its first
 * requests after an idle time (the Epoch testnet allocator: "Miden faucet ID ... could not be resolved", then "A
 * quote isn't available", then normal answers). Each entry that failed goes to the log.
 */
async function typeAmountUntilReviewOpens(page: Page, amount: string, attempts: number): Promise<void> {
  const input = page.getByTestId('deposit-amount-input');
  const review = page.getByTestId('deposit-amount-review');
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    await input.fill(amount);
    const opened = await expect(review)
      .toBeEnabled({ timeout: QUOTE_ATTEMPT_TIMEOUT_MS })
      .then(
        () => true,
        () => false
      );
    if (opened) return;
    console.log(`[deposit-address] Amount entry ${attempt} of ${attempts} got no quote; typing the amount again`);
    await input.fill('');
    // The page must see the empty input before the next entry, or the amount does not change for it.
    await page.waitForTimeout(AMOUNT_SETTLE_MS);
  }
  await input.fill(amount);
  // The relay fee estimate must answer before the review opens in `deduct` mode.
  await expect(review).toBeEnabled({ timeout: STEP_TIMEOUT_MS });
}

/**
 * Type `amount`, open the review, and slide to show the address. Ends on the address step, waiting for funds.
 * `quoteAttempts` is how many times the amount is typed before a missing quote fails the test (the default is 1).
 */
export async function reviewAndShowAddress(page: Page, amount: string, quoteAttempts = 1): Promise<void> {
  await typeAmountUntilReviewOpens(page, amount, quoteAttempts);
  const review = page.getByTestId('deposit-amount-review');
  await review.click();
  // `deduct` mode: the review names the relay fee (an estimate before the funds arrive).
  await expect(page.getByTestId(/^deposit-review-relay-fee(-estimate)?$/).first()).toBeVisible({
    timeout: STEP_TIMEOUT_MS
  });
  const knob = page.getByTestId('deposit-review-slide-knob');
  await expect(knob).toBeEnabled({ timeout: STEP_TIMEOUT_MS });
  // Enter on the knob is the keyboard path of `SlideToConfirm`: it confirms as a full slide does.
  await knob.focus();
  await knob.press('Enter');
  await expect(page.getByTestId('deposit-address-waiting')).toBeVisible({ timeout: STEP_TIMEOUT_MS });
}

/** A `bridged-receive` row's tracking fields that the relay specs read. */
export interface RelayedReceive {
  id: string;
  phase?: string;
  evmTxHash?: string;
  relayJobId?: string;
  error?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function relayedReceiveOf(row: TransactionRowSnapshot): RelayedReceive {
  const inputs = row.extraInputs ?? {};
  const job = inputs.relayJob;
  const jobId = typeof job === 'object' && job !== null && !Array.isArray(job) ? text(job.id) : undefined;
  return {
    id: row.id,
    phase: text(inputs.phase),
    evmTxHash: text(inputs.evmTxHash),
    relayJobId: jobId,
    error: text(inputs.error) ?? row.error
  };
}

/** The `bridged-receive` rows that carry a relay job, oldest first. */
export async function readRelayedReceives(page: Page): Promise<RelayedReceive[]> {
  return (await readTransactionRows(page))
    .filter(row => row.type === 'bridged-receive')
    .map(relayedReceiveOf)
    .filter(row => row.relayJobId !== undefined);
}

/** Wait until exactly one relayed `bridged-receive` row exists and `done` holds for it; return it. */
export async function waitForRelayedReceive(
  page: Page,
  done: (row: RelayedReceive) => boolean,
  timeoutMs: number
): Promise<RelayedReceive> {
  let found: RelayedReceive | undefined;
  await expect
    .poll(
      async () => {
        const rows = await readRelayedReceives(page);
        found = rows.length === 1 ? rows[0] : undefined;
        if (found?.phase === 'failed') throw new Error(`The relayed deposit failed: ${found.error ?? 'no reason'}`);
        return found !== undefined && done(found);
      },
      { timeout: timeoutMs, intervals: [2_000] }
    )
    .toBe(true);
  if (found === undefined) throw new Error('No relayed bridged-receive row');
  return found;
}

/** One relay job, as `GET /v1/relay/{id}` answers it (`lib/evm-relay/parse.ts`, `parseRelayJob`). */
export interface RelayJobAnswer {
  id: Hash;
  state: string;
  txHash: Hash;
}

function isHash(value: unknown): value is Hash {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

/** Read the relay job `id` once from the local Worker, with the wallet's origin. */
export async function readRelayJob(
  relayBaseUrl: string,
  origin: string,
  chainId: number,
  id: string
): Promise<RelayJobAnswer> {
  const response = await fetch(`${relayBaseUrl}/v1/relay/${id}?chainId=${chainId}`, {
    headers: { origin },
    signal: AbortSignal.timeout(10_000)
  });
  const body: unknown = await response.json();
  if (!response.ok || typeof body !== 'object' || body === null) {
    throw new Error(`GET /v1/relay/${id} answered ${response.status}: ${JSON.stringify(body)}`);
  }
  const jobId: unknown = Reflect.get(body, 'id');
  const state: unknown = Reflect.get(body, 'state');
  const txHash: unknown = Reflect.get(body, 'txHash');
  if (!isHash(jobId) || typeof state !== 'string' || !isHash(txHash)) {
    throw new Error(`GET /v1/relay/${id} is not a relay job: ${JSON.stringify(body)}`);
  }
  return { id: jobId, state, txHash };
}

/** Set the Advanced Settings row "Deposit without connecting a wallet" to `on`, in a side panel tab. */
export async function setDepositWithoutWallet(wallet: DepositWallet, on: boolean): Promise<void> {
  const page = await openSidePanelPage(wallet, '/settings/advanced-settings');
  try {
    const row = page.getByTestId('advanced-deposit-without-wallet');
    await expect(row).toBeVisible({ timeout: STEP_TIMEOUT_MS });
    if ((await row.getAttribute('aria-pressed')) !== String(on)) await row.click();
    await expect(row).toHaveAttribute('aria-pressed', String(on));
  } finally {
    await page.close();
  }
}

/** The Advanced Settings page shows no deposit-mode row. */
export async function expectNoDepositModeRow(wallet: DepositWallet): Promise<void> {
  const page = await openSidePanelPage(wallet, '/settings/advanced-settings');
  try {
    await expect(page.getByTestId('advanced-settings')).toBeVisible({ timeout: STEP_TIMEOUT_MS });
    await expect(page.getByTestId('advanced-deposit-without-wallet')).toHaveCount(0);
  } finally {
    await page.close();
  }
}
