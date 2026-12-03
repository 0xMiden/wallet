import { type BrowserContext, expect, type Locator, type Page } from '@playwright/test';
import type { Address, Hash } from 'viem';

import { readTransactionRows, type TransactionRowSnapshot } from './history';
import { readErc20Balance } from './relay-evm-doubles';

/**
 * UI steps of the Deposit page's deposit-address form (`DepositFlow`, `AddressDepositScreen`), by test id only.
 *
 * The page opens in the side panel entry, never in `fullpage.html`: on the extension's full page, `/bridge/deposit`
 * renders the Command bridge (`PageRouter`, `ctx.command`), not the Deposit page.
 */

const STEP_TIMEOUT_MS = 60_000;
/** The address step reads `GET /v1/account` every 10 s; the start then prices the exact fee and signs. */
export const ARRIVAL_TIMEOUT_MS = 180_000;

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

const BINANCE_API = 'https://data-api.binance.vision/api/v3/';
const PRICE_HEADERS = {
  'access-control-allow-origin': '*',
  'cross-origin-resource-policy': 'cross-origin',
  'content-type': 'application/json'
};

/**
 * Answer the wallet's market price reads in the page realms of `context` from `prices` (USD per whole unit, keyed by
 * asset: `ETH`, `USDC`, `USDT`), in the Binance shape that `lib/prices/binance.ts` reads, and refuse the Kraken
 * fallback. The relay fee in `deduct` mode is valued with these prices (`lib/evm-relay/fee-price.ts`). This is a
 * route of the test's browser, as `playwright/tests/home-network-naming.spec.ts` does: no build switch is involved.
 */
export async function routeFakeMarketPrices(
  context: BrowserContext,
  prices: Readonly<Record<string, string>>
): Promise<void> {
  const usd = (asset: string): string => prices[asset] ?? '1';
  const markets = Object.keys(prices)
    .filter(asset => asset !== 'USDT' && asset !== 'USDC')
    .map(asset => ({ symbol: `${asset}USDT`, status: 'TRADING', baseAsset: asset, quoteAsset: 'USDT' }));
  const tickers = [
    { symbol: 'USDTUSD', lastPrice: usd('USDT'), priceChange: '0' },
    { symbol: 'USDCUSD', lastPrice: usd('USDC'), priceChange: '0' },
    ...markets.map(market => ({ symbol: market.symbol, lastPrice: usd(market.baseAsset), priceChange: '0' }))
  ];
  await context.route(`${BINANCE_API}**`, async route => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/api/v3/exchangeInfo':
        await route.fulfill({ status: 200, headers: PRICE_HEADERS, body: JSON.stringify({ symbols: markets }) });
        return;
      case '/api/v3/ticker/24hr': {
        const one = url.searchParams.get('symbol');
        const body = one === null ? tickers : tickers.find(ticker => ticker.symbol === one);
        await route.fulfill({
          status: body === undefined ? 400 : 200,
          headers: PRICE_HEADERS,
          body: JSON.stringify(body ?? { code: -1121, msg: 'Invalid symbol.' })
        });
        return;
      }
      default:
        await route.fulfill({ status: 404, headers: PRICE_HEADERS, body: '{}' });
    }
  });
  await context.route('https://api.kraken.com/**', route => route.abort());
}

/** The current account's deposit address (`relayEvmAddress`), from the E2E store hook. */
export async function relayAddressOf(page: Page): Promise<Address> {
  const value = await page.evaluate(() => {
    const store: unknown = Reflect.get(window, '__TEST_STORE__');
    const getState: unknown = typeof store === 'object' && store !== null ? Reflect.get(store, 'getState') : undefined;
    if (typeof getState !== 'function') return null;
    const state: unknown = getState.call(store);
    const account: unknown =
      typeof state === 'object' && state !== null ? Reflect.get(state, 'currentAccount') : undefined;
    const address: unknown =
      typeof account === 'object' && account !== null ? Reflect.get(account, 'relayEvmAddress') : undefined;
    return typeof address === 'string' ? address : null;
  });
  if (value === null || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error('The current account has no relay deposit address (relayEvmAddress)');
  }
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

/** Type `amount`, open the review, and slide to show the address. Ends on the address step, waiting for funds. */
export async function reviewAndShowAddress(page: Page, amount: string): Promise<void> {
  await page.getByTestId('deposit-amount-input').fill(amount);
  const review = page.getByTestId('deposit-amount-review');
  // The relay fee estimate must answer before the review opens in `deduct` mode.
  await expect(review).toBeEnabled({ timeout: STEP_TIMEOUT_MS });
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

/** The three token balances of a relayed ERC-20 deposit in `deduct` mode. */
export interface DeductLedger {
  /** The deposit address. */
  depositAddress: bigint;
  /** The contract the bridge pays into (The Compact, xReserve). */
  bridge: bigint;
  /** The relay's fee recipient. */
  feeRecipient: bigint;
}

/** Read the balances of `token` at the deposit address, the bridge contract and the fee recipient. */
export async function readDeductLedger(
  rpcUrl: string,
  token: Address,
  holders: { depositAddress: Address; bridge: Address; feeRecipient: Address }
): Promise<DeductLedger> {
  const [depositAddress, bridge, feeRecipient] = await Promise.all([
    readErc20Balance(rpcUrl, token, holders.depositAddress),
    readErc20Balance(rpcUrl, token, holders.bridge),
    readErc20Balance(rpcUrl, token, holders.feeRecipient)
  ]);
  return { depositAddress, bridge, feeRecipient };
}

/**
 * The money facts of `deduct` mode between two ledgers: the user paid `typed` into the deposit address; the bridge
 * got `typed` less the exact relay fee; the fee recipient got that fee; nothing (no fee reserve) stayed at the address.
 * Returns the fee and the bridged amount.
 */
export function expectDeductMoneyFacts(
  before: DeductLedger,
  after: DeductLedger,
  typed: bigint
): { fee: bigint; bridged: bigint } {
  const fee = after.feeRecipient - before.feeRecipient;
  const bridged = after.bridge - before.bridge;
  expect(after.depositAddress, 'a fee reserve or a remainder stayed at the deposit address').toBe(0n);
  expect(fee, 'the relay fee recipient got no fee').toBeGreaterThan(0n);
  expect(bridged, 'the bridged amount is the typed amount less the exact relay fee').toBe(typed - fee);
  expect(before.depositAddress, 'the deposit address held funds before the payment').toBe(0n);
  return { fee, bridged };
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
